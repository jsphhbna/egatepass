import { useState, useEffect, useRef } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import {
  Save,
  Trash2,
  AlertTriangle,
  AlertCircle,
  Plus,
  Shield,
  Clock,
  Users,
  Database,
  CheckCircle,
  FileText,
  Lock,
  Camera,
  Car,
  KeyRound,
  ShieldAlert,
  Send,
  Smartphone,
  Radio,
  ArrowRight,
  BadgeCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button, Card, Input, Select, ConfirmModal, Modal, FormField, Skeleton } from '@/components/ui';
import { CampusCalendar } from '@/components/CampusCalendar';
import { PasswordResetCard } from '@/components/ChangePasswordCard';
import { AccountMfaCard } from '@/components/auth/AccountMfaCard';
import { DEFAULT_REJECTION_REASONS, normalizeVisitPurposes } from '@/lib/settingsDefaults';
import type { VisitPurposeOption } from '@/types';
import type { StandingPassPolicySettings } from '@/types/standingPass';
import { useAuth } from '@/hooks/useAuth';
import { isSuperAdmin } from '@/lib/permissions';
import { getAccessToken } from '@/services/auth';
import { DEFAULT_WORKING_HOURS, normalizeWorkingHours } from '@/lib/workingHours';
import { DEFAULT_RETENTION_POLICY, normalizeRetentionPolicy } from '@/lib/retentionPolicy';
import {
  DEFAULT_STANDING_PASS_POLICY,
  STANDING_PASS_VALIDITY_PRESETS,
  standingPassPolicySchema,
} from '@/lib/standingPass';
import {
  createRetentionInputValues,
  getRetentionInputError,
  validateRetentionInputs,
  type RetentionInputErrors,
  type RetentionInputField,
} from '@/lib/retentionInput';

export type PeakModeScope = 'off' | 'portal' | 'kiosk' | 'both';

const STANDING_PASS_PRESET_DAYS: readonly number[] = STANDING_PASS_VALIDITY_PRESETS
  .map((preset) => preset.days)
  .filter((days): days is number => typeof days === 'number');

function resolveStandingPassValidityPresetMode(days: number | null): string {
  if (days === null) return 'never';
  if (STANDING_PASS_PRESET_DAYS.includes(days)) return String(days);
  return 'custom';
}

function normalizeStandingPassPolicy(data: unknown): StandingPassPolicySettings {
  const root = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const nested =
    typeof root.standingPassPolicy === 'object' && root.standingPassPolicy !== null
      ? (root.standingPassPolicy as Record<string, unknown>)
      : {};
  const definedRoot = Object.fromEntries(
    Object.entries(root).filter(([, value]) => value !== undefined)
  );
  const source: Record<string, unknown> = { ...nested, ...definedRoot };

  const standingPassesEnabled =
    typeof source.standingPassesEnabled === 'boolean'
      ? source.standingPassesEnabled
      : DEFAULT_STANDING_PASS_POLICY.standingPassesEnabled;

  const rawValidity = 'standingPassDefaultValidityDays' in source
    ? source.standingPassDefaultValidityDays
    : undefined;
  const standingPassDefaultValidityDays =
    rawValidity === null
      ? null
      : typeof rawValidity === 'number' &&
          Number.isInteger(rawValidity) &&
          rawValidity >= 1 &&
          rawValidity <= 3650
        ? rawValidity
        : DEFAULT_STANDING_PASS_POLICY.standingPassDefaultValidityDays;

  const standingPassEnforceCampusHours =
    typeof source.standingPassEnforceCampusHours === 'boolean'
      ? source.standingPassEnforceCampusHours
      : DEFAULT_STANDING_PASS_POLICY.standingPassEnforceCampusHours;

  const standingPassMaxActivePerProfile =
    typeof source.standingPassMaxActivePerProfile === 'number' &&
    Number.isInteger(source.standingPassMaxActivePerProfile) &&
    source.standingPassMaxActivePerProfile >= 1 &&
    source.standingPassMaxActivePerProfile <= 5
      ? source.standingPassMaxActivePerProfile
      : DEFAULT_STANDING_PASS_POLICY.standingPassMaxActivePerProfile;

  return {
    standingPassesEnabled,
    standingPassDefaultValidityDays,
    standingPassEnforceCampusHours,
    standingPassMaxActivePerProfile,
  };
}

export function tryAcquireSettingsMutation(inFlightRef: { current: boolean }, busy: boolean): boolean {
  if (inFlightRef.current || busy) return false;
  inFlightRef.current = true;
  return true;
}

export const DEFAULT_VISITOR_INSTRUCTIONS: string[] = [
  'Follow the EARIST visitor dress code and campus policies.',
  'Bring a valid ID for identity verification at the gate.',
  'Keep your E-GatePass ready before approaching the entrance.',
  'This visitor pass is personal and non-transferable.',
  'Scan your E-GatePass when leaving the campus.',
];

export function AdminSettings() {
  const { role, userData } = useAuth();
  const [searchParams] = useSearchParams();
  const currentTab = searchParams.get('tab') || 'general';

  const canManageSecuritySettings = isSuperAdmin(role);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingStandingPassPolicy, setSavingStandingPassPolicy] = useState(false);
  const [purging, setPurging] = useState(false);
  const [calculatingPurge, setCalculatingPurge] = useState(false);

  const settingsBusy = saving || purging || calculatingPurge || savingStandingPassPolicy;
  const settingsMutationInFlightRef = useRef(false);

  const [standingPassPolicy, setStandingPassPolicy] = useState<StandingPassPolicySettings>(
    DEFAULT_STANDING_PASS_POLICY
  );
  const [standingPassValidityPreset, setStandingPassValidityPreset] = useState<string>(() =>
    resolveStandingPassValidityPresetMode(DEFAULT_STANDING_PASS_POLICY.standingPassDefaultValidityDays)
  );
  const [standingPassCustomDays, setStandingPassCustomDays] = useState<string>('90');
  const [standingPassPolicyError, setStandingPassPolicyError] = useState<string | null>(null);

  const [settings, setSettings] = useState({
    ...DEFAULT_RETENTION_POLICY,
    workingHours: DEFAULT_WORKING_HOURS,
    peakMode: 'off' as PeakModeScope,
    rejectionReasons: DEFAULT_REJECTION_REASONS,
    visitPurposes: [] as VisitPurposeOption[],
    visitorInstructions: DEFAULT_VISITOR_INSTRUCTIONS,
    globalRetentionFreeze: false,
    globalRetentionFreezeReason: '',
    globalRetentionFreezeUpdatedAt: null as string | null,
    allowEmergencyException: false,
    emergencyExceptionPolicyNote: '',
    emergencyRecordRetentionEnabled: true,
    emergencyRecordRetentionDays: '90',
    defaultExpectedGate: '',
    smsEmergencyTemplates: [
      { id: 'evacuation', title: 'Campus Evacuation', body: 'EMERGENCY: EARIST campus evacuation in progress. Please exit calmly via the nearest gate.' },
      { id: 'lockdown', title: 'Security Lockdown', body: 'SECURITY ALERT: EARIST campus is on lockdown. Remain in your current location until security clears the area.' },
      { id: 'weather', title: 'Weather Dismissal', body: 'ADVISORY: Campus activities are suspended due to severe weather. Please proceed to the exit gate to scan out.' },
      { id: 'general', title: 'General Security Notice', body: 'SECURITY NOTICE: Please report to the nearest campus security station or exit immediately.' },
    ],
    smsOverdueWarningTemplate: 'EARIST E-GatePass Notice: Campus visiting hours have ended (5:00 PM). If you have completed your visit, please proceed to the exit gate to scan your exit pass.',
    smsOverdueWarningEnabled: false,
    smsDailyCap: '500',
    smsGatewayConfigured: false,
    securityInfo: {
      turnstileSiteKeyConfigured: false,
      turnstileVerifierConfigured: false,
      turnstileFullyVerified: false,
      biometricStorageRetired: true,
    },
  });
  const [retentionInputs, setRetentionInputs] = useState(() => createRetentionInputValues(DEFAULT_RETENTION_POLICY));
  const [retentionErrors, setRetentionErrors] = useState<RetentionInputErrors>({});

  const [newPurpose, setNewPurpose] = useState('');
  const [newInstruction, setNewInstruction] = useState('');
  const [retentionOverrideReason, setRetentionOverrideReason] = useState('');
  
  // Modals state
  const [showPeakModeConfirm, setShowPeakModeConfirm] = useState(false);
  const [pendingPeakMode, setPendingPeakMode] = useState<PeakModeScope | null>(null);
  const [showPurgeConfirm, setShowPurgeConfirm] = useState(false);
  const [purgeEligibleCount, setPurgeEligibleCount] = useState<number | null>(null);
  const [purgePhotoRetentionDays, setPurgePhotoRetentionDays] = useState<number | null>(null);
  const [purgeIdRetentionDays, setPurgeIdRetentionDays] = useState<number | null>(null);
  const [showOverridePurgeModal, setShowOverridePurgeModal] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideCategories, setOverrideCategories] = useState<string[]>(['photo', 'id', 'vehicle_photo']);
  const [isExecutingOverride, setIsExecutingOverride] = useState(false);

  const [showResetModal, setShowResetModal] = useState(false);
  const [resetConfirmationInput, setResetConfirmationInput] = useState('');
  const [isResetting, setIsResetting] = useState(false);

  // SMS Gateway Test State & Overdue Dispatch State
  const [testPhone, setTestPhone] = useState('');
  const [testSmsSending, setTestSmsSending] = useState(false);
  const [testSmsStatus, setTestSmsStatus] = useState<{
    state: 'idle' | 'accepted' | 'failed' | 'unknown';
    message: string;
    details?: string;
  }>({ state: 'idle', message: '' });

  const [overdueRecipientsLoading, setOverdueRecipientsLoading] = useState(false);
  const [overdueRecipients, setOverdueRecipients] = useState<any[] | null>(null);
  const [overdueUniqueCount, setOverdueUniqueCount] = useState<number>(0);
  const [overdueDispatching, setOverdueDispatching] = useState(false);
  const [overdueDispatchStatus, setOverdueDispatchStatus] = useState<{
    state: 'idle' | 'accepted' | 'failed';
    message: string;
  }>({ state: 'idle', message: '' });

  async function handleSendTestSms() {
    if (!testPhone.trim()) {
      toast.error('Please enter a Philippine mobile number for the test.');
      return;
    }
    setTestSmsSending(true);
    setTestSmsStatus({ state: 'idle', message: '' });
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/sms/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'test',
          testNumber: testPhone.trim(),
          message: 'EARIST E-GatePass test message sent via your spare Android SMS Gateway.',
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success('Test SMS accepted by Gateway and queued for dispatch! Physical delivery depends on SIM and network.');
        setTestSmsStatus({
          state: 'accepted',
          message: 'Accepted by Gateway (Queued for Android SIM Dispatch)',
          details: data?.transactionId ? `Tx ID: ${data.transactionId}` : undefined,
        });
      } else {
        const errMsg = data?.message || data?.error || 'Failed to dispatch test SMS. Verify your Android app is running.';
        toast.error(errMsg);
        setTestSmsStatus({
          state: data?.status === 'unknown' ? 'unknown' : 'failed',
          message: data?.status === 'unknown' ? 'Gateway Request Timed Out (Status Unknown)' : 'Gateway Dispatch Failed',
          details: errMsg,
        });
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Error communicating with SMS backend.';
      toast.error(errMsg);
      setTestSmsStatus({
        state: 'failed',
        message: 'Network Communication Error',
        details: errMsg,
      });
    } finally {
      setTestSmsSending(false);
    }
  }

  async function handleFetchOverdueRecipients() {
    setOverdueRecipientsLoading(true);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/sms/recipients?type=overdue', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setOverdueRecipients(data?.recipients || []);
        setOverdueUniqueCount(data?.uniqueRecipientCount ?? data?.count ?? 0);
        toast.info(`Found ${data?.count || 0} overdue visitors (${data?.uniqueRecipientCount || 0} unique phone numbers).`);
      } else {
        toast.error(data?.message || data?.error || 'Failed to fetch overdue recipients.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Error fetching overdue recipients.');
    } finally {
      setOverdueRecipientsLoading(false);
    }
  }

  async function handleDispatchOverdueWarnings() {
    if (!settings.smsOverdueWarningTemplate.trim()) {
      toast.error('Overdue warning SMS message template cannot be empty.');
      return;
    }
    setOverdueDispatching(true);
    setOverdueDispatchStatus({ state: 'idle', message: '' });
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/sms/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'overdue',
          message: settings.smsOverdueWarningTemplate.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(`Overdue notices accepted: ${data.acceptedCount} queued by gateway for SIM dispatch (${data.failedCount || 0} failed).`);
        setOverdueDispatchStatus({
          state: 'accepted',
          message: `Accepted by Gateway: ${data.acceptedCount} queued for Android SIM dispatch (${data.failedCount || 0} failed). Note: Confirms gateway queueing, not physical SIM delivery.`,
        });
        handleFetchOverdueRecipients();
      } else {
        const errMsg = data?.message || data?.error || 'Failed to dispatch overdue notices.';
        toast.error(errMsg);
        setOverdueDispatchStatus({
          state: 'failed',
          message: errMsg,
        });
      }
    } catch (err: any) {
      toast.error(err?.message || 'Network error dispatching overdue warnings.');
      setOverdueDispatchStatus({
        state: 'failed',
        message: err?.message || 'Network error dispatching overdue warnings.',
      });
    } finally {
      setOverdueDispatching(false);
    }
  }

  async function handleReturnToZero() {
    if (resetConfirmationInput !== 'DELETE ALL OPERATIONAL DATA') {
      toast.error('Confirmation phrase does not match.');
      return;
    }
    setIsResetting(true);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/settings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'return_to_zero',
          confirmationPhrase: 'DELETE ALL OPERATIONAL DATA',
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data?.storage?.verifiedEmpty) {
        throw new Error(data?.message || data?.error || 'System reset failed completion verification.');
      }
      toast.success('System has been reset to zero. All operational data has been purged.');
      setShowResetModal(false);
      setResetConfirmationInput('');
      window.location.reload();
    } catch (err: any) {
      console.error('System reset error:', err);
      toast.error(err.message || 'System reset failed.');
    } finally {
      setIsResetting(false);
    }
  }

  async function loadSettings(options?: { background?: boolean }): Promise<{ ok: boolean; error?: string }> {
    const isBackground = Boolean(options?.background);
    if (!isBackground) {
      setLoading(true);
      setLoadError(null);
    }
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/admin/settings', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        const data = await res.json();
        const retentionPolicy = normalizeRetentionPolicy(data);
        const rawScope = data.peakModeScope;
        const peakScope: PeakModeScope = (['off', 'portal', 'kiosk', 'both'].includes(rawScope)
          ? rawScope
          : (data.peakMode ? 'both' : 'off')) as PeakModeScope;
        const loadedRejectionReasons = Array.isArray(data.rejectionReasons)
          ? data.rejectionReasons
              .filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0)
              .map((r: string) => r.trim())
          : DEFAULT_REJECTION_REASONS;
        setSettings({
          ...retentionPolicy,
          workingHours: normalizeWorkingHours(data.workingHours),
          peakMode: peakScope,
          rejectionReasons: loadedRejectionReasons,
          visitPurposes: normalizeVisitPurposes(data.visitPurposes),
          visitorInstructions: Array.isArray(data.visitorInstructions) && data.visitorInstructions.length > 0
            ? data.visitorInstructions
            : DEFAULT_VISITOR_INSTRUCTIONS,
          globalRetentionFreeze: Boolean(data.globalRetentionFreeze),
          globalRetentionFreezeReason: typeof data.globalRetentionFreezeReason === 'string' ? data.globalRetentionFreezeReason : '',
          globalRetentionFreezeUpdatedAt: typeof data.globalRetentionFreezeUpdatedAt === 'string' ? data.globalRetentionFreezeUpdatedAt : null,
          allowEmergencyException: Boolean(data.allowEmergencyException),
          emergencyExceptionPolicyNote: typeof data.emergencyExceptionPolicyNote === 'string' ? data.emergencyExceptionPolicyNote : '',
          emergencyRecordRetentionEnabled: typeof data.emergencyRecordRetentionEnabled === 'boolean' ? data.emergencyRecordRetentionEnabled : true,
          emergencyRecordRetentionDays: String(typeof data.emergencyRecordRetentionDays === 'number' ? data.emergencyRecordRetentionDays : 90),
          defaultExpectedGate: typeof data.defaultExpectedGate === 'string' ? data.defaultExpectedGate : '',
          smsEmergencyTemplates: Array.isArray(data.smsEmergencyTemplates) ? data.smsEmergencyTemplates : [
            { id: 'evacuation', title: 'Campus Evacuation', body: 'EMERGENCY: EARIST campus evacuation in progress. Please exit calmly via the nearest gate.' },
            { id: 'lockdown', title: 'Security Lockdown', body: 'SECURITY ALERT: EARIST campus is on lockdown. Remain in your current location until security clears the area.' },
            { id: 'weather', title: 'Weather Dismissal', body: 'ADVISORY: Campus activities are suspended due to severe weather. Please proceed to the exit gate to scan out.' },
            { id: 'general', title: 'General Security Notice', body: 'SECURITY NOTICE: Please report to the nearest campus security station or exit immediately.' },
          ],
          smsOverdueWarningTemplate: typeof data.smsOverdueWarningTemplate === 'string' ? data.smsOverdueWarningTemplate : 'EARIST E-GatePass Notice: Campus visiting hours have ended (5:00 PM). If you have completed your visit, please proceed to the exit gate to scan your exit pass.',
          smsOverdueWarningEnabled: Boolean(data.smsOverdueWarningEnabled),
          smsDailyCap: String(typeof data.smsDailyCap === 'number' ? data.smsDailyCap : 500),
          smsGatewayConfigured: Boolean(data.smsGatewayConfigured),
          securityInfo: {
            turnstileSiteKeyConfigured: Boolean(data.security?.turnstileSiteKeyConfigured),
            turnstileVerifierConfigured: Boolean(data.security?.turnstileVerifierConfigured),
            turnstileFullyVerified: Boolean(data.security?.turnstileFullyVerified),
            biometricStorageRetired: data.security?.biometricStorageRetired !== false,
          },
        });
        setRetentionInputs(createRetentionInputValues(retentionPolicy));
        const loadedStandingPolicy = normalizeStandingPassPolicy(data);
        const loadedPresetMode = resolveStandingPassValidityPresetMode(
          loadedStandingPolicy.standingPassDefaultValidityDays
        );
        setStandingPassPolicy(loadedStandingPolicy);
        setStandingPassValidityPreset(loadedPresetMode);
        if (loadedPresetMode === 'custom' && loadedStandingPolicy.standingPassDefaultValidityDays !== null) {
          setStandingPassCustomDays(String(loadedStandingPolicy.standingPassDefaultValidityDays));
        }
        setStandingPassPolicyError(null);
        setLoadError(null);
        return { ok: true };
      } else {
        const errorData = await res.json().catch(() => null) as { message?: string; error?: string } | null;
        const errMsg = errorData?.message || errorData?.error || `Failed to load settings (HTTP ${res.status})`;
        if (!isBackground) {
          setLoadError(errMsg);
          toast.error(errMsg);
        }
        return { ok: false, error: errMsg };
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Network failure loading system settings';
      console.error(err);
      if (!isBackground) {
        setLoadError(errMsg);
        toast.error(errMsg);
      }
      return { ok: false, error: errMsg };
    } finally {
      if (!isBackground) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    void loadSettings();
  }, []);

  async function handleSave() {
    if (settingsMutationInFlightRef.current || settingsBusy) return;
    settingsMutationInFlightRef.current = true;
    setSaveError(null);
    try {
      const retentionValidation = canManageSecuritySettings
        ? validateRetentionInputs(retentionInputs)
        : null;
      if (retentionValidation && !retentionValidation.success) {
        setRetentionErrors(retentionValidation.errors);
        const msg = 'Correct the highlighted retention settings before saving.';
        setSaveError(msg);
        toast.error(msg);
        return;
      }
      setRetentionErrors({});
      if (settings.workingHours.start >= settings.workingHours.end) {
        const msg = 'Campus opening time must be earlier than closing time.';
        setSaveError(msg);
        toast.error(msg);
        return;
      }
      const missingPrompt = settings.visitPurposes.find((purpose) => purpose.requiresDetails && purpose.detailPrompt.trim().length < 3);
      if (missingPrompt) {
        const msg = `Add an instruction for “${missingPrompt.label}” before saving.`;
        setSaveError(msg);
        toast.error(msg);
        return;
      }
      const parsedEmergencyDays = Number(settings.emergencyRecordRetentionDays || '90');
      if (
        canManageSecuritySettings &&
        (!Number.isInteger(parsedEmergencyDays) || parsedEmergencyDays < 30 || parsedEmergencyDays > 365)
      ) {
        const msg = 'Emergency gate records retention period must be a whole number between 30 and 365 days.';
        setSaveError(msg);
        toast.error(msg);
        return;
      }
      if (
        canManageSecuritySettings &&
        settings.globalRetentionFreeze &&
        settings.globalRetentionFreezeReason.trim().length < 5
      ) {
        const msg = 'Provide a Global Retention Freeze reason of at least 5 characters before saving.';
        setSaveError(msg);
        toast.error(msg);
        return;
      }
      setSaving(true);
      const operationalSettings = {
        peakMode: settings.peakMode,
        rejectionReasons: settings.rejectionReasons,
        visitPurposes: settings.visitPurposes.map((purpose) => ({
          ...purpose,
          detailPrompt: purpose.requiresDetails ? purpose.detailPrompt.trim() : '',
        })),
        visitorInstructions: settings.visitorInstructions.map((i) => i.trim()).filter(Boolean),
        smsEmergencyTemplates: settings.smsEmergencyTemplates,
        smsOverdueWarningTemplate: settings.smsOverdueWarningTemplate.trim(),
        smsOverdueWarningEnabled: settings.smsOverdueWarningEnabled,
        smsDailyCap: Math.max(1, Math.min(5000, Number(settings.smsDailyCap) || 500)),
      };
      const settingsToSave = canManageSecuritySettings
        ? {
            ...operationalSettings,
            workingHours: settings.workingHours,
            ...retentionValidation?.data,
            automaticCleanupEnabled: settings.automaticCleanupEnabled,
            photoRetentionEnabled: settings.photoRetentionEnabled,
            idRetentionEnabled: settings.idRetentionEnabled,
            vehiclePhotoRetentionEnabled: settings.vehiclePhotoRetentionEnabled,
            visitorRetentionEnabled: settings.visitorRetentionEnabled,
            returningProfileRetentionEnabled: settings.returningProfileRetentionEnabled,
            vehiclePhotoRetentionDays: Number(retentionInputs.vehiclePhotoRetentionDays || 30),
            returningProfileRetentionDays: Number(retentionInputs.returningProfileRetentionDays || 30),
            emergencyRecordRetentionEnabled: settings.emergencyRecordRetentionEnabled,
            emergencyRecordRetentionDays: parsedEmergencyDays,
            globalRetentionFreeze: settings.globalRetentionFreeze,
            globalRetentionFreezeReason: settings.globalRetentionFreeze
              ? settings.globalRetentionFreezeReason.trim()
              : null,
            allowEmergencyException: settings.allowEmergencyException,
            emergencyExceptionPolicyNote: settings.emergencyExceptionPolicyNote.trim() || null,
            defaultExpectedGate: settings.defaultExpectedGate.trim() || null,
            overrideReason: retentionOverrideReason.trim() || undefined,
          }
        : operationalSettings;
      const token = await getAccessToken();
      if (!token) throw new Error('Your session has expired. Please sign in again.');
      const response = await fetch('/api/update-settings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(settingsToSave),
      });
      const result = await response.json().catch(() => null) as {
        error?: string;
        message?: string;
        details?: Array<{ path?: Array<string | number>; message?: string }>;
      } | null;
      if (!response.ok) {
        const firstIssue = Array.isArray(result?.details) ? result.details[0] : undefined;
        const issueDetail = firstIssue?.message
          ? (firstIssue.path?.length ? `${firstIssue.path.join('.')}: ${firstIssue.message}` : firstIssue.message)
          : null;
        throw new Error(issueDetail || result?.message || result?.error || `Failed to save settings (HTTP ${response.status})`);
      }
      setSaveError(null);
      toast.success('Settings saved successfully');
      setRetentionOverrideReason('');
      const refreshed = await loadSettings({ background: true });
      if (!refreshed.ok && refreshed.error) {
        const refreshMsg = `Settings saved, but reloading latest configuration failed: ${refreshed.error}`;
        setSaveError(refreshMsg);
        toast.warning(refreshMsg);
      }
    } catch (err) {
      console.error(err);
      const errMsg = err instanceof Error && err.message ? err.message : 'Failed to save settings';
      setSaveError(errMsg);
      toast.error(errMsg);
    } finally {
      setSaving(false);
      settingsMutationInFlightRef.current = false;
    }
  }

  async function handleSaveStandingPassPolicy() {
    if (!canManageSecuritySettings) {
      const msg = 'Only a Super Admin can update Standing / Frequent Visitor Pass policy.';
      setStandingPassPolicyError(msg);
      toast.error(msg);
      return;
    }
    if (settingsMutationInFlightRef.current || settingsBusy) return;

    let resolvedValidityDays: number | null;
    if (standingPassValidityPreset === 'never') {
      resolvedValidityDays = null;
    } else if (standingPassValidityPreset === 'custom') {
      const trimmed = standingPassCustomDays.trim();
      const parsedDays = Number(trimmed);
      if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
        const msg = 'Custom default validity must be a whole number between 1 and 3,650 days.';
        setStandingPassPolicyError(msg);
        toast.error(msg);
        return;
      }
      resolvedValidityDays = parsedDays;
    } else {
      resolvedValidityDays = Number(standingPassValidityPreset);
    }

    const validation = standingPassPolicySchema.safeParse({
      standingPassesEnabled: standingPassPolicy.standingPassesEnabled,
      standingPassDefaultValidityDays: resolvedValidityDays,
      standingPassEnforceCampusHours: standingPassPolicy.standingPassEnforceCampusHours,
      standingPassMaxActivePerProfile: standingPassPolicy.standingPassMaxActivePerProfile,
    });

    if (!validation.success) {
      const msg = validation.error.issues[0]?.message || 'Invalid standing pass policy settings.';
      setStandingPassPolicyError(msg);
      toast.error(msg);
      return;
    }

    settingsMutationInFlightRef.current = true;
    setSavingStandingPassPolicy(true);
    setStandingPassPolicyError(null);

    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      const response = await fetch('/api/admin/settings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'save_standing_pass_settings',
          ...validation.data,
        }),
      });

      const result = (await response.json().catch(() => null)) as
        | ({
            error?: string;
            message?: string;
            details?: Array<{ path?: Array<string | number>; message?: string }>;
          } & Partial<StandingPassPolicySettings>)
        | null;

      if (!response.ok) {
        const firstIssue = Array.isArray(result?.details) ? result.details[0] : undefined;
        const issueDetail = firstIssue?.message
          ? firstIssue.path?.length
            ? `${firstIssue.path.join('.')}: ${firstIssue.message}`
            : firstIssue.message
          : null;
        throw new Error(
          issueDetail ||
            result?.message ||
            result?.error ||
            `Failed to save standing pass policy (HTTP ${response.status})`
        );
      }

      const savedPolicy = normalizeStandingPassPolicy(result ?? validation.data);
      const savedPresetMode = resolveStandingPassValidityPresetMode(
        savedPolicy.standingPassDefaultValidityDays
      );
      setStandingPassPolicy(savedPolicy);
      setStandingPassValidityPreset(savedPresetMode);
      if (savedPresetMode === 'custom' && savedPolicy.standingPassDefaultValidityDays !== null) {
        setStandingPassCustomDays(String(savedPolicy.standingPassDefaultValidityDays));
      }
      setStandingPassPolicyError(null);
      toast.success('Standing / Frequent Visitor Pass policy saved successfully');

      const refreshed = await loadSettings({ background: true });
      if (!refreshed.ok && refreshed.error) {
        const refreshMsg = `Standing pass policy saved, but reloading latest configuration failed: ${refreshed.error}`;
        setStandingPassPolicyError(refreshMsg);
        toast.warning(refreshMsg);
      }
    } catch (err) {
      console.error(err);
      const errMsg =
        err instanceof Error && err.message ? err.message : 'Failed to save standing pass policy';
      setStandingPassPolicyError(errMsg);
      toast.error(errMsg);
    } finally {
      setSavingStandingPassPolicy(false);
      settingsMutationInFlightRef.current = false;
    }
  }

  function addPurpose() {
    if (settingsBusy) return;
    const purpose = newPurpose.trim();
    if (!purpose) return;
    if (purpose.length < 3) {
      toast.error('Purpose must be at least 3 characters');
      return;
    }
    if (settings.visitPurposes.some((item) => item.label.toLocaleLowerCase() === purpose.toLocaleLowerCase())) {
      toast.error('Purpose already exists');
      return;
    }
    setSettings((previous) => ({
      ...previous,
      visitPurposes: [...previous.visitPurposes, { label: purpose, requiresDetails: false, detailPrompt: '' }],
    }));
    setNewPurpose('');
  }

  function removePurpose(purpose: string) {
    if (settingsBusy) return;
    setSettings((previous) => ({
      ...previous,
      visitPurposes: previous.visitPurposes.filter((item) => item.label !== purpose),
    }));
  }

  function togglePurposeDetails(label: string) {
    if (settingsBusy) return;
    setSettings((previous) => ({
      ...previous,
      visitPurposes: previous.visitPurposes.map((purpose) => purpose.label === label
        ? {
            ...purpose,
            requiresDetails: !purpose.requiresDetails,
            detailPrompt: !purpose.requiresDetails && !purpose.detailPrompt
              ? 'What should the visitor specify?'
              : purpose.detailPrompt,
          }
        : purpose),
    }));
  }

  function updatePurposePrompt(label: string, detailPrompt: string) {
    if (settingsBusy) return;
    setSettings((previous) => ({
      ...previous,
      visitPurposes: previous.visitPurposes.map((purpose) => purpose.label === label
        ? { ...purpose, detailPrompt }
        : purpose),
    }));
  }

  function addInstruction() {
    if (settingsBusy) return;
    const instruction = newInstruction.trim();
    if (!instruction) return;
    if (instruction.length < 3 || instruction.length > 180) {
      toast.error('Instruction must be between 3 and 180 characters');
      return;
    }
    if (settings.visitorInstructions.length >= 8) {
      toast.error('Maximum of 8 instructions allowed');
      return;
    }
    setSettings((prev) => ({
      ...prev,
      visitorInstructions: [...prev.visitorInstructions, instruction],
    }));
    setNewInstruction('');
  }

  function removeInstruction(index: number) {
    if (settingsBusy) return;
    if (settings.visitorInstructions.length <= 1) {
      toast.error('At least one visitor instruction is required');
      return;
    }
    setSettings((prev) => ({
      ...prev,
      visitorInstructions: prev.visitorInstructions.filter((_, i) => i !== index),
    }));
  }

  function updateInstruction(index: number, text: string) {
    if (settingsBusy) return;
    setSettings((prev) => ({
      ...prev,
      visitorInstructions: prev.visitorInstructions.map((item, i) => (i === index ? text : item)),
    }));
  }

  // ============================================================
  // PURGE IMAGES
  // ============================================================
  async function handlePurgeClick() {
    if (settingsMutationInFlightRef.current || settingsBusy) return;
    settingsMutationInFlightRef.current = true;
    setCalculatingPurge(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');

      let currentCursor: string | null = null;
      let snapshotAt: string | null = null;
      let hasMore = true;
      let totalVisitorsAffected = 0;
      let iterations = 0;
      const MAX_DRY_RUN_BATCHES = 10;
      let photoDays = settings.photoRetentionDays ?? 7;
      let idDays = settings.idRetentionDays ?? 30;

      while (hasMore && iterations < MAX_DRY_RUN_BATCHES) {
        iterations++;
        const payload: { dryRun: boolean; cursor?: string; snapshotAt?: string } = { dryRun: true };
        if (currentCursor) payload.cursor = currentCursor;
        if (snapshotAt) payload.snapshotAt = snapshotAt;

        const res = await fetch('/api/purge-images', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          throw new Error('Could not check which images are ready for deletion');
        }

        const data = await res.json() as {
          result?: string;
          frozen?: boolean;
          freezeReason?: string | null;
          visitorsAffected: number;
          eligibleEvidenceCount?: number;
          retentionDays?: number;
          photoRetentionDays?: number;
          idRetentionDays?: number;
          hasMore: boolean;
          nextCursor?: string | null;
          snapshotAt?: string;
        };

        if (data.frozen || data.result === 'frozen') {
          toast.warning(`Global Institutional Retention Freeze is active (${data.freezeReason || 'No reason recorded'}). All purges are suspended.`);
          return;
        }

        totalVisitorsAffected += data.visitorsAffected ?? 0;
        photoDays = data.photoRetentionDays ?? photoDays;
        idDays = data.idRetentionDays ?? idDays;
        if (!snapshotAt && data.snapshotAt) {
          snapshotAt = data.snapshotAt;
        }

        hasMore = Boolean(data.hasMore && data.nextCursor);
        currentCursor = data.nextCursor || null;

        if ((data.eligibleEvidenceCount ?? 0) === 0 && !data.nextCursor) {
          break;
        }
      }

      setPurgeEligibleCount(totalVisitorsAffected);
      setPurgePhotoRetentionDays(photoDays);
      setPurgeIdRetentionDays(idDays);
      setShowPurgeConfirm(true);
    } catch (err) {
      console.error('Dry run failed', err);
      toast.error('Could not calculate purge impact');
    } finally {
      setCalculatingPurge(false);
      settingsMutationInFlightRef.current = false;
    }
  }

  async function executeOverridePurge() {
    if (!overrideReason.trim() || overrideReason.trim().length < 10) {
      toast.error('Audit reason of at least 10 characters is required for override.');
      return;
    }
    if (overrideCategories.length === 0) {
      toast.error('Select at least one category to override.');
      return;
    }
    setIsExecutingOverride(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');

      let currentCursor: string | null = null;
      let snapshotAt: string | null = null;
      let hasMore = true;
      let totalSuccess = 0;
      let totalFailed = 0;
      let batchIterations = 0;
      const MAX_BATCHES = 50; // Guard against unbounded loops (2500 candidates max per user action)

      while (hasMore && batchIterations < MAX_BATCHES) {
        batchIterations++;
        const payload: {
          dryRun: boolean;
          cursor?: string;
          snapshotAt?: string;
          override: { reason: string; categories: string[] };
        } = {
          dryRun: false,
          override: {
            reason: overrideReason.trim(),
            categories: overrideCategories,
          },
        };
        if (currentCursor) payload.cursor = currentCursor;
        if (snapshotAt) payload.snapshotAt = snapshotAt;

        const res = await fetch('/api/purge-images', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Override purge failed on batch ${batchIterations}: ${res.status} - ${text}`);
        }

        const data = await res.json() as {
          result?: string;
          frozen?: boolean;
          freezeReason?: string | null;
          successCount: number;
          failedCount: number;
          hasMore: boolean;
          nextCursor?: string | null;
          snapshotAt?: string;
        };

        if (data.frozen || data.result === 'frozen') {
          toast.warning(`Override blocked: Global Institutional Retention Freeze is active (${data.freezeReason || 'No reason recorded'}).`);
          setShowOverridePurgeModal(false);
          return;
        }

        totalSuccess += data.successCount;
        totalFailed += data.failedCount;
        if (!snapshotAt && data.snapshotAt) {
          snapshotAt = data.snapshotAt;
        }

        hasMore = Boolean(data.hasMore && data.nextCursor);
        currentCursor = data.nextCursor || null;

        if (data.successCount === 0 && data.failedCount === 0 && !data.nextCursor) {
          break;
        }
      }

      toast.success(hasMore
        ? `Superadmin override purge processed ${totalSuccess} evidence records. More records remain; run another override batch when ready.`
        : `Superadmin override purge completed: ${totalSuccess} evidence records permanently deleted with audit logging.`);
      setShowOverridePurgeModal(false);
      setOverrideReason('');
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || 'Override purge failed');
    } finally {
      setIsExecutingOverride(false);
    }
  }

  async function executePurge() {
    if (settingsMutationInFlightRef.current || settingsBusy) return;
    settingsMutationInFlightRef.current = true;
    setPurging(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');

      let currentCursor: string | null = null;
      let snapshotAt: string | null = null;
      let hasMore = true;
      let totalSuccess = 0;
      let totalFailed = 0;
      let totalVisitorsAffected = 0;
      let batchIterations = 0;
      const MAX_BATCHES = 50; // Guard against unbounded loops (50 * 50 = 2500 candidates max per user action)

      while (hasMore && batchIterations < MAX_BATCHES) {
        batchIterations++;
        const payload: { dryRun: boolean; cursor?: string; snapshotAt?: string } = { dryRun: false };
        if (currentCursor) payload.cursor = currentCursor;
        if (snapshotAt) payload.snapshotAt = snapshotAt;

        const res = await fetch('/api/purge-images', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Purge failed on batch ${batchIterations}: ${res.status} - ${text}`);
        }

        const data = await res.json() as {
          result?: string;
          frozen?: boolean;
          freezeReason?: string | null;
          successCount: number;
          failedCount: number;
          visitorsAffected?: number;
          orphanDeletedCount?: number;
          orphanFailedCount?: number;
          hasMore: boolean;
          nextCursor?: string | null;
          snapshotAt?: string;
        };

        if (data.frozen || data.result === 'frozen') {
          toast.warning(`Purge aborted: Global Institutional Retention Freeze is active (${data.freezeReason || 'No reason recorded'}).`);
          setShowPurgeConfirm(false);
          return;
        }

        totalSuccess += data.successCount;
        totalFailed += data.failedCount + (data.orphanFailedCount || 0);
        totalVisitorsAffected += data.visitorsAffected || 0;
        if (!snapshotAt && data.snapshotAt) {
          snapshotAt = data.snapshotAt;
        }

        hasMore = Boolean(data.hasMore && data.nextCursor);
        currentCursor = data.nextCursor || null;

        if (data.successCount === 0 && data.failedCount === 0 && !data.nextCursor) {
          break;
        }
      }

      if (totalFailed > 0) {
        throw new Error(
          `Images were deleted for ${totalSuccess} records (${totalVisitorsAffected} visitor${totalVisitorsAffected === 1 ? '' : 's'}), but ${totalFailed} could not be completed. The failed records were not marked as deleted. Please try again.`
        );
      }

      toast.success(hasMore
        ? `Images deleted for ${totalSuccess} records (${totalVisitorsAffected} visitors). More eligible records remain; run another confirmed batch when ready.`
        : `Images deleted for ${totalSuccess} records (${totalVisitorsAffected} visitor${totalVisitorsAffected === 1 ? '' : 's'}). All eligible evidence purged.`);
      setShowPurgeConfirm(false);
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || 'Purge failed');
    } finally {
      setPurging(false);
      settingsMutationInFlightRef.current = false;
    }
  }

  function handleRetentionDaysChange(field: RetentionInputField, value: string) {
    setRetentionInputs((current) => ({ ...current, [field]: value }));
    if (retentionErrors[field]) {
      setRetentionErrors((current) => ({
        ...current,
        [field]: getRetentionInputError(field, value),
      }));
    }
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6" role="status" aria-label="Loading system settings" aria-busy="true">
        <div className="space-y-2">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-4 w-96 max-w-full" />
        </div>
        <div className="flex gap-2 border-b border-[var(--color-border)] pb-2">
          <Skeleton className="h-9 w-28 rounded-lg" />
          <Skeleton className="h-9 w-32 rounded-lg" />
          <Skeleton className="h-9 w-28 rounded-lg" />
          <Skeleton className="h-9 w-36 rounded-lg" />
        </div>
        <div className="grid gap-6">
          <Card className="p-6 space-y-6">
            <div className="space-y-2">
              <Skeleton className="h-5 w-44" />
              <Skeleton className="h-3.5 w-72 max-w-full" />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Skeleton className="h-3 w-28" />
                <Skeleton className="h-10 w-full rounded-md" />
              </div>
              <div className="space-y-2">
                <Skeleton className="h-3 w-32" />
                <Skeleton className="h-10 w-full rounded-md" />
              </div>
            </div>
            <div className="space-y-3 pt-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-12 w-full rounded-md" />
              <Skeleton className="h-12 w-full rounded-md" />
            </div>
          </Card>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-[var(--color-text-primary)]">System Settings</h1>
          <p className="text-sm text-[var(--color-text-secondary)]">Configure policies, campus calendar, and data retention</p>
        </div>
        <Card className="p-8 text-center border-[var(--color-danger)]">
          <AlertTriangle className="mx-auto h-12 w-12 text-[var(--color-danger)] mb-4" />
          <h2 className="text-lg font-bold text-[var(--color-text-primary)] mb-2">Unable to Load System Settings</h2>
          <p className="text-sm text-[var(--color-text-secondary)] max-w-md mx-auto mb-6">
            Authoritative system settings could not be retrieved from the server ({loadError}). Editable defaults have been locked to prevent accidental overwrite of production configuration.
          </p>
          <Button onClick={() => void loadSettings()}>
            Retry Loading Settings
          </Button>
        </Card>
      </div>
    );
  }

  const showSaveButton = ['general', 'visitor_ux', 'sms_alerts', 'security', 'retention'].includes(currentTab);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[var(--color-text-primary)]">
            System Settings
          </h1>
          <p className="text-sm text-[var(--color-text-secondary)]">
            Configure campus policies, access hours, visitor experience, and privacy retention
          </p>
        </div>
        {showSaveButton && (
          <Button
            onClick={handleSave}
            disabled={settingsBusy}
            loading={saving}
            icon={<Save className="h-4 w-4" />}
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </Button>
        )}
      </div>

      {saveError && (
        <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-light)] px-4 py-3 text-xs text-[var(--color-danger-dark)]">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0 text-[var(--color-danger)]" />
          <span className="font-medium">{saveError}</span>
        </div>
      )}

      {/* Settings Categories Navigation Bar */}
      <nav aria-label="Settings categories" className="flex flex-wrap gap-2 pb-2 border-b border-[var(--color-border)]">
        {[
          { id: 'general', label: 'General', to: '/admin/settings?tab=general' },
          { id: 'calendar', label: 'Campus Calendar', to: '/admin/settings?tab=calendar' },
          { id: 'visitor_ux', label: 'Visitor Experience', to: '/admin/settings?tab=visitor_ux' },
          { id: 'sms_alerts', label: 'SMS & Alerts', to: '/admin/settings?tab=sms_alerts' },
          { id: 'security', label: 'Security & Privacy', to: '/admin/settings?tab=security' },
          { id: 'retention', label: 'Data Retention', to: '/admin/settings?tab=retention' },
          { id: 'personal', label: 'Personal Profile', to: '/admin/settings?tab=personal' },
        ].map((tab) => {
          const isActive = currentTab === tab.id;
          return (
            <Link
              key={tab.id}
              to={tab.to}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors no-underline ${
                isActive
                  ? 'bg-[#7A0A0A] text-white shadow-xs'
                  : 'bg-[var(--color-surface-subtle)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]'
              }`}
            >
              <span>{tab.label}</span>
            </Link>
          );
        })}
      </nav>

      {/* ===================== TAB: GENERAL SYSTEM ===================== */}
      {currentTab === 'general' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-4 rounded-xl border border-blue-200 bg-blue-50 text-blue-950 gap-4 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="h-9 w-9 rounded-lg bg-[#7A0A0A] text-white flex items-center justify-center shrink-0">
                <Smartphone className="h-5 w-5" />
              </div>
              <div>
                <p className="font-bold text-sm text-slate-900">SMS Gateway & Automated Visitor Alerts</p>
                <p className="text-xs text-slate-700">Configure your spare Android phone gateway, overdue visitor exit texts, and emergency roll call broadcast settings.</p>
              </div>
            </div>
            <Link
              to="/admin/settings?tab=sms_alerts"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#7A0A0A] text-white text-xs font-bold hover:bg-[#600808] transition-colors whitespace-nowrap no-underline shadow-xs shrink-0"
            >
              <span>Open SMS & Alerts Settings</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
          <Card className="p-6">
            <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Campus Access Hours</h2>
            <p className="mb-5 mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
              Gate passes use these operating hours for the selected visit date in Asia/Manila. Only a Super Admin can change this global policy.
            </p>
            <div className="grid gap-4 sm:grid-cols-2 max-w-xl">
              <div>
                <label htmlFor="working-hours-start" className="mb-2 block text-sm font-medium text-[var(--color-text-primary)]">Opens</label>
                <Input
                  id="working-hours-start"
                  type="time"
                  value={settings.workingHours.start}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(event) => setSettings((current) => ({
                    ...current,
                    workingHours: { ...current.workingHours, start: event.target.value },
                  }))}
                />
              </div>
              <div>
                <label htmlFor="working-hours-end" className="mb-2 block text-sm font-medium text-[var(--color-text-primary)]">Closes</label>
                <Input
                  id="working-hours-end"
                  type="time"
                  value={settings.workingHours.end}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(event) => setSettings((current) => ({
                    ...current,
                    workingHours: { ...current.workingHours, end: event.target.value },
                  }))}
                />
              </div>
            </div>
            <p className="mt-4 text-xs font-semibold text-[var(--color-text-muted)]">Timezone: Asia/Manila (UTC+08:00)</p>
          </Card>

          <Card className="p-6">
            <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Default Expected Gate</h2>
            <p className="mb-4 mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
              Default expected gate assigned automatically to visitor passes and office visits unless manually updated by Admin/Guard oversight. Managed by Super Admin.
            </p>
            <div className="max-w-sm">
              <FormField label="Default Expected Gate" id="default-expected-gate">
                <Input
                  id="default-expected-gate"
                  value={settings.defaultExpectedGate}
                  maxLength={80}
                  placeholder="Main Gate"
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => setSettings((s) => ({ ...s, defaultExpectedGate: e.target.value }))}
                />
              </FormField>
            </div>
          </Card>

          {/* Standing / Frequent Visitor Pass Policy */}
          <Card className="p-6 space-y-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between border-b border-[var(--color-border)] pb-4">
              <div className="flex items-start gap-3">
                <div className="p-2.5 rounded-xl bg-[#7A0A0A]/10 text-[#7A0A0A] shrink-0">
                  <BadgeCheck className="h-6 w-6" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-xl font-bold text-[var(--color-text-primary)]">
                      Standing / Frequent Visitor Pass Policy
                    </h2>
                    <span
                      className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                        standingPassPolicy.standingPassesEnabled
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-slate-200 bg-slate-100 text-slate-700'
                      }`}
                    >
                      {standingPassPolicy.standingPassesEnabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm leading-relaxed text-[var(--color-text-secondary)]">
                    Configure institutional defaults and limits for reusable standing E-GatePasses issued to regular campus visitors. Managed by Super Admin.
                  </p>
                </div>
              </div>
            </div>

            {standingPassPolicyError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-light)] px-4 py-3 text-xs text-[var(--color-danger-dark)]"
              >
                <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0 text-[var(--color-danger)]" />
                <span className="font-medium">{standingPassPolicyError}</span>
              </div>
            )}

            {/* Master Toggle */}
            <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] p-4">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  id="standing-passes-enabled"
                  type="checkbox"
                  checked={standingPassPolicy.standingPassesEnabled}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    setStandingPassPolicy((prev) => ({
                      ...prev,
                      standingPassesEnabled: enabled,
                    }));
                    setStandingPassPolicyError(null);
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-[var(--color-border)] text-[#7A0A0A] focus:ring-[#7A0A0A]"
                />
                <div className="space-y-1">
                  <span className="block text-sm font-bold text-[var(--color-text-primary)]">
                    Enable Standing / Frequent Visitor Passes
                  </span>
                  <span className="block text-xs text-[var(--color-text-secondary)] leading-relaxed">
                    Allow authorized staff to issue long-lived or non-expiring reusable QR passes. Turning this off blocks new issuance and gate scans of standing passes.
                  </span>
                </div>
              </label>
            </div>

            <div className="grid gap-5 sm:grid-cols-2">
              {/* Default Validity Preset */}
              <div className="space-y-3">
                <FormField
                  label="Default Validity Preset"
                  id="standing-pass-validity-preset"
                  hint="Applied automatically when issuing a standing pass without an explicit custom expiry."
                >
                  <Select
                    id="standing-pass-validity-preset"
                    aria-label="Default Validity Preset"
                    value={standingPassValidityPreset}
                    disabled={!canManageSecuritySettings || settingsBusy}
                    onChange={(e) => {
                      const nextMode = e.target.value;
                      setStandingPassValidityPreset(nextMode);
                      setStandingPassPolicyError(null);
                      if (nextMode === 'never') {
                        setStandingPassPolicy((prev) => ({
                          ...prev,
                          standingPassDefaultValidityDays: null,
                        }));
                      } else if (nextMode === 'custom') {
                        const fallbackDays =
                          standingPassPolicy.standingPassDefaultValidityDays ??
                          (Number(standingPassCustomDays) >= 1 && Number(standingPassCustomDays) <= 3650
                            ? Number(standingPassCustomDays)
                            : 90);
                        setStandingPassCustomDays(String(fallbackDays));
                        setStandingPassPolicy((prev) => ({
                          ...prev,
                          standingPassDefaultValidityDays: fallbackDays,
                        }));
                      } else {
                        const parsed = Number(nextMode);
                        setStandingPassPolicy((prev) => ({
                          ...prev,
                          standingPassDefaultValidityDays: parsed,
                        }));
                      }
                    }}
                  >
                    {STANDING_PASS_VALIDITY_PRESETS.map((preset) => (
                      <option
                        key={preset.days === null ? 'never' : String(preset.days)}
                        value={preset.days === null ? 'never' : String(preset.days)}
                      >
                        {preset.label}
                      </option>
                    ))}
                    <option value="custom">Custom Days...</option>
                  </Select>
                </FormField>

                {standingPassValidityPreset === 'custom' && (
                  <FormField
                    label="Custom Default Validity (Days)"
                    id="standing-pass-custom-days"
                    hint="Whole number between 1 and 3,650 days."
                  >
                    <Input
                      id="standing-pass-custom-days"
                      type="number"
                      min={1}
                      max={3650}
                      value={standingPassCustomDays}
                      disabled={!canManageSecuritySettings || settingsBusy}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setStandingPassCustomDays(raw);
                        setStandingPassPolicyError(null);
                        const trimmed = raw.trim();
                        const num = Number(trimmed);
                        if (/^\d+$/.test(trimmed) && Number.isInteger(num) && num >= 1 && num <= 3650) {
                          setStandingPassPolicy((prev) => ({
                            ...prev,
                            standingPassDefaultValidityDays: num,
                          }));
                        }
                      }}
                      placeholder="e.g. 90"
                    />
                  </FormField>
                )}
              </div>

              {/* Max Active Standing Passes per Returning Profile */}
              <div>
                <FormField
                  label="Max Active Standing Passes per Returning Profile"
                  id="standing-pass-max-active-per-profile"
                  hint="Maximum active or suspended non-expired standing passes allowed per returning visitor profile (1 to 5)."
                >
                  <Select
                    id="standing-pass-max-active-per-profile"
                    aria-label="Max Active Standing Passes per Returning Profile"
                    value={String(standingPassPolicy.standingPassMaxActivePerProfile)}
                    disabled={!canManageSecuritySettings || settingsBusy}
                    onChange={(e) => {
                      const nextMax = Number(e.target.value);
                      setStandingPassPolicy((prev) => ({
                        ...prev,
                        standingPassMaxActivePerProfile: nextMax,
                      }));
                      setStandingPassPolicyError(null);
                    }}
                  >
                    {[1, 2, 3, 4, 5].map((count) => (
                      <option key={count} value={String(count)}>
                        {count} {count === 1 ? 'active pass' : 'active passes'}
                      </option>
                    ))}
                  </Select>
                </FormField>
              </div>
            </div>

            {/* Enforce Campus Access Hours Toggle */}
            <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] p-4">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  id="standing-pass-enforce-campus-hours"
                  type="checkbox"
                  checked={standingPassPolicy.standingPassEnforceCampusHours}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => {
                    const enforce = e.target.checked;
                    setStandingPassPolicy((prev) => ({
                      ...prev,
                      standingPassEnforceCampusHours: enforce,
                    }));
                    setStandingPassPolicyError(null);
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-[var(--color-border)] text-[#7A0A0A] focus:ring-[#7A0A0A]"
                />
                <div className="space-y-1">
                  <span className="block text-sm font-bold text-[var(--color-text-primary)]">
                    Enforce Campus Access Hours for Standing Passes
                  </span>
                  <span className="block text-xs text-[var(--color-text-secondary)] leading-relaxed">
                    When enabled, standing pass entry scans outside Campus Access Hours ({settings.workingHours.start}–{settings.workingHours.end}) are denied unless the pass explicitly permits after-hours entry.
                  </span>
                </div>
              </label>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between pt-2 border-t border-[var(--color-border)]">
              <p className="text-xs text-[var(--color-text-muted)]">
                {canManageSecuritySettings
                  ? 'Changes to Standing / Frequent Visitor Pass policy take effect immediately upon saving.'
                  : 'Controlled by Super Admin. View-only access for regular Admins.'}
              </p>
              {canManageSecuritySettings ? (
                <Button
                  type="button"
                  onClick={handleSaveStandingPassPolicy}
                  disabled={settingsBusy}
                  loading={savingStandingPassPolicy}
                  icon={<Save className="h-4 w-4" />}
                >
                  {savingStandingPassPolicy ? 'Saving Policy...' : 'Save Policy'}
                </Button>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-canvas)] px-3 py-1.5 text-xs font-semibold text-[var(--color-text-muted)]">
                  <Lock className="h-3.5 w-3.5" />
                  Super Admin Required
                </span>
              )}
            </div>
          </Card>

          {/* Peak Mode */}
          <Card className="p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Peak Mode</h2>
                  {settings.peakMode !== 'off' && (
                    <span className="inline-flex rounded-full border border-[var(--color-warning)] bg-[var(--color-warning-light)] px-2.5 py-0.5 text-xs font-bold text-[var(--color-warning-dark)]">
                      Active
                    </span>
                  )}
                </div>
                <p className="mt-2 text-sm leading-relaxed text-[var(--color-text-secondary)]">
                  When enabled, visitors are not required to upload a government ID, helping expedite campus entry during rush hours. Face portrait capture is always required.
                </p>
                {settings.peakMode !== 'off' && (
                  <p className="mt-2 text-xs font-semibold text-[var(--color-brand)]">
                    Currently skipping ID requirement on: {
                      settings.peakMode === 'both' ? 'Both Online Portal & Kiosk'
                      : settings.peakMode === 'portal' ? 'Online Portal only'
                      : 'Kiosk only'
                    }
                  </p>
                )}
              </div>
              <div className="w-full sm:w-60">
                <label className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">
                  Scope
                </label>
                <Select
                  value={settings.peakMode}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => {
                    if (!canManageSecuritySettings || settingsBusy) return;
                    const newScope = e.target.value as PeakModeScope;
                    if (newScope !== 'off' && settings.peakMode === 'off') {
                      setPendingPeakMode(newScope);
                      setShowPeakModeConfirm(true);
                    } else {
                      setSettings((s) => ({ ...s, peakMode: newScope }));
                    }
                  }}
                  aria-label="Peak Mode Scope"
                >
                  <option value="off">Off (IDs Required)</option>
                  <option value="portal">Online Portal Only</option>
                  <option value="kiosk">Kiosk Devices Only</option>
                  <option value="both">Both (Portal & Kiosk)</option>
                </Select>
                {!canManageSecuritySettings && (
                  <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                    Controlled by Super Admin.
                  </p>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* ===================== TAB: CAMPUS CALENDAR ===================== */}
      {currentTab === 'calendar' && (
        <CampusCalendar canEdit={canManageSecuritySettings} />
      )}

      {/* ===================== TAB: VISITOR EXPERIENCE ===================== */}
      {currentTab === 'visitor_ux' && (
        <div className="grid gap-6 lg:grid-cols-2">
          {canManageSecuritySettings && (
            <Card className="p-6">
              <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Premade Visit Purposes</h2>
              <p className="mb-5 mt-2 text-sm text-[var(--color-text-secondary)]">
                Visitors can select these common options during registration. They can also choose Other to specify an unlisted purpose.
              </p>

              <ul className="divide-y overflow-hidden rounded-lg border border-[var(--color-border)]">
                {settings.visitPurposes.map((purpose, index) => (
                  <li key={purpose.label} className="p-4 transition-colors hover:bg-[var(--color-canvas)]">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="text-sm font-medium text-[var(--color-text-primary)]">{purpose.label}</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => togglePurposeDetails(purpose.label)}
                          disabled={settingsBusy}
                          aria-pressed={purpose.requiresDetails}
                          className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)] ${
                            purpose.requiresDetails
                              ? 'border-[var(--color-brand)] bg-[var(--color-brand-light)] text-[var(--color-brand)]'
                              : 'border-[var(--color-border)] bg-white text-[var(--color-text-secondary)] hover:bg-[var(--color-canvas)]'
                          } ${settingsBusy ? 'opacity-50 cursor-not-allowed' : ''}`}
                        >
                          {purpose.requiresDetails ? 'Details required' : 'Require details'}
                        </button>
                        <button
                          type="button"
                          onClick={() => removePurpose(purpose.label)}
                          disabled={settingsBusy}
                          className={`rounded-md p-1.5 text-[var(--color-danger)] transition-colors hover:bg-[var(--color-danger-light)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)] ${settingsBusy ? 'opacity-50 cursor-not-allowed' : ''}`}
                          aria-label={`Remove ${purpose.label}`}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    {purpose.requiresDetails && (
                      <div className="mt-3">
                        <label htmlFor={`purpose-prompt-${index}`} className="mb-1.5 block text-xs font-semibold text-[var(--color-text-secondary)]">
                          What should the visitor specify?
                        </label>
                        <Input
                          id={`purpose-prompt-${index}`}
                          value={purpose.detailPrompt}
                          disabled={settingsBusy}
                          onChange={(event) => updatePurposePrompt(purpose.label, event.target.value)}
                          maxLength={160}
                          placeholder="e.g. Who is your appointment with?"
                        />
                      </div>
                    )}
                  </li>
                ))}
                {settings.visitPurposes.length === 0 && (
                  <li className="p-6 text-center text-sm text-[var(--color-text-muted)]">No visit purposes configured</li>
                )}

                <li className="flex gap-3 border-t border-[var(--color-border)] bg-[var(--color-canvas)] p-4">
                  <div className="flex-1">
                    <Input
                      type="text"
                      value={newPurpose}
                      disabled={settingsBusy}
                      onChange={(event) => setNewPurpose(event.target.value)}
                      placeholder="Add visit purpose..."
                      maxLength={100}
                      aria-label="New visit purpose"
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          addPurpose();
                        }
                      }}
                    />
                  </div>
                  <Button onClick={addPurpose} disabled={settingsBusy} variant="secondary" icon={<Plus className="h-4 w-4" />}>
                    Add
                  </Button>
                </li>
              </ul>
            </Card>
          )}

          {/* Visitor Instructions */}
          <Card className="overflow-hidden">
            <div className="border-b border-[var(--color-border)] p-6">
              <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Visitor Instructions</h2>
              <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
                These guidelines are shown to visitors after pass registration and included in digital E-GatePass delivery.
              </p>
            </div>

            <ul className="divide-y divide-[var(--color-border)]">
              {settings.visitorInstructions.map((instruction, index) => (
                <li key={index} className="flex items-center gap-3 p-4">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-brand-light)] text-xs font-bold text-[var(--color-brand)]">
                    {index + 1}
                  </span>
                  <div className="flex-1">
                    <Input
                      type="text"
                      value={instruction}
                      disabled={settingsBusy}
                      onChange={(e) => updateInstruction(index, e.target.value)}
                      maxLength={180}
                      aria-label={`Visitor instruction ${index + 1}`}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => removeInstruction(index)}
                    disabled={settingsBusy || settings.visitorInstructions.length <= 1}
                    className="rounded p-2 text-[var(--color-text-muted)] hover:bg-[var(--color-danger-light)] hover:text-[var(--color-danger)] disabled:opacity-30 disabled:cursor-not-allowed"
                    aria-label={`Remove instruction ${index + 1}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}

              {settings.visitorInstructions.length < 8 && (
                <li className="flex gap-3 border-t border-[var(--color-border)] bg-[var(--color-canvas)] p-4">
                  <div className="flex-1">
                    <Input
                      type="text"
                      value={newInstruction}
                      disabled={settingsBusy}
                      onChange={(e) => setNewInstruction(e.target.value)}
                      placeholder="Add new visitor instruction..."
                      maxLength={180}
                      aria-label="New visitor instruction"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addInstruction();
                        }
                      }}
                    />
                  </div>
                  <Button
                    onClick={addInstruction}
                    disabled={settingsBusy || !newInstruction.trim()}
                    variant="secondary"
                    icon={<Plus className="h-4 w-4" />}
                  >
                    Add
                  </Button>
                </li>
              )}
            </ul>
          </Card>
        </div>
      )}

      {/* ===================== TAB: SMS & ALERTS ===================== */}
      {currentTab === 'sms_alerts' && (
        <div className="space-y-6">
          {/* Card 1: Gateway Phone Integration Status & Live Test */}
          <Card className="p-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[var(--color-border)] pb-4 mb-5">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-[#7A0A0A]/10 text-[#7A0A0A]">
                  <Smartphone className="h-6 w-6" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-[var(--color-text-primary)]">SMS Gateway for Android</h2>
                  <p className="text-sm text-[var(--color-text-secondary)]">
                    Free SMS relay using your spare Android phone and SIM via Cloud Server (api.sms-gate.app)
                  </p>
                </div>
              </div>
              <div>
                <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
                  settings.smsGatewayConfigured
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}>
                  <Radio className="h-3.5 w-3.5 animate-pulse" />
                  {settings.smsGatewayConfigured ? 'Gateway Secrets Configured' : 'Credentials Active'}
                </span>
              </div>
            </div>

            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-blue-200 bg-blue-50/70 text-xs text-blue-900 leading-relaxed">
                <p className="font-semibold text-sm mb-1">Android Phone Gateway Status</p>
                Ensure your spare Android phone has the <strong>SMS Gateway for Android</strong> app running in <strong>Cloud Server</strong> mode with <strong>Battery Optimization turned off (Unrestricted)</strong> and SIM loaded. Outgoing texts are transmitted directly through the phone's physical SIM card at zero API provider cost.
              </div>

              {/* Test SMS Dispatcher */}
              <div className="pt-2">
                <label className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                  Send Test SMS to Phone
                </label>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 max-w-md">
                  <Input
                    type="tel"
                    placeholder="e.g. 09171234567"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    disabled={testSmsSending}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={handleSendTestSms}
                    loading={testSmsSending}
                    disabled={testSmsSending}
                    icon={<Send className="h-4 w-4" />}
                  >
                    {testSmsSending ? 'Sending...' : 'Test Send'}
                  </Button>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] mt-1.5">
                  Dispatches a single real SMS to test connection from your Supabase backend to the Android phone.
                </p>

                {testSmsStatus.state !== 'idle' && (
                  <div className={`mt-3 p-3 rounded-xl border text-xs leading-relaxed ${
                    testSmsStatus.state === 'accepted'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      : testSmsStatus.state === 'unknown'
                      ? 'border-amber-200 bg-amber-50 text-amber-900'
                      : 'border-red-200 bg-red-50 text-red-900'
                  }`}>
                    <p className="font-bold flex items-center gap-1.5">
                      {testSmsStatus.state === 'accepted' && <CheckCircle className="h-4 w-4 text-emerald-600 shrink-0" />}
                      {testSmsStatus.state === 'unknown' && <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />}
                      {testSmsStatus.state === 'failed' && <AlertCircle className="h-4 w-4 text-red-600 shrink-0" />}
                      {testSmsStatus.message}
                    </p>
                    {testSmsStatus.details && <p className="mt-1 opacity-90">{testSmsStatus.details}</p>}
                    {testSmsStatus.state === 'accepted' && (
                      <p className="mt-1.5 text-[11px] text-emerald-800">
                        * Note: This confirms gateway queueing on your Android phone, not confirmed handset arrival. Real carrier delivery depends on your Android phone SIM card and cellular signal.
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </Card>

          {/* Card 2: Emergency Roll Call Pre-Typed Messages (Modifiable) */}
          <Card className="p-6">
            <div className="flex items-center gap-3 border-b border-[var(--color-border)] pb-4 mb-5">
              <div className="p-2.5 rounded-xl bg-red-100 text-red-700">
                <ShieldAlert className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Emergency Roll Call Broadcast Templates</h2>
                <p className="text-sm text-[var(--color-text-secondary)]">
                  Pre-typed emergency templates for instant mass dispatch to all visitors currently logged inside campus
                </p>
              </div>
            </div>

            <div className="space-y-4">
              {settings.smsEmergencyTemplates.map((template, index) => (
                <div key={template.id || index} className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-subtle)] space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <input
                      type="text"
                      className="font-bold text-sm text-[var(--color-text-primary)] bg-transparent border-b border-transparent hover:border-slate-300 focus:border-[#7A0A0A] focus:outline-hidden px-1 py-0.5 rounded transition-colors"
                      value={template.title}
                      onChange={(e) => {
                        const updated = [...settings.smsEmergencyTemplates];
                        const prev = updated[index];
                        updated[index] = { id: prev?.id || `tpl_${index}`, title: e.target.value, body: prev?.body || '' };
                        setSettings((s) => ({ ...s, smsEmergencyTemplates: updated }));
                      }}
                      placeholder="Template Title (e.g. Fire Evacuation)"
                    />
                    <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                      {template.body.length} / 160 chars
                    </span>
                  </div>
                  <textarea
                    rows={2}
                    className="w-full text-xs font-medium text-[var(--color-text-primary)] bg-white border border-[var(--color-border)] rounded-lg p-2.5 focus:border-[#7A0A0A] focus:ring-1 focus:ring-[#7A0A0A] focus:outline-hidden"
                    value={template.body}
                    maxLength={320}
                    onChange={(e) => {
                      const updated = [...settings.smsEmergencyTemplates];
                      const prev = updated[index];
                      updated[index] = { id: prev?.id || `tpl_${index}`, title: prev?.title || '', body: e.target.value };
                      setSettings((s) => ({ ...s, smsEmergencyTemplates: updated }));
                    }}
                    placeholder="Enter pre-typed message that will be broadcast during emergencies..."
                  />
                </div>
              ))}

              <div className="flex items-center justify-between pt-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const id = `custom_${Date.now()}`;
                    setSettings((s) => ({
                      ...s,
                      smsEmergencyTemplates: [
                        ...s.smsEmergencyTemplates,
                        { id, title: 'New Emergency Template', body: 'EARIST ALERT: Please follow security instructions immediately.' },
                      ],
                    }));
                  }}
                  icon={<Plus className="h-4 w-4" />}
                >
                  Add Custom Template
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSettings((s) => ({
                      ...s,
                      smsEmergencyTemplates: [
                        { id: 'evacuation', title: 'Campus Evacuation', body: 'EMERGENCY: EARIST campus evacuation in progress. Please exit calmly via the nearest gate.' },
                        { id: 'lockdown', title: 'Security Lockdown', body: 'SECURITY ALERT: EARIST campus is on lockdown. Remain in your current location until security clears the area.' },
                        { id: 'weather', title: 'Weather Dismissal', body: 'ADVISORY: Campus activities are suspended due to severe weather. Please proceed to the exit gate to scan out.' },
                        { id: 'general', title: 'General Security Notice', body: 'SECURITY NOTICE: Please report to the nearest campus security station or exit immediately.' },
                      ],
                    }));
                    toast.info('Emergency templates reset to default.');
                  }}
                >
                  Reset Defaults
                </Button>
              </div>
            </div>
          </Card>

          {/* Card 3: Overdue Campus Visitor Exit Warning */}
          <Card className="p-6">
            <div className="flex items-center gap-3 border-b border-[var(--color-border)] pb-4 mb-5">
              <div className="p-2.5 rounded-xl bg-amber-100 text-amber-800">
                <Clock className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Overdue Campus Visitor Exit Warning</h2>
                <p className="text-sm text-[var(--color-text-secondary)]">
                  Dispatched to visitors who have entered but have not scanned exit by campus closing time (5:00 PM Manila)
                </p>
              </div>
            </div>

            <div className="space-y-4">
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.smsOverdueWarningEnabled}
                  onChange={(e) => setSettings((s) => ({ ...s, smsOverdueWarningEnabled: e.target.checked }))}
                  className="h-4 w-4 rounded border-[var(--color-border)] text-[#7A0A0A] focus:ring-[#7A0A0A]"
                />
                <span className="text-sm font-semibold text-[var(--color-text-primary)]">
                  Enable automated warnings for overdue visitors remaining on campus
                </span>
              </label>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-sm font-semibold text-[var(--color-text-primary)]">
                    Overdue Warning SMS Message
                  </label>
                  <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                    {settings.smsOverdueWarningTemplate.length} / 160 chars
                  </span>
                </div>
                <textarea
                  rows={3}
                  className="w-full text-xs font-medium text-[var(--color-text-primary)] bg-white border border-[var(--color-border)] rounded-lg p-3 focus:border-[#7A0A0A] focus:ring-1 focus:ring-[#7A0A0A] focus:outline-hidden"
                  value={settings.smsOverdueWarningTemplate}
                  maxLength={320}
                  onChange={(e) => setSettings((s) => ({ ...s, smsOverdueWarningTemplate: e.target.value }))}
                  placeholder="Enter message sent to visitors still inside campus after school hours..."
                />
                <p className="text-xs text-[var(--color-text-secondary)] mt-1.5">
                  This text is sent to visitors whose pass is still logged as inside campus past university hours.
                </p>
              </div>

              {/* Daily SMS Cap to avoid carrier limits */}
              <div className="pt-2 max-w-xs">
                <FormField label="Daily Outgoing SMS Safety Cap">
                  <Input
                    type="number"
                    min={10}
                    max={5000}
                    value={settings.smsDailyCap}
                    onChange={(e) => setSettings((s) => ({ ...s, smsDailyCap: e.target.value }))}
                  />
                </FormField>
                <p className="text-xs text-[var(--color-text-secondary)] mt-1">
                  Protects your Android phone SIM card from exceeding network carrier bulk texting limits.
                </p>
              </div>

              {/* Overdue Visitors Recipient Preview & Manual Dispatch */}
              <div className="pt-4 border-t border-[var(--color-border)] space-y-3">
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-[var(--color-text-primary)]">
                      Overdue Campus Visitors Roll Call & Alert
                    </h3>
                    <p className="text-xs text-[var(--color-text-secondary)]">
                      Audit visitors who entered earlier today and have exceeded their pass validity without exiting.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={handleFetchOverdueRecipients}
                      loading={overdueRecipientsLoading}
                      disabled={overdueRecipientsLoading}
                    >
                      Audit Overdue List
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={handleDispatchOverdueWarnings}
                      loading={overdueDispatching}
                      disabled={overdueDispatching || (overdueRecipients !== null && overdueRecipients.length === 0)}
                      icon={<Send className="h-3.5 w-3.5" />}
                    >
                      Dispatch Overdue Alert
                    </Button>
                  </div>
                </div>

                {overdueDispatchStatus.state !== 'idle' && (
                  <div className={`p-3 rounded-xl border text-xs leading-relaxed ${
                    overdueDispatchStatus.state === 'accepted'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      : 'border-red-200 bg-red-50 text-red-900'
                  }`}>
                    <p className="font-bold">{overdueDispatchStatus.message}</p>
                  </div>
                )}

                {overdueRecipients !== null && (
                  <div className="p-3.5 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-subtle)] space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-[var(--color-text-primary)]">
                        Eligible Overdue Visitors: {overdueRecipients.length} ({overdueUniqueCount} unique phone numbers)
                      </span>
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                        Daily Cap Safe
                      </span>
                    </div>
                    {overdueRecipients.length === 0 ? (
                      <p className="text-xs text-[var(--color-text-secondary)] italic">
                        No overdue visitors currently inside campus. All active passes are within valid visiting hours.
                      </p>
                    ) : (
                      <div className="max-h-36 overflow-y-auto space-y-1 text-xs text-[var(--color-text-secondary)]">
                        {overdueRecipients.slice(0, 10).map((r, i) => (
                          <div key={r.passId || i} className="flex items-center justify-between py-1 border-b border-[var(--color-border)]/50 last:border-0">
                            <span className="font-medium text-[var(--color-text-primary)]">{r.visitorName}</span>
                            <span className="font-mono text-[11px]">{r.maskedContact}</span>
                          </div>
                        ))}
                        {overdueRecipients.length > 10 && (
                          <p className="text-[11px] text-center pt-1 font-semibold text-[var(--color-text-muted)]">
                            + {overdueRecipients.length - 10} more overdue visitors
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* ===================== TAB: SECURITY & PRIVACY ===================== */}
      {currentTab === 'security' && (
        <div className="space-y-6">
          <Card className="p-6">
            <div className="flex items-center gap-3 border-b border-[var(--color-border)] pb-4 mb-6">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#7A0A0A]/10 text-[#7A0A0A]">
                <Shield className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-[var(--color-text-primary)]">System Security Policies & Safeguards</h2>
                <p className="text-xs text-[var(--color-text-secondary)] mt-0.5">
                  Authoritative runtime security state, human session controls, and emergency device boundaries.
                </p>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <Clock className="h-4 w-4" />
                  <span>Human Inactivity Timeout</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  15-minute inactivity session expiration with 60-second warning modal and cross-tab sync enforced for human staff sessions (Admin, Superadmin, Office Staff). Managed gate/kiosk/emergency devices are strictly exempt.
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                  <CheckCircle className="h-3.5 w-3.5" /> Enforced for Staff (15m)
                </div>
              </div>

              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <Shield className="h-4 w-4" />
                  <span>Cloudflare Turnstile Bot Defense</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  Bot verification fails closed (HTTP 503) when widget site key or Supabase Auth Attack Protection is incomplete instead of silently bypassing verification. Site key: {settings.securityInfo.turnstileSiteKeyConfigured ? 'Configured' : 'Missing'} · Server verifier: {settings.securityInfo.turnstileVerifierConfigured ? 'Managed via Supabase Auth' : 'Pending Site Key'}.
                </p>
                {settings.securityInfo.turnstileFullyVerified ? (
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                    <CheckCircle className="h-3.5 w-3.5" /> Configured &amp; Enforced
                  </div>
                ) : (
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                    <AlertTriangle className="h-3.5 w-3.5" /> Fail-Closed (Keys Incomplete)
                  </div>
                )}
              </div>

              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <Camera className="h-4 w-4" />
                  <span>Returning Identity Verification</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  Provisional verification mode with legacy raw biometric template storage retired. Encrypted lookup tokens assist staff workflows; visual gate ID inspection remains mandatory.
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                  <CheckCircle className="h-3.5 w-3.5" /> {settings.securityInfo.biometricStorageRetired ? 'Raw Templates Retired' : 'Provisional Mode'}
                </div>
              </div>

              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <KeyRound className="h-4 w-4" />
                  <span>Pass &amp; Manifest Cryptography</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  Gate passes are Ed25519 sealed; Emergency Device 24-hour gate manifests are ECDSA P-256 SHA-256 signed and encrypted at rest in AES-256-GCM IndexedDB vaults.
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                  <CheckCircle className="h-3.5 w-3.5" /> Ed25519 + ECDSA P-256
                </div>
              </div>

              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <Lock className="h-4 w-4" />
                  <span>Anti-Abuse &amp; Rate Limiting</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  Multi-tier rate limiting on email delivery, pass issuance, and returning visitor lookups prevents API abuse and automated enumeration.
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                  <CheckCircle className="h-3.5 w-3.5" /> Active Limits
                </div>
              </div>

              <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-2">
                <div className="flex items-center gap-2 text-[#7A0A0A] font-bold text-sm">
                  <FileText className="h-4 w-4" />
                  <span>Immutable Audit Trail</span>
                </div>
                <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  All security updates, office lifecycle actions, retention freezes, and emergency reconciliations are permanently written to append-only audit logs.
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                  <CheckCircle className="h-3.5 w-3.5" /> Audit Logging On
                </div>
              </div>
            </div>
          </Card>

          <Card className="p-6 space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="text-lg font-bold text-[var(--color-text-primary)]">Emergency Offline Device Exception Policy</h3>
                <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
                  Defaults to OFF. Only Super Admin may enable policy-gated emergency exceptions on signed Emergency Device gate manifests.
                </p>
              </div>
              <label className="flex items-center gap-2.5 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] px-3 py-2 text-xs font-bold">
                <input
                  type="checkbox"
                  checked={settings.allowEmergencyException}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => setSettings((s) => ({ ...s, allowEmergencyException: e.target.checked }))}
                  className="h-4 w-4 rounded text-[#7A0A0A]"
                />
                <span>{settings.allowEmergencyException ? 'Exceptions Allowed (Policy On)' : 'Exceptions Disabled (Default OFF)'}</span>
              </label>
            </div>
            <FormField label="Emergency Exception Policy Note" id="emergency-exception-note">
              <Input
                id="emergency-exception-note"
                value={settings.emergencyExceptionPolicyNote}
                maxLength={300}
                disabled={!canManageSecuritySettings || settingsBusy}
                placeholder="Instructions displayed on Emergency Device consoles when exceptions are enabled"
                onChange={(e) => setSettings((s) => ({ ...s, emergencyExceptionPolicyNote: e.target.value }))}
              />
            </FormField>
          </Card>

          {/* Danger Zone: Return to Zero / Full Operational Data Reset */}
          {canManageSecuritySettings && (
            <Card className="p-6 border-2 border-red-300 bg-red-50/30 space-y-4">
              <div className="flex items-center gap-3 border-b border-red-200 pb-4">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-red-100 text-red-700">
                  <ShieldAlert className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-red-950">
                    Danger Zone: Return to Zero / System Reset
                  </h3>
                  <p className="text-xs text-red-800 mt-0.5">
                    Irreversibly purge all operational data across all 37 database tables and storage buckets while preserving Superadmin accounts.
                  </p>
                </div>
              </div>

              <p className="text-xs text-slate-700 leading-relaxed">
                This operation permanently wipes all visitor registrations, gate passes, vehicle declarations, office visits, returning visitor profiles, face templates, upload intents, emergency device records, and removes all photo and ID blobs from storage buckets. Institutional configurations (university offices, schedules, settings) and your Superadmin account credentials remain safe.
              </p>

              <div className="pt-2 flex justify-end">
                <Button
                  variant="destructive"
                  onClick={() => setShowResetModal(true)}
                  disabled={settingsBusy}
                  icon={<Trash2 className="h-4 w-4" />}
                >
                  Return to Zero (Purge All Operational Data)
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}

      {/* ===================== TAB: DATA RETENTION ===================== */}
      {currentTab === 'retention' && (
        <div className="space-y-6">
          <Card className="p-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[var(--color-border)] pb-4 mb-6">
              <div>
                <h2 className="text-xl font-bold text-[var(--color-text-primary)]">Granular Data Retention Policies</h2>
                <p className="text-xs text-[var(--color-text-secondary)] mt-1">
                  Super Admin controls for lifecycle deletion across distinct data categories. Scheduled cleanup purges expired evidence while strictly safeguarding active visits and incident holds.
                </p>
              </div>
              <label className="flex items-center gap-3 text-xs font-bold text-[var(--color-text-primary)] bg-[var(--color-canvas)] p-3 rounded-xl border border-[var(--color-border)]">
                <input
                  type="checkbox"
                  checked={settings.automaticCleanupEnabled}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(event) => setSettings((current) => ({ ...current, automaticCleanupEnabled: event.target.checked }))}
                  className="rounded text-[#7A0A0A] focus:ring-[#7A0A0A] h-4 w-4"
                />
                Enable Daily Automated Cleanup
              </label>
            </div>

            {/* Global Institutional Retention Freeze */}
            <div className={`mb-6 rounded-xl border p-4 space-y-3 ${settings.globalRetentionFreeze ? 'border-rose-400 bg-rose-50' : 'border-[var(--color-border)] bg-[var(--color-canvas)]'}`}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <ShieldAlert className={`h-4 w-4 ${settings.globalRetentionFreeze ? 'text-rose-700' : 'text-[#7A0A0A]'}`} />
                    <span className="text-sm font-bold text-[var(--color-text-primary)]">
                      Global Institutional Retention Freeze
                    </span>
                    {settings.globalRetentionFreeze && (
                      <span className="rounded bg-rose-700 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                        Freeze Active
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
                    When enabled, both automated CRON maintenance and manual purges are immediately halted across all categories until lifted by Super Admin.
                  </p>
                </div>
                <label className="flex items-center gap-2 cursor-pointer text-xs font-bold shrink-0">
                  <input
                    type="checkbox"
                    checked={settings.globalRetentionFreeze}
                    disabled={!canManageSecuritySettings || settingsBusy}
                    onChange={(e) => setSettings((s) => ({ ...s, globalRetentionFreeze: e.target.checked }))}
                    className="h-4 w-4 rounded text-rose-700"
                  />
                  <span>{settings.globalRetentionFreeze ? 'Unfreeze on Save' : 'Enable Global Freeze'}</span>
                </label>
              </div>
              <FormField
                label="Institutional Freeze Authorization Reason"
                requirement={settings.globalRetentionFreeze ? 'required' : 'optional'}
                id="global-retention-freeze-reason"
              >
                <Input
                  id="global-retention-freeze-reason"
                  value={settings.globalRetentionFreezeReason}
                  maxLength={300}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  placeholder="e.g., Ongoing incident audit / legal preservation directive (min 5 chars when enabled)"
                  onChange={(e) => setSettings((s) => ({ ...s, globalRetentionFreezeReason: e.target.value }))}
                />
              </FormField>
            </div>

            {/* Granular Categories Grid */}
            <div className="space-y-4">
              <h3 className="text-sm font-bold text-[var(--color-text-primary)] uppercase tracking-wider">
                Category Retention Controls
              </h3>

              <div className="grid gap-4 sm:grid-cols-2">
                {/* 1. Visitor Face Photos */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Camera className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Visitor Face Photos</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.photoRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, photoRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.photoRetentionEnabled ? 'Purge Active' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Registration portraits and kiosk live selfie photos used for visual identity verification.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (1 to 90 days)
                    </label>
                    <Input
                      type="number"
                      min={1}
                      max={90}
                      value={retentionInputs.photoRetentionDays || ''}
                      disabled={!canManageSecuritySettings || !settings.photoRetentionEnabled || settingsBusy}
                      error={Boolean(retentionErrors.photoRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('photoRetentionDays', e.target.value)}
                    />
                    {retentionErrors.photoRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.photoRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 2. Valid ID Images */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <FileText className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Valid ID Images</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.idRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, idRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.idRetentionEnabled ? 'Purge Active' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Government-issued and institutional identification cards uploaded during registration.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (1 to 90 days)
                    </label>
                    <Input
                      type="number"
                      min={1}
                      max={90}
                      value={retentionInputs.idRetentionDays || ''}
                      disabled={!canManageSecuritySettings || !settings.idRetentionEnabled || settingsBusy}
                      error={Boolean(retentionErrors.idRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('idRetentionDays', e.target.value)}
                    />
                    {retentionErrors.idRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.idRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 3. Vehicle Photos */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Car className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Vehicle Photos</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.vehiclePhotoRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, vehiclePhotoRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.vehiclePhotoRetentionEnabled ? 'Purge Active' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    License plate snapshots and parking entrance documentation photos.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (1 to 90 days)
                    </label>
                    <Input
                      type="number"
                      min={1}
                      max={90}
                      value={retentionInputs.vehiclePhotoRetentionDays || ''}
                      disabled={!canManageSecuritySettings || !settings.vehiclePhotoRetentionEnabled || settingsBusy}
                      error={Boolean(retentionErrors.vehiclePhotoRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('vehiclePhotoRetentionDays', e.target.value)}
                    />
                    {retentionErrors.vehiclePhotoRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.vehiclePhotoRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 4. Visitor Personal Records (PII) */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Users className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Visitor Records & PII</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.visitorRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, visitorRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.visitorRetentionEnabled ? 'Purge Active' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Visitor names, contact numbers, and addresses. Anonymized to retain aggregate visit counts.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (7 to 365 days)
                    </label>
                    <Input
                      type="number"
                      min={7}
                      max={365}
                      value={retentionInputs.visitorRetentionDays || ''}
                      disabled={!canManageSecuritySettings || !settings.visitorRetentionEnabled || settingsBusy}
                      error={Boolean(retentionErrors.visitorRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('visitorRetentionDays', e.target.value)}
                    />
                    {retentionErrors.visitorRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.visitorRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 5. Returning Visitor Profiles */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Shield className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Returning Visitor Profiles</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.returningProfileRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, returningProfileRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.returningProfileRetentionEnabled ? 'Purge Active' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Encrypted phone lookup tokens and sanitized metadata for returning visitors (legacy raw facial templates retired).
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (7 to 365 days)
                    </label>
                    <Input
                      type="number"
                      min={7}
                      max={365}
                      value={retentionInputs.returningProfileRetentionDays || ''}
                      disabled={!canManageSecuritySettings || !settings.returningProfileRetentionEnabled || settingsBusy}
                      error={Boolean(retentionErrors.returningProfileRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('returningProfileRetentionDays', e.target.value)}
                    />
                    {retentionErrors.returningProfileRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.returningProfileRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 6. System Audit Logs */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Database className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">System Audit Trail</span>
                    </div>
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                      <Lock className="h-3 w-3" /> Mandatory
                    </span>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    Immutable logs of administrative changes, security policy updates, and staff access events.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (90 to 1095 days)
                    </label>
                    <Input
                      type="number"
                      min={90}
                      max={1095}
                      value={retentionInputs.auditRetentionDays || ''}
                      disabled={!canManageSecuritySettings || settingsBusy}
                      error={Boolean(retentionErrors.auditRetentionDays)}
                      onChange={(e) => handleRetentionDaysChange('auditRetentionDays', e.target.value)}
                    />
                    {retentionErrors.auditRetentionDays && (
                      <p className="mt-1 text-xs text-[var(--color-danger)]">{retentionErrors.auditRetentionDays}</p>
                    )}
                  </div>
                </div>

                {/* 7. Emergency Gate Records */}
                <div className="p-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-canvas)] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="h-4 w-4 text-[#7A0A0A]" />
                      <span className="text-sm font-bold text-[var(--color-text-primary)]">Emergency Offline Records</span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold">
                      <input
                        type="checkbox"
                        checked={settings.emergencyRecordRetentionEnabled}
                        disabled={!canManageSecuritySettings || settingsBusy}
                        onChange={(e) => setSettings((s) => ({ ...s, emergencyRecordRetentionEnabled: e.target.checked }))}
                        className="rounded text-[#7A0A0A] h-4 w-4"
                      />
                      <span>{settings.emergencyRecordRetentionEnabled ? 'Anonymize Expired' : 'Retain Indefinitely'}</span>
                    </label>
                  </div>
                  <p className="text-xs text-[var(--color-text-secondary)]">
                    OFFLINE MODE RECORDED intake PII is anonymized on schedule while retaining aggregate contingency counts and audit references.
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-[var(--color-text-secondary)] mb-1">
                      Retention Period (30 to 365 days)
                    </label>
                    <Input
                      type="number"
                      min={30}
                      max={365}
                      value={settings.emergencyRecordRetentionDays}
                      disabled={!canManageSecuritySettings || !settings.emergencyRecordRetentionEnabled || settingsBusy}
                      onChange={(e) => setSettings((s) => ({ ...s, emergencyRecordRetentionDays: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              {/* Administrative Policy Override Note */}
              <div className="p-4 rounded-xl border border-amber-200 bg-amber-50/60 space-y-2 mt-4">
                <label className="block text-xs font-bold text-amber-900">
                  Super Admin Policy Change Reason (Optional Audit Note)
                </label>
                <Input
                  placeholder="e.g. Scheduled annual policy update or institutional compliance review"
                  value={retentionOverrideReason}
                  disabled={!canManageSecuritySettings || settingsBusy}
                  onChange={(e) => setRetentionOverrideReason(e.target.value)}
                />
                <p className="text-[11px] text-amber-800">
                  Any adjustment to retention categories or duration is recorded in the security audit log with timestamp and actor identity.
                </p>
              </div>
            </div>

            {/* Retention Safeguards & Purge Action */}
            <div className="mt-8 border-t border-[var(--color-border)] pt-6 space-y-4">
              <div className="p-4 rounded-xl border border-blue-200 bg-blue-50/50 space-y-1 text-xs text-blue-900">
                <div className="font-bold flex items-center gap-1.5 text-blue-950">
                  <Shield className="h-4 w-4" /> Built-in Retention Safeguards
                </div>
                <p>
                  Automated cleanup strictly protects active visits, visitors currently checked-in on campus (<code className="font-mono bg-blue-100 px-1 rounded">inside</code>), and records flagged with active legal or security holds. Expired images are only purged after verified gate exit or pass expiration.
                </p>
              </div>

              <div className="rounded-lg border border-[var(--color-danger)] bg-[var(--color-danger-light)] p-5">
                <div className="flex items-start gap-4">
                  <AlertTriangle className="mt-0.5 h-6 w-6 flex-shrink-0 text-[var(--color-danger)]" />
                  <div>
                    <h3 className="text-lg font-semibold text-[var(--color-danger-dark)]">Purge Eligible Evidence</h3>
                    <p className="mt-2 text-sm text-[var(--color-danger-dark)]">
                      Permanently deletes eligible visitor photos and ID images that have reached their authoritative expiry date under configured retention policies. Active visits and incident holds remain protected. Visitor details and visit history are kept. This action cannot be undone.
                    </p>
                    <div className="flex flex-wrap gap-3 mt-4">
                      <Button
                        variant="destructive"
                        onClick={handlePurgeClick}
                        disabled={settingsBusy || settings.globalRetentionFreeze}
                        loading={calculatingPurge}
                        icon={<Trash2 className="h-4 w-4" />}
                      >
                        {settings.globalRetentionFreeze
                          ? 'Purge Frozen'
                          : calculatingPurge ? 'Calculating...' : purging ? 'Purging...' : 'Run Standard Purge'}
                      </Button>
                      {canManageSecuritySettings && (
                        <Button
                          variant="secondary"
                          onClick={() => setShowOverridePurgeModal(true)}
                          disabled={settingsBusy || settings.globalRetentionFreeze}
                          className="border-red-300 text-red-900 hover:bg-red-50"
                          icon={<ShieldAlert className="h-4 w-4 text-red-700" />}
                        >
                          Superadmin Override Purge
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* ===================== TAB: PERSONAL & PASSWORD ===================== */}
      {currentTab === 'personal' && (
        <div className="space-y-6 max-w-2xl">
          <Card className="p-6 space-y-4">
            <h2 className="text-xl font-bold text-[var(--color-text-primary)]">User Account & Session</h2>
            <div className="divide-y divide-[var(--color-border)] text-xs">
              <div className="py-2.5 flex justify-between">
                <span className="text-[var(--color-text-secondary)]">Authenticated User:</span>
                <span className="font-bold text-[var(--color-text-primary)]">{(userData && 'email' in userData && typeof userData.email === 'string') ? userData.email : 'N/A'}</span>
              </div>
              <div className="py-2.5 flex justify-between">
                <span className="text-[var(--color-text-secondary)]">Assigned Role:</span>
                <span className="font-bold text-[#7A0A0A] uppercase">{role || 'User'}</span>
              </div>
              <div className="py-2.5 flex justify-between">
                <span className="text-[var(--color-text-secondary)]">Session Protection:</span>
                <span className="font-semibold text-emerald-700">15-minute auto-expiry active</span>
              </div>
            </div>
          </Card>

          <AccountMfaCard />

          <PasswordResetCard />
        </div>
      )}

      {/* Purge Confirm Modal */}
      <ConfirmModal
        isOpen={canManageSecuritySettings && showPurgeConfirm && !saving}
        onClose={() => setShowPurgeConfirm(false)}
        title="Purge Expired Evidence?"
        description={
          <div className="space-y-3 text-left">
            <p>
              You are about to permanently delete evidence that has reached its authoritative expiry date for{' '}
              <strong className="text-[var(--color-text-primary)]">{purgeEligibleCount}</strong> eligible visitor{purgeEligibleCount === 1 ? '' : 's'}.
            </p>
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs space-y-1">
              <p className="font-semibold text-[var(--color-text-primary)]">Configured policy:</p>
              <p>Face photos: {purgePhotoRetentionDays ?? settings.photoRetentionDays ?? 7} days</p>
              <p>Valid ID images: {purgeIdRetentionDays ?? settings.idRetentionDays ?? 30} days</p>
            </div>
            <p className="text-xs text-[var(--color-text-secondary)]">
              Active/future visits and authorized incident holds remain protected. Visitor details and visit history will remain. This action cannot be undone.
            </p>
          </div>
        }
        onConfirm={executePurge}
        confirmText="Yes, purge images"
        isDestructive
        loading={purging}
      />

      {/* Superadmin Override Purge Modal */}
      <Modal
        isOpen={showOverridePurgeModal}
        onClose={() => setShowOverridePurgeModal(false)}
        title="Superadmin Override Purge"
        size="md"
      >
        <div className="space-y-4">
          <div className="p-3.5 rounded-xl border border-red-300 bg-red-50 text-xs text-red-950 space-y-1.5">
            <div className="font-bold flex items-center gap-1.5 text-red-900">
              <ShieldAlert className="h-4 w-4 text-red-700" /> Intentional Retention Override
            </div>
            <p>
              This action bypasses standard retention timeframes for selected categories. Every invocation is permanently recorded in the immutable audit log.
            </p>
            <p className="font-semibold text-red-900">
              Mandatory Safeguards Enforced: Visitors currently on campus, active passes, and records under active incident holds will NOT be deleted.
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-[var(--color-text-primary)]">Target Categories:</label>
            <div className="space-y-1.5 border border-[var(--color-border)] rounded-lg p-3 text-xs">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideCategories.includes('photo')}
                  onChange={(e) => {
                    setOverrideCategories((prev) => e.target.checked ? [...prev, 'photo'] : prev.filter((c) => c !== 'photo'));
                  }}
                  className="rounded border-[var(--color-border)] text-[var(--color-brand)] focus:ring-[var(--color-brand)]"
                />
                <span className="font-semibold text-[var(--color-text-primary)]">Visitor Face Photos</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideCategories.includes('id')}
                  onChange={(e) => {
                    setOverrideCategories((prev) => e.target.checked ? [...prev, 'id'] : prev.filter((c) => c !== 'id'));
                  }}
                  className="rounded border-[var(--color-border)] text-[var(--color-brand)] focus:ring-[var(--color-brand)]"
                />
                <span className="font-semibold text-[var(--color-text-primary)]">Valid Government ID Images</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideCategories.includes('vehicle_photo')}
                  onChange={(e) => {
                    setOverrideCategories((prev) => e.target.checked ? [...prev, 'vehicle_photo'] : prev.filter((c) => c !== 'vehicle_photo'));
                  }}
                  className="rounded border-[var(--color-border)] text-[var(--color-brand)] focus:ring-[var(--color-brand)]"
                />
                <span className="font-semibold text-[var(--color-text-primary)]">Vehicle Photos</span>
              </label>
            </div>
          </div>

          <FormField label="Mandatory Audit Reason" id="override-reason" requirement="required">
            <textarea
              id="override-reason"
              rows={3}
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              placeholder="State the regulatory, legal, or administrative authorization for this override (min 10 characters)..."
              className="w-full rounded-md border border-[var(--color-border)] p-2.5 text-xs text-[var(--color-text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-brand)]"
            />
          </FormField>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="secondary"
              onClick={() => setShowOverridePurgeModal(false)}
              disabled={isExecutingOverride}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={executeOverridePurge}
              loading={isExecutingOverride}
              disabled={isExecutingOverride || overrideReason.trim().length < 10 || overrideCategories.length === 0}
            >
              Confirm & Execute Override Purge
            </Button>
          </div>
        </div>
      </Modal>

      {/* Return to Zero Reset Modal */}
      {showResetModal && (
        <Modal
          isOpen={showResetModal}
          onClose={() => {
            if (!isResetting) {
              setShowResetModal(false);
              setResetConfirmationInput('');
            }
          }}
          title="DANGER: Return to Zero / System Reset"
        >
          <div className="space-y-4 text-xs">
            <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-red-950 flex items-start gap-3">
              <ShieldAlert className="h-5 w-5 text-red-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold text-sm text-red-900">Irreversible Destructive Action</p>
                <p className="leading-relaxed">
                  This action wipes <strong>all operational database tables</strong>: visitors, gate passes, visit events, office visits, incident holds, vehicle declarations, devices, face templates, returning visitor profiles, and upload intents.
                </p>
                <p className="leading-relaxed font-semibold">
                  All stored visitor photos and ID evidence blobs in storage buckets will be permanently deleted.
                </p>
                <p className="leading-relaxed text-[11px] text-red-800">
                  Institutional configurations (offices, schedules, settings) and active Superadmin accounts will be preserved.
                </p>
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-800 uppercase tracking-wider text-[11px] mb-1.5">
                Type <span className="font-mono text-red-700 font-black">DELETE ALL OPERATIONAL DATA</span> to confirm:
              </label>
              <Input
                value={resetConfirmationInput}
                onChange={(e) => setResetConfirmationInput(e.target.value)}
                placeholder="DELETE ALL OPERATIONAL DATA"
                disabled={isResetting}
                className="font-mono text-xs"
              />
            </div>

            <div className="flex gap-3 pt-2">
              <Button
                variant="secondary"
                disabled={isResetting}
                onClick={() => {
                  setShowResetModal(false);
                  setResetConfirmationInput('');
                }}
                className="flex-1"
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={isResetting}
                disabled={resetConfirmationInput !== 'DELETE ALL OPERATIONAL DATA' || isResetting}
                onClick={handleReturnToZero}
                className="flex-1"
                icon={<Trash2 className="h-4 w-4" />}
              >
                Confirm Full System Reset
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Peak Mode Modal */}
      <ConfirmModal
        isOpen={showPeakModeConfirm && !settingsBusy}
        onClose={() => {
          setShowPeakModeConfirm(false);
          setPendingPeakMode(null);
        }}
        title="Enable Peak Mode?"
        description={
          <>
            Enabling Peak Mode for <strong className="text-[var(--color-text-primary)]">{pendingPeakMode === 'both' ? 'both Portal and Kiosk' : pendingPeakMode === 'portal' ? 'Online Portal' : 'Kiosk Devices'}</strong> allows visitors to register without providing a government ID photo.
            Face photo is still strictly required. You can turn this off at any time.
          </>
        }
        onConfirm={() => {
          if (settingsBusy) return;
          if (pendingPeakMode) {
            setSettings({ ...settings, peakMode: pendingPeakMode });
            toast.info('Peak Mode change staged. Press Save Settings to apply.');
          }
          setShowPeakModeConfirm(false);
          setPendingPeakMode(null);
        }}
        confirmText="Enable Peak Mode"
      />
    </div>
  );
}
