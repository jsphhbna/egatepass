import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { encodeCursor } from '../cursor.js';
import { normalizePhMobile } from '../../src/lib/phPhone.js';
import { normalizeVehiclePlate } from '../../src/lib/vehiclePlate.js';
import type {
  StandingPassCategory,
  StandingPassStatus,
  StandingVisitorPass,
} from '../../src/types/standingPass.js';

const EXPORT_MAX_ROWS = 5000;

export interface RawStandingPassRow {
  id: string;
  public_reference: string;
  returning_profile_id: string | null;
  full_name: string;
  contact_number: string;
  email: string | null;
  home_address: string | null;
  gender: string | null;
  category: string;
  label: string | null;
  purpose: string;
  status: string;
  valid_from: string;
  valid_until: string | null;
  allow_after_hours: boolean;
  allowed_gate: string | null;
  vehicle_type: string | null;
  plate_number: string | null;
  plate_key: string | null;
  vehicle_color: string | null;
  vehicle_make_model: string | null;
  active_pass_id: string | null;
  total_visits: number;
  last_scanned_at: string | null;
  issued_by: string | null;
  revoked_by: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export const STANDING_PASS_SELECT_COLUMNS = `
  id,
  public_reference,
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
  active_pass_id,
  total_visits,
  last_scanned_at,
  issued_by,
  revoked_by,
  revoked_at,
  revoke_reason,
  notes,
  created_at,
  updated_at
`;

export function mapStandingPass(row: RawStandingPassRow): StandingVisitorPass {
  return {
    id: row.id,
    publicReference: row.public_reference,
    returningProfileId: row.returning_profile_id ?? null,
    fullName: row.full_name,
    contactNumber: row.contact_number,
    email: row.email ?? null,
    homeAddress: row.home_address ?? null,
    gender: (row.gender as 'Male' | 'Female' | null) ?? null,
    category: row.category as StandingPassCategory,
    label: row.label ?? null,
    purpose: row.purpose,
    status: row.status as StandingPassStatus,
    validFrom: row.valid_from,
    validUntil: row.valid_until ?? null,
    allowAfterHours: Boolean(row.allow_after_hours),
    allowedGate: row.allowed_gate ?? null,
    vehicleType: row.vehicle_type ?? null,
    plateNumber: row.plate_number ?? null,
    plateKey: row.plate_key ?? null,
    vehicleColor: row.vehicle_color ?? null,
    vehicleMakeModel: row.vehicle_make_model ?? null,
    activePassId: row.active_pass_id ?? null,
    isCurrentlyInside: Boolean(row.active_pass_id),
    totalVisits: Number(row.total_visits ?? 0),
    lastScannedAt: row.last_scanned_at ?? null,
    issuedBy: row.issued_by ?? null,
    revokedBy: row.revoked_by ?? null,
    revokedAt: row.revoked_at ?? null,
    revokeReason: row.revoke_reason ?? null,
    notes: row.notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listStandingVisitorPasses(
  admin: SupabaseClient,
  params: {
    statusParam?: string;
    searchParam?: string;
    decodedCursor?: { timestamp: string; id?: string | null } | null;
    pageSize: number;
    exportAll: boolean;
  },
) {
  let standingQuery = admin
    .from('standing_visitor_passes')
    .select(STANDING_PASS_SELECT_COLUMNS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false });

  if (params.statusParam && params.statusParam !== 'all') {
    const statuses = params.statusParam.split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length === 1) {
      standingQuery = standingQuery.eq('status', statuses[0]);
    } else if (statuses.length > 1) {
      standingQuery = standingQuery.in('status', statuses);
    }
  }

  if (params.searchParam) {
    const cleanedSearch = params.searchParam.replace(/[,()]/g, ' ').trim();
    if (cleanedSearch) {
      const digits = cleanedSearch.replace(/\D/g, '');
      const orConditions = [
        `full_name.ilike.%${cleanedSearch}%`,
        `label.ilike.%${cleanedSearch}%`,
        `purpose.ilike.%${cleanedSearch}%`,
        `category.ilike.%${cleanedSearch}%`,
        `allowed_gate.ilike.%${cleanedSearch}%`,
        `plate_number.ilike.%${cleanedSearch}%`,
        `plate_key.ilike.%${cleanedSearch.toUpperCase()}%`,
      ];
      if (digits.length >= 4) {
        orConditions.push(`contact_number.ilike.%${digits}%`);
        if (digits.startsWith('09') && digits.length >= 5) {
          orConditions.push(`contact_number.ilike.%+63${digits.slice(1)}%`);
        } else if (digits.startsWith('639') && digits.length >= 6) {
          orConditions.push(`contact_number.ilike.%0${digits.slice(2)}%`);
        }
      }
      standingQuery = standingQuery.or(orConditions.join(','));
    }
  }

  if (params.decodedCursor) {
    if (params.decodedCursor.id) {
      standingQuery = standingQuery.or(
        `created_at.lt.${params.decodedCursor.timestamp},and(created_at.eq.${params.decodedCursor.timestamp},id.lt.${params.decodedCursor.id})`,
      );
    } else {
      standingQuery = standingQuery.lt('created_at', params.decodedCursor.timestamp);
    }
  }

  standingQuery = standingQuery.limit(params.exportAll ? EXPORT_MAX_ROWS : params.pageSize + 1);
  const { data: rawStandingRows, count: standingCount, error: standingErr } = await standingQuery;
  if (standingErr) throw standingErr;

  const standingRows = (rawStandingRows ?? []) as unknown as RawStandingPassRow[];
  const standingHasMore = !params.exportAll && standingRows.length > params.pageSize;
  const returnStandingRows = params.exportAll
    ? standingRows.slice(0, EXPORT_MAX_ROWS)
    : standingHasMore
    ? standingRows.slice(0, params.pageSize)
    : standingRows;
  const standingPasses = returnStandingRows.map(mapStandingPass);
  const lastStandingRow = returnStandingRows[returnStandingRows.length - 1];
  const standingNextCursor =
    standingHasMore && lastStandingRow
      ? encodeCursor(lastStandingRow.created_at, lastStandingRow.id)
      : null;
  const standingTotalCount = typeof standingCount === 'number' ? standingCount : standingPasses.length;

  return {
    mode: 'standing' as const,
    standingPasses,
    nextCursor: standingNextCursor,
    hasMore: standingHasMore,
    totalCount: standingTotalCount,
    total: standingTotalCount,
    truncated: params.exportAll && standingTotalCount > EXPORT_MAX_ROWS,
    passes: [],
    offlineRecords: [],
  };
}

export async function issueStandingVisitorPass(
  admin: SupabaseClient,
  actorId: string,
  payload: {
    returningProfileId?: string | null;
    fullName: string;
    contactNumber: string;
    email?: string | null;
    homeAddress?: string | null;
    gender?: 'Male' | 'Female' | null;
    category: StandingPassCategory;
    label?: string | null;
    purpose: string;
    validityDays?: number | null;
    validUntil?: string | null;
    allowAfterHours: boolean;
    allowedGate?: string | null;
    vehicle?: {
      vehicleType: 'car' | 'motorcycle' | 'van' | 'suv' | 'truck' | 'bicycle' | 'other';
      plateNumber: string;
      color?: string;
      makeModel?: string;
    } | null;
    notes?: string | null;
  },
): Promise<
  | { ok: true; status: 201; body: { standingPass: StandingVisitorPass; qrToken: string } }
  | { ok: false; status: 400 | 403 | 404 | 409 | 422 | 500 | 503; body: Record<string, unknown> }
> {
  const secret = process.env.PASS_TOKEN_SECRET?.trim();
  if (!secret || secret.length < 32) {
    console.error('PASS_TOKEN_SECRET missing or insecure');
    return { ok: false, status: 503, body: { error: 'pass_token_secret_unavailable' } };
  }

  const requestId = randomUUID();
  const qrToken = createHmac('sha256', secret)
    .update(`${actorId}:${requestId}`)
    .digest('base64url');
  const tokenDigest = createHash('sha256').update(qrToken).digest('hex');

  const canonicalContact = normalizePhMobile(payload.contactNumber) ?? payload.contactNumber.trim();

  let normalizedPlateDisplay: string | null = null;
  let normalizedPlateKey: string | null = null;
  if (payload.vehicle) {
    const plateResult = normalizeVehiclePlate(payload.vehicle.plateNumber);
    if (!plateResult.valid || !plateResult.plateKey) {
      return {
        ok: false,
        status: 422,
        body: {
          error: 'invalid_vehicle_plate',
          message: plateResult.error || 'Please enter a valid vehicle plate number.',
        },
      };
    }
    normalizedPlateDisplay = plateResult.displayPlate;
    normalizedPlateKey = plateResult.plateKey;
  }

  let resolvedValidUntil: string | null = payload.validUntil ?? null;
  if (!resolvedValidUntil && typeof payload.validityDays === 'number') {
    resolvedValidUntil = new Date(Date.now() + payload.validityDays * 86_400_000).toISOString();
  }

  const { data: rpcData, error: rpcError } = await admin
    .schema('api')
    .rpc('issue_standing_visitor_pass', {
      requested_actor_id: actorId,
      requested_token_digest: tokenDigest,
      requested_full_name: payload.fullName,
      requested_contact_number: canonicalContact,
      requested_category: payload.category,
      requested_purpose: payload.purpose,
      requested_returning_profile_id: payload.returningProfileId ?? null,
      requested_email: payload.email ?? null,
      requested_home_address: payload.homeAddress ?? null,
      requested_gender: payload.gender ?? null,
      requested_label: payload.label ?? null,
      requested_valid_until: resolvedValidUntil,
      requested_allow_after_hours: payload.allowAfterHours,
      requested_allowed_gate: payload.allowedGate ?? null,
      requested_vehicle_type: payload.vehicle?.vehicleType ?? null,
      requested_plate_number: normalizedPlateDisplay,
      requested_plate_key: normalizedPlateKey,
      requested_vehicle_color: payload.vehicle?.color ?? null,
      requested_vehicle_make_model: payload.vehicle?.makeModel ?? null,
      requested_notes: payload.notes ?? null,
      requested_request_id: requestId,
    });

  if (rpcError) {
    const code = (rpcError as { code?: string }).code;
    const msg = String(rpcError.message || '');
    if (code === '42501') {
      return { ok: false, status: 403, body: { error: msg || 'forbidden', message: msg } };
    }
    if (code === 'P0002') {
      return { ok: false, status: 404, body: { error: msg || 'not_found', message: msg } };
    }
    if (code === '23514') {
      return { ok: false, status: 409, body: { error: msg || 'conflict', message: msg } };
    }
    if (code === '22023') {
      return { ok: false, status: 400, body: { error: msg || 'invalid_request', message: msg } };
    }
    throw rpcError;
  }

  const issuedRow = (Array.isArray(rpcData) ? rpcData[0] : rpcData) as { standing_pass_id?: string } | null;
  const standingPassId = issuedRow?.standing_pass_id;
  if (!standingPassId) {
    return {
      ok: false,
      status: 500,
      body: { error: 'standing_pass_issue_failed', message: 'Missing standing_pass_id from RPC.' },
    };
  }

  const { data: createdRow, error: fetchErr } = await admin
    .from('standing_visitor_passes')
    .select(STANDING_PASS_SELECT_COLUMNS)
    .eq('id', standingPassId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!createdRow) {
    return { ok: false, status: 500, body: { error: 'standing_pass_not_found_after_issue' } };
  }

  return {
    ok: true,
    status: 201,
    body: {
      standingPass: mapStandingPass(createdRow as unknown as RawStandingPassRow),
      qrToken,
    },
  };
}

export async function updateStandingVisitorPassStatus(
  admin: SupabaseClient,
  actorId: string,
  payload: {
    standingPassId: string;
    status: StandingPassStatus;
    reason?: string | null;
  },
): Promise<
  | { ok: true; status: 200; body: Record<string, unknown> }
  | { ok: false; status: 400 | 403 | 404 | 409; body: Record<string, unknown> }
> {
  const { data, error } = await admin
    .schema('api')
    .rpc('update_standing_visitor_pass_status', {
      requested_actor_id: actorId,
      requested_standing_pass_id: payload.standingPassId,
      requested_status: payload.status,
      requested_reason: payload.reason ?? null,
      requested_request_id: randomUUID(),
    });

  if (error) {
    const code = (error as { code?: string }).code;
    const msg = String(error.message || '');
    if (code === '42501') {
      return { ok: false, status: 403, body: { error: msg || 'forbidden', message: msg } };
    }
    if (code === 'P0002') {
      return { ok: false, status: 404, body: { error: msg || 'standing_pass_not_found', message: msg } };
    }
    if (code === '23514') {
      return {
        ok: false,
        status: 409,
        body: { error: msg || 'revoked_standing_pass_cannot_be_reactivated', message: msg },
      };
    }
    if (code === '22023') {
      return { ok: false, status: 400, body: { error: msg || 'invalid_request', message: msg } };
    }
    throw error;
  }

  return {
    ok: true,
    status: 200,
    body: (data ?? { id: payload.standingPassId, status: payload.status }) as Record<string, unknown>,
  };
}
