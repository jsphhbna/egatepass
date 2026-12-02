import { createHash, createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError, requireStaffActor } from '../../actors.js';
import { decodeCursorStrict, encodeCursor } from '../../cursor.js';
import { jsonResponse, readBearerToken } from '../../http.js';
import { resolveVisitorAccountability, getAccountabilitySummary } from '../../lib/accountability.js';
import { assignPassExpectedGate } from '../../lib/office.js';
import { getServerSupabaseClients } from '../../supabase.js';
import { normalizePhMobile } from '../../../src/lib/phPhone.js';
import { normalizeVehiclePlate } from '../../../src/lib/vehiclePlate.js';
import { issueStandingPassSchema, updateStandingPassStatusSchema } from '../../../src/lib/standingPass.js';
import type { StandingPassCategory, StandingPassStatus, StandingVisitorPass } from '../../../src/types/standingPass.js';

const EXPORT_MAX_ROWS = 5000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const patchExpectedGateSchema = z.object({
  passId: z.string().regex(UUID_RE),
  expectedGate: z.string().trim().min(1).max(80),
}).strict();

const resolveAccountabilitySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('record_verified_exit'),
    passId: z.string().regex(UUID_RE),
    exitTime: z.string().optional(),
    gate: z.string().trim().min(1).max(80).optional(),
    reason: z.string().trim().min(5).max(1000),
    requestId: z.string().regex(UUID_RE).optional(),
  }).strict(),
  z.object({
    action: z.literal('confirm_office_visit'),
    passId: z.string().regex(UUID_RE),
    arrivalTime: z.string().optional(),
    verifiedTime: z.string().optional(),
    reason: z.string().trim().min(5).max(1000),
    requestId: z.string().regex(UUID_RE).optional(),
  }).strict(),
  z.object({
    action: z.literal('mark_reviewed'),
    passId: z.string().regex(UUID_RE),
    reason: z.string().trim().min(5).max(1000).optional(),
    notes: z.string().trim().min(5).max(1000).optional(),
    requestId: z.string().regex(UUID_RE).optional(),
  }).strict().refine((data) => Boolean((data.reason && data.reason.trim().length >= 5) || (data.notes && data.notes.trim().length >= 5)), {
    message: 'Either reason or notes must be at least 5 characters',
  }),
  z.object({
    action: z.literal('record_exception'),
    passId: z.string().regex(UUID_RE),
    exceptionType: z.enum([
      'redirected',
      'office_closed',
      'cancelled_after_entry',
      'cctv_verified',
      'emergency_evacuation',
      'other',
    ]),
    reason: z.string().trim().min(5).max(1000),
    requestId: z.string().regex(UUID_RE).optional(),
  }).strict(),
]);

function extractErrorDiagnostics(error: unknown): { code?: string; message: string; details?: string; hint?: string } {
  if (error instanceof Error) {
    return { message: error.message };
  }
  if (error && typeof error === 'object') {
    const errObj = error as Record<string, unknown>;
    return {
      code: typeof errObj.code === 'string' ? errObj.code : undefined,
      message: typeof errObj.message === 'string' ? errObj.message : 'unknown_error',
      details: typeof errObj.details === 'string' ? errObj.details : undefined,
      hint: typeof errObj.hint === 'string' ? errObj.hint : undefined,
    };
  }
  return { message: String(error) || 'unknown_error' };
}

function isValidManilaDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00+08:00`);
  if (Number.isNaN(parsed.getTime())) return false;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(parsed) === value;
}

interface RawRecordPassRow {
  id: string;
  visitor_id: string;
  source: 'portal' | 'kiosk';
  status: 'issued' | 'pending' | 'inside' | 'rejected' | 'exited' | 'expired';
  valid_from: string;
  valid_until: string;
  issued_at: string;
  entry_scanned_at: string | null;
  decided_at: string | null;
  time_in: string | null;
  time_out: string | null;
  entry_device_id: string | null;
  exit_device_id: string | null;
  decided_by: string | null;
  rejection_reason: string | null;
  gate: string | null;
  expected_gate?: string | null;
  accountability_status?: string | null;
  accountability_notes?: string | null;
  accountability_resolved_at?: string | null;
  accountability_resolved_by?: string | null;
  exit_verification_type?: string | null;
  visitors: {
    full_name: string;
    purpose: string;
    gender?: string | null;
    visit_date?: string | null;
    contact_number?: string | null;
    email?: string | null;
    home_address?: string | null;
    home_street?: string | null;
    home_building?: string | null;
    psgc_barangay_name?: string | null;
    psgc_city_municipality_name?: string | null;
    psgc_province_name?: string | null;
    psgc_region_name?: string | null;
    arrival_mode?: string | null;
    returning_profile_id?: string | null;
    standing_pass_id?: string | null;
    visitor_evidence: Array<{ id: string; kind: 'photo' | 'id' }>;
  } | null;
  office_visits?: Array<{
    id: string;
    attendance_status: string;
    confirmed_at?: string | null;
    confirmed_by?: string | null;
    attendance_verification_type?: string | null;
    accountability_notes?: string | null;
    visit_type?: string;
    approval_status?: string;
    offices?: { id?: string; name: string } | null;
  }> | {
    id: string;
    attendance_status: string;
    confirmed_at?: string | null;
    confirmed_by?: string | null;
    attendance_verification_type?: string | null;
    accountability_notes?: string | null;
    visit_type?: string;
    approval_status?: string;
    offices?: { id?: string; name: string } | null;
  } | null;
  visitor_accountability_resolutions?: Array<{
    id: string;
    resolution_type: string;
    exception_type: string | null;
    reason: string;
    verified_event_time: string | null;
    gate: string | null;
    created_at: string;
    actor_id: string;
  }> | null;
}

interface RawOfflineRecordRow {
  id: string;
  device_user_id: string;
  gate: string | null;
  visitor_full_name: string;
  declared_address: string;
  address_status: string;
  purpose: string;
  destination_office_name_snapshot: string | null;
  office_resolution_status: string;
  id_physically_inspected: boolean;
  record_classification: string;
  local_recorded_at: string;
  server_received_at: string | null;
  local_sequence: number;
  snapshot_version: string;
  emergency_exception_applied: boolean;
  reconciliation_status: string;
  reconciliation_notes: string | null;
  reconciled_at: string | null;
}

function mapPass(row: RawRecordPassRow, closingHours = '17:00', nowMs = Date.now()) {
  const visitor = row.visitors;
  const evidenceList = visitor?.visitor_evidence ?? [];
  const photoId = evidenceList.find((e) => e.kind === 'photo')?.id ?? null;
  const idImageId = evidenceList.find((e) => e.kind === 'id')?.id ?? null;

  const officeVisit = Array.isArray(row.office_visits) ? row.office_visits[0] : row.office_visits;
  const destinationOffice = officeVisit?.offices?.name ?? null;
  const destinationOfficeId = officeVisit?.offices?.id ?? null;
  const attendanceStatus = officeVisit?.attendance_status ?? null;
  const visitType = officeVisit?.visit_type ?? null;
  const approvalStatus = officeVisit?.approval_status ?? null;

  // Accountability & Timeline Calculation
  const visitDate = visitor?.visit_date || (row.valid_from ? row.valid_from.slice(0, 10) : null);
  let closingDate: Date;
  if (row.valid_until) {
    closingDate = new Date(row.valid_until);
  } else if (visitDate) {
    closingDate = new Date(`${visitDate}T${closingHours}:00+08:00`);
  } else {
    closingDate = new Date();
  }
  const isPastClosing = nowMs >= closingDate.getTime();
  const hasEntered = Boolean(row.time_in || row.entry_scanned_at || row.status === 'inside' || row.status === 'exited');
  const hasExited = Boolean(row.time_out || row.status === 'exited');

  // Rule: A visitor with no entry scan must not be classified as someone who failed to exit.
  // Rule: After school closing time, an entry without an exit is flagged as No Recorded Exit.
  const missingExit = Boolean(hasEntered && !hasExited && isPastClosing);
  const overdueMinutes = missingExit ? Math.max(0, Math.round((nowMs - closingDate.getTime()) / 60000)) : 0;

  // Rule: Destination office selected, entered campus, but arrival not recorded by closing time or upon exit.
  const hasOffice = Boolean(destinationOffice && destinationOffice.trim() !== '' && destinationOffice.toLowerCase() !== 'general campus');
  const officeConfirmed = Boolean(attendanceStatus === 'confirmed' || attendanceStatus === 'completed' || officeVisit?.confirmed_at);
  const missingOffice = Boolean(hasEntered && hasOffice && !officeConfirmed && (isPastClosing || hasExited));

  const bothMissing = Boolean(missingExit && missingOffice);
  const isCompleted = Boolean(hasEntered && hasExited && (!hasOffice || officeConfirmed));

  const rawResolutions = Array.isArray(row.visitor_accountability_resolutions) ? row.visitor_accountability_resolutions : [];
  const resolutions = rawResolutions.map((r) => ({
    id: r.id,
    resolutionType: r.resolution_type,
    exceptionType: r.exception_type,
    reason: r.reason,
    verifiedEventTime: r.verified_event_time,
    gate: r.gate,
    createdAt: r.created_at,
    actorId: r.actor_id,
  }));

  return {
    id: row.id,
    visitorId: row.visitor_id,
    visitorName: visitor?.full_name ?? '',
    purpose: visitor?.purpose ?? '',
    gender: visitor?.gender ?? null,
    visitDate: visitor?.visit_date ?? null,
    contactNumber: visitor?.contact_number ?? null,
    email: visitor?.email ?? null,
    homeAddress: visitor?.home_address ?? null,
    homeStreet: visitor?.home_street ?? null,
    homeBuilding: visitor?.home_building ?? null,
    barangayName: visitor?.psgc_barangay_name ?? null,
    cityName: visitor?.psgc_city_municipality_name ?? null,
    provinceName: visitor?.psgc_province_name ?? null,
    regionName: visitor?.psgc_region_name ?? null,
    arrivalMode: visitor?.arrival_mode ?? null,
    returningProfileId: visitor?.returning_profile_id ?? null,
    standingPassId: visitor?.standing_pass_id ?? null,
    destinationOffice,
    destinationOfficeId,
    attendanceStatus,
    officeConfirmedAt: officeVisit?.confirmed_at ?? null,
    officeConfirmedBy: officeVisit?.confirmed_by ?? null,
    attendanceVerificationType: officeVisit?.attendance_verification_type ?? null,
    officeAccountabilityNotes: officeVisit?.accountability_notes ?? null,
    visitType,
    approvalStatus,
    photoPublicId: photoId,
    idImagePublicId: idImageId,
    source: row.source,
    status: row.status,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    issuedAt: row.issued_at,
    scannedAt: row.entry_scanned_at,
    timeIn: row.time_in,
    timeOut: row.time_out,
    entryDeviceId: row.entry_device_id,
    exitDeviceId: row.exit_device_id,
    decidedByUid: row.decided_by,
    rejectionReason: row.rejection_reason,
    gate: row.gate,
    expectedGate: row.expected_gate ?? null,
    accountabilityStatus: row.accountability_status || 'pending',
    accountabilityNotes: row.accountability_notes || null,
    accountabilityResolvedAt: row.accountability_resolved_at || null,
    accountabilityResolvedBy: row.accountability_resolved_by || null,
    exitVerificationType: row.exit_verification_type || (hasExited ? 'scanner' : null),
    officeVisitId: officeVisit?.id || null,
    hasEntered,
    hasExited,
    isPastClosing,
    missingExit,
    missingOffice,
    bothMissing,
    isCompleted,
    overdueMinutes,
    expectedClosingTime: closingDate.toISOString(),
    resolutions,
  };
}

function matchesDerivedRecordFilters(
  mapped: ReturnType<typeof mapPass>,
  filters: {
    categoryParam: string | null;
    officeParam: string | null;
    reviewStatusParam: string | null;
  },
): boolean {
  const { categoryParam, officeParam, reviewStatusParam } = filters;

  if (categoryParam) {
    if (categoryParam === 'campus_exit' && !mapped.missingExit) return false;
    if (categoryParam === 'office_visit' && !mapped.missingOffice) return false;
    if (categoryParam === 'completed' && !mapped.isCompleted) return false;
    if (categoryParam === 'requiring_review' && !((mapped.missingExit || mapped.missingOffice) && mapped.accountabilityStatus === 'pending')) {
      return false;
    }
    if (categoryParam === 'missing_timeout' && !(mapped.timeIn != null && mapped.timeOut == null)) return false;
    if (categoryParam === 'currently_inside' && !(mapped.status === 'inside' || (mapped.timeIn != null && mapped.timeOut == null))) {
      return false;
    }
    if (categoryParam === 'exited_unconfirmed') {
      const hasOffice = Boolean(
        mapped.destinationOffice
          && mapped.destinationOffice.trim() !== ''
          && mapped.destinationOffice.toLowerCase() !== 'general campus',
      );
      const isConfirmed =
        mapped.attendanceStatus === 'confirmed'
        || mapped.attendanceStatus === 'completed'
        || Boolean(mapped.officeConfirmedAt);
      if (!(mapped.hasEntered && mapped.hasExited && hasOffice && !isConfirmed)) return false;
    }
    if (categoryParam === 'specific_unconfirmed') {
      const isConfirmed =
        mapped.attendanceStatus === 'confirmed'
        || mapped.attendanceStatus === 'completed'
        || Boolean(mapped.officeConfirmedAt);
      if (!(mapped.visitType === 'specific_person' && mapped.hasEntered && !isConfirmed)) return false;
    }
    if (categoryParam === 'approved_no_arrival') {
      if (!((mapped.status === 'issued' || mapped.approvalStatus === 'approved') && !mapped.hasEntered)) {
        return false;
      }
    }
  }

  if (officeParam && officeParam !== 'all') {
    const matchesOffice =
      mapped.destinationOffice?.toLowerCase() === officeParam.toLowerCase()
      || mapped.destinationOfficeId === officeParam;
    if (!matchesOffice) return false;
  }

  if (reviewStatusParam && reviewStatusParam !== 'all') {
    if (mapped.accountabilityStatus !== reviewStatusParam) return false;
  }

  return true;
}

function mapOfflineRecord(row: RawOfflineRecordRow) {
  return {
    id: row.id,
    deviceUserId: row.device_user_id,
    gate: row.gate,
    visitorName: row.visitor_full_name,
    declaredAddress: row.declared_address,
    addressStatus: row.address_status,
    purpose: row.purpose,
    officeName: row.destination_office_name_snapshot,
    officeResolutionStatus: row.office_resolution_status,
    idPhysicallyInspected: row.id_physically_inspected,
    classification: row.record_classification || 'OFFLINE MODE RECORDED',
    localRecordedAt: row.local_recorded_at,
    serverReceivedAt: row.server_received_at,
    localSequence: row.local_sequence,
    snapshotVersion: row.snapshot_version,
    emergencyExceptionApplied: Boolean(row.emergency_exception_applied),
    reconciliationStatus: row.reconciliation_status,
    reconciliationNotes: row.reconciliation_notes,
    reconciledAt: row.reconciled_at,
  };
}

interface RawStandingPassRow {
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

const STANDING_PASS_SELECT_COLUMNS = `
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

function mapStandingPass(row: RawStandingPassRow): StandingVisitorPass {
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

async function handleGet(request: Request): Promise<Response> {
  const token = readBearerToken(request);
  if (!token) return jsonResponse(401, { error: 'authentication_required' });

  const url = new URL(request.url);
  const modeParam = (url.searchParams.get('mode') || 'standard').trim();
  if (!['standard', 'offline', 'all', 'accountability', 'standing'].includes(modeParam)) {
    return jsonResponse(400, { error: 'invalid_mode' });
  }
  const mode = modeParam as 'standard' | 'offline' | 'all' | 'accountability' | 'standing';

  const statusParam = url.searchParams.get('status')?.trim();
  const categoryParam = url.searchParams.get('category')?.trim();
  const officeParam = url.searchParams.get('office')?.trim();
  const reviewStatusParam = url.searchParams.get('reviewStatus')?.trim();
  const singleDateParam = url.searchParams.get('date')?.trim();
  const dateFromParam = url.searchParams.get('dateFrom')?.trim() || singleDateParam;
  const dateToParam = url.searchParams.get('dateTo')?.trim() || singleDateParam;

  if (dateFromParam && !isValidManilaDate(dateFromParam)) {
    return jsonResponse(400, { error: 'invalid_date_from' });
  }
  if (dateToParam && !isValidManilaDate(dateToParam)) {
    return jsonResponse(400, { error: 'invalid_date_to' });
  }
  if (dateFromParam && dateToParam && dateFromParam > dateToParam) {
    return jsonResponse(400, { error: 'invalid_date_range' });
  }

  const searchParam = url.searchParams.get('search')?.trim().toLowerCase();
  const cursor = url.searchParams.get('cursor')?.trim();
  const offlineCursor = url.searchParams.get('offlineCursor')?.trim();
  const exportAll = url.searchParams.get('export')?.trim() === 'all';

  const pageSizeParam = parseInt(url.searchParams.get('pageSize') || '50', 10);
  const pageSize = exportAll
    ? EXPORT_MAX_ROWS
    : Math.min(Math.max(Number.isFinite(pageSizeParam) ? pageSizeParam : 50, 1), 250);

  try {
    const decodedCursor = cursor ? decodeCursorStrict(cursor, { idType: 'uuid' }) : null;
    if (cursor && !decodedCursor) {
      return jsonResponse(400, { error: 'invalid_cursor' });
    }
    const decodedOfflineCursor = offlineCursor ? decodeCursorStrict(offlineCursor, { idType: 'uuid' }) : null;
    if (offlineCursor && !decodedOfflineCursor) {
      return jsonResponse(400, { error: 'invalid_cursor' });
    }
    const { admin } = getServerSupabaseClients();
    const actor = await requireStaffActor(admin, token, ['admin', 'superadmin']);

    if (mode === 'standing') {
      let standingQuery = admin
        .from('standing_visitor_passes')
        .select(STANDING_PASS_SELECT_COLUMNS, { count: 'exact' })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false });

      if (statusParam && statusParam !== 'all') {
        const statuses = statusParam.split(',').map((s) => s.trim()).filter(Boolean);
        if (statuses.length === 1) {
          standingQuery = standingQuery.eq('status', statuses[0]);
        } else if (statuses.length > 1) {
          standingQuery = standingQuery.in('status', statuses);
        }
      }

      if (searchParam) {
        const cleanedSearch = searchParam.replace(/[,()]/g, ' ').trim();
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

      if (decodedCursor) {
        if (decodedCursor.id) {
          standingQuery = standingQuery.or(
            `created_at.lt.${decodedCursor.timestamp},and(created_at.eq.${decodedCursor.timestamp},id.lt.${decodedCursor.id})`,
          );
        } else {
          standingQuery = standingQuery.lt('created_at', decodedCursor.timestamp);
        }
      }

      standingQuery = standingQuery.limit(exportAll ? EXPORT_MAX_ROWS : pageSize + 1);
      const { data: rawStandingRows, count: standingCount, error: standingErr } = await standingQuery;
      if (standingErr) throw standingErr;

      const standingRows = (rawStandingRows ?? []) as unknown as RawStandingPassRow[];
      const standingHasMore = !exportAll && standingRows.length > pageSize;
      const returnStandingRows = exportAll
        ? standingRows.slice(0, EXPORT_MAX_ROWS)
        : standingHasMore
        ? standingRows.slice(0, pageSize)
        : standingRows;
      const standingPasses = returnStandingRows.map(mapStandingPass);
      const lastStandingRow = returnStandingRows[returnStandingRows.length - 1];
      const standingNextCursor =
        standingHasMore && lastStandingRow
          ? encodeCursor(lastStandingRow.created_at, lastStandingRow.id)
          : null;
      const standingTotalCount = typeof standingCount === 'number' ? standingCount : standingPasses.length;

      return jsonResponse(200, {
        mode: 'standing',
        standingPasses,
        nextCursor: standingNextCursor,
        hasMore: standingHasMore,
        totalCount: standingTotalCount,
        total: standingTotalCount,
        truncated: exportAll && standingTotalCount > EXPORT_MAX_ROWS,
        passes: [],
        offlineRecords: [],
      });
    }

    // Fetch school operating hours and timezone configuration (with safe fallback for test mocks)
    let closingHours = '17:00';
    let openingHours = '08:00';
    let timeZone = 'Asia/Manila';

    try {
      const q: any = admin.from('app_settings').select('working_hours_start, working_hours_end, timezone').eq('singleton', true);
      const res = typeof q?.maybeSingle === 'function' ? await q.maybeSingle() : typeof q?.limit === 'function' ? await q.limit(1) : null;
      if (res?.data) {
        const row = Array.isArray(res.data) ? res.data[0] : res.data;
        if (row?.working_hours_end) closingHours = String(row.working_hours_end).slice(0, 5);
        if (row?.working_hours_start) openingHours = String(row.working_hours_start).slice(0, 5);
        if (row?.timezone) timeZone = String(row.timezone);
      }
    } catch {
      // Graceful fallback to default institutional operating hours 08:00 - 17:00
    }
    const nowMs = Date.now();

    let passes: ReturnType<typeof mapPass>[] = [];
    let nextCursor: string | null = null;
    let hasMore = false;
    let totalCount = 0;
    let truncated = false;

    if (mode === 'standard' || mode === 'all' || mode === 'accountability') {
      const executeStandardBatch = async (
        batchCursor: { timestamp: string; id: string | null } | null,
        batchLimit: number,
      ) => {
        let query = admin
          .from('passes')
          .select(
            `
          id,
          visitor_id,
          source,
          status,
          valid_from,
          valid_until,
          issued_at,
          entry_scanned_at,
          decided_at,
          time_in,
          time_out,
          entry_device_id,
          exit_device_id,
          decided_by,
          rejection_reason,
          gate,
          expected_gate,
          accountability_status,
          accountability_notes,
          accountability_resolved_at,
          accountability_resolved_by,
          exit_verification_type,
          visitors!inner (
            full_name,
            purpose,
            gender,
            visit_date,
            contact_number,
            email,
            home_address,
            home_street,
            home_building,
            psgc_barangay_name,
            psgc_city_municipality_name,
            psgc_province_name,
            psgc_region_name,
            arrival_mode,
            returning_profile_id,
            standing_pass_id,
            visitor_evidence (
              id,
              kind
            )
          ),
          office_visits (
            id,
            attendance_status,
            confirmed_at,
            confirmed_by,
            attendance_verification_type,
            accountability_notes,
            visit_type,
            approval_status,
            offices (
              id,
              name
            )
          ),
          visitor_accountability_resolutions (
            id,
            resolution_type,
            exception_type,
            reason,
            verified_event_time,
            gate,
            created_at,
            actor_id
          )
        `,
            { count: 'exact' },
          )
          .order('issued_at', { ascending: false })
          .order('id', { ascending: false });

        if (statusParam) {
          const statuses = statusParam.split(',').map((s) => s.trim()).filter(Boolean);
          if (statuses.length === 1) {
            query = query.eq('status', statuses[0]);
          } else if (statuses.length > 1) {
            query = query.in('status', statuses);
          }
        }

        if (dateFromParam) {
          query = query.gte('visitors.visit_date', dateFromParam);
        }
        if (dateToParam) {
          query = query.lte('visitors.visit_date', dateToParam);
        }

        if (searchParam) {
          const cleanedSearch = searchParam.replace(/[,()]/g, ' ').trim();
          if (cleanedSearch) {
            const digits = cleanedSearch.replace(/\D/g, '');
            const orConditions = [
              `full_name.ilike.%${cleanedSearch}%`,
              `purpose.ilike.%${cleanedSearch}%`,
            ];
            if (digits.length >= 4) {
              orConditions.push(`contact_number.ilike.%${digits}%`);
              if (digits.startsWith('09') && digits.length >= 5) {
                orConditions.push(`contact_number.ilike.%+63${digits.slice(1)}%`);
              } else if (digits.startsWith('639') && digits.length >= 6) {
                orConditions.push(`contact_number.ilike.%0${digits.slice(2)}%`);
              }
            }
            query = query.or(orConditions.join(','), { referencedTable: 'visitors' });
          }
        }

        if (reviewStatusParam && reviewStatusParam !== 'all') {
          query = query.eq('accountability_status', reviewStatusParam);
        }

        if (categoryParam) {
          if (categoryParam === 'campus_exit') {
            query = query.or('time_in.not.is.null,entry_scanned_at.not.is.null,status.in.(inside,exited)').is('time_out', null).neq('status', 'exited');
          } else if (categoryParam === 'completed') {
            query = query.or('status.eq.exited,time_out.not.is.null');
          } else if (categoryParam === 'missing_timeout') {
            query = query.not('time_in', 'is', null).is('time_out', null);
          } else if (categoryParam === 'currently_inside') {
            query = query.or('status.eq.inside,and(time_in.not.is.null,time_out.is.null)');
          } else if (categoryParam === 'approved_no_arrival') {
            query = query.in('status', ['issued', 'approved']).is('time_in', null).is('entry_scanned_at', null);
          } else if (categoryParam === 'requiring_review') {
            query = query.eq('accountability_status', 'pending');
          }
        }

        if (batchCursor) {
          if (batchCursor.id) {
            query = query.or(`issued_at.lt.${batchCursor.timestamp},and(issued_at.eq.${batchCursor.timestamp},id.lt.${batchCursor.id})`);
          } else {
            query = query.lt('issued_at', batchCursor.timestamp);
          }
        }

        query = query.limit(batchLimit);
        const { data: rawRows, count, error } = await query;
        if (error) throw error;
        return {
          rows: (rawRows ?? []) as unknown as RawRecordPassRow[],
          count: typeof count === 'number' ? count : null,
        };
      };

      const needsDerivedBatchScan = Boolean(
        categoryParam
          || (officeParam && officeParam !== 'all')
          || (reviewStatusParam && reviewStatusParam !== 'all'),
      );

      if (!needsDerivedBatchScan) {
        const initialCursor = decodedCursor
          ? { timestamp: decodedCursor.timestamp, id: decodedCursor.id ?? null }
          : null;
        const { rows, count } = await executeStandardBatch(
          initialCursor,
          exportAll ? EXPORT_MAX_ROWS : pageSize + 1,
        );
        const mappedRows = rows.map((r) => mapPass(r, closingHours, nowMs));

        if (exportAll) {
          passes = mappedRows.slice(0, EXPORT_MAX_ROWS);
          totalCount = count ?? passes.length;
          truncated = totalCount > EXPORT_MAX_ROWS;
        } else {
          hasMore = mappedRows.length > pageSize;
          const returnRows = hasMore ? mappedRows.slice(0, pageSize) : mappedRows;
          passes = returnRows;
          const lastRow = rows[returnRows.length - 1];
          nextCursor = hasMore && lastRow ? encodeCursor(lastRow.issued_at, lastRow.id) : null;
          totalCount = count ?? passes.length;
        }
      } else {
        const targetLimit = exportAll ? EXPORT_MAX_ROWS : pageSize;
        const collected: ReturnType<typeof mapPass>[] = [];
        let batchCursor: { timestamp: string; id: string | null } | null = decodedCursor
          ? { timestamp: decodedCursor.timestamp, id: decodedCursor.id ?? null }
          : null;
        let lastBatchCursorKey = '';
        let scannedTotal = 0;
        let exhausted = false;
        let firstCount: number | null = null;
        const batchSize = exportAll ? EXPORT_MAX_ROWS : Math.min(250, Math.max(pageSize * 3, 150));

        while (collected.length < targetLimit + 1 && scannedTotal < EXPORT_MAX_ROWS) {
          const remainingBudget = EXPORT_MAX_ROWS - scannedTotal;
          const currentBatchLimit = Math.min(batchSize, remainingBudget);
          if (currentBatchLimit <= 0) break;

          const { rows, count } = await executeStandardBatch(batchCursor, currentBatchLimit);
          if (firstCount === null && count !== null) firstCount = count;
          if (rows.length === 0) {
            exhausted = true;
            break;
          }

          scannedTotal += rows.length;
          for (const rawRow of rows) {
            const mapped = mapPass(rawRow, closingHours, nowMs);
            if (
              matchesDerivedRecordFilters(mapped, {
                categoryParam: categoryParam ?? null,
                officeParam: officeParam ?? null,
                reviewStatusParam: reviewStatusParam ?? null,
              })
            ) {
              collected.push(mapped);
              if (collected.length >= targetLimit + 1) break;
            }
          }

          if (rows.length < currentBatchLimit) {
            exhausted = true;
            break;
          }

          const lastFetched = rows[rows.length - 1];
          if (!lastFetched) {
            exhausted = true;
            break;
          }
          const nextBatchCursorKey = `${lastFetched.issued_at}:${lastFetched.id}`;
          if (nextBatchCursorKey === lastBatchCursorKey) {
            exhausted = true;
            break;
          }
          lastBatchCursorKey = nextBatchCursorKey;
          batchCursor = { timestamp: lastFetched.issued_at, id: lastFetched.id };
        }

        if (exportAll) {
          passes = collected.slice(0, EXPORT_MAX_ROWS);
          totalCount = passes.length;
          truncated = !exhausted && collected.length >= EXPORT_MAX_ROWS;
        } else {
          hasMore = collected.length > targetLimit;
          passes = hasMore ? collected.slice(0, targetLimit) : collected;
          const lastReturned = passes[passes.length - 1];
          nextCursor = hasMore && lastReturned ? encodeCursor(lastReturned.issuedAt, lastReturned.id) : null;
          totalCount = !decodedCursor && !hasMore ? passes.length : Math.max(passes.length, firstCount ?? passes.length);
        }
      }
    }

    // Compute Authoritative Accountability Summary across full date range
    let accountabilitySummary: any = null;
    try {
      const summaryRpcRes = await getAccountabilitySummary(admin, {
        actorId: actor.id,
        dateFrom: dateFromParam,
        dateTo: dateToParam,
        closingHours,
      });
      if (!summaryRpcRes.error && summaryRpcRes.data) {
        accountabilitySummary = summaryRpcRes.data;
      }
    } catch {
      // Fallback to in-memory computation if RPC is unavailable
    }

    if (!accountabilitySummary) {
      const uniqueVisitorIds = new Set<string>();
      const completedVisitorIds = new Set<string>();
      const missingExitVisitorIds = new Set<string>();
      const missingOfficeVisitorIds = new Set<string>();
      const requiringReviewVisitorIds = new Set<string>();
      const reviewedVisitorIds = new Set<string>();

      for (const p of passes) {
        const vid = p.visitorId || p.id;
        uniqueVisitorIds.add(vid);
        if (p.isCompleted) completedVisitorIds.add(vid);
        if (p.missingExit && p.accountabilityStatus === 'pending') missingExitVisitorIds.add(vid);
        if (p.missingOffice && p.accountabilityStatus === 'pending') missingOfficeVisitorIds.add(vid);
        if ((p.missingExit || p.missingOffice) && p.accountabilityStatus === 'pending') requiringReviewVisitorIds.add(vid);
        if (p.accountabilityStatus && p.accountabilityStatus !== 'pending') reviewedVisitorIds.add(vid);
      }

      accountabilitySummary = {
        totalVisitors: uniqueVisitorIds.size,
        completedVisits: completedVisitorIds.size,
        missingExitCount: missingExitVisitorIds.size,
        missingOfficeCount: missingOfficeVisitorIds.size,
        requiringReviewCount: requiringReviewVisitorIds.size,
        reviewedCount: reviewedVisitorIds.size,
        schoolClosingTime: closingHours,
        schoolOpeningTime: openingHours,
        timezone: timeZone,
      };
    }

    // Derived category/office/review filtering already ran before cursor pagination when active

    let offlineRecords: ReturnType<typeof mapOfflineRecord>[] = [];
    let offlineNextCursor: string | null = null;
    let offlineHasMore = false;
    let offlineTotalCount = 0;

    if (mode === 'offline' || mode === 'all') {
      let offlineQuery = admin
        .from('emergency_gate_records')
        .select(
          `
          id,
          device_user_id,
          gate,
          visitor_full_name,
          declared_address,
          address_status,
          purpose,
          destination_office_name_snapshot,
          office_resolution_status,
          id_physically_inspected,
          record_classification,
          local_recorded_at,
          server_received_at,
          local_sequence,
          snapshot_version,
          emergency_exception_applied,
          reconciliation_status,
          reconciliation_notes,
          reconciled_at
        `,
          { count: 'exact' },
        )
        .order('local_recorded_at', { ascending: false })
        .order('id', { ascending: false });

      if (statusParam && statusParam !== 'all') {
        offlineQuery = offlineQuery.eq('reconciliation_status', statusParam);
      }
      if (dateFromParam) {
        offlineQuery = offlineQuery.gte('local_recorded_at', `${dateFromParam}T00:00:00+08:00`);
      }
      if (dateToParam) {
        offlineQuery = offlineQuery.lte('local_recorded_at', `${dateToParam}T23:59:59.999+08:00`);
      }
      if (searchParam) {
        const cleanedSearch = searchParam.replace(/[,()]/g, ' ').trim();
        if (cleanedSearch) {
          offlineQuery = offlineQuery.or(
            `visitor_full_name.ilike.%${cleanedSearch}%,purpose.ilike.%${cleanedSearch}%,declared_address.ilike.%${cleanedSearch}%,destination_office_name_snapshot.ilike.%${cleanedSearch}%`,
          );
        }
      }
      if (offlineCursor) {
        const decodedOffline = decodeCursorStrict(offlineCursor, { idType: 'uuid' })!;
        if (decodedOffline.id) {
          offlineQuery = offlineQuery.or(
            `local_recorded_at.lt.${decodedOffline.timestamp},and(local_recorded_at.eq.${decodedOffline.timestamp},id.lt.${decodedOffline.id})`,
          );
        } else {
          offlineQuery = offlineQuery.lt('local_recorded_at', decodedOffline.timestamp);
        }
      }

      offlineQuery = offlineQuery.limit(pageSize + 1);

      const { data: rawOfflineRows, count: offlineCount, error: offlineError } = await offlineQuery;
      if (offlineError) throw offlineError;

      const offlineRows = (rawOfflineRows ?? []) as unknown as RawOfflineRecordRow[];
      offlineHasMore = offlineRows.length > pageSize;
      const returnOfflineRows = offlineHasMore ? offlineRows.slice(0, pageSize) : offlineRows;
      offlineRecords = returnOfflineRows.map(mapOfflineRecord);
      const lastOfflineRow = returnOfflineRows[returnOfflineRows.length - 1];
      offlineNextCursor =
        offlineHasMore && lastOfflineRow
          ? encodeCursor(lastOfflineRow.local_recorded_at, lastOfflineRow.id)
          : null;
      offlineTotalCount = typeof offlineCount === 'number' ? offlineCount : offlineRecords.length;
    }

    return jsonResponse(200, {
      mode,
      passes,
      nextCursor,
      hasMore,
      totalCount,
      total: totalCount,
      truncated,
      accountabilitySummary,
      offlineClassification: 'OFFLINE MODE RECORDED',
      offlineRecords,
      offlineNextCursor,
      offlineHasMore,
      offlineTotalCount,
      offlineTotal: offlineTotalCount,
    });
  } catch (error) {
    if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code });
    console.error('Visitor records load failed.', JSON.stringify(extractErrorDiagnostics(error)));
    return jsonResponse(503, { error: 'service_unavailable' });
  }
}

async function handlePatch(request: Request): Promise<Response> {
  const token = readBearerToken(request);
  if (!token) return jsonResponse(401, { error: 'authentication_required' });

  const body = await request.json().catch(() => null);
  const parsed = patchExpectedGateSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse(400, { error: 'invalid_expected_gate_request' });
  }

  try {
    const { admin } = getServerSupabaseClients();
    const actor = await requireStaffActor(admin, token, ['admin', 'superadmin']);
    const result = await assignPassExpectedGate(admin, actor.id, parsed.data.passId, parsed.data.expectedGate);
    return jsonResponse(200, result);
  } catch (error) {
    if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code });
    console.error('Expected gate assignment failed.', error instanceof Error ? error.message : 'unknown_error');
    return jsonResponse(503, { error: 'service_unavailable' });
  }
}

async function handlePost(request: Request): Promise<Response> {
  const token = readBearerToken(request);
  if (!token) return jsonResponse(401, { error: 'authentication_required' });

  const body = await request.json().catch(() => null);

  if (body && typeof body === 'object' && (body as Record<string, unknown>).action === 'issue_standing_pass') {
    const { action: _action, ...payloadInput } = body as Record<string, unknown>;
    const parsed = issueStandingPassSchema.safeParse(payloadInput);
    if (!parsed.success) {
      return jsonResponse(400, {
        error: 'invalid_standing_pass_request',
        message: 'Request payload failed schema validation.',
        details: parsed.error.issues,
      });
    }

    try {
      const { admin } = getServerSupabaseClients();
      const actor = await requireStaffActor(admin, token, ['admin', 'superadmin']);

      const secret = process.env.PASS_TOKEN_SECRET?.trim();
      if (!secret || secret.length < 32) {
        console.error('PASS_TOKEN_SECRET missing or insecure');
        return jsonResponse(503, { error: 'pass_token_secret_unavailable' });
      }

      const requestId = randomUUID();
      const qrToken = createHmac('sha256', secret)
        .update(`${actor.id}:${requestId}`)
        .digest('base64url');
      const tokenDigest = createHash('sha256').update(qrToken).digest('hex');

      const canonicalContact = normalizePhMobile(parsed.data.contactNumber) ?? parsed.data.contactNumber.trim();

      let normalizedPlateDisplay: string | null = null;
      let normalizedPlateKey: string | null = null;
      if (parsed.data.vehicle) {
        const plateResult = normalizeVehiclePlate(parsed.data.vehicle.plateNumber);
        if (!plateResult.valid || !plateResult.plateKey) {
          return jsonResponse(422, {
            error: 'invalid_vehicle_plate',
            message: plateResult.error || 'Please enter a valid vehicle plate number.',
          });
        }
        normalizedPlateDisplay = plateResult.displayPlate;
        normalizedPlateKey = plateResult.plateKey;
      }

      let resolvedValidUntil: string | null = parsed.data.validUntil ?? null;
      if (!resolvedValidUntil && typeof parsed.data.validityDays === 'number') {
        resolvedValidUntil = new Date(Date.now() + parsed.data.validityDays * 86_400_000).toISOString();
      }

      const { data: rpcData, error: rpcError } = await admin
        .schema('api')
        .rpc('issue_standing_visitor_pass', {
          requested_actor_id: actor.id,
          requested_token_digest: tokenDigest,
          requested_full_name: parsed.data.fullName,
          requested_contact_number: canonicalContact,
          requested_category: parsed.data.category,
          requested_purpose: parsed.data.purpose,
          requested_returning_profile_id: parsed.data.returningProfileId ?? null,
          requested_email: parsed.data.email ?? null,
          requested_home_address: parsed.data.homeAddress ?? null,
          requested_gender: parsed.data.gender ?? null,
          requested_label: parsed.data.label ?? null,
          requested_valid_until: resolvedValidUntil,
          requested_allow_after_hours: parsed.data.allowAfterHours,
          requested_allowed_gate: parsed.data.allowedGate ?? null,
          requested_vehicle_type: parsed.data.vehicle?.vehicleType ?? null,
          requested_plate_number: normalizedPlateDisplay,
          requested_plate_key: normalizedPlateKey,
          requested_vehicle_color: parsed.data.vehicle?.color ?? null,
          requested_vehicle_make_model: parsed.data.vehicle?.makeModel ?? null,
          requested_notes: parsed.data.notes ?? null,
          requested_request_id: requestId,
        });

      if (rpcError) {
        const code = (rpcError as { code?: string }).code;
        const msg = String(rpcError.message || '');
        if (code === '42501') {
          return jsonResponse(403, { error: msg || 'forbidden', message: msg });
        }
        if (code === 'P0002') {
          return jsonResponse(404, { error: msg || 'not_found', message: msg });
        }
        if (code === '23514') {
          return jsonResponse(409, { error: msg || 'conflict', message: msg });
        }
        if (code === '22023') {
          return jsonResponse(400, { error: msg || 'invalid_request', message: msg });
        }
        throw rpcError;
      }

      const issuedRow = (Array.isArray(rpcData) ? rpcData[0] : rpcData) as { standing_pass_id?: string } | null;
      const standingPassId = issuedRow?.standing_pass_id;
      if (!standingPassId) {
        return jsonResponse(500, { error: 'standing_pass_issue_failed', message: 'Missing standing_pass_id from RPC.' });
      }

      const { data: createdRow, error: fetchErr } = await admin
        .from('standing_visitor_passes')
        .select(STANDING_PASS_SELECT_COLUMNS)
        .eq('id', standingPassId)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!createdRow) {
        return jsonResponse(500, { error: 'standing_pass_not_found_after_issue' });
      }

      return jsonResponse(201, {
        standingPass: mapStandingPass(createdRow as unknown as RawStandingPassRow),
        qrToken,
      });
    } catch (error) {
      if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code });
      console.error('Standing pass issuance failed.', JSON.stringify(extractErrorDiagnostics(error)));
      return jsonResponse(500, { error: 'standing_pass_issue_failed' });
    }
  }

  if (body && typeof body === 'object' && (body as Record<string, unknown>).action === 'update_standing_pass_status') {
    const { action: _action, ...payloadInput } = body as Record<string, unknown>;
    const parsed = updateStandingPassStatusSchema.safeParse(payloadInput);
    if (!parsed.success) {
      return jsonResponse(400, {
        error: 'invalid_standing_pass_status_request',
        message: 'Request payload failed schema validation.',
        details: parsed.error.issues,
      });
    }

    try {
      const { admin } = getServerSupabaseClients();
      const actor = await requireStaffActor(admin, token, ['admin', 'superadmin']);

      const { data, error } = await admin
        .schema('api')
        .rpc('update_standing_visitor_pass_status', {
          requested_actor_id: actor.id,
          requested_standing_pass_id: parsed.data.standingPassId,
          requested_status: parsed.data.status,
          requested_reason: parsed.data.reason ?? null,
          requested_request_id: randomUUID(),
        });

      if (error) {
        const code = (error as { code?: string }).code;
        const msg = String(error.message || '');
        if (code === '42501') {
          return jsonResponse(403, { error: msg || 'forbidden', message: msg });
        }
        if (code === 'P0002') {
          return jsonResponse(404, { error: msg || 'standing_pass_not_found', message: msg });
        }
        if (code === '23514') {
          return jsonResponse(409, { error: msg || 'revoked_standing_pass_cannot_be_reactivated', message: msg });
        }
        if (code === '22023') {
          return jsonResponse(400, { error: msg || 'invalid_request', message: msg });
        }
        throw error;
      }

      return jsonResponse(200, (data ?? { id: parsed.data.standingPassId, status: parsed.data.status }) as Record<string, unknown>);
    } catch (error) {
      if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code });
      console.error('Standing pass status update failed.', JSON.stringify(extractErrorDiagnostics(error)));
      return jsonResponse(500, { error: 'standing_pass_status_update_failed' });
    }
  }

  const parsed = resolveAccountabilitySchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse(400, {
      error: 'invalid_resolution_request',
      message: 'Request payload failed schema validation.',
      details: parsed.error.issues,
    });
  }

  try {
    const { admin } = getServerSupabaseClients();
    // Super Admin authorization strictly enforced on resolution mutations
    const actor = await requireStaffActor(admin, token, ['superadmin']);
    const clientRequestId = parsed.data.requestId || randomUUID();

    const payload = parsed.data;
    const eventTime =
      payload.action === 'record_verified_exit' && payload.exitTime
        ? payload.exitTime
        : payload.action === 'confirm_office_visit' && (payload.arrivalTime || payload.verifiedTime)
        ? (payload.arrivalTime || payload.verifiedTime)
        : null;

    const requestedReason =
      payload.action === 'mark_reviewed'
        ? (payload.reason || payload.notes || '')
        : payload.reason;

    const exceptionType = payload.action === 'record_exception' ? payload.exceptionType : null;
    const gate = payload.action === 'record_verified_exit' ? payload.gate || null : null;

    const { data, error } = await resolveVisitorAccountability(admin, {
      actorId: actor.id,
      passId: payload.passId,
      action: payload.action,
      reason: requestedReason,
      eventTime,
      exceptionType,
      gate,
      requestId: clientRequestId,
    });

    if (error) {
      const code = (error as { code?: string }).code;
      const msg = String(error.message || '');
      if (code === '22023') return jsonResponse(400, { error: msg || 'invalid_request' });
      if (code === '42501') return jsonResponse(403, { error: msg || 'forbidden' });
      throw error;
    }

    return jsonResponse(200, data);
  } catch (error) {
    if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code });
    console.error('Visitor accountability resolution failed.', error instanceof Error ? error.message : 'unknown_error');
    return jsonResponse(500, { error: 'resolution_failed' });
  }
}

async function handleRequest(request: Request): Promise<Response> {
  if (request.method === 'GET') {
    return handleGet(request);
  }
  if (request.method === 'POST') {
    return handlePost(request);
  }
  if (request.method === 'PATCH') {
    return handlePatch(request);
  }
  return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, PATCH' });
}

export { handleRequest };
export default { fetch: handleRequest };
