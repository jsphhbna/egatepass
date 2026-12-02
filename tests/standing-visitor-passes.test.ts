import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { ROUTE_CONTRACT_MATRIX } from '../server/route-map.js';
import {
  DEFAULT_STANDING_PASS_POLICY,
  STANDING_PASS_CATEGORIES,
  STANDING_PASS_VALIDITY_PRESETS,
  formatStandingPassStatusLabel,
  getStandingPassCategoryMeta,
  getStandingPassDetailSchema,
  issueStandingPassSchema,
  standingPassPolicySchema,
  updateStandingPassStatusSchema,
} from '../src/lib/standingPass';

const MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');

async function setupSupabaseEmulation(db: PGlite) {
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists storage;
    create schema if not exists private;
    create schema if not exists api;
    create schema if not exists extensions;

    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then
        create role service_role nologin;
      end if;
    end
    $$;

    create or replace function extensions.digest(data bytea, alg text)
    returns bytea
    language sql
    immutable
    as $$
      select case lower(alg)
        when 'sha256' then sha256(data)
        else sha256(data)
      end;
    $$;

    create table if not exists auth.users (
      id uuid primary key,
      email text,
      email_confirmed_at timestamptz,
      encrypted_password text,
      is_anonymous boolean default false,
      raw_app_meta_data jsonb default '{}'::jsonb,
      raw_user_meta_data jsonb default '{}'::jsonb,
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    );

    create or replace function auth.uid() returns uuid as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), '')::uuid,
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid,
        nullif(current_setting('my.auth.uid', true), '')::uuid,
        '00000000-0000-0000-0000-000000000001'::uuid
      );
    $$ language sql stable;

    create or replace function auth.role() returns text as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
        'service_role'::text
      );
    $$ language sql stable;

    create or replace function auth.jwt() returns jsonb as $$
      select case
        when nullif(current_setting('request.jwt.claims', true), '') is null then '{}'::jsonb
        else current_setting('request.jwt.claims', true)::jsonb
      end
    $$ language sql stable;

    grant usage on schema auth to anon, authenticated, service_role;
    grant usage on schema extensions to anon, authenticated, service_role;
    grant execute on function auth.uid() to anon, authenticated, service_role;
    grant execute on function auth.role() to anon, authenticated, service_role;
    grant execute on function auth.jwt() to anon, authenticated, service_role;

    create table if not exists storage.buckets (
      id text primary key,
      name text,
      owner uuid,
      owner_id text,
      created_at timestamptz,
      updated_at timestamptz,
      public boolean default false,
      avif_autodetection boolean default false,
      file_size_limit bigint,
      allowed_mime_types text[]
    );

    create table if not exists storage.objects (
      id uuid primary key default gen_random_uuid(),
      bucket_id text,
      name text,
      owner uuid,
      owner_id text,
      created_at timestamptz,
      updated_at timestamptz,
      last_accessed_at timestamptz,
      metadata jsonb
    );

    do $$
    begin
      if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        create publication supabase_realtime;
      end if;
    end
    $$;
  `);
}

async function applyAllMigrations(db: PGlite): Promise<string[]> {
  await setupSupabaseEmulation(db);
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    let sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    sql = sql.replace(/create extension if not exists pgcrypto[^;]*;/gi, '-- pgcrypto no-op');
    await db.exec(sql);
  }
  return files;
}

function sha256Hex(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

describe('Standing / Frequent Visitor Passes — Static & Contract Checks', () => {
  it('validates Zod policy, issuance, and status update schemas strictly', () => {
    expect(standingPassPolicySchema.safeParse(DEFAULT_STANDING_PASS_POLICY).success).toBe(true);
    expect(
      standingPassPolicySchema.safeParse({
        standingPassesEnabled: true,
        standingPassDefaultValidityDays: 180,
        standingPassEnforceCampusHours: true,
        standingPassMaxActivePerProfile: 3,
      }).success
    ).toBe(true);
    // Reject out-of-range and unknown fields (.strict())
    expect(
      standingPassPolicySchema.safeParse({
        ...DEFAULT_STANDING_PASS_POLICY,
        standingPassMaxActivePerProfile: 6,
      }).success
    ).toBe(false);
    expect(
      standingPassPolicySchema.safeParse({
        ...DEFAULT_STANDING_PASS_POLICY,
        action: 'save_standing_pass_settings',
      }).success
    ).toBe(false);

    // Issue schema (requires face photo data URL or existing sourcePhotoEvidenceId)
    const validIssue = issueStandingPassSchema.safeParse({
      fullName: 'Maria Santos',
      contactNumber: '+639171234567',
      category: 'parent_guardian',
      label: 'Grade 10 Parent',
      purpose: 'Daily student pick-up',
      validityDays: null,
      allowAfterHours: false,
      allowedGate: 'Main Gate',
      photoDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/',
      vehicle: {
        vehicleType: 'car',
        plateNumber: 'ABC 1234',
        color: 'Silver',
        makeModel: 'Toyota Vios',
      },
    });
    expect(validIssue.success).toBe(true);

    // Reject missing photo when neither photoDataUrl nor sourcePhotoEvidenceId is provided
    expect(
      issueStandingPassSchema.safeParse({
        fullName: 'Maria Santos',
        contactNumber: '+639171234567',
        category: 'frequent_visitor',
        purpose: 'Frequent Campus Visit',
      }).success
    ).toBe(false);

    // Detail lookup schema
    expect(getStandingPassDetailSchema.safeParse({ standingPassId: randomUUID() }).success).toBe(true);
    expect(getStandingPassDetailSchema.safeParse({ standingPassId: 'invalid' }).success).toBe(false);

    // Invalid email / short name / extra keys rejected
    expect(
      issueStandingPassSchema.safeParse({
        fullName: 'A',
        contactNumber: '09171234567',
      }).success
    ).toBe(false);
    expect(
      issueStandingPassSchema.safeParse({
        fullName: 'Juan Dela Cruz',
        contactNumber: '09171234567',
        action: 'issue_standing_pass',
      }).success
    ).toBe(false);

    // Update status schema
    expect(
      updateStandingPassStatusSchema.safeParse({
        standingPassId: randomUUID(),
        status: 'suspended',
        reason: 'Temporary hold',
      }).success
    ).toBe(true);
    expect(
      updateStandingPassStatusSchema.safeParse({
        standingPassId: 'not-a-uuid',
        status: 'revoked',
      }).success
    ).toBe(false);

    // UI presets & category helpers
    expect(STANDING_PASS_VALIDITY_PRESETS.some((p) => p.days === null)).toBe(true);
    expect(STANDING_PASS_CATEGORIES.length).toBe(7);
    expect(getStandingPassCategoryMeta('parent_guardian').badgeText).toBe('Parent');
    expect(getStandingPassCategoryMeta('unknown_cat').value).toBe('other');
    expect(formatStandingPassStatusLabel('active')).toBe('Active');
    expect(formatStandingPassStatusLabel('suspended')).toBe('Suspended');
    expect(formatStandingPassStatusLabel('revoked')).toBe('Revoked');
  });

  it('enforces RLS, service_role-only grants, and no raw QR token storage in Phase 1 migration', () => {
    const migration = readFileSync(
      'supabase/migrations/20261202000100_standing_visitor_passes.sql',
      'utf8'
    );

    expect(migration).toContain('alter table public.standing_visitor_passes enable row level security;');
    expect(migration).toContain('revoke all on table public.standing_visitor_passes from public, anon, authenticated;');
    expect(migration).toContain('grant select, insert, update, delete on table public.standing_visitor_passes to service_role;');

    const rpcs = [
      'api.save_standing_pass_settings',
      'api.issue_standing_visitor_pass',
      'api.update_standing_visitor_pass_status',
      'api.scan_pass',
    ];
    for (const fn of rpcs) {
      const escaped = fn.replace('.', '\\.');
      expect(migration).toMatch(new RegExp(`revoke all on function ${escaped}[\\s\\S]*?from public, anon, authenticated;`, 'i'));
      expect(migration).toMatch(new RegExp(`grant execute on function ${escaped}[\\s\\S]*?to service_role;`, 'i'));
    }

    expect(migration).toContain("auth.role() <> 'service_role'");
    expect(migration).toContain("set search_path = ''");
    expect(migration).toContain('token_digest bytea not null unique check (octet_length(token_digest) = 32)');
    expect(migration).not.toMatch(/qr_token|raw_token/i);
  });

  it('preserves the canonical 42-route matrix in server/route-map.ts', () => {
    expect(ROUTE_CONTRACT_MATRIX.length).toBe(42);
    const paths = new Set(ROUTE_CONTRACT_MATRIX.map((r) => r.path));
    expect(paths.has('/api/admin/settings')).toBe(true);
    expect(paths.has('/api/admin/records')).toBe(true);
    expect(paths.has('/api/admin/retention-maintenance')).toBe(true);
    expect(paths.has('/api/guard-station-feed')).toBe(true);
    expect(paths.has('/api/scan-pass')).toBe(true);
  });

  it('aligns Phase 2 backend routes, retention exemptions, and admin UI contracts', () => {
    const settingsRoute = readFileSync('server/routes/admin/settings.ts', 'utf8');
    const recordsRoute = readFileSync('server/routes/admin/records.ts', 'utf8');
    const standingLib = readFileSync('server/lib/standingPass.ts', 'utf8');
    const retentionRoute = readFileSync('server/routes/admin/retention-maintenance.ts', 'utf8');
    const guardFeedRoute = readFileSync('server/routes/gate/guard-station-feed.ts', 'utf8');
    const adminSettingsUi = readFileSync('src/pages/AdminSettings.tsx', 'utf8');
    const adminPageUi = readFileSync('src/pages/AdminPage.tsx', 'utf8');
    const adminRecordsUi = readFileSync('src/pages/AdminRecords.tsx', 'utf8');
    const standingPanelUi = readFileSync('src/components/admin/StandingPassPanel.tsx', 'utf8');

    // Settings route: GET fields + superadmin-only save_standing_pass_settings RPC
    expect(settingsRoute).toContain('standing_passes_enabled');
    expect(settingsRoute).toContain('standing_pass_default_validity_days');
    expect(settingsRoute).toContain('standing_pass_enforce_campus_hours');
    expect(settingsRoute).toContain('standing_pass_max_active_per_profile');
    expect(settingsRoute).toContain("requireStaffActor(admin, token, ['superadmin'])");
    expect(settingsRoute).toContain("action === 'save_standing_pass_settings'");
    expect(settingsRoute).toContain("rpc('save_standing_pass_settings'");

    // Records route delegates standing pass logic to server/lib/standingPass.ts and enforces superadmin-only access
    expect(recordsRoute).toContain("['standard', 'offline', 'all', 'accountability', 'standing']");
    expect(recordsRoute).toContain("actor.role !== 'superadmin'");
    expect(recordsRoute).toContain("action === 'get_standing_pass_detail'");
    expect(recordsRoute).toContain("action === 'issue_standing_pass'");
    expect(recordsRoute).toContain("action === 'update_standing_pass_status'");
    expect(recordsRoute).toContain('getStandingPassDetail');
    expect(recordsRoute).toContain('listStandingVisitorPasses');
    expect(recordsRoute).toContain('issueStandingVisitorPass');
    expect(recordsRoute).toContain('updateStandingVisitorPassStatus');

    // Standing pass server lib: HMAC + SHA-256 digest only, no token_digest or token_nonce in list select
    expect(standingLib).toContain("rpc('issue_standing_visitor_pass'");
    expect(standingLib).toContain("rpc('update_standing_visitor_pass_status'");
    expect(standingLib).toContain("createHmac('sha256', secret)");
    expect(standingLib).toContain("createHash('sha256').update(qrToken).digest('hex')");
    const selectCols = standingLib.match(/STANDING_PASS_SELECT_COLUMNS = `([\s\S]*?)`;/)?.[1] ?? '';
    expect(selectCols).toContain('public_reference');
    expect(selectCols).toContain('photo_object_path');
    expect(selectCols).not.toContain('token_digest');
    expect(selectCols).not.toContain('token_nonce');

    const evidenceRoute = readFileSync('server/routes/gate/evidence.ts', 'utf8');
    expect(evidenceRoute).toContain(".from('standing_visitor_passes')");
    expect(guardFeedRoute).toContain(".from('standing_visitor_passes')");
    expect(standingPanelUi).toContain('openViewPassModal');
    expect(standingPanelUi).toContain('Stepper');

    // Retention maintenance exemptions
    expect(retentionRoute).toContain(".from('standing_visitor_passes')");
    expect(retentionRoute).toContain(".in('active_pass_id', visitorPassIds)");
    expect(retentionRoute).toContain(".eq('returning_profile_id', p.id)");

    // Guard station feed linkage (uses scan_entry visit_events details without widening visitors query)
    expect(guardFeedRoute).toContain(".from('visit_events')");
    expect(guardFeedRoute).toContain('standingPassId');
    expect(guardFeedRoute).toContain('standingPass: sp');

    // UI integration checks
    expect(adminSettingsUi).toContain("action: 'save_standing_pass_settings'");
    expect(adminPageUi).toContain("{ to: '/admin/visitors?tab=standing', label: 'Standing Passes', superAdminOnly: true }");
    expect(adminRecordsUi).toContain("id: 'standing'");
    expect(adminRecordsUi).toContain('isSuperAdmin(role)');
    expect(adminRecordsUi).toContain('StandingPassPanel');
    expect(standingPanelUi).toContain("action: 'issue_standing_pass'");
    expect(standingPanelUi).toContain("action: 'update_standing_pass_status'");
    expect(standingPanelUi).toContain("params.set('mode', 'standing')");
    expect(standingPanelUi).toContain('/api/admin/records?');
  });
});

describe('Standing / Frequent Visitor Passes — PGlite Database & RPC Integration', () => {
  async function seedActors(db: PGlite) {
    const superadminId = '10000000-0000-4000-8000-000000000001';
    const adminId = '10000000-0000-4000-8000-000000000002';
    const entryGate1Id = '20000000-0000-4000-8000-000000000001';
    const exitGate1Id = '20000000-0000-4000-8000-000000000002';
    const entryGate2Id = '20000000-0000-4000-8000-000000000003';
    const exitGate2Id = '20000000-0000-4000-8000-000000000004';
    const returningProfileId = '30000000-0000-4000-8000-000000000001';

    await db.exec(`
      insert into auth.users (id, email, is_anonymous, email_confirmed_at) values
        ('${superadminId}', 'superadmin@earist.edu.ph', false, now()),
        ('${adminId}', 'admin@earist.edu.ph', false, now()),
        ('${entryGate1Id}', 'entry-g1@devices.egatepass.invalid', false, now()),
        ('${exitGate1Id}', 'exit-g1@devices.egatepass.invalid', false, now()),
        ('${entryGate2Id}', 'entry-g2@devices.egatepass.invalid', false, now()),
        ('${exitGate2Id}', 'exit-g2@devices.egatepass.invalid', false, now());

      insert into public.staff_profiles (user_id, display_name, role, active, must_change_password, privacy_accepted_at) values
        ('${superadminId}', 'Super Admin', 'superadmin', true, false, now()),
        ('${adminId}', 'Regular Admin', 'admin', true, false, now());

      insert into public.devices (user_id, alias, name, type, gate, status) values
        ('${entryGate1Id}', 'entry-gate-1', 'Entry Gate 1', 'entry', 'Gate 1', 'active'),
        ('${exitGate1Id}', 'exit-gate-1', 'Exit Gate 1', 'exit', 'Gate 1', 'active'),
        ('${entryGate2Id}', 'entry-gate-2', 'Entry Gate 2', 'entry', 'Gate 2', 'active'),
        ('${exitGate2Id}', 'exit-gate-2', 'Exit Gate 2', 'exit', 'Gate 2', 'active');

      insert into public.returning_visitor_profiles (
        id, first_name, last_name, contact_number_e164, home_address
      ) values (
        '${returningProfileId}', 'Elena', 'Reyes', '+639171112233', 'Manila'
      );
    `);

    return {
      superadminId,
      adminId,
      entryGate1Id,
      exitGate1Id,
      entryGate2Id,
      exitGate2Id,
      returningProfileId,
    };
  }

  it('enforces RLS/service_role boundaries and tests api.save_standing_pass_settings', async () => {
    const db = new PGlite();
    await applyAllMigrations(db);
    const { superadminId, adminId } = await seedActors(db);

    // 1. Non-service roles cannot read public.standing_visitor_passes or execute standing pass RPCs
    await db.exec('set role anon;');
    await expect(db.query('select * from public.standing_visitor_passes;')).rejects.toThrow(/permission denied/);
    await expect(
      db.query(`select api.save_standing_pass_settings('${superadminId}'::uuid, true);`)
    ).rejects.toThrow(/permission denied/);
    await db.exec('reset role;');

    await db.exec('set role authenticated;');
    await expect(db.query('select * from public.standing_visitor_passes;')).rejects.toThrow(/permission denied/);
    await expect(
      db.query(`select api.issue_standing_visitor_pass('${adminId}'::uuid, '${'a'.repeat(64)}', 'Test User', '09171234567');`)
    ).rejects.toThrow(/permission denied/);
    await db.exec('reset role;');

    // 2. Non-superadmin staff cannot save standing pass policy
    await expect(
      db.query(`
        select api.save_standing_pass_settings(
          '${adminId}'::uuid,
          true,
          30,
          false,
          true,
          2::smallint,
          gen_random_uuid()
        );
      `)
    ).rejects.toThrow(/super administrator required/);

    // 3. Superadmin updates settings + sets default validity days
    const saveRes = await db.query<{ save_standing_pass_settings: any }>(`
      select api.save_standing_pass_settings(
        '${superadminId}'::uuid,
        true,
        180,
        false,
        true,
        2::smallint,
        gen_random_uuid()
      );
    `);
    expect(saveRes.rows[0].save_standing_pass_settings).toEqual({
      standingPassesEnabled: true,
      standingPassDefaultValidityDays: 180,
      standingPassEnforceCampusHours: true,
      standingPassMaxActivePerProfile: 2,
    });

    // 4. Superadmin clears default validity back to null (never expires)
    const clearRes = await db.query<{ save_standing_pass_settings: any }>(`
      select api.save_standing_pass_settings(
        '${superadminId}'::uuid,
        true,
        null,
        true,
        false,
        1::smallint,
        gen_random_uuid()
      );
    `);
    expect(clearRes.rows[0].save_standing_pass_settings).toEqual({
      standingPassesEnabled: true,
      standingPassDefaultValidityDays: null,
      standingPassEnforceCampusHours: false,
      standingPassMaxActivePerProfile: 1,
    });

    const auditCheck = await db.query<{ count: string }>(`
      select count(*)::text as count from public.audit_events
      where action = 'settings.standing_pass_policy_updated';
    `);
    expect(Number(auditCheck.rows[0].count)).toBe(2);
  }, 60000);

  it('issues non-expiring standing passes and enforces max_active_per_profile limit', async () => {
    const db = new PGlite();
    await applyAllMigrations(db);
    const { adminId, superadminId, returningProfileId } = await seedActors(db);

    // Ensure policy defaults: enabled=true, default_validity_days=null, max_active_per_profile=1
    const token1 = createHmac('sha256', 'test-secret-at-least-32-chars-long').update('sp-1').digest('base64url');
    const digest1 = sha256Hex(token1);

    // Non-superadmin regular admin must be rejected
    await expect(
      db.query(
        `select * from api.issue_standing_visitor_pass(
          requested_actor_id => $1::uuid,
          requested_token_digest => $2::text,
          requested_full_name => $3::text,
          requested_contact_number => $4::text
        );`,
        [adminId, digest1, 'Elena Reyes', '+639171112233']
      )
    ).rejects.toThrow(/super administrator required/);

    const issue1 = await db.query<{
      standing_pass_id: string;
      public_reference: string;
      status: string;
      valid_from: string;
      valid_until: string | null;
    }>(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => $3::text,
        requested_contact_number => $4::text,
        requested_category => $5::text,
        requested_purpose => $6::text,
        requested_returning_profile_id => $7::uuid,
        requested_label => $8::text,
        requested_valid_until => null
      );`,
      [superadminId, digest1, 'Elena Reyes', '+639171112233', 'parent_guardian', 'Daily Pick-up', returningProfileId, 'Grade 7 Parent']
    );

    expect(issue1.rows.length).toBe(1);
    expect(issue1.rows[0].status).toBe('active');
    expect(issue1.rows[0].valid_until).toBeNull();

    // Verify DB stores 32-byte digest and does not store raw token
    const storedRow = await db.query<{ digest_len: number; digest_hex: string }>(`
      select octet_length(token_digest) as digest_len, encode(token_digest, 'hex') as digest_hex
      from public.standing_visitor_passes
      where id = $1::uuid;
    `, [issue1.rows[0].standing_pass_id]);
    expect(storedRow.rows[0].digest_len).toBe(32);
    expect(storedRow.rows[0].digest_hex).toBe(digest1);

    // Second issuance for same returning profile hits max_active_per_profile = 1
    const token2 = createHmac('sha256', 'test-secret-at-least-32-chars-long').update('sp-2').digest('base64url');
    const digest2 = sha256Hex(token2);
    await expect(
      db.query(
        `select * from api.issue_standing_visitor_pass(
          requested_actor_id => $1::uuid,
          requested_token_digest => $2::text,
          requested_full_name => $3::text,
          requested_contact_number => $4::text,
          requested_returning_profile_id => $5::uuid
        );`,
        [superadminId, digest2, 'Elena Reyes', '+639171112233', returningProfileId]
      )
    ).rejects.toThrow(/max_active_standing_passes_reached/);

    // Raise max_active_per_profile to 2 -> second issuance now succeeds
    await db.query(`
      select api.save_standing_pass_settings(
        '${superadminId}'::uuid,
        true,
        null,
        true,
        false,
        2::smallint,
        gen_random_uuid()
      );
    `);

    const issue2 = await db.query<{ standing_pass_id: string }>(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => $3::text,
        requested_contact_number => $4::text,
        requested_returning_profile_id => $5::uuid
      );`,
      [superadminId, digest2, 'Elena Reyes', '+639171112233', returningProfileId]
    );
    expect(issue2.rows[0].standing_pass_id).toBeDefined();
  }, 60000);

  it('supports multi-use entry -> inside -> exit -> exited -> second entry -> inside flow in api.scan_pass', async () => {
    const db = new PGlite();
    await applyAllMigrations(db);
    const { superadminId, entryGate1Id, exitGate1Id } = await seedActors(db);

    const qrToken = createHmac('sha256', 'test-secret-at-least-32-chars-long').update('multi-use-1').digest('base64url');
    const digest = sha256Hex(qrToken);

    const issued = await db.query<{ standing_pass_id: string }>(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => $3::text,
        requested_contact_number => $4::text,
        requested_category => $5::text,
        requested_label => $6::text,
        requested_purpose => $7::text,
        requested_vehicle_type => $8::text,
        requested_plate_number => $9::text,
        requested_plate_key => $10::text,
        requested_vehicle_color => $11::text
      );`,
      [superadminId, digest, 'Carlos Mendoza', '+639181234567', 'supplier_delivery', 'Water Delivery', 'Campus Water Supply', 'van', 'XYZ 7890', 'XYZ7890', 'White']
    );
    const standingPassId = issued.rows[0].standing_pass_id;

    // 1. First entry -> inside (mints daily visitor + pass + vehicle declaration)
    const entry1 = await db.query<{ ok: boolean; result_status: string; code: string; message: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digest]
    );
    expect(entry1.rows[0].ok).toBe(true);
    expect(entry1.rows[0].result_status).toBe('inside');
    expect(entry1.rows[0].code).toBe('standing_entry');

    const spAfterEntry1 = await db.query<{ active_pass_id: string | null; total_visits: number }>(
      `select active_pass_id, total_visits from public.standing_visitor_passes where id = $1::uuid;`,
      [standingPassId]
    );
    expect(spAfterEntry1.rows[0].active_pass_id).not.toBeNull();
    expect(spAfterEntry1.rows[0].total_visits).toBe(1);
    const firstMintedPassId = spAfterEntry1.rows[0].active_pass_id!;

    const mintedPass1 = await db.query<{ status: string; standing_pass_id: string; pass_digest: string }>(
      `select p.status::text as status, v.standing_pass_id, encode(p.token_digest, 'hex') as pass_digest
       from public.passes p
       join public.visitors v on v.id = p.visitor_id
       where p.id = $1::uuid;`,
      [firstMintedPassId]
    );
    expect(mintedPass1.rows[0].status).toBe('inside');
    expect(mintedPass1.rows[0].standing_pass_id).toBe(standingPassId);
    expect(mintedPass1.rows[0].pass_digest).not.toBe(digest);

    // Duplicate entry while already inside -> denied with already_inside
    const dupEntry = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digest]
    );
    expect(dupEntry.rows[0].ok).toBe(false);
    expect(dupEntry.rows[0].result_status).toBe('inside');
    expect(dupEntry.rows[0].code).toBe('already_inside');

    // 2. Exit -> exited (clears active_pass_id and closes vehicle declaration)
    const exit1 = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'exit'::public.device_type, gen_random_uuid());`,
      [exitGate1Id, digest]
    );
    expect(exit1.rows[0].ok).toBe(true);
    expect(exit1.rows[0].result_status).toBe('exited');
    expect(exit1.rows[0].code).toBe('standing_exit');

    const spAfterExit1 = await db.query<{ active_pass_id: string | null; total_visits: number }>(
      `select active_pass_id, total_visits from public.standing_visitor_passes where id = $1::uuid;`,
      [standingPassId]
    );
    expect(spAfterExit1.rows[0].active_pass_id).toBeNull();
    expect(spAfterExit1.rows[0].total_visits).toBe(1);

    const oldPassCheck = await db.query<{ status: string }>(
      `select status::text as status from public.passes where id = $1::uuid;`,
      [firstMintedPassId]
    );
    expect(oldPassCheck.rows[0].status).toBe('exited');

    // 3. Second entry with the same standing QR -> inside again, mints a second daily pass!
    const entry2 = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digest]
    );
    expect(entry2.rows[0].ok).toBe(true);
    expect(entry2.rows[0].result_status).toBe('inside');
    expect(entry2.rows[0].code).toBe('standing_entry');

    const spAfterEntry2 = await db.query<{ active_pass_id: string | null; total_visits: number }>(
      `select active_pass_id, total_visits from public.standing_visitor_passes where id = $1::uuid;`,
      [standingPassId]
    );
    expect(spAfterEntry2.rows[0].active_pass_id).not.toBeNull();
    expect(spAfterEntry2.rows[0].active_pass_id).not.toBe(firstMintedPassId);
    expect(spAfterEntry2.rows[0].total_visits).toBe(2);

    const visitCountRes = await db.query<{ count: string }>(
      `select count(*)::text as count from public.visitors where standing_pass_id = $1::uuid;`,
      [standingPassId]
    );
    expect(Number(visitCountRes.rows[0].count)).toBe(2);
  }, 60000);

  it('denies suspended, revoked, wrong_gate, and outside_campus_hours scans in api.scan_pass', async () => {
    const db = new PGlite();
    await applyAllMigrations(db);
    const { adminId, superadminId, entryGate1Id, entryGate2Id } = await seedActors(db);

    const digestGateRestricted = sha256Hex('standing-gate-restricted-token');
    const digestHours = sha256Hex('standing-hours-token');
    const digestAfterHours = sha256Hex('standing-after-hours-token');

    const restrictedIssued = await db.query<{ standing_pass_id: string }>(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => 'Gate One Contractor',
        requested_contact_number => '+639170001111',
        requested_category => 'contractor',
        requested_allowed_gate => 'Gate 1'
      );`,
      [superadminId, digestGateRestricted]
    );
    const restrictedId = restrictedIssued.rows[0].standing_pass_id;

    // 1. wrong_gate denial
    const wrongGateScan = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate2Id, digestGateRestricted]
    );
    expect(wrongGateScan.rows[0].ok).toBe(false);
    expect(wrongGateScan.rows[0].result_status).toBe('restricted_gate');
    expect(wrongGateScan.rows[0].code).toBe('wrong_gate');

    // Non-superadmin regular admin cannot suspend or revoke standing passes
    await expect(
      db.query(
        `select api.update_standing_visitor_pass_status($1::uuid, $2::uuid, 'suspended', 'Unauthorized attempt', gen_random_uuid());`,
        [adminId, restrictedId]
      )
    ).rejects.toThrow(/super administrator required/);

    // 2. suspended denial & reactivation
    await db.query(
      `select api.update_standing_visitor_pass_status($1::uuid, $2::uuid, 'suspended', 'Pending review', gen_random_uuid());`,
      [superadminId, restrictedId]
    );
    const suspendedScan = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digestGateRestricted]
    );
    expect(suspendedScan.rows[0].ok).toBe(false);
    expect(suspendedScan.rows[0].result_status).toBe('suspended');
    expect(suspendedScan.rows[0].code).toBe('standing_pass_suspended');

    // 3. revoked denial & permanent non-reactivation
    await db.query(
      `select api.update_standing_visitor_pass_status($1::uuid, $2::uuid, 'revoked', 'Contract ended', gen_random_uuid());`,
      [superadminId, restrictedId]
    );
    const revokedScan = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digestGateRestricted]
    );
    expect(revokedScan.rows[0].ok).toBe(false);
    expect(revokedScan.rows[0].result_status).toBe('revoked');
    expect(revokedScan.rows[0].code).toBe('standing_pass_revoked');

    await expect(
      db.query(
        `select api.update_standing_visitor_pass_status($1::uuid, $2::uuid, 'active', 'Try reactivate', gen_random_uuid());`,
        [superadminId, restrictedId]
      )
    ).rejects.toThrow(/revoked_standing_pass_cannot_be_reactivated/);

    // 4. outside_campus_hours denial (deterministic window guaranteed not to contain current Manila time)
    await db.query(`
      select api.save_standing_pass_settings(
        '${superadminId}'::uuid,
        true,
        null,
        true,
        true,
        1::smallint,
        gen_random_uuid()
      );
    `);

    await db.exec(`
      update public.app_settings
      set
        working_hours_start = case
          when extract(hour from (now() at time zone timezone)) >= 12 then time '00:01'
          else time '23:58'
        end,
        working_hours_end = case
          when extract(hour from (now() at time zone timezone)) >= 12 then time '00:02'
          else time '23:59'
        end
      where singleton = true;
    `);

    await db.query(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => 'Daytime Parent',
        requested_contact_number => '+639170002222',
        requested_allow_after_hours => false
      );`,
      [superadminId, digestHours]
    );

    await db.query(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => 'After Hours VIP',
        requested_contact_number => '+639170003333',
        requested_allow_after_hours => true
      );`,
      [superadminId, digestAfterHours]
    );

    const outsideHoursScan = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digestHours]
    );
    expect(outsideHoursScan.rows[0].ok).toBe(false);
    expect(outsideHoursScan.rows[0].result_status).toBe('outside_hours');
    expect(outsideHoursScan.rows[0].code).toBe('outside_campus_hours');

    const afterHoursOverrideScan = await db.query<{ ok: boolean; result_status: string; code: string }>(
      `select * from api.scan_pass($1::uuid, $2::text, 'entry'::public.device_type, gen_random_uuid());`,
      [entryGate1Id, digestAfterHours]
    );
    expect(afterHoursOverrideScan.rows[0].ok).toBe(true);
    expect(afterHoursOverrideScan.rows[0].result_status).toBe('inside');
    expect(afterHoursOverrideScan.rows[0].code).toBe('standing_entry');
  }, 60000);

  it('persists deterministic token_nonce and required portrait photo metadata on standing passes', async () => {
    const migration3 = readFileSync(
      join(MIGRATIONS_DIR, '20261202000300_standing_pass_photo_and_qr_view.sql'),
      'utf8',
    );
    expect(migration3).not.toMatch(/qr_token|raw_token/i);

    const db = new PGlite();
    await applyAllMigrations(db);
    const { superadminId } = await seedActors(db);

    const nonce = randomUUID();
    const token = createHmac('sha256', 'test-secret-at-least-32-chars-long').update(`standing:${nonce}`).digest('base64url');
    const digest = sha256Hex(token);
    const fakePhotoSha = sha256Hex('portrait-bytes');

    const issued = await db.query<{ standing_pass_id: string }>(
      `select * from api.issue_standing_visitor_pass(
        requested_actor_id => $1::uuid,
        requested_token_digest => $2::text,
        requested_full_name => 'Lucia Ramos',
        requested_contact_number => '+639175551234',
        requested_token_nonce => $3::text,
        requested_photo_bucket_id => 'visitor-photos',
        requested_photo_object_path => $4::text,
        requested_photo_content_type => 'image/jpeg',
        requested_photo_byte_size => 4096,
        requested_photo_sha256_hex => $5::text
      );`,
      [superadminId, digest, nonce, `standing/${randomUUID()}/portrait.jpg`, fakePhotoSha],
    );

    const rowCheck = await db.query<{
      token_nonce: string | null;
      photo_bucket_id: string | null;
      photo_object_path: string | null;
      photo_content_type: string | null;
      photo_byte_size: number | null;
      photo_sha256_hex: string | null;
    }>(
      `select token_nonce, photo_bucket_id, photo_object_path, photo_content_type, photo_byte_size, photo_sha256_hex
       from public.standing_visitor_passes where id = $1::uuid;`,
      [issued.rows[0].standing_pass_id],
    );

    expect(rowCheck.rows[0].token_nonce).toBe(nonce);
    expect(rowCheck.rows[0].photo_bucket_id).toBe('visitor-photos');
    expect(rowCheck.rows[0].photo_object_path).toMatch(/^standing\/.+\/portrait\.jpg$/);
    expect(rowCheck.rows[0].photo_content_type).toBe('image/jpeg');
    expect(rowCheck.rows[0].photo_byte_size).toBe(4096);
    expect(rowCheck.rows[0].photo_sha256_hex).toBe(fakePhotoSha);
  }, 60000);
});
