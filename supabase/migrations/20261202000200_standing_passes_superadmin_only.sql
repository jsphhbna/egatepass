-- ============================================================================
-- Migration: 20261202000200_standing_passes_superadmin_only.sql
-- Description: Restrict standing pass issuance and lifecycle status updates
--              strictly to Super Admin actors (role = 'superadmin').
-- ============================================================================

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

  if v_actor_role is null or v_actor_role <> 'superadmin'::public.staff_role then
    raise exception using errcode = '42501', message = 'super administrator required for standing visitor passes';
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

  if v_actor_role is null or v_actor_role <> 'superadmin'::public.staff_role then
    raise exception using errcode = '42501', message = 'super administrator required for standing visitor passes';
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
