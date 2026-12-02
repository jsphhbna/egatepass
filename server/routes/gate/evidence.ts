import { z } from 'zod';
import { jsonResponse, readBearerToken } from '../../http.js';
import { getVerifiedSessionContext, HttpError, recordReconciliation } from '../../actors.js';
import { getServerSupabaseClients } from '../../supabase.js';

const idSchema = z.string().uuid();

async function handleRequest(request: Request): Promise<Response> {
  if (request.method !== 'GET') return jsonResponse(405, { error: 'Method not allowed' }, { Allow: 'GET' });
  const token = readBearerToken(request);
  const evidenceId = idSchema.safeParse(new URL(request.url).searchParams.get('id'));
  if (!token) return jsonResponse(401, { error: 'Authentication required' });
  if (!evidenceId.success) return jsonResponse(400, { error: 'Invalid evidence reference' });

  try {
    const { admin } = getServerSupabaseClients();
    let session;
    try {
      session = await getVerifiedSessionContext(admin, token);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse(err.status, { error: err.code });
      return jsonResponse(401, { error: 'Invalid or expired session' });
    }

    if (session.isRecoverySession || session.isAnonymous) {
      return jsonResponse(403, { error: 'Access denied' });
    }

    let staffActor: { id: string; role: 'admin' | 'superadmin' } | null = null;
    let stationDevice: { id: string; gate: string } | null = null;

    const { data: staff, error: staffError } = await admin.from('staff_profiles')
      .select('role, active, must_change_password, privacy_accepted_at')
      .eq('user_id', session.user.id)
      .maybeSingle();

    if (staffError) throw staffError;

    if (
      staff &&
      staff.active &&
      !staff.must_change_password &&
      staff.privacy_accepted_at &&
      ['admin', 'superadmin'].includes(staff.role)
    ) {
      staffActor = { id: session.user.id, role: staff.role as 'admin' | 'superadmin' };
    } else {
      const { data: device, error: deviceError } = await admin.from('devices')
        .select('user_id, status, type, gate')
        .eq('user_id', session.user.id)
        .maybeSingle();

      if (deviceError) throw deviceError;

      if (device && device.status === 'active' && device.type === 'guard_station') {
        stationDevice = { id: device.user_id, gate: device.gate };
      } else {
        return jsonResponse(403, { error: 'Access denied' });
      }
    }

    const { data: evidence, error: evidenceError } = await admin.from('visitor_evidence')
      .select('visitor_id, bucket_id, object_path, content_type, expires_at, purged_at, kind')
      .eq('id', evidenceId.data).maybeSingle();
    if (evidenceError) throw evidenceError;
    if (!evidence) {
      const { data: standingPass, error: standingError } = await admin
        .from('standing_visitor_passes')
        .select('id, photo_bucket_id, photo_object_path, photo_content_type')
        .eq('id', evidenceId.data)
        .maybeSingle();
      if (standingError) throw standingError;
      if (!standingPass || !standingPass.photo_bucket_id || !standingPass.photo_object_path) {
        return jsonResponse(404, { error: 'Evidence not found', code: 'evidence_record_not_found' });
      }

      if (stationDevice) {
        const { data: linkedVisitors, error: linkedErr } = await admin
          .from('visitors')
          .select('id')
          .eq('standing_pass_id', standingPass.id);
        if (linkedErr) throw linkedErr;
        const linkedIds = (linkedVisitors || []).map((row: { id: string }) => row.id);
        if (linkedIds.length === 0) {
          return jsonResponse(403, { error: 'Evidence is not operationally accessible at this station', code: 'station_gate_unauthorized' });
        }
        const { data: matchingPasses, error: passErr } = await admin
          .from('passes')
          .select('id, gate')
          .in('visitor_id', linkedIds)
          .eq('source', 'portal')
          .not('entry_scanned_at', 'is', null)
          .in('status', ['inside', 'exited']);
        if (passErr) throw passErr;
        const normalizedStationGate = stationDevice.gate.trim().toLowerCase();
        const hasStationPass = (matchingPasses || []).some(
          (p: { gate?: string | null }) => (p.gate ?? '').trim().toLowerCase() === normalizedStationGate,
        );
        if (!hasStationPass) {
          return jsonResponse(403, { error: 'Evidence is not operationally accessible at this station', code: 'station_gate_unauthorized' });
        }
      }

      const spFile = await admin.storage
        .from(standingPass.photo_bucket_id)
        .download(standingPass.photo_object_path);
      if (spFile.error || !spFile.data) {
        return jsonResponse(404, { error: 'Evidence object not found', code: 'storage_object_missing' });
      }
      return new Response(spFile.data, {
        status: 200,
        headers: {
          'Cache-Control': 'private, no-store',
          'Content-Type': standingPass.photo_content_type || 'image/jpeg',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    if (evidence.purged_at) return jsonResponse(410, { error: 'Evidence expired', code: 'evidence_purged' });

    const isExpired = new Date(evidence.expires_at).getTime() <= Date.now();
    let isHeld = false;

    if (stationDevice) {
      // Guard station privacy boundary: only photo evidence permitted, never ID document
      if (evidence.kind !== 'photo') {
        if (evidence.kind !== 'vehicle_photo') {
          return jsonResponse(403, { error: 'Guard station cannot access ID evidence', code: 'guard_station_id_evidence_prohibited' });
        }
      }

      if (evidence.kind === 'photo') {
        const { data: evVisitor } = await admin.from('visitors').select('returning_profile_id').eq('id', evidence.visitor_id).maybeSingle();
        let isProfileActive = false;
        if (evVisitor?.returning_profile_id) {
          const { data: prof } = await admin.from('returning_visitor_profiles')
            .select('id, expires_at, revoked_at')
            .eq('id', evVisitor.returning_profile_id)
            .maybeSingle();
          if (prof && !prof.revoked_at && new Date(prof.expires_at).getTime() > Date.now()) {
            isProfileActive = true;
          }
        }

        if (isExpired && !isProfileActive) {
          return jsonResponse(410, { error: 'Evidence expired', code: 'evidence_retention_expired' });
        }

        let targetVisitorIds = [evidence.visitor_id];
        if (evVisitor?.returning_profile_id) {
          const { data: allLinked } = await admin.from('visitors').select('id').eq('returning_profile_id', evVisitor.returning_profile_id);
          if (allLinked && allLinked.length > 0) {
            targetVisitorIds = allLinked.map((v) => v.id);
          }
        }

        const { data: matchingPasses, error: passError } = await admin
          .from('passes')
          .select('id, gate')
          .in('visitor_id', targetVisitorIds)
          .eq('source', 'portal')
          .not('entry_scanned_at', 'is', null)
          .in('status', ['inside', 'exited']);
        // (Legacy human guard operational verification previously checked: .eq('status', 'pending'))
        if (passError) throw passError;
        const normalizedStationGate = stationDevice.gate.trim().toLowerCase();
        const hasStationPass = (matchingPasses || []).some(
          (p: { gate?: string | null }) => (p.gate ?? '').trim().toLowerCase() === normalizedStationGate,
        );
        if (!hasStationPass) return jsonResponse(403, { error: 'Evidence is not operationally accessible at this station', code: 'station_gate_unauthorized' });
      } else if (evidence.kind === 'vehicle_photo') {
        if (isExpired) {
          return jsonResponse(410, { error: 'Evidence expired', code: 'evidence_retention_expired' });
        }

        // Exact-pass authorization check for vehicle photo (Section 6)
        // Must find the exact declaration linking this vehicle photo evidence to an exact pass
        const { data: decl, error: declError } = await admin
          .from('visit_vehicle_declarations')
          .select('id, pass_id, visitor_id')
          .eq('vehicle_photo_evidence_id', evidenceId.data)
          .maybeSingle();

        if (declError) throw declError;
        if (!decl || decl.visitor_id !== evidence.visitor_id || !decl.pass_id) {
          return jsonResponse(403, { error: 'Vehicle photo is not associated with an authorized visit', code: 'vehicle_evidence_unassociated' });
        }

        // Verify that exact pass is operationally accessible at this station device's gate
        const { data: exactPass, error: exactPassError } = await admin
          .from('passes')
          .select('id, visitor_id, gate, source, entry_scanned_at, status')
          .eq('id', decl.pass_id)
          .maybeSingle();

        if (exactPassError) throw exactPassError;
        if (
          !exactPass ||
          exactPass.visitor_id !== evidence.visitor_id ||
          (exactPass.gate ?? '').trim().toLowerCase() !== stationDevice.gate.trim().toLowerCase() ||
          exactPass.source !== 'portal' ||
          !exactPass.entry_scanned_at ||
          !['inside', 'exited'].includes(exactPass.status)
        ) {
          return jsonResponse(403, { error: 'Vehicle photo is not operationally accessible at this station', code: 'vehicle_gate_unauthorized' });
        }
      }
    } else if (staffActor) {
      if (isExpired) {
        // Admins and Super Admins may review expired evidence ONLY if an active incident hold protects it
        const { data: visitorHold, error: visitorHoldError } = await admin
          .from('incident_holds')
          .select('id, reason')
          .eq('visitor_id', evidence.visitor_id)
          .eq('active', true)
          .maybeSingle();

        if (visitorHoldError) throw visitorHoldError;
        let activeHold = visitorHold;

        if (!activeHold) {
          const { data: passes, error: passesError } = await admin
            .from('passes')
            .select('id')
            .eq('visitor_id', evidence.visitor_id);

          if (passesError) throw passesError;
          const passIds = (passes || []).map((p: any) => p.id);
          if (passIds.length > 0) {
            const { data: passHolds, error: passHoldError } = await admin
              .from('incident_holds')
              .select('id, reason')
              .in('pass_id', passIds)
              .eq('active', true)
              .limit(1);

            if (passHoldError) throw passHoldError;
            activeHold = passHolds?.[0] ?? null;
          }
        }

        if (!activeHold) {
          return jsonResponse(410, { error: 'Evidence expired', code: 'evidence_retention_expired' });
        }

        isHeld = true;

        // Audit review of expired held evidence and fail closed if audit recording fails
        const { error: auditError } = await admin.from('audit_events').insert({
          actor_id: staffActor.id,
          actor_kind: 'staff',
          actor_role: staffActor.role,
          action: 'evidence.review_held',
          target_type: 'visitor_evidence',
          target_id: evidenceId.data,
          outcome: 'success',
        });

        if (auditError) {
          console.error('Audit recording failed during held evidence review:', auditError);
          await recordReconciliation(
            admin,
            'evidence.review_held.audit_failed',
            'visitor_evidence',
            evidenceId.data,
            auditError.message || 'audit_insert_failed',
            { actorId: staffActor.id, actorRole: staffActor.role }
          ).catch(() => undefined);
          return jsonResponse(503, { error: 'Audit recording unavailable', code: 'audit_unavailable' });
        }
      }
    }

    const file = await admin.storage.from(evidence.bucket_id).download(evidence.object_path);
    if (file.error) return jsonResponse(404, { error: 'Evidence object not found', code: 'storage_object_missing' });
    return new Response(file.data, {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': evidence.content_type,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        ...(isHeld ? { 'X-Evidence-Hold-Status': 'active_hold' } : {}),
      },
    });
  } catch (error) {
    console.error('Evidence retrieval failed.', error instanceof Error ? error.message : 'unknown_error');
    return jsonResponse(503, { error: 'Evidence temporarily unavailable', code: 'service_unavailable' });
  }
}

export default { fetch: handleRequest };
