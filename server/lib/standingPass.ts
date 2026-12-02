import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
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
const MAX_STANDING_PHOTO_BYTES = 5 * 1024 * 1024;
const ALLOWED_STANDING_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function deriveStandingQrToken(secret: string, tokenNonce: string): string {
  return createHmac('sha256', secret)
    .update(`standing:${tokenNonce}`)
    .digest('base64url');
}

function parseByteaHex(value: unknown): string | null {
  if (typeof value === 'string') {
    if (value.startsWith('\\x') || value.startsWith('\\X')) {
      return value.slice(2).toLowerCase();
    }
    if (/^[0-9a-fA-F]{64}$/.test(value)) {
      return value.toLowerCase();
    }
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('hex').toLowerCase();
  }
  return null;
}

function detectImageMime(bytes: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function extensionForMime(contentType: string): 'jpg' | 'png' | 'webp' {
  switch (contentType) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    default:
      return 'jpg';
  }
}

async function resolveAndUploadStandingPhoto(
  admin: SupabaseClient,
  payload: {
    photoDataUrl?: string | null;
    sourcePhotoEvidenceId?: string | null;
  },
): Promise<
  | {
      ok: true;
      bucketId: 'visitor-photos';
      objectPath: string;
      contentType: 'image/jpeg' | 'image/png' | 'image/webp';
      byteSize: number;
      sha256Hex: string;
    }
  | { ok: false; status: 400 | 404 | 422; body: Record<string, unknown> }
> {
  let bytes: Buffer;
  let declaredType: string | null = null;

  if (payload.photoDataUrl) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(
      payload.photoDataUrl.trim(),
    );
    if (!match) {
      return {
        ok: false,
        status: 422,
        body: {
          error: 'invalid_photo_format',
          message: 'Please provide a valid JPEG, PNG, or WebP face photo.',
        },
      };
    }
    declaredType = match[1]!.toLowerCase();
    bytes = Buffer.from(match[2]!, 'base64');
  } else if (payload.sourcePhotoEvidenceId) {
    const { data: ev, error: evError } = await admin
      .from('visitor_evidence')
      .select('bucket_id, object_path, content_type, purged_at, kind')
      .eq('id', payload.sourcePhotoEvidenceId)
      .maybeSingle();

    if (evError) throw evError;
    if (!ev || ev.purged_at || ev.kind !== 'photo') {
      return {
        ok: false,
        status: 404,
        body: {
          error: 'source_photo_unavailable',
          message: 'Existing visitor photo is no longer available. Please capture or upload a new portrait photo.',
        },
      };
    }

    const downloadRes = await admin.storage.from(ev.bucket_id).download(ev.object_path);
    if (downloadRes.error || !downloadRes.data) {
      return {
        ok: false,
        status: 404,
        body: {
          error: 'source_photo_missing',
          message: 'Could not copy the existing visitor portrait. Please capture or upload a new photo.',
        },
      };
    }
    bytes = Buffer.from(await downloadRes.data.arrayBuffer());
    declaredType = ev.content_type;
  } else {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'missing_visitor_photo',
        message: 'A face portrait photo is required to issue a standing pass.',
      },
    };
  }

  if (bytes.byteLength < 1 || bytes.byteLength > MAX_STANDING_PHOTO_BYTES) {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'photo_size_invalid',
        message: 'Visitor photo must be between 1 byte and 5 MB.',
      },
    };
  }

  const detectedMime = detectImageMime(bytes);
  if (!detectedMime || !ALLOWED_STANDING_PHOTO_TYPES.has(detectedMime)) {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'invalid_photo_signature',
        message: 'Uploaded image must be a valid JPEG, PNG, or WebP picture.',
      },
    };
  }
  if (declaredType && declaredType !== detectedMime) {
    // Trust actual image signature when consistent with supported types
    declaredType = detectedMime;
  }

  const objectPath = `standing/${randomUUID()}/portrait.${extensionForMime(detectedMime)}`;
  const sha256Hex = createHash('sha256').update(bytes).digest('hex');

  const uploadRes = await admin.storage
    .from('visitor-photos')
    .upload(objectPath, bytes, {
      contentType: detectedMime,
      upsert: false,
    });

  if (uploadRes.error) {
    throw uploadRes.error;
  }

  return {
    ok: true,
    bucketId: 'visitor-photos',
    objectPath,
    contentType: detectedMime,
    byteSize: bytes.byteLength,
    sha256Hex,
  };
}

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
  photo_object_path: string | null;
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
  photo_object_path,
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
    hasPhoto: Boolean(row.photo_object_path),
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
    photoDataUrl?: string | null;
    sourcePhotoEvidenceId?: string | null;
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

  const photoUpload = await resolveAndUploadStandingPhoto(admin, {
    photoDataUrl: payload.photoDataUrl,
    sourcePhotoEvidenceId: payload.sourcePhotoEvidenceId,
  });
  if (!photoUpload.ok) {
    return photoUpload;
  }

  const requestId = randomUUID();
  const tokenNonce = randomUUID();
  const qrToken = deriveStandingQrToken(secret, tokenNonce);
  const tokenDigest = createHash('sha256').update(qrToken).digest('hex');

  const rollbackPhoto = async () => {
    await admin.storage.from(photoUpload.bucketId).remove([photoUpload.objectPath]).catch(() => undefined);
  };

  try {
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
        requested_token_nonce: tokenNonce,
        requested_photo_bucket_id: photoUpload.bucketId,
        requested_photo_object_path: photoUpload.objectPath,
        requested_photo_content_type: photoUpload.contentType,
        requested_photo_byte_size: photoUpload.byteSize,
        requested_photo_sha256_hex: photoUpload.sha256Hex,
      });

    if (rpcError) {
      await rollbackPhoto();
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
      await rollbackPhoto();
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
  } catch (err) {
    await rollbackPhoto();
    throw err;
  }
}

export async function getStandingPassDetail(
  admin: SupabaseClient,
  standingPassId: string,
): Promise<
  | { ok: true; status: 200; body: { standingPass: StandingVisitorPass; qrToken: string | null } }
  | { ok: false; status: 404 | 503; body: Record<string, unknown> }
> {
  const { data: row, error } = await admin
    .from('standing_visitor_passes')
    .select(`${STANDING_PASS_SELECT_COLUMNS}, token_nonce, token_digest`)
    .eq('id', standingPassId)
    .maybeSingle();

  if (error) throw error;
  if (!row) {
    return { ok: false, status: 404, body: { error: 'standing_pass_not_found' } };
  }

  const rawRow = row as unknown as RawStandingPassRow & {
    token_nonce?: string | null;
    token_digest?: unknown;
  };

  let qrToken: string | null = null;
  const secret = process.env.PASS_TOKEN_SECRET?.trim();
  if (secret && secret.length >= 32 && rawRow.token_nonce) {
    const candidate = deriveStandingQrToken(secret, rawRow.token_nonce);
    const candidateDigestHex = createHash('sha256').update(candidate).digest('hex');
    const storedDigestHex = parseByteaHex(rawRow.token_digest);
    if (storedDigestHex && candidateDigestHex.length === storedDigestHex.length) {
      const matches = timingSafeEqual(
        Buffer.from(candidateDigestHex, 'hex'),
        Buffer.from(storedDigestHex, 'hex'),
      );
      if (matches) {
        qrToken = candidate;
      }
    }
  }

  return {
    ok: true,
    status: 200,
    body: {
      standingPass: mapStandingPass(rawRow),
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
