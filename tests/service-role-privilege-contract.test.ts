import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SERVICE_ROLE_TABLE_CONTRACT,
  SERVER_DIRECT_TABLE_OPERATIONS,
  type PrivilegeType,
} from '../server/privilege-contract.js';

function collectFiles(dir: string, ext = ['.ts', '.js']): string[] {
  const result: string[] = [];
  const entries = readdirSync(dir);
  for (const entry of entries) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry !== 'node_modules' && entry !== 'dist' && entry !== '.git') {
        result.push(...collectFiles(full, ext));
      }
    } else if (ext.some((e) => entry.endsWith(e))) {
      result.push(full);
    }
  }
  return result;
}

describe('Service Role Least-Privilege Architecture Contract', () => {
  it('covers all canonical public application tables in the contract', () => {
    const expectedTables = [
      'app_settings',
      'audit_events',
      'campus_calendar_closures',
      'devices',
      'emergency_device_manifests',
      'emergency_gate_records',
      'emergency_sync_receipts',
      'incident_holds',
      'location_search_cache',
      'maintenance_state',
      'nominatim_rate_limiter',
      'office_calendar_schedules',
      'office_personnel',
      'office_provisioning_operations',
      'office_staff_assignments',
      'office_visit_acknowledgement_outbox',
      'office_visit_email_outbox',
      'office_visit_email_verifications',
      'office_visit_events',
      'office_visit_verification_proofs',
      'office_visits',
      'offices',
      'pass_email_verifications',
      'passes',
      'portal_identity_verification_attempts',
      'psgc_locations',
      'rate_limit_buckets',
      'resend_webhook_events',
      'reconciliation_tasks',
      'returning_face_templates',
      'returning_identity_attempts',
      'returning_visitor_profiles',
      'returning_visitor_vehicles',
      'sms_logs',
      'staff_profiles',
      'staff_sessions',
      'standing_visitor_passes',
      'upload_intents',
      'visit_events',
      'visit_vehicle_declarations',
      'visitor_accountability_resolutions',
      'visitor_evidence',
      'visitors',
    ].sort();

    const contractedTables = Object.keys(SERVICE_ROLE_TABLE_CONTRACT).sort();
    expect(contractedTables).toEqual(expectedTables);
  });

  it('scans all server/ and api/ code to ensure every direct table operation is registered', () => {
    const rootDir = process.cwd();
    const serverFiles = collectFiles(join(rootDir, 'server'));
    const apiFiles = collectFiles(join(rootDir, 'api'));
    const allFiles = [...serverFiles, ...apiFiles];

    const detectedCalls: Array<{ file: string; table: string }> = [];

    for (const filePath of allFiles) {
      const rel = relative(rootDir, filePath).replace(/\\/g, '/');
      const content = readFileSync(filePath, 'utf8');
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/\.from\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)/);
        if (match) {
          detectedCalls.push({ file: rel, table: match[1] });
        }
      }
    }

    // Every detected file and table must match an entry in SERVER_DIRECT_TABLE_OPERATIONS
    for (const detected of detectedCalls) {
      const registration = SERVER_DIRECT_TABLE_OPERATIONS.find(
        (op) => op.file === detected.file && op.table === detected.table
      );
      expect(
        registration,
        `Unregistered direct table access found: ${detected.file} queries table '${detected.table}' without registration in SERVER_DIRECT_TABLE_OPERATIONS`
      ).toBeDefined();

      // Check that the table has contract
      const contract = SERVICE_ROLE_TABLE_CONTRACT[detected.table];
      expect(contract, `Table '${detected.table}' queried in ${detected.file} lacks contract in SERVICE_ROLE_TABLE_CONTRACT`).toBeDefined();
    }
  });

  it('enforces RPC-only mutation boundaries on protected domain tables', () => {
    const rpcOnlyTables = [
      'passes',
      'devices',
      'staff_profiles',
      'incident_holds',
      'app_settings',
      'visitor_evidence',
      'visit_events',
    ];

    for (const table of rpcOnlyTables) {
      const contract = SERVICE_ROLE_TABLE_CONTRACT[table];
      expect(contract).toBeDefined();
      expect(contract.allowedPrivileges).not.toContain('INSERT');
      expect(contract.allowedPrivileges).not.toContain('UPDATE');
      expect(contract.allowedPrivileges).not.toContain('DELETE');
      expect(contract.forbiddenPrivileges).toContain('INSERT');
      expect(contract.forbiddenPrivileges).toContain('UPDATE');
      expect(contract.forbiddenPrivileges).toContain('DELETE');
    }
  });

  it('enforces audit log immutability by strictly forbidding UPDATE on audit_events', () => {
    const auditContract = SERVICE_ROLE_TABLE_CONTRACT['audit_events'];
    expect(auditContract).toBeDefined();
    expect(auditContract.allowedPrivileges).toContain('SELECT');
    expect(auditContract.allowedPrivileges).toContain('INSERT');
    expect(auditContract.allowedPrivileges).toContain('DELETE'); // Retention purge only
    expect(auditContract.allowedPrivileges).not.toContain('UPDATE');
    expect(auditContract.forbiddenPrivileges).toContain('UPDATE');
  });

  it('strictly isolates rate_limit_buckets from direct server table access', () => {
    const rateContract = SERVICE_ROLE_TABLE_CONTRACT['rate_limit_buckets'];
    expect(rateContract).toBeDefined();
    expect(rateContract.allowedPrivileges).toHaveLength(0);
    expect(rateContract.forbiddenPrivileges).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
  });

  it('strictly isolates returning_face_templates from direct server table access following biometric retirement', () => {
    const templateContract = SERVICE_ROLE_TABLE_CONTRACT['returning_face_templates'];
    expect(templateContract).toBeDefined();
    expect(templateContract.allowedPrivileges).toHaveLength(0);
    expect(templateContract.forbiddenPrivileges).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

    const directOperations = SERVER_DIRECT_TABLE_OPERATIONS.filter(
      (op) => op.table === 'returning_face_templates'
    );
    expect(directOperations).toHaveLength(0);
  });

  it('enforces least-privilege boundary on staff_sessions (strictly SELECT and emergency UPDATE only)', () => {
    const sessionContract = SERVICE_ROLE_TABLE_CONTRACT['staff_sessions'];
    expect(sessionContract).toBeDefined();
    expect(sessionContract.allowedPrivileges).toEqual(['SELECT', 'UPDATE']);
    expect(sessionContract.forbiddenPrivileges).toContain('INSERT');
    expect(sessionContract.forbiddenPrivileges).toContain('DELETE');
    expect(sessionContract.justification).toContain('strictly scoped to expired_at, expired_reason, and updated_at');
  });
});
