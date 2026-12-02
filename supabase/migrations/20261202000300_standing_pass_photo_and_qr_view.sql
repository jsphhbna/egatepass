-- ============================================================================
-- Migration: 20261202000300_standing_pass_photo_and_qr_view.sql
-- Description: Store deterministic token nonce for Super Admin pass re-view
--              and required portrait photo metadata on standing visitor passes
--              so guard stations display the visitor face on gate scan.
-- ============================================================================

alter table public.standing_visitor_passes
  add column if not exists token_nonce text,
  add column if not exists photo_bucket_id text,
  add column if not exists photo_object_path text,
  add column if not exists photo_content_type text,
  add column if not exists photo_byte_size integer,
  add column if not exists photo_sha256_hex text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'standing_visitor_passes_photo_bucket_check'
  ) then
    alter table public.standing_visitor_passes
      add constraint standing_visitor_passes_photo_bucket_check
      check (photo_bucket_id is null or photo_bucket_id = 'visitor-photos');
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'standing_visitor_passes_photo_pair_check'
  ) then
    alter table public.standing_visitor_passes
      add constraint standing_visitor_passes_photo_pair_check
      check (
        (photo_bucket_id is null and photo_object_path is null)
        or (photo_bucket_id = 'visitor-photos' and photo_object_path is not null)
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'standing_visitor_passes_photo_type_check'
  ) then
    alter table public.standing_visitor_passes
      add constraint standing_visitor_passes_photo_type_check
      check (photo_content_type is null or photo_content_type in ('image/jpeg', 'image/png', 'image/webp'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'standing_visitor_passes_photo_size_check'
  ) then
    alter table public.standing_visitor_passes
      add constraint standing_visitor_passes_photo_size_check
      check (photo_byte_size is null or photo_byte_size between 1 and 5242880);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'standing_visitor_passes_photo_sha_check'
  ) then
    alter table public.standing_visitor_passes
      add constraint standing_visitor_passes_photo_sha_check
      check (photo_sha256_hex is null or photo_sha256_hex ~ '^[0-9a-f]{64}$');
  end if;
end $$;

drop function if exists api.issue_standing_visitor_pass(
  uuid, text, text, text, text, text, uuid, text, text, text, text, timestamptz, boolean, text, text, text, text, text, text, text, uuid
);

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
  requested_request_id uuid default gen_random_uuid(),
  requested_token_nonce text default null,
  requested_photo_bucket_id text default null,
  requested_photo_object_path text default null,
  requested_photo_content_type text default null,
  requested_photo_byte_size integer default null,
  requested_photo_sha256_hex text default null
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
    token_nonce,
    photo_bucket_id,
    photo_object_path,
    photo_content_type,
    photo_byte_size,
    photo_sha256_hex,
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
    nullif(btrim(coalesce(requested_token_nonce, '')), ''),
    nullif(btrim(coalesce(requested_photo_bucket_id, '')), ''),
    nullif(btrim(coalesce(requested_photo_object_path, '')), ''),
    nullif(btrim(coalesce(requested_photo_content_type, '')), ''),
    requested_photo_byte_size,
    nullif(btrim(coalesce(requested_photo_sha256_hex, '')), ''),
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
      'validUntil', v_valid_until,
      'hasPhoto', requested_photo_object_path is not null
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
  uuid, text, text, text, text, text, uuid, text, text, text, text, timestamptz, boolean, text, text, text, text, text, text, text, uuid,
  text, text, text, text, integer, text
) from public, anon, authenticated;
grant execute on function api.issue_standing_visitor_pass(
  uuid, text, text, text, text, text, uuid, text, text, text, text, timestamptz, boolean, text, text, text, text, text, text, text, uuid,
  text, text, text, text, integer, text
) to service_role;
