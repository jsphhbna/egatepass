import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Award,
  Car,
  CheckCircle2,
  Download,
  KeyRound,
  MapPin,
  PauseCircle,
  PlayCircle,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  Button,
  Card,
  DataTable,
  DataTableCell,
  DataTableHead,
  DataTableRow,
  Input,
  Modal,
  Select,
  StatusBadge,
  TableSkeletonRows,
} from '@/components/ui';
import { generateBrandedQrDataUrl } from '@/lib/brandedQr';
import { formatManilaDate, formatManilaDateTime } from '@/lib/manilaTime';
import {
  STANDING_PASS_CATEGORIES,
  STANDING_PASS_VALIDITY_PRESETS,
  formatStandingPassStatusLabel,
  getStandingPassCategoryMeta,
} from '@/lib/standingPass';
import { getAccessToken } from '@/services/auth';
import type {
  IssueStandingPassResponse,
  StandingPassCategory,
  StandingPassStatus,
  StandingVisitorPass,
} from '@/types/standingPass';

export interface StandingPassPrefill {
  returningProfileId?: string | null;
  fullName?: string;
  contactNumber?: string | null;
  email?: string | null;
  homeAddress?: string | null;
  gender?: 'Male' | 'Female' | string | null;
  purpose?: string;
}

interface StandingPassPanelProps {
  prefill?: StandingPassPrefill | null;
  onPrefillConsumed?: () => void;
}

type VehicleType = 'car' | 'motorcycle' | 'van' | 'suv' | 'truck' | 'bicycle' | 'other';

interface IssueFormState {
  returningProfileId: string | null;
  fullName: string;
  contactNumber: string;
  email: string;
  homeAddress: string;
  gender: '' | 'Male' | 'Female';
  category: StandingPassCategory;
  label: string;
  purpose: string;
  validityPreset: string; // 'never' | '30' | '180' | '365'
  allowAfterHours: boolean;
  allowedGate: string;
  includeVehicle: boolean;
  vehicleType: VehicleType;
  plateNumber: string;
  vehicleColor: string;
  vehicleMakeModel: string;
  notes: string;
}

const INITIAL_FORM_STATE: IssueFormState = {
  returningProfileId: null,
  fullName: '',
  contactNumber: '',
  email: '',
  homeAddress: '',
  gender: '',
  category: 'frequent_visitor',
  label: '',
  purpose: 'Frequent Campus Visit',
  validityPreset: 'never',
  allowAfterHours: false,
  allowedGate: '',
  includeVehicle: false,
  vehicleType: 'car',
  plateNumber: '',
  vehicleColor: '',
  vehicleMakeModel: '',
  notes: '',
};

const CATEGORY_BADGE_COLORS: Record<StandingPassCategory, string> = {
  parent_guardian: 'border-sky-200 bg-sky-50 text-sky-800',
  supplier_delivery: 'border-amber-200 bg-amber-50 text-amber-800',
  contractor: 'border-orange-200 bg-orange-50 text-orange-800',
  pta_officer: 'border-purple-200 bg-purple-50 text-purple-800',
  alumni_vip: 'border-rose-200 bg-rose-50 text-rose-800',
  frequent_visitor: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  other: 'border-zinc-200 bg-zinc-100 text-zinc-800',
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeGender(val?: string | null): '' | 'Male' | 'Female' {
  if (!val) return '';
  const lower = val.trim().toLowerCase();
  if (lower === 'male') return 'Male';
  if (lower === 'female') return 'Female';
  return '';
}

function getValidityPresetValue(days: number | null): string {
  return days === null ? 'never' : String(days);
}

function formatPassValidity(pass: StandingVisitorPass): { text: string; isExpired: boolean } {
  if (!pass.validUntil) {
    return { text: 'Never expires', isExpired: false };
  }
  const ms = new Date(pass.validUntil).getTime();
  const isExpired = Number.isFinite(ms) && ms < Date.now();
  return {
    text: formatManilaDate(pass.validUntil),
    isExpired,
  };
}

async function renderStandingPassCardPng(
  pass: StandingVisitorPass,
  qrDataUrl: string,
): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 960;
  const ctx = canvas.getContext('2d');
  if (!ctx) return qrDataUrl;

  // Background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Header band
  ctx.fillStyle = '#7A0A0A';
  ctx.fillRect(0, 0, canvas.width, 132);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 28px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('EARIST E-GATEPASS', canvas.width / 2, 56);

  ctx.font = '600 18px system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#fde8e8';
  ctx.fillText('OFFICIAL STANDING / FREQUENT VISITOR PASS', canvas.width / 2, 92);

  // QR Image
  const qrImg = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = qrDataUrl;
  });

  const qrSize = 360;
  const qrX = (canvas.width - qrSize) / 2;
  const qrY = 172;
  ctx.strokeStyle = '#e5e7eb';
  ctx.lineWidth = 2;
  ctx.strokeRect(qrX - 16, qrY - 16, qrSize + 32, qrSize + 32);
  ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);

  // Visitor Name & Category
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 30px system-ui, -apple-system, sans-serif';
  ctx.fillText(pass.fullName.slice(0, 34), canvas.width / 2, 590);

  const catMeta = getStandingPassCategoryMeta(pass.category);
  const catLabel = catMeta?.label ?? 'Other Authorized Regular';
  const subLabel = pass.label ? `${catLabel} • ${pass.label}` : catLabel;
  ctx.fillStyle = '#7A0A0A';
  ctx.font = 'bold 18px system-ui, -apple-system, sans-serif';
  ctx.fillText(subLabel.slice(0, 48), canvas.width / 2, 626);

  // Metadata Box
  ctx.fillStyle = '#f9fafb';
  ctx.fillRect(48, 660, canvas.width - 96, 224);
  ctx.strokeStyle = '#e5e7eb';
  ctx.strokeRect(48, 660, canvas.width - 96, 224);

  ctx.textAlign = 'left';
  const rows: Array<[string, string]> = [
    ['Reference ID', pass.publicReference.slice(0, 18)],
    ['Purpose', pass.purpose.slice(0, 42)],
    ['Validity', pass.validUntil ? `Until ${formatManilaDate(pass.validUntil)}` : 'Never expires (until revoked)'],
    ['Allowed Gate', pass.allowedGate || 'Any Authorized Gate'],
    ['Vehicle', pass.plateNumber ? `${pass.plateNumber}${pass.vehicleType ? ` (${pass.vehicleType})` : ''}` : 'Walk-in / Any'],
  ];

  rows.forEach(([k, v], idx) => {
    const y = 702 + idx * 38;
    ctx.fillStyle = '#6b7280';
    ctx.font = '600 16px system-ui, -apple-system, sans-serif';
    ctx.fillText(k, 72, y);
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 16px system-ui, -apple-system, sans-serif';
    ctx.fillText(v, 230, y);
  });

  // Footer
  ctx.textAlign = 'center';
  ctx.fillStyle = '#6b7280';
  ctx.font = '500 13px system-ui, -apple-system, sans-serif';
  ctx.fillText('Present this QR pass at campus entry and exit gates. Non-transferable.', canvas.width / 2, 922);

  return canvas.toDataURL('image/png');
}

export function StandingPassPanel({ prefill, onPrefillConsumed }: StandingPassPanelProps) {
  const [passes, setPasses] = useState<StandingVisitorPass[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | StandingPassStatus>('all');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // Issue Modal state
  const [showIssueModal, setShowIssueModal] = useState(false);
  const [form, setForm] = useState<IssueFormState>(INITIAL_FORM_STATE);
  const [issuing, setIssuing] = useState(false);

  // One-time QR Modal state
  const [issuedResult, setIssuedResult] = useState<IssueStandingPassResponse | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [renderingQr, setRenderingQr] = useState(false);

  // Status update modal state
  const [statusTarget, setStatusTarget] = useState<{
    pass: StandingVisitorPass;
    nextStatus: StandingPassStatus;
  } | null>(null);
  const [statusReason, setStatusReason] = useState('');
  const [updatingStatus, setUpdatingStatus] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const requestGenRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Handle prefill from visitor records row ("Grant Standing Pass")
  useEffect(() => {
    if (!prefill) return;
    setForm({
      ...INITIAL_FORM_STATE,
      returningProfileId: prefill.returningProfileId ?? null,
      fullName: prefill.fullName ?? '',
      contactNumber: prefill.contactNumber ?? '',
      email: prefill.email ?? '',
      homeAddress: prefill.homeAddress ?? '',
      gender: normalizeGender(prefill.gender),
      purpose: prefill.purpose?.trim() ? prefill.purpose.trim() : 'Frequent Campus Visit',
    });
    setShowIssueModal(true);
    onPrefillConsumed?.();
  }, [prefill, onPrefillConsumed]);

  const loadStandingPasses = useCallback(async () => {
    const currentGen = ++requestGenRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    setNextCursor(null);
    setHasMore(false);

    try {
      const token = await getAccessToken();
      const params = new URLSearchParams();
      params.set('mode', 'standing');
      if (statusFilter !== 'all') {
        params.set('status', statusFilter);
      }
      if (debouncedSearch.trim()) {
        params.set('search', debouncedSearch.trim());
      }

      const res = await fetch(`/api/admin/records?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => null)) as {
        standingPasses?: StandingVisitorPass[];
        passes?: StandingVisitorPass[];
        records?: StandingVisitorPass[];
        nextCursor?: string | null;
        hasMore?: boolean;
        error?: string;
        message?: string;
      } | null;

      if (controller.signal.aborted || currentGen !== requestGenRef.current) return;
      if (!res.ok) {
        throw new Error(data?.message || data?.error || 'Failed to load standing passes');
      }

      const items = data?.standingPasses ?? data?.passes ?? data?.records ?? [];
      setPasses(items);
      setNextCursor(data?.nextCursor ?? null);
      setHasMore(Boolean(data?.hasMore));
    } catch (err: any) {
      if (controller.signal.aborted || currentGen !== requestGenRef.current) return;
      const msg = err?.message || 'Unable to load standing passes';
      setPasses([]);
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (currentGen === requestGenRef.current) {
        setLoading(false);
      }
    }
  }, [statusFilter, debouncedSearch]);

  async function loadMoreStandingPasses() {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const token = await getAccessToken();
      const params = new URLSearchParams();
      params.set('mode', 'standing');
      params.set('cursor', nextCursor);
      if (statusFilter !== 'all') {
        params.set('status', statusFilter);
      }
      if (debouncedSearch.trim()) {
        params.set('search', debouncedSearch.trim());
      }

      const res = await fetch(`/api/admin/records?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json().catch(() => null)) as {
        standingPasses?: StandingVisitorPass[];
        passes?: StandingVisitorPass[];
        records?: StandingVisitorPass[];
        nextCursor?: string | null;
        hasMore?: boolean;
        error?: string;
        message?: string;
      } | null;

      if (!res.ok) {
        throw new Error(data?.message || data?.error || 'Failed to load more standing passes');
      }

      const items = data?.standingPasses ?? data?.passes ?? data?.records ?? [];
      setPasses((prev) => [...prev, ...items]);
      setNextCursor(data?.nextCursor ?? null);
      setHasMore(Boolean(data?.hasMore));
    } catch (err: any) {
      toast.error(err?.message || 'Failed to load more standing passes');
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    void loadStandingPasses();
  }, [loadStandingPasses]);

  async function renderQrCode(qrToken: string) {
    setRenderingQr(true);
    setQrDataUrl(null);
    try {
      let url: string | null = null;
      try {
        url = await generateBrandedQrDataUrl(qrToken, { size: 360 });
      } catch {
        url = await QRCode.toDataURL(qrToken, {
          width: 360,
          margin: 2,
          errorCorrectionLevel: 'H',
        });
      }
      setQrDataUrl(url);
    } catch (err) {
      console.error('QR generation failed:', err);
      toast.error('Could not render QR image.');
    } finally {
      setRenderingQr(false);
    }
  }

  function openNewIssueModal() {
    setForm(INITIAL_FORM_STATE);
    setShowIssueModal(true);
  }

  async function handleIssueSubmit(e: FormEvent) {
    e.preventDefault();
    const fullName = form.fullName.trim();
    const contactNumber = form.contactNumber.trim();
    const email = form.email.trim();
    const homeAddress = form.homeAddress.trim();
    const label = form.label.trim();
    const purpose = form.purpose.trim();
    const allowedGate = form.allowedGate.trim();
    const notes = form.notes.trim();

    if (fullName.length < 2) {
      toast.error('Full name must be at least 2 characters.');
      return;
    }
    if (contactNumber.length < 7) {
      toast.error('Contact number must be at least 7 characters.');
      return;
    }
    if (purpose.length < 2) {
      toast.error('Purpose must be at least 2 characters.');
      return;
    }

    let vehiclePayload: {
      vehicleType: VehicleType;
      plateNumber: string;
      color?: string;
      makeModel?: string;
    } | null = null;

    if (form.includeVehicle) {
      const plateNumber = form.plateNumber.trim();
      const color = form.vehicleColor.trim();
      const makeModel = form.vehicleMakeModel.trim();
      if (plateNumber.length < 3) {
        toast.error('Vehicle plate number must be at least 3 characters.');
        return;
      }
      if (color && color.length < 2) {
        toast.error('Vehicle color must be at least 2 characters if provided.');
        return;
      }
      vehiclePayload = {
        vehicleType: form.vehicleType,
        plateNumber,
        ...(color ? { color } : {}),
        ...(makeModel ? { makeModel } : {}),
      };
    }

    const validityDays = form.validityPreset === 'never' ? null : Number(form.validityPreset);

    setIssuing(true);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/records', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'issue_standing_pass',
          returningProfileId: form.returningProfileId || null,
          fullName,
          contactNumber,
          email: email || null,
          homeAddress: homeAddress || null,
          gender: form.gender || null,
          category: form.category,
          label: label || null,
          purpose,
          validityDays,
          allowAfterHours: form.allowAfterHours,
          allowedGate: allowedGate || null,
          vehicle: vehiclePayload,
          notes: notes || null,
        }),
      });

      const data = (await res.json().catch(() => null)) as
        | (IssueStandingPassResponse & { error?: string; message?: string })
        | null;

      if (!res.ok || !data?.standingPass || !data?.qrToken) {
        const errMsg =
          data?.error === 'standing_passes_disabled'
            ? 'Standing passes are currently disabled in Settings.'
            : data?.error === 'max_active_standing_passes_reached'
            ? 'This returning visitor profile has reached the maximum active standing passes limit.'
            : data?.message || data?.error || 'Failed to issue standing pass';
        throw new Error(errMsg);
      }

      setShowIssueModal(false);
      setForm(INITIAL_FORM_STATE);
      setIssuedResult({ standingPass: data.standingPass, qrToken: data.qrToken });
      toast.success(`Standing pass issued for ${data.standingPass.fullName}.`);
      void renderQrCode(data.qrToken);
      void loadStandingPasses();
    } catch (err: any) {
      toast.error(err?.message || 'Failed to issue standing pass');
    } finally {
      setIssuing(false);
    }
  }

  async function handleConfirmStatusChange() {
    if (!statusTarget) return;
    setUpdatingStatus(true);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/records', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'update_standing_pass_status',
          standingPassId: statusTarget.pass.id,
          status: statusTarget.nextStatus,
          reason: statusReason.trim() || null,
        }),
      });

      const data = (await res.json().catch(() => null)) as {
        error?: string;
        message?: string;
      } | null;

      if (!res.ok) {
        throw new Error(data?.message || data?.error || 'Failed to update standing pass status');
      }

      toast.success(
        `Standing pass for ${statusTarget.pass.fullName} marked as ${formatStandingPassStatusLabel(statusTarget.nextStatus)}.`,
      );
      setStatusTarget(null);
      setStatusReason('');
      await loadStandingPasses();
    } catch (err: any) {
      toast.error(err?.message || 'Could not update pass status');
    } finally {
      setUpdatingStatus(false);
    }
  }

  async function handleDownloadPassPng() {
    if (!issuedResult || !qrDataUrl) {
      toast.error('QR image is not ready yet.');
      return;
    }
    try {
      const cardDataUrl = await renderStandingPassCardPng(issuedResult.standingPass, qrDataUrl);
      const link = document.createElement('a');
      link.download = `standing-pass-${issuedResult.standingPass.publicReference.slice(0, 8)}.png`;
      link.href = cardDataUrl;
      link.click();
      toast.success('Standing pass PNG downloaded.');
    } catch {
      const link = document.createElement('a');
      link.download = `standing-pass-qr-${issuedResult.standingPass.publicReference.slice(0, 8)}.png`;
      link.href = qrDataUrl;
      link.click();
      toast.info('QR code PNG downloaded.');
    }
  }

  function handlePrintPass() {
    if (!issuedResult || !qrDataUrl) {
      toast.error('QR image is not ready yet.');
      return;
    }
    const { standingPass } = issuedResult;
    const catMeta = getStandingPassCategoryMeta(standingPass.category);
    const validityText = standingPass.validUntil
      ? `Valid until ${formatManilaDate(standingPass.validUntil)}`
      : 'Never expires (until revoked)';

    const printWindow = window.open('', '_blank', 'width=520,height=740');
    if (!printWindow) {
      window.print();
      return;
    }

    printWindow.document.write(`
      <!doctype html>
      <html>
        <head>
          <title>Standing Pass - ${escapeHtml(standingPass.fullName)}</title>
          <style>
            body { font-family: Arial, sans-serif; margin: 24px; color: #111827; text-align: center; }
            .card { max-width: 420px; margin: 0 auto; border: 2px solid #7A0A0A; border-radius: 12px; overflow: hidden; }
            .hdr { background: #7A0A0A; color: #fff; padding: 16px; }
            .hdr h1 { margin: 0; font-size: 18px; letter-spacing: 0.5px; }
            .hdr p { margin: 4px 0 0; font-size: 11px; opacity: 0.9; }
            .body { padding: 20px; }
            .qr { width: 240px; height: 240px; border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px; }
            .name { font-size: 20px; font-weight: 700; margin: 14px 0 4px; }
            .cat { color: #7A0A0A; font-size: 13px; font-weight: 700; margin-bottom: 14px; }
            .meta { text-align: left; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; font-size: 12px; }
            .meta div { margin-bottom: 6px; }
            .meta div:last-child { margin-bottom: 0; }
            .lbl { color: #6b7280; font-weight: 600; display: inline-block; width: 105px; }
            .foot { font-size: 10px; color: #6b7280; margin-top: 12px; }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="hdr">
              <h1>EARIST E-GATEPASS</h1>
              <p>STANDING / FREQUENT VISITOR PASS</p>
            </div>
            <div class="body">
              <img class="qr" src="${qrDataUrl}" alt="Standing Visitor QR Code" />
              <div class="name">${escapeHtml(standingPass.fullName)}</div>
              <div class="cat">${escapeHtml(catMeta?.label ?? 'Other Authorized Regular')}${standingPass.label ? ` • ${escapeHtml(standingPass.label)}` : ''}</div>
              <div class="meta">
                <div><span class="lbl">Reference:</span> ${escapeHtml(standingPass.publicReference.slice(0, 18))}</div>
                <div><span class="lbl">Purpose:</span> ${escapeHtml(standingPass.purpose)}</div>
                <div><span class="lbl">Validity:</span> ${escapeHtml(validityText)}</div>
                <div><span class="lbl">Allowed Gate:</span> ${escapeHtml(standingPass.allowedGate || 'Any Authorized Gate')}</div>
                <div><span class="lbl">After Hours:</span> ${standingPass.allowAfterHours ? 'Allowed' : 'Campus Hours Policy'}</div>
                ${standingPass.plateNumber ? `<div><span class="lbl">Vehicle:</span> ${escapeHtml(standingPass.plateNumber)}${standingPass.vehicleType ? ` (${escapeHtml(standingPass.vehicleType)})` : ''}</div>` : ''}
              </div>
              <p class="foot">Present this QR pass at entry and exit scanners. Non-transferable.</p>
            </div>
          </div>
          <script>window.onload = function() { window.print(); };</script>
        </body>
      </html>
    `);
    printWindow.document.close();
  }

  const activeCount = passes.filter((p) => p.status === 'active').length;
  const insideCount = passes.filter((p) => p.isCurrentlyInside).length;
  const suspendedCount = passes.filter((p) => p.status === 'suspended').length;
  const revokedCount = passes.filter((p) => p.status === 'revoked').length;

  return (
    <div className="space-y-5">
      {/* Summary Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card className="p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]">Loaded Passes</p>
          <p className="mt-1 text-2xl font-bold text-[var(--color-text-primary)]">{passes.length}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">Active</p>
          <p className="mt-1 text-2xl font-bold text-emerald-700">{activeCount}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand)]">Currently Inside</p>
          <p className="mt-1 text-2xl font-bold text-[var(--color-brand)]">{insideCount}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">Suspended / Revoked</p>
          <p className="mt-1 text-2xl font-bold text-amber-700">
            {suspendedCount} <span className="text-sm font-medium text-[var(--color-text-muted)]">/ {revokedCount}</span>
          </p>
        </Card>
      </div>

      {/* Filters & Issue CTA */}
      <Card className="p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex flex-1 flex-wrap gap-4">
            <div className="min-w-0 flex-1 sm:min-w-56">
              <label htmlFor="standing-pass-search" className="mb-1.5 block text-sm font-medium text-[var(--color-text-secondary)]">
                Search Standing Passes
              </label>
              <Input
                id="standing-pass-search"
                type="text"
                placeholder="Name, contact, label, or plate..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            <div className="w-full sm:w-48">
              <label htmlFor="standing-pass-status-filter" className="mb-1.5 block text-sm font-medium text-[var(--color-text-secondary)]">
                Pass Status
              </label>
              <Select
                id="standing-pass-status-filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | StandingPassStatus)}
              >
                <option value="all">All Statuses</option>
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
                <option value="revoked">Revoked</option>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void loadStandingPasses()}
              loading={loading}
              icon={<RefreshCw className="h-4 w-4" />}
            >
              Refresh
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={openNewIssueModal}
              icon={<Plus className="h-4 w-4" />}
            >
              Issue Standing Pass
            </Button>
          </div>
        </div>
      </Card>

      {/* Standing Passes Table */}
      <DataTable>
        <DataTableHead>
          <DataTableRow>
            <DataTableCell isHeader>Visitor & Contact</DataTableCell>
            <DataTableCell isHeader>Category & Label</DataTableCell>
            <DataTableCell isHeader>Status</DataTableCell>
            <DataTableCell isHeader>Validity</DataTableCell>
            <DataTableCell isHeader>Gate & Vehicle</DataTableCell>
            <DataTableCell isHeader>Visits</DataTableCell>
            <DataTableCell isHeader className="text-right">Actions</DataTableCell>
          </DataTableRow>
        </DataTableHead>
        <tbody className="divide-y divide-[var(--color-border)] bg-[var(--color-surface)]">
          {loading ? (
            <TableSkeletonRows
              columns={7}
              rows={6}
              columnWidths={['22%', '18%', '12%', '13%', '14%', '9%', '12%']}
              ariaLabel="Loading standing visitor passes…"
            />
          ) : loadError ? (
            <tr>
              <td colSpan={7} className="py-8 text-center">
                <p className="text-sm font-medium text-[var(--color-danger)]">{loadError}</p>
                <Button className="mt-2" size="sm" variant="secondary" onClick={() => void loadStandingPasses()}>
                  Retry
                </Button>
              </td>
            </tr>
          ) : passes.length === 0 ? (
            <tr>
              <td colSpan={7} className="py-10 text-center text-sm text-[var(--color-text-muted)]">
                No standing visitor passes match the selected filters.
              </td>
            </tr>
          ) : (
            passes.map((pass) => {
              const catMeta = getStandingPassCategoryMeta(pass.category);
              const validity = formatPassValidity(pass);

              return (
                <DataTableRow key={pass.id}>
                  <DataTableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-bold text-[var(--color-text-primary)]">{pass.fullName}</p>
                      {pass.returningProfileId && (
                        <span className="inline-flex items-center gap-1 rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 border border-sky-200">
                          <ShieldCheck className="h-3 w-3" />
                          Profile Linked
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      {pass.contactNumber}
                      {pass.email ? ` • ${pass.email}` : ''}
                    </p>
                    <p className="font-mono text-[10px] text-[var(--color-text-muted)]">
                      Ref: {pass.publicReference.slice(0, 8)}
                    </p>
                  </DataTableCell>

                  <DataTableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                          CATEGORY_BADGE_COLORS[pass.category] ?? CATEGORY_BADGE_COLORS.other
                        }`}
                      >
                        {catMeta?.badgeText ?? 'Regular'}
                      </span>
                      {pass.label && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-canvas)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-text-primary)]">
                          <Award className="h-3 w-3 text-[var(--color-brand)]" />
                          {pass.label}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-[var(--color-text-secondary)] line-clamp-1" title={pass.purpose}>
                      {pass.purpose}
                    </p>
                  </DataTableCell>

                  <DataTableCell>
                    <div className="flex flex-col items-start gap-1">
                      <StatusBadge
                        status={pass.status === 'suspended' ? 'pending' : pass.status}
                        label={formatStandingPassStatusLabel(pass.status)}
                      />
                      {pass.isCurrentlyInside && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                          <CheckCircle2 className="h-3 w-3" />
                          Currently Inside
                        </span>
                      )}
                      {pass.revokeReason && (pass.status === 'revoked' || pass.status === 'suspended') && (
                        <span
                          className="max-w-44 truncate text-[11px] text-[var(--color-text-muted)]"
                          title={pass.revokeReason}
                        >
                          {pass.revokeReason}
                        </span>
                      )}
                    </div>
                  </DataTableCell>

                  <DataTableCell className="whitespace-nowrap text-xs">
                    <span
                      className={`font-semibold ${
                        validity.isExpired
                          ? 'text-[var(--color-danger)]'
                          : pass.validUntil === null
                          ? 'text-emerald-700'
                          : 'text-[var(--color-text-primary)]'
                      }`}
                    >
                      {validity.text}
                    </span>
                    {validity.isExpired && (
                      <span className="block text-[10px] font-semibold text-[var(--color-danger)]">Expired</span>
                    )}
                    {pass.allowAfterHours && (
                      <span className="mt-0.5 block text-[10px] font-medium text-sky-700">After-hours OK</span>
                    )}
                  </DataTableCell>

                  <DataTableCell className="text-xs">
                    <div className="flex items-center gap-1 text-[var(--color-text-primary)]">
                      <MapPin className="h-3.5 w-3.5 text-[var(--color-text-muted)] shrink-0" />
                      <span>{pass.allowedGate || 'Any gate'}</span>
                    </div>
                    {pass.plateNumber ? (
                      <div className="mt-1 flex items-center gap-1 text-[11px] text-[var(--color-text-secondary)]">
                        <Car className="h-3.5 w-3.5 text-[var(--color-text-muted)] shrink-0" />
                        <span className="font-mono font-semibold">{pass.plateNumber}</span>
                        {pass.vehicleType && <span>({pass.vehicleType})</span>}
                      </div>
                    ) : (
                      <span className="mt-1 block text-[11px] text-[var(--color-text-muted)]">No vehicle registered</span>
                    )}
                  </DataTableCell>

                  <DataTableCell className="whitespace-nowrap text-xs">
                    <p className="font-bold text-[var(--color-text-primary)]">{pass.totalVisits}</p>
                    <p className="text-[11px] text-[var(--color-text-muted)]">
                      {pass.lastScannedAt ? formatManilaDateTime(pass.lastScannedAt) : 'Not scanned yet'}
                    </p>
                  </DataTableCell>

                  <DataTableCell className="text-right">
                    {pass.status === 'active' ? (
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<PauseCircle className="h-3.5 w-3.5" />}
                          onClick={() => {
                            setStatusReason('');
                            setStatusTarget({ pass, nextStatus: 'suspended' });
                          }}
                        >
                          Suspend
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive-outline"
                          icon={<XCircle className="h-3.5 w-3.5" />}
                          onClick={() => {
                            setStatusReason('');
                            setStatusTarget({ pass, nextStatus: 'revoked' });
                          }}
                        >
                          Revoke
                        </Button>
                      </div>
                    ) : pass.status === 'suspended' ? (
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="success"
                          icon={<PlayCircle className="h-3.5 w-3.5" />}
                          onClick={() => {
                            setStatusReason('');
                            setStatusTarget({ pass, nextStatus: 'active' });
                          }}
                        >
                          Reactivate
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive-outline"
                          icon={<XCircle className="h-3.5 w-3.5" />}
                          onClick={() => {
                            setStatusReason('');
                            setStatusTarget({ pass, nextStatus: 'revoked' });
                          }}
                        >
                          Revoke
                        </Button>
                      </div>
                    ) : (
                      <span className="text-xs font-medium text-[var(--color-text-muted)]">
                        Revoked{pass.revokedAt ? ` · ${formatManilaDate(pass.revokedAt)}` : ''}
                      </span>
                    )}
                  </DataTableCell>
                </DataTableRow>
              );
            })
          )}
        </tbody>
      </DataTable>

      {hasMore && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="secondary"
            loading={loadingMore}
            disabled={loadingMore}
            onClick={() => void loadMoreStandingPasses()}
          >
            {loadingMore ? 'Loading…' : 'Load more standing passes'}
          </Button>
        </div>
      )}

      {/* Issue Standing Pass Modal */}
      <Modal
        isOpen={showIssueModal}
        onClose={() => {
          if (!issuing) setShowIssueModal(false);
        }}
        title="Issue Standing / Frequent Visitor Pass"
        description="Create a reusable QR pass for an authorized frequent campus visitor"
        size="lg"
        preventClose={issuing}
      >
        <form onSubmit={handleIssueSubmit} className="space-y-4">
          {form.returningProfileId && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-sky-700 shrink-0" />
                <span>
                  Linked to Returning Visitor Profile <strong className="font-mono">{form.returningProfileId.slice(0, 8)}</strong>
                </span>
              </div>
              <button
                type="button"
                className="font-semibold underline hover:text-sky-700"
                onClick={() => setForm((prev) => ({ ...prev, returningProfileId: null }))}
              >
                Unlink
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="sp-full-name" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Full Name *
              </label>
              <Input
                id="sp-full-name"
                type="text"
                required
                minLength={2}
                maxLength={160}
                value={form.fullName}
                onChange={(e) => setForm((prev) => ({ ...prev, fullName: e.target.value }))}
                placeholder="e.g. Maria Clara Santos"
              />
            </div>

            <div>
              <label htmlFor="sp-contact" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Contact Number *
              </label>
              <Input
                id="sp-contact"
                type="text"
                required
                minLength={7}
                maxLength={32}
                value={form.contactNumber}
                onChange={(e) => setForm((prev) => ({ ...prev, contactNumber: e.target.value }))}
                placeholder="e.g. 09171234567"
              />
            </div>

            <div>
              <label htmlFor="sp-email" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Email (Optional)
              </label>
              <Input
                id="sp-email"
                type="email"
                maxLength={320}
                value={form.email}
                onChange={(e) => setForm((prev) => ({ ...prev, email: e.target.value }))}
                placeholder="visitor@example.com"
              />
            </div>

            <div>
              <label htmlFor="sp-gender" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Sex (Optional)
              </label>
              <Select
                id="sp-gender"
                value={form.gender}
                onChange={(e) => setForm((prev) => ({ ...prev, gender: e.target.value as '' | 'Male' | 'Female' }))}
              >
                <option value="">Not specified</option>
                <option value="Male">Male</option>
                <option value="Female">Female</option>
              </Select>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="sp-address" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Home / Company Address (Optional)
              </label>
              <Input
                id="sp-address"
                type="text"
                maxLength={300}
                value={form.homeAddress}
                onChange={(e) => setForm((prev) => ({ ...prev, homeAddress: e.target.value }))}
                placeholder="Street, Barangay, City"
              />
            </div>

            <div>
              <label htmlFor="sp-category" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Visitor Category *
              </label>
              <Select
                id="sp-category"
                value={form.category}
                onChange={(e) => setForm((prev) => ({ ...prev, category: e.target.value as StandingPassCategory }))}
              >
                {STANDING_PASS_CATEGORIES.map((cat) => (
                  <option key={cat.value} value={cat.value}>
                    {cat.label}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label htmlFor="sp-label" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Custom Label / Role (Optional)
              </label>
              <Input
                id="sp-label"
                type="text"
                maxLength={120}
                value={form.label}
                onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                placeholder="e.g. PTA President, Water Delivery"
              />
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="sp-purpose" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Default Visit Purpose *
              </label>
              <Input
                id="sp-purpose"
                type="text"
                required
                minLength={2}
                maxLength={300}
                value={form.purpose}
                onChange={(e) => setForm((prev) => ({ ...prev, purpose: e.target.value }))}
                placeholder="Frequent Campus Visit"
              />
            </div>

            <div>
              <label htmlFor="sp-validity" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Validity Period
              </label>
              <Select
                id="sp-validity"
                value={form.validityPreset}
                onChange={(e) => setForm((prev) => ({ ...prev, validityPreset: e.target.value }))}
              >
                {STANDING_PASS_VALIDITY_PRESETS.map((preset) => {
                  const val = getValidityPresetValue(preset.days);
                  return (
                    <option key={val} value={val}>
                      {preset.label}
                    </option>
                  );
                })}
              </Select>
            </div>

            <div>
              <label htmlFor="sp-gate" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
                Allowed Gate (Optional)
              </label>
              <Input
                id="sp-gate"
                type="text"
                maxLength={80}
                value={form.allowedGate}
                onChange={(e) => setForm((prev) => ({ ...prev, allowedGate: e.target.value }))}
                placeholder="Leave blank for any gate"
              />
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-canvas)] px-3 py-2.5 text-sm">
            <input
              type="checkbox"
              checked={form.allowAfterHours}
              onChange={(e) => setForm((prev) => ({ ...prev, allowAfterHours: e.target.checked }))}
              className="h-4 w-4 rounded border-[var(--color-border-strong)] text-[var(--color-brand)] focus:ring-[var(--color-brand)]"
            />
            <span className="font-medium text-[var(--color-text-primary)]">
              Allow entry/exit outside normal campus operating hours
            </span>
          </label>

          {/* Optional Vehicle Section */}
          <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] p-4 space-y-3">
            <label className="flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-[var(--color-text-primary)]">
              <input
                type="checkbox"
                checked={form.includeVehicle}
                onChange={(e) => setForm((prev) => ({ ...prev, includeVehicle: e.target.checked }))}
                className="h-4 w-4 rounded border-[var(--color-border-strong)] text-[var(--color-brand)] focus:ring-[var(--color-brand)]"
              />
              <Car className="h-4 w-4 text-[var(--color-brand)]" />
              <span>Attach Authorized Vehicle Information</span>
            </label>

            {form.includeVehicle && (
              <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                <div>
                  <label htmlFor="sp-vehicle-type" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">
                    Vehicle Type *
                  </label>
                  <Select
                    id="sp-vehicle-type"
                    value={form.vehicleType}
                    onChange={(e) => setForm((prev) => ({ ...prev, vehicleType: e.target.value as VehicleType }))}
                  >
                    <option value="car">Car / Sedan</option>
                    <option value="suv">SUV</option>
                    <option value="van">Van</option>
                    <option value="motorcycle">Motorcycle</option>
                    <option value="truck">Delivery Truck</option>
                    <option value="bicycle">Bicycle / E-Bike</option>
                    <option value="other">Other</option>
                  </Select>
                </div>

                <div>
                  <label htmlFor="sp-plate-number" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">
                    Plate Number *
                  </label>
                  <Input
                    id="sp-plate-number"
                    type="text"
                    required={form.includeVehicle}
                    minLength={3}
                    maxLength={16}
                    value={form.plateNumber}
                    onChange={(e) => setForm((prev) => ({ ...prev, plateNumber: e.target.value }))}
                    placeholder="e.g. ABC 1234"
                  />
                </div>

                <div>
                  <label htmlFor="sp-vehicle-color" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">
                    Color (Optional)
                  </label>
                  <Input
                    id="sp-vehicle-color"
                    type="text"
                    maxLength={40}
                    value={form.vehicleColor}
                    onChange={(e) => setForm((prev) => ({ ...prev, vehicleColor: e.target.value }))}
                    placeholder="e.g. Silver"
                  />
                </div>

                <div>
                  <label htmlFor="sp-vehicle-model" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">
                    Make / Model (Optional)
                  </label>
                  <Input
                    id="sp-vehicle-model"
                    type="text"
                    maxLength={100}
                    value={form.vehicleMakeModel}
                    onChange={(e) => setForm((prev) => ({ ...prev, vehicleMakeModel: e.target.value }))}
                    placeholder="e.g. Toyota Innova"
                  />
                </div>
              </div>
            )}
          </div>

          <div>
            <label htmlFor="sp-notes" className="mb-1 block text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">
              Internal Admin Notes (Optional)
            </label>
            <textarea
              id="sp-notes"
              rows={2}
              maxLength={500}
              value={form.notes}
              onChange={(e) => setForm((prev) => ({ ...prev, notes: e.target.value }))}
              className="w-full rounded-lg border border-[var(--color-border-strong)] p-2.5 text-sm"
              placeholder="Optional endorsement reference or authorization notes..."
            />
          </div>

          <div className="flex justify-end gap-2 border-t border-[var(--color-border)] pt-3">
            <Button
              type="button"
              variant="secondary"
              disabled={issuing}
              onClick={() => setShowIssueModal(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={issuing}
              icon={<KeyRound className="h-4 w-4" />}
            >
              Issue Standing Pass & Generate QR
            </Button>
          </div>
        </form>
      </Modal>

      {/* One-Time QR Pass Modal */}
      <Modal
        isOpen={!!issuedResult}
        onClose={() => {
          setIssuedResult(null);
          setQrDataUrl(null);
        }}
        title="Standing Pass QR Ready"
        description="One-time standing visitor pass QR token display"
        size="md"
      >
        {issuedResult && (
          <div className="space-y-4">
            <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <div>
                <p className="font-bold">One-Time QR Token Display (Security Notice)</p>
                <p className="mt-0.5">
                  For security, only a cryptographic hash of this QR token is stored on the server. This QR pass is shown{' '}
                  <strong>once</strong> and cannot be retrieved again after closing this window. Download or print it now.
                </p>
              </div>
            </div>

            <div className="flex flex-col items-center rounded-2xl border border-[var(--color-border)] bg-[var(--color-canvas)] p-5 text-center">
              <div className="mb-3 flex h-60 w-60 items-center justify-center rounded-xl border border-[var(--color-border)] bg-white p-2 shadow-xs">
                {renderingQr ? (
                  <div className="flex flex-col items-center gap-2 text-xs text-[var(--color-text-muted)]">
                    <QrCode className="h-8 w-8 animate-pulse text-[var(--color-brand)]" />
                    <span>Generating QR…</span>
                  </div>
                ) : qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={`Standing Pass QR for ${issuedResult.standingPass.fullName}`}
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <div className="text-xs text-[var(--color-danger)]">QR image unavailable</div>
                )}
              </div>

              <h3 className="text-lg font-bold text-[var(--color-text-primary)]">
                {issuedResult.standingPass.fullName}
              </h3>
              <p className="mt-0.5 text-xs font-semibold text-[var(--color-brand)]">
                {getStandingPassCategoryMeta(issuedResult.standingPass.category)?.label ?? 'Other Authorized Regular'}
                {issuedResult.standingPass.label ? ` • ${issuedResult.standingPass.label}` : ''}
              </p>

              <dl className="mt-4 w-full space-y-1.5 rounded-xl border border-[var(--color-border)] bg-white p-3 text-left text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-[var(--color-text-muted)]">Reference:</dt>
                  <dd className="font-mono font-semibold text-[var(--color-text-primary)]">
                    {issuedResult.standingPass.publicReference.slice(0, 18)}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[var(--color-text-muted)]">Validity:</dt>
                  <dd className="font-semibold text-[var(--color-text-primary)]">
                    {issuedResult.standingPass.validUntil
                      ? formatManilaDate(issuedResult.standingPass.validUntil)
                      : 'Never expires'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[var(--color-text-muted)]">Allowed Gate:</dt>
                  <dd className="font-semibold text-[var(--color-text-primary)]">
                    {issuedResult.standingPass.allowedGate || 'Any Authorized Gate'}
                  </dd>
                </div>
                {issuedResult.standingPass.plateNumber && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--color-text-muted)]">Vehicle:</dt>
                    <dd className="font-mono font-semibold text-[var(--color-text-primary)]">
                      {issuedResult.standingPass.plateNumber}
                    </dd>
                  </div>
                )}
              </dl>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="primary"
                  disabled={!qrDataUrl}
                  icon={<Download className="h-4 w-4" />}
                  onClick={() => void handleDownloadPassPng()}
                >
                  Download PNG
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!qrDataUrl}
                  icon={<Printer className="h-4 w-4" />}
                  onClick={handlePrintPass}
                >
                  Print Pass
                </Button>
              </div>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setIssuedResult(null);
                  setQrDataUrl(null);
                }}
              >
                Close
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Suspend / Reactivate / Revoke Confirmation Modal */}
      <Modal
        isOpen={!!statusTarget}
        onClose={() => {
          if (!updatingStatus) {
            setStatusTarget(null);
            setStatusReason('');
          }
        }}
        title={
          statusTarget?.nextStatus === 'revoked'
            ? 'Revoke Standing Pass'
            : statusTarget?.nextStatus === 'suspended'
            ? 'Suspend Standing Pass'
            : 'Reactivate Standing Pass'
        }
        preventClose={updatingStatus}
      >
        {statusTarget && (
          <div className="space-y-4">
            {statusTarget.nextStatus === 'revoked' ? (
              <div className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
                <div>
                  <p className="font-bold">Permanent Revocation</p>
                  <p className="mt-0.5">
                    Revoking <strong>{statusTarget.pass.fullName}</strong>&apos;s standing pass is permanent. Revoked standing passes cannot be reactivated later.
                  </p>
                </div>
              </div>
            ) : (
              <p className="text-sm text-[var(--color-text-secondary)]">
                {statusTarget.nextStatus === 'suspended'
                  ? `Suspending ${statusTarget.pass.fullName}'s pass temporarily blocks gate scans until reactivated.`
                  : `Reactivating ${statusTarget.pass.fullName}'s pass restores gate entry and exit scanning.`}
              </p>
            )}

            <div>
              <label htmlFor="sp-status-reason" className="mb-1 block text-xs font-semibold text-[var(--color-text-primary)]">
                Reason / Note (Optional)
              </label>
              <textarea
                id="sp-status-reason"
                rows={3}
                maxLength={300}
                value={statusReason}
                onChange={(e) => setStatusReason(e.target.value)}
                className="w-full rounded-lg border border-[var(--color-border-strong)] p-2.5 text-sm"
                placeholder="Optional audit note for this status change..."
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="secondary"
                disabled={updatingStatus}
                onClick={() => {
                  setStatusTarget(null);
                  setStatusReason('');
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant={
                  statusTarget.nextStatus === 'revoked'
                    ? 'destructive'
                    : statusTarget.nextStatus === 'active'
                    ? 'success'
                    : 'primary'
                }
                loading={updatingStatus}
                onClick={() => void handleConfirmStatusChange()}
              >
                {statusTarget.nextStatus === 'revoked'
                  ? 'Confirm Revoke'
                  : statusTarget.nextStatus === 'suspended'
                  ? 'Confirm Suspend'
                  : 'Confirm Reactivate'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
