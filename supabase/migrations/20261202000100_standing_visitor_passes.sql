-- ============================================================================
-- Migration: 20261202000100_standing_visitor_passes.sql
-- Description: Phase 1 schema & RPC contract for Standing / Frequent Visitor Passes
--
-- Features:
-- 1. Global policy columns on public.app_settings for standing visitor passes
-- 2. Dedicated public.standing_visitor_passes table (reusable, long-lived or non-expiring QR)
-- 3. Optional visitors.standing_pass_id linkage for per-visit auditability
-- 4. Service-role-only RPCs:
--    - api.save_standing_pass_settings
--    - api.issue_standing_visitor_pass
--    - api.update_standing_visitor_pass_status
-- 5. Updated api.scan_pass to support standing passes transparently on entry/exit
--    by minting a daily single-visit record in public.visitors + public.passes.
-- ============================================================================

-- 1. Extend public.app_settings with standing pass policy settings
alter table public.app_settings
  add column if not exists standing_passes_enabled boolean not null default true,
  add column if not exists standing_pass_default_validity_days integer,
  add column if not exists standing_pass_enforce_campus_hours boolean not null default false,
  add column if not exists standing_pass_max_active_per_profile smallint not null default 1;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'app_settings_standing_pass_default_validity_days_check'
  ) then
    alter table public.app_settings
      add constraint app_settings_standing_pass_default_validity_days_check
      check (standing_pass_default_validity_days is null or standing_pass_default_validity_days between 1 and 3650);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'app_settings_standing_pass_max_active_check'
  ) then
    alter table public.app_settings
      add constraint app_settings_standing_pass_max_active_check
      check (standing_pass_max_active_per_profile between 1 and 5);
  end if;
end $$;

-- 2. Create public.standing_visitor_passes
create table if not exists public.standing_visitor_passes (
  id uuid primary key default gen_random_uuid(),
  public_reference uuid not null default gen_random_uuid() unique,
  token_digest bytea not null unique check (octet_length(token_digest) = 32),
  returning_profile_id uuid references public.returning_visitor_profiles(id) on delete set null,
  full_name text not null check (char_length(btrim(full_name)) between 2 and 160),
  contact_number text not null check (char_length(btrim(contact_number)) between 7 and 32),
  email text check (email is null or char_length(btrim(email)) between 3 and 320),
  home_address text check (home_address is null or char_length(btrim(home_address)) <= 300),
  gender text check (gender is null or gender in ('Male', 'Female')),
  category text not null default 'frequent_visitor'
    check (category in ('parent_guardian', 'supplier_delivery', 'contractor', 'alumni_vip', 'pta_officer', 'frequent_visitor', 'other')),
  label text check (label is null or char_length(btrim(label)) <= 120),
  purpose text not null default 'Frequent Campus Visit' check (char_length(btrim(purpose)) between 2 and 300),
  status text not null default 'active' check (status in ('active', 'suspended', 'revoked')),
  valid_from timestamptz not null default now(),
  valid_until timestamptz,
  allow_after_hours boolean not null default false,
  allowed_gate text check (allowed_gate is null or char_length(btrim(allowed_gate)) between 1 and 80),
  vehicle_type text check (vehicle_type is null or vehicle_type in ('car', 'motorcycle', 'van', 'suv', 'truck', 'bicycle', 'other')),
  plate_number text check (plate_number is null or char_length(btrim(plate_number)) between 3 and 16),
  plate_key text check (plate_key is null or char_length(btrim(plate_key)) between 3 and 16),
  vehicle_color text check (vehicle_color is null or char_length(btrim(vehicle_color)) between 2 and 40),
  vehicle_make_model text check (vehicle_make_model is null or char_length(btrim(vehicle_make_model)) <= 100),
  active_pass_id uuid references public.passes(id) on delete set null,
  total_visits integer not null default 0 check (total_visits >= 0),
  last_scanned_at timestamptz,
  issued_by uuid references public.staff_profiles(user_id) on delete set null,
  revoked_by uuid references public.staff_profiles(user_id) on delete set null,
  revoked_at timestamptz,
  revoke_reason text check (revoke_reason is null or char_length(btrim(revoke_reason)) <= 300),
  notes text check (notes is null or char_length(btrim(notes)) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (valid_until is null or valid_from < valid_until),
  check (status <> 'revoked' or revoked_at is not null)
);

create index if not exists standing_visitor_passes_status_idx
  on public.standing_visitor_passes (status, valid_until);
create index if not exists standing_visitor_passes_returning_profile_idx
  on public.standing_visitor_passes (returning_profile_id)
  where returning_profile_id is not null;
create index if not exists standing_visitor_passes_active_pass_idx
  on public.standing_visitor_passes (active_pass_id)
  where active_pass_id is not null;
create index if not exists standing_visitor_passes_issued_by_idx
  on public.standing_visitor_passes (issued_by)
  where issued_by is not null;
create index if not exists standing_visitor_passes_revoked_by_idx
  on public.standing_visitor_passes (revoked_by)
  where revoked_by is not null;

alter table public.standing_visitor_passes enable row level security;
revoke all on table public.standing_visitor_passes from public, anon, authenticated;
grant select, insert, update, delete on table public.standing_visitor_passes to service_role;

drop trigger if exists standing_visitor_passes_set_updated_at on public.standing_visitor_passes;
create trigger standing_visitor_passes_set_updated_at
  before update on public.standing_visitor_passes
  for each row execute function private.set_updated_at();

drop trigger if exists a_00_standing_visitor_passes_reset_lock on public.standing_visitor_passes;
create trigger a_00_standing_visitor_passes_reset_lock
  before insert or update on public.standing_visitor_passes
  for each row execute function private.check_system_reset_lock();

-- 3. Link per-visit records in public.visitors back to standing_visitor_passes
alter table public.visitors
  add column if not exists standing_pass_id uuid references public.standing_visitor_passes(id) on delete set null;

create index if not exists visitors_standing_pass_id_idx
  on public.visitors (standing_pass_id)
  where standing_pass_id is not null;

-- 4. RPC: api.save_standing_pass_settings
create or replace function api.save_standing_pass_settings(
  requested_actor_id uuid,
  requested_enabled boolean default null,
  requested_default_validity_days integer default null,
  requested_clear_default_validity boolean default false,
  requested_enforce_campus_hours boolean default null,
  requested_max_active_per_profile smallint default null,
  requested_request_id uuid default gen_random_uuid()
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor_role public.staff_role;
  v_before public.app_settings%rowtype;
  v_next_enabled boolean;
  v_next_validity integer;
  v_next_enforce_hours boolean;
  v_next_max_active smallint;
  v_req_id uuid := coalesce(requested_request_id, gen_random_uuid());
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;

  select sp.role into v_actor_role
  from public.staff_profiles sp
  where sp.user_id = requested_actor_id
    and sp.active = true
    and not sp.must_change_password
    and sp.privacy_accepted_at is not null;

  if v_actor_role is null or v_actor_role not in ('admin'::public.staff_role, 'superadmin'::public.staff_role) then
    raise exception using errcode = '42501', message = 'administrator required';
  end if;

  if v_actor_role <> 'superadmin'::public.staff_role then
    raise exception using errcode = '42501', message = 'super administrator required for standing pass policy';
  end if;

  if requested_default_validity_days is not null and (requested_default_validity_days < 1 or requested_default_validity_days > 3650) then
    raise exception using errcode = '22023', message = 'invalid standing_pass_default_validity_days';
  end if;

  if requested_max_active_per_profile is not null and (requested_max_active_per_profile < 1 or requested_max_active_per_profile > 5) then
    raise exception using errcode = '22023', message = 'invalid standing_pass_max_active_per_profile';
  end if;

  select * into v_before from public.app_settings where singleton = true for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'settings not found';
  end if;

  v_next_enabled := coalesce(requested_enabled, v_before.standing_passes_enabled);
  v_next_validity := case
    when requested_clear_default_validity then null
    when requested_default_validity_days is not null then requested_default_validity_days
    else v_before.standing_pass_default_validity_days
  end;
  v_next_enforce_hours := coalesce(requested_enforce_campus_hours, v_before.standing_pass_enforce_campus_hours);
  v_next_max_active := coalesce(requested_max_active_per_profile, v_before.standing_pass_max_active_per_profile);

  update public.app_settings
  set
    standing_passes_enabled = v_next_enabled,
    standing_pass_default_validity_days = v_next_validity,
    standing_pass_enforce_campus_hours = v_next_enforce_hours,
    standing_pass_max_active_per_profile = v_next_max_active,
    updated_by = requested_actor_id,
    updated_at = statement_timestamp()
  where singleton = true;

  insert into public.audit_events (
    actor_id, actor_kind, actor_role, action, target_type, target_id, request_id, before_state, after_state
  ) values (
    requested_actor_id,
    'staff',
    v_actor_role::text,
    'settings.standing_pass_policy_updated',
    'app_settings',
    'singleton',
    v_req_id,
    jsonb_build_object(
      'standingPassesEnabled', v_before.standing_passes_enabled,
      'standingPassDefaultValidityDays', v_before.standing_pass_default_validity_days,
      'standingPassEnforceCampusHours', v_before.standing_pass_enforce_campus_hours,
      'standingPassMaxActivePerProfile', v_before.standing_pass_max_active_per_profile
    ),
    jsonb_build_object(
      'standingPassesEnabled', v_next_enabled,
      'standingPassDefaultValidityDays', v_next_validity,
      'standingPassEnforceCampusHours', v_next_enforce_hours,
      'standingPassMaxActivePerProfile', v_next_max_active
    )
  );

  return jsonb_build_object(
    'standingPassesEnabled', v_next_enabled,
    'standingPassDefaultValidityDays', v_next_validity,
    'standingPassEnforceCampusHours', v_next_enforce_hours,
    'standingPassMaxActivePerProfile', v_next_max_active
  );
end $$;

revoke all on function api.save_standing_pass_settings(uuid, boolean, integer, boolean, boolean, smallint, uuid) from public, anon, authenticated;
grant execute on function api.save_standing_pass_settings(uuid, boolean, integer, boolean, boolean, smallint, uuid) to service_role;

-- 5. RPC: api.issue_standing_visitor_pass
create or replace function api.issue_standing_visitor_pass(
  requested_actor_id uuid,
  requested_token_digest text,
  requested_full_name text,
  requested_contact_number text,
  requested_category text default 'frequent_visitor',
  requested_purpose text default 'Frequent Campus Visit',
  requested_returning_profile_id uuid default null,
  requested_email text default null,
  requested_home_address text default null,
  requested_gender text default null,
  requested_label text default null,
  requested_valid_until timestamptz default null,
  requested_allow_after_hours boolean default false,
  requested_allowed_gate text default null,
  requested_vehicle_type text default null,
  requested_plate_number text default null,
  requested_plate_key text default null,
  requested_vehicle_color text default null,
  requested_vehicle_make_model text default null,
  requested_notes text default null,
  requested_request_id uuid default gen_random_uuid()
)
returns table (
  standing_pass_id uuid,
  public_reference uuid,
  status text,
  valid_from timestamptz,
  valid_until timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor_role public.staff_role;
  v_settings public.app_settings%rowtype;
  v_active_count integer;
  v_new_id uuid;
  v_new_pub_ref uuid;
  v_valid_from timestamptz := now();
  v_valid_until timestamptz := requested_valid_until;
  v_req_id uuid := coalesce(requested_request_id, gen_random_uuid());
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;

  if requested_token_digest !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid token digest';
  end if;

  select sp.role into v_actor_role
  from public.staff_profiles sp
  where sp.user_id = requested_actor_id
    and sp.active = true
    and not sp.must_change_password
    and sp.privacy_accepted_at is not null;

  if v_actor_role is null or v_actor_role not in ('admin'::public.staff_role, 'superadmin'::public.staff_role) then
    raise exception using errcode = '42501', message = 'administrator required';
  end if;

  select * into v_settings from public.app_settings where singleton = true for share;
  if not v_settings.standing_passes_enabled then
    raise exception using errcode = '42501', message = 'standing_passes_disabled';
  end if;

  if v_valid_until is null and v_settings.standing_pass_default_validity_days is not null then
    v_valid_until := v_valid_from + make_interval(days => v_settings.standing_pass_default_validity_days);
  end if;

  if v_valid_until is not null and v_valid_until <= v_valid_from then
    raise exception using errcode = '22023', message = 'valid_until must be in the future';
  end if;

  if requested_returning_profile_id is not null then
    if not exists (
      select 1 from public.returning_visitor_profiles rvp
      where rvp.id = requested_returning_profile_id and rvp.revoked_at is null
    ) then
      raise exception using errcode = 'P0002', message = 'returning_profile_not_found';
    end if;

    select count(*) into v_active_count
    from public.standing_visitor_passes svp
    where svp.returning_profile_id = requested_returning_profile_id
      and svp.status in ('active', 'suspended')
      and (svp.valid_until is null or svp.valid_until > now());

    if v_active_count >= v_settings.standing_pass_max_active_per_profile then
      raise exception using errcode = '23514', message = 'max_active_standing_passes_reached';
    end if;
  end if;

  insert into public.standing_visitor_passes (
    token_digest,
    returning_profile_id,
    full_name,
    contact_number,
    email,
    home_address,
    gender,
    category,
    label,
    purpose,
    status,
    valid_from,
    valid_until,
    allow_after_hours,
    allowed_gate,
    vehicle_type,
    plate_number,
    plate_key,
    vehicle_color,
    vehicle_make_model,
    issued_by,
    notes
  ) values (
    decode(requested_token_digest, 'hex'),
    requested_returning_profile_id,
    btrim(requested_full_name),
    btrim(requested_contact_number),
    nullif(btrim(coalesce(requested_email, '')), ''),
    nullif(btrim(coalesce(requested_home_address, '')), ''),
    nullif(btrim(coalesce(requested_gender, '')), ''),
    coalesce(nullif(btrim(requested_category), ''), 'frequent_visitor'),
    nullif(btrim(coalesce(requested_label, '')), ''),
    coalesce(nullif(btrim(requested_purpose), ''), 'Frequent Campus Visit'),
    'active',
    v_valid_from,
    v_valid_until,
    coalesce(requested_allow_after_hours, false),
    nullif(btrim(coalesce(requested_allowed_gate, '')), ''),
    nullif(btrim(coalesce(requested_vehicle_type, '')), ''),
    nullif(btrim(coalesce(requested_plate_number, '')), ''),
    nullif(btrim(coalesce(requested_plate_key, '')), ''),
    nullif(btrim(coalesce(requested_vehicle_color, '')), ''),
    nullif(btrim(coalesce(requested_vehicle_make_model, '')), ''),
    requested_actor_id,
    nullif(btrim(coalesce(requested_notes, '')), '')
  )
  returning id, standing_visitor_passes.public_reference into v_new_id, v_new_pub_ref;

  insert into public.audit_events (
    actor_id, actor_kind, actor_role, action, target_type, target_id, request_id, after_state
  ) values (
    requested_actor_id,
    'staff',
    v_actor_role::text,
    'standing_pass.issued',
    'standing_visitor_pass',
    v_new_id::text,
    v_req_id,
    jsonb_build_object(
      'publicReference', v_new_pub_ref,
      'category', requested_category,
      'returningProfileId', requested_returning_profile_id,
      'validUntil', v_valid_until
    )
  );

  standing_pass_id := v_new_id;
  public_reference := v_new_pub_ref;
  status := 'active';
  valid_from := v_valid_from;
  valid_until := v_valid_until;
  return next;
end $$;

revoke all on function api.issue_standing_visitor_pass(
  uuid, text, text, text, text, text, uuid, text, text, text, text, timestamptz, boolean, text, text, text, text, text, text, text, uuid
) from public, anon, authenticated;
grant execute on function api.issue_standing_visitor_pass(
  uuid, text, text, text, text, text, uuid, text, text, text, text, timestamptz, boolean, text, text, text, text, text, text, text, uuid
) to service_role;

-- 6. RPC: api.update_standing_visitor_pass_status
create or replace function api.update_standing_visitor_pass_status(
  requested_actor_id uuid,
  requested_standing_pass_id uuid,
  requested_status text,
  requested_reason text default null,
  requested_request_id uuid default gen_random_uuid()
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor_role public.staff_role;
  v_target public.standing_visitor_passes%rowtype;
  v_req_id uuid := coalesce(requested_request_id, gen_random_uuid());
  v_clean_reason text := nullif(btrim(coalesce(requested_reason, '')), '');
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;

  if requested_status not in ('active', 'suspended', 'revoked') then
    raise exception using errcode = '22023', message = 'invalid standing pass status';
  end if;

  select sp.role into v_actor_role
  from public.staff_profiles sp
  where sp.user_id = requested_actor_id
    and sp.active = true
    and not sp.must_change_password
    and sp.privacy_accepted_at is not null;

  if v_actor_role is null or v_actor_role not in ('admin'::public.staff_role, 'superadmin'::public.staff_role) then
    raise exception using errcode = '42501', message = 'administrator required';
  end if;

  select * into v_target
  from public.standing_visitor_passes
  where id = requested_standing_pass_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'standing_pass_not_found';
  end if;

  if v_target.status = 'revoked' and requested_status <> 'revoked' then
    raise exception using errcode = '23514', message = 'revoked_standing_pass_cannot_be_reactivated';
  end if;

  update public.standing_visitor_passes
  set
    status = requested_status,
    revoked_by = case when requested_status = 'revoked' then requested_actor_id else revoked_by end,
    revoked_at = case when requested_status = 'revoked' then coalesce(revoked_at, now()) else revoked_at end,
    revoke_reason = case
      when requested_status = 'revoked' then coalesce(v_clean_reason, revoke_reason)
      when requested_status = 'suspended' then coalesce(v_clean_reason, revoke_reason)
      else revoke_reason
    end,
    updated_at = now()
  where id = v_target.id;

  insert into public.audit_events (
    actor_id, actor_kind, actor_role, action, target_type, target_id, request_id, before_state, after_state
  ) values (
    requested_actor_id,
    'staff',
    v_actor_role::text,
    'standing_pass.status_updated',
    'standing_visitor_pass',
    v_target.id::text,
    v_req_id,
    jsonb_build_object('status', v_target.status),
    jsonb_build_object('status', requested_status, 'reason', v_clean_reason)
  );

  return jsonb_build_object(
    'id', v_target.id,
    'status', requested_status,
    'previousStatus', v_target.status
  );
end $$;

revoke all on function api.update_standing_visitor_pass_status(uuid, uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function api.update_standing_visitor_pass_status(uuid, uuid, text, text, uuid) to service_role;

-- 7. Update api.scan_pass to handle both single-use passes and standing visitor passes
create or replace function api.scan_pass(
  requested_actor_id uuid,
  requested_token_digest text,
  requested_mode public.device_type,
  requested_request_id uuid
)
returns table(ok boolean, result_status text, code text, message text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  scanner public.devices%rowtype;
  target public.passes%rowtype;
  target_decl public.visit_vehicle_declarations%rowtype;
  target_office_visit public.office_visits%rowtype;
  standing_target public.standing_visitor_passes%rowtype;
  standing_active_pass public.passes%rowtype;
  settings public.app_settings%rowtype;
  v_local_now timestamp;
  v_local_time time;
  v_new_visitor_id uuid;
  v_new_pass_id uuid;
  v_daily_valid_until timestamptz;
  v_synthetic_digest bytea;
  failure_code text;
  failure_message text;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if requested_mode not in ('entry'::public.device_type, 'exit'::public.device_type)
    or requested_token_digest !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid scan request';
  end if;

  select * into scanner from public.devices d
  where d.user_id = requested_actor_id and d.status = 'active'::public.device_status
  for share;
  if not found or scanner.type <> requested_mode then
    raise exception using errcode = '42501', message = 'active matching scanner required';
  end if;

  -- Device Heartbeat: update last_seen_at for active scanner
  update public.devices set last_seen_at = now() where user_id = scanner.user_id;

  select * into target from public.passes p
  where p.token_digest = decode(requested_token_digest, 'hex')
  for update;

  if not found then
    -- Fallback check: permanent / reusable Standing Visitor Pass QR
    select * into standing_target from public.standing_visitor_passes svp
    where svp.token_digest = decode(requested_token_digest, 'hex')
    for update;

    if not found then
      insert into public.visit_events(event, reason, device_id, gate, request_id)
      values ('invalid_scan'::public.visit_event_type, 'QR code not recognized', scanner.user_id, scanner.gate, requested_request_id)
      on conflict (request_id, event) do nothing;
      return query select false, null::text, 'not_found'::text, 'QR code not recognized'::text;
      return;
    end if;

    select * into settings from public.app_settings where singleton = true for share;

    if not coalesce(settings.standing_passes_enabled, true) then
      failure_code := 'standing_passes_disabled';
      failure_message := 'Standing visitor passes are currently disabled by administrator policy';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, standing_target.status::text, failure_code, failure_message;
      return;
    end if;

    if standing_target.status = 'suspended' then
      failure_code := 'standing_pass_suspended';
      failure_message := 'This standing pass is currently suspended';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'suspended'::text, failure_code, failure_message;
      return;
    end if;

    if standing_target.status = 'revoked' then
      failure_code := 'standing_pass_revoked';
      failure_message := 'This standing pass has been revoked';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'revoked'::text, failure_code, failure_message;
      return;
    end if;

    if standing_target.valid_until is not null and standing_target.valid_until < now() then
      failure_code := 'expired';
      failure_message := 'This standing pass has expired';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'expired'::text, failure_code, failure_message;
      return;
    end if;

    if standing_target.valid_from > now() then
      failure_code := 'early';
      failure_message := 'Standing pass is not yet valid';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'issued'::text, failure_code, failure_message;
      return;
    end if;

    if standing_target.allowed_gate is not null
       and lower(trim(standing_target.allowed_gate)) is distinct from lower(trim(scanner.gate)) then
      failure_code := 'wrong_gate';
      failure_message := 'This standing pass is restricted to ' || standing_target.allowed_gate;
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'restricted_gate'::text, failure_code, failure_message;
      return;
    end if;

    v_local_now := now() at time zone settings.timezone;
    v_local_time := v_local_now::time;

    if requested_mode = 'entry'::public.device_type
       and coalesce(settings.standing_pass_enforce_campus_hours, false)
       and not standing_target.allow_after_hours
       and (v_local_time < settings.working_hours_start or v_local_time > settings.working_hours_end) then
      failure_code := 'outside_campus_hours';
      failure_message := 'Standing pass entry is only allowed during campus access hours';
      insert into public.visit_events(event, reason, device_id, gate, request_id, details)
      values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
        jsonb_build_object('standingPassId', standing_target.id))
      on conflict (request_id, event) do nothing;
      return query select false, 'outside_hours'::text, failure_code, failure_message;
      return;
    end if;

    -- Resolve any currently active in-campus visit pass for this standing pass
    if standing_target.active_pass_id is not null then
      select * into standing_active_pass
      from public.passes p
      where p.id = standing_target.active_pass_id
      for update;
    end if;

    if requested_mode = 'entry'::public.device_type then
      if standing_target.active_pass_id is not null and standing_active_pass.status = 'inside'::public.pass_status then
        failure_code := 'already_inside';
        failure_message := 'Standing pass visitor is already marked inside campus';
        insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id, details)
        values (standing_active_pass.id, standing_active_pass.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
          jsonb_build_object('standingPassId', standing_target.id))
        on conflict (request_id, event) do nothing;
        return query select false, 'inside'::text, failure_code, failure_message;
        return;
      end if;

      -- Check vehicle already inside collision if standing pass carries a vehicle plate
      if standing_target.plate_key is not null then
        if exists (
          select 1 from public.visit_vehicle_declarations d
          where d.plate_key = standing_target.plate_key
            and coalesce(d.entry_scanned_at, d.entry_recorded_at) is not null
            and coalesce(d.exit_scanned_at, d.exit_recorded_at) is null
        ) then
          failure_code := 'vehicle_already_inside';
          failure_message := 'Vehicle entry could not be recorded because this plate is already marked inside campus. Please verify the vehicle and follow campus security procedure.';
          insert into public.visit_events(event, reason, device_id, gate, request_id, details)
          values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
            jsonb_build_object('standingPassId', standing_target.id, 'plateKey', standing_target.plate_key))
          on conflict (request_id, event) do nothing;
          return query select false, 'issued'::text, failure_code, failure_message;
          return;
        end if;
      end if;

      v_daily_valid_until := greatest(
        (v_local_now::date + settings.working_hours_end) at time zone settings.timezone,
        now() + interval '12 hours'
      );

      begin
        insert into public.visitors (
          owner_id,
          source,
          created_by_device_id,
          full_name,
          contact_number,
          email,
          home_address,
          gender,
          registration_mode,
          arrival_mode,
          returning_profile_id,
          standing_pass_id,
          purpose,
          visit_date,
          consent_accepted_at
        ) values (
          coalesce(standing_target.issued_by, requested_actor_id),
          'portal'::public.pass_source,
          null,
          standing_target.full_name,
          standing_target.contact_number,
          standing_target.email,
          standing_target.home_address,
          standing_target.gender,
          case when standing_target.returning_profile_id is not null then 'returning' else 'new' end,
          case when standing_target.plate_key is not null then 'vehicle' else 'no_vehicle' end,
          standing_target.returning_profile_id,
          standing_target.id,
          standing_target.purpose,
          v_local_now::date,
          now()
        ) returning id into v_new_visitor_id;

        v_synthetic_digest := extensions.digest(
          convert_to(gen_random_uuid()::text || ':' || standing_target.id::text, 'UTF8'),
          'sha256'
        );

        insert into public.passes (
          visitor_id,
          token_digest,
          source,
          status,
          valid_from,
          valid_until,
          issued_at,
          entry_scanned_at,
          time_in,
          entry_device_id,
          gate
        ) values (
          v_new_visitor_id,
          v_synthetic_digest,
          'portal'::public.pass_source,
          'inside'::public.pass_status,
          now(),
          v_daily_valid_until,
          now(),
          now(),
          now(),
          scanner.user_id,
          scanner.gate
        ) returning id into v_new_pass_id;

        if standing_target.plate_key is not null and standing_target.vehicle_type is not null then
          insert into public.visit_vehicle_declarations (
            visitor_id,
            pass_id,
            vehicle_type,
            plate_number,
            plate_key,
            color,
            make_model,
            entry_recorded_at,
            entry_scanned_at
          ) values (
            v_new_visitor_id,
            v_new_pass_id,
            standing_target.vehicle_type,
            standing_target.plate_number,
            standing_target.plate_key,
            coalesce(standing_target.vehicle_color, 'Unspecified'),
            standing_target.vehicle_make_model,
            now(),
            now()
          );
        end if;
      exception when unique_violation then
        failure_code := 'vehicle_already_inside';
        failure_message := 'Vehicle entry could not be recorded because this plate is already marked inside campus. Please verify the vehicle and follow campus security procedure.';
        insert into public.visit_events(event, reason, device_id, gate, request_id, details)
        values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
          jsonb_build_object('standingPassId', standing_target.id, 'plateKey', standing_target.plate_key))
        on conflict (request_id, event) do nothing;
        return query select false, 'issued'::text, failure_code, failure_message;
        return;
      end;

      update public.standing_visitor_passes
      set
        active_pass_id = v_new_pass_id,
        total_visits = total_visits + 1,
        last_scanned_at = now(),
        updated_at = now()
      where id = standing_target.id;

      insert into public.visit_events(pass_id, visitor_id, event, device_id, gate, request_id, details)
      values (
        v_new_pass_id,
        v_new_visitor_id,
        'scan_entry'::public.visit_event_type,
        scanner.user_id,
        scanner.gate,
        requested_request_id,
        jsonb_build_object(
          'standingPassId', standing_target.id,
          'category', standing_target.category,
          'label', standing_target.label
        )
      )
      on conflict (request_id, event) do nothing;

      return query select
        true,
        'inside'::text,
        'standing_entry'::text,
        ('Standing pass entry recorded (' || coalesce(nullif(btrim(standing_target.label), ''), replace(initcap(standing_target.category), '_', ' ')) || ').')::text;
      return;
    else
      -- Exit scan for standing pass
      if standing_target.active_pass_id is null or standing_active_pass.status <> 'inside'::public.pass_status then
        failure_code := 'not_entered';
        failure_message := 'Standing pass has not been scanned at entry';
        insert into public.visit_events(event, reason, device_id, gate, request_id, details)
        values ('invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
          jsonb_build_object('standingPassId', standing_target.id))
        on conflict (request_id, event) do nothing;
        return query select false, 'exited'::text, failure_code, failure_message;
        return;
      end if;

      if lower(trim(standing_active_pass.gate)) is distinct from lower(trim(scanner.gate)) then
        failure_code := 'wrong_gate';
        failure_message := 'Use the exit scanner assigned to the entry gate';
        insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id, details)
        values (standing_active_pass.id, standing_active_pass.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id,
          jsonb_build_object('standingPassId', standing_target.id))
        on conflict (request_id, event) do nothing;
        return query select false, 'inside'::text, failure_code, failure_message;
        return;
      end if;

      update public.passes set
        status = 'exited'::public.pass_status,
        time_out = now(),
        exit_device_id = scanner.user_id,
        updated_at = now(),
        version = version + 1
      where id = standing_active_pass.id;

      update public.visit_vehicle_declarations set
        exit_recorded_at = coalesce(exit_recorded_at, now()),
        exit_scanned_at = coalesce(exit_scanned_at, now())
      where visit_vehicle_declarations.pass_id = standing_active_pass.id;

      update public.standing_visitor_passes set
        active_pass_id = null,
        last_scanned_at = now(),
        updated_at = now()
      where id = standing_target.id;

      insert into public.visit_events(pass_id, visitor_id, event, device_id, gate, request_id, details)
      values (
        standing_active_pass.id,
        standing_active_pass.visitor_id,
        'scan_exit'::public.visit_event_type,
        scanner.user_id,
        scanner.gate,
        requested_request_id,
        jsonb_build_object(
          'standingPassId', standing_target.id,
          'category', standing_target.category,
          'label', standing_target.label
        )
      )
      on conflict (request_id, event) do nothing;

      return query select
        true,
        'exited'::text,
        'standing_exit'::text,
        'Standing pass exit recorded. Pass remains active for future visits.'::text;
      return;
    end if;
  end if;

  if requested_mode = 'entry'::public.device_type and target.status = 'issued'::public.pass_status then
    if target.valid_until < now() then
      update public.passes set status = 'expired', updated_at = now(), version = version + 1 where id = target.id;
      failure_code := 'expired'; failure_message := 'This pass has expired';
    elsif target.valid_from > now() then
      failure_code := 'early'; failure_message := 'Pass is not yet valid';
    else
      -- Check vehicle inside collision
      select * into target_decl from public.visit_vehicle_declarations
      where visit_vehicle_declarations.pass_id = target.id;

      if found and target_decl.plate_key is not null then
        if exists (
          select 1 from public.visit_vehicle_declarations d
          where d.plate_key = target_decl.plate_key
            and coalesce(d.entry_scanned_at, d.entry_recorded_at) is not null
            and coalesce(d.exit_scanned_at, d.exit_recorded_at) is null
            and d.pass_id <> target.id
        ) then
          failure_code := 'vehicle_already_inside';
          failure_message := 'Vehicle entry could not be recorded because this plate is already marked inside campus. Please verify the vehicle and follow campus security procedure.';
          insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
          values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
          on conflict (request_id, event) do nothing;
          return query select false, target.status::text, failure_code, failure_message;
          return;
        end if;
      end if;

      if target.source = 'portal'::public.pass_source then
        if found and target_decl.plate_key is not null then
          begin
            update public.visit_vehicle_declarations set
              entry_recorded_at = coalesce(entry_recorded_at, now()),
              entry_scanned_at = coalesce(entry_scanned_at, now())
            where visit_vehicle_declarations.pass_id = target.id;
          exception when unique_violation then
            failure_code := 'vehicle_already_inside';
            failure_message := 'Vehicle entry could not be recorded because this plate is already marked inside campus. Please verify the vehicle and follow campus security procedure.';
            insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
            values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
            on conflict (request_id, event) do nothing;
            return query select false, target.status::text, failure_code, failure_message;
            return;
          end;
        end if;

        update public.passes set
          status = 'inside'::public.pass_status,
          entry_scanned_at = now(),
          time_in = now(),
          entry_device_id = scanner.user_id,
          gate = scanner.gate,
          updated_at = now(),
          version = version + 1
        where id = target.id;

        insert into public.visit_events(pass_id, visitor_id, event, device_id, gate, request_id)
        values (target.id, target.visitor_id, 'scan_entry'::public.visit_event_type, scanner.user_id, scanner.gate, requested_request_id)
        on conflict (request_id, event) do nothing;

        -- Update linked office visits to awaiting_office_confirmation
        update public.office_visits set
          attendance_status = 'awaiting_office_confirmation'::public.office_attendance_status,
          updated_at = now()
        where pass_id = target.id and attendance_status = 'awaiting_entry'::public.office_attendance_status;

        insert into public.office_visit_events (office_visit_id, event_type, actor_id, actor_role, metadata)
        select ov.id, 'gate_entry', scanner.user_id, 'device', jsonb_build_object('gate', scanner.gate)
        from public.office_visits ov
        where ov.pass_id = target.id;

        return query select true, 'inside'::text, null::text, 'Entry recorded. Please proceed through the normal security inspection.'::text;
        return;
      else
        -- Kiosk passes retain pending review
        if found and target_decl.plate_key is not null then
          begin
            update public.visit_vehicle_declarations set
              entry_recorded_at = coalesce(entry_recorded_at, now()),
              entry_scanned_at = coalesce(entry_scanned_at, now())
            where visit_vehicle_declarations.pass_id = target.id;
          exception when unique_violation then
            failure_code := 'vehicle_already_inside';
            failure_message := 'Vehicle entry could not be recorded because this plate is already marked inside campus. Please verify the vehicle and follow campus security procedure.';
            insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
            values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
            on conflict (request_id, event) do nothing;
            return query select false, target.status::text, failure_code, failure_message;
            return;
          end;
        end if;

        update public.passes set
          status = 'pending'::public.pass_status,
          entry_scanned_at = now(),
          entry_device_id = scanner.user_id,
          gate = scanner.gate,
          updated_at = now(),
          version = version + 1
        where id = target.id;

        insert into public.visit_events(pass_id, visitor_id, event, device_id, gate, request_id)
        values (target.id, target.visitor_id, 'scan_entry'::public.visit_event_type, scanner.user_id, scanner.gate, requested_request_id)
        on conflict (request_id, event) do nothing;

        return query select true, 'pending'::text, null::text, 'Scanned! Waiting for guard approval.'::text;
        return;
      end if;
    end if;

    insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
    values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
    on conflict (request_id, event) do nothing;
    return query select false, target.status::text, failure_code, failure_message;
    return;
  elsif requested_mode = 'exit'::public.device_type and target.status = 'inside'::public.pass_status then
    if lower(trim(target.gate)) is distinct from lower(trim(scanner.gate)) then
      failure_code := 'wrong_gate';
      failure_message := 'Use the exit scanner assigned to the entry gate';
      insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
      values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
      on conflict (request_id, event) do nothing;
      return query select false, target.status::text, failure_code, failure_message;
      return;
    else
      -- Transition pass to exited
      update public.passes set
        status = 'exited'::public.pass_status,
        time_out = now(),
        exit_device_id = scanner.user_id,
        updated_at = now(),
        version = version + 1
      where id = target.id;

      update public.visit_vehicle_declarations set
        exit_recorded_at = coalesce(exit_recorded_at, now()),
        exit_scanned_at = coalesce(exit_scanned_at, now())
      where visit_vehicle_declarations.pass_id = target.id;

      insert into public.visit_events(pass_id, visitor_id, event, device_id, gate, request_id)
      values (target.id, target.visitor_id, 'scan_exit'::public.visit_event_type, scanner.user_id, scanner.gate, requested_request_id)
      on conflict (request_id, event) do nothing;

      -- Check office visit attendance status
      select * into target_office_visit from public.office_visits
      where pass_id = target.id
      order by created_at asc
      limit 1;

      if found then
        if target_office_visit.attendance_status = 'confirmed'::public.office_attendance_status then
          update public.office_visits set
            attendance_status = 'completed'::public.office_attendance_status,
            updated_at = now()
          where id = target_office_visit.id;

          insert into public.office_visit_events (office_visit_id, event_type, actor_id, actor_role, metadata)
          values (target_office_visit.id, 'gate_exit_confirmed', scanner.user_id, 'device', jsonb_build_object('gate', scanner.gate));

          return query select true, 'exited'::text, null::text, 'Pass successfully exited.'::text;
          return;
        else
          -- CRITICAL SAFETY INVARIANT: Never block campus egress; classify office attendance truthfully
          -- without writing a false 'invalid_scan' failure event to visit_events.
          update public.office_visits set
            attendance_status = 'exited_unconfirmed'::public.office_attendance_status,
            updated_at = now()
          where id = target_office_visit.id;

          insert into public.office_visit_events (office_visit_id, event_type, actor_id, actor_role, metadata)
          values (target_office_visit.id, 'gate_exit_unconfirmed', scanner.user_id, 'device', jsonb_build_object('gate', scanner.gate));

          return query select true, 'exited'::text, 'office_unconfirmed'::text, 'Pass exited without office confirmation.'::text;
          return;
        end if;
      else
        return query select true, 'exited'::text, null::text, 'Pass successfully exited.'::text;
        return;
      end if;
    end if;
  else
    if target.status in ('expired'::public.pass_status, 'rejected'::public.pass_status) then
      failure_code := target.status::text; failure_message := 'Pass is no longer valid (' || target.status::text || ')';
    elsif target.status = 'exited'::public.pass_status then
      failure_code := 'already_exited'; failure_message := 'Pass has already been used to exit';
    elsif target.status = 'inside'::public.pass_status and requested_mode = 'entry'::public.device_type then
      failure_code := 'already_inside'; failure_message := 'Pass is already marked inside';
    elsif target.status = 'issued'::public.pass_status and requested_mode = 'exit'::public.device_type then
      failure_code := 'not_entered'; failure_message := 'Pass has not been scanned at entry';
    elsif target.status = 'pending'::public.pass_status then
      failure_code := 'pending'; failure_message := 'Pass is pending approval';
    else
      failure_code := 'invalid_state'; failure_message := 'Scan not valid in current pass state';
    end if;

    insert into public.visit_events(pass_id, visitor_id, event, reason, device_id, gate, request_id)
    values (target.id, target.visitor_id, 'invalid_scan'::public.visit_event_type, failure_message, scanner.user_id, scanner.gate, requested_request_id)
    on conflict (request_id, event) do nothing;
    return query select false, target.status::text, failure_code, failure_message;
    return;
  end if;
end;
$$;

revoke all on function api.scan_pass(uuid, text, public.device_type, uuid) from public, anon, authenticated;
grant execute on function api.scan_pass(uuid, text, public.device_type, uuid) to service_role;
