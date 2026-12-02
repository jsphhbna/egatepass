/**
 * Shared validation schemas, presets, and UI labels for Standing / Frequent Visitor Passes.
 */
import { z } from 'zod';
import type {
  StandingPassCategory,
  StandingPassPolicySettings,
  StandingPassStatus,
} from '../types/standingPass.js';

export const STANDING_PASS_CATEGORIES: readonly {
  value: StandingPassCategory;
  label: string;
  badgeText: string;
}[] = [
  { value: 'parent_guardian', label: 'Parent / Guardian', badgeText: 'Parent' },
  { value: 'supplier_delivery', label: 'Regular Supplier / Delivery', badgeText: 'Supplier' },
  { value: 'contractor', label: 'Campus Contractor', badgeText: 'Contractor' },
  { value: 'pta_officer', label: 'PTA / School Officer', badgeText: 'PTA Officer' },
  { value: 'alumni_vip', label: 'Alumni / Official VIP', badgeText: 'VIP' },
  { value: 'frequent_visitor', label: 'Frequent Visitor', badgeText: 'Frequent' },
  { value: 'other', label: 'Other Authorized Regular', badgeText: 'Regular' },
] as const;

export const STANDING_PASS_VALIDITY_PRESETS: readonly {
  label: string;
  days: number | null;
}[] = [
  { label: 'Never expires (until revoked)', days: null },
  { label: '30 Days', days: 30 },
  { label: '1 Semester (180 Days)', days: 180 },
  { label: '1 School Year (365 Days)', days: 365 },
] as const;

export const DEFAULT_STANDING_PASS_POLICY: StandingPassPolicySettings = {
  standingPassesEnabled: true,
  standingPassDefaultValidityDays: null,
  standingPassEnforceCampusHours: false,
  standingPassMaxActivePerProfile: 1,
};

export const standingPassCategorySchema = z.enum([
  'parent_guardian',
  'supplier_delivery',
  'contractor',
  'alumni_vip',
  'pta_officer',
  'frequent_visitor',
  'other',
]);

export const standingPassStatusSchema = z.enum(['active', 'suspended', 'revoked']);

export const standingPassPolicySchema = z.object({
  standingPassesEnabled: z.boolean(),
  standingPassDefaultValidityDays: z.number().int().min(1).max(3650).nullable(),
  standingPassEnforceCampusHours: z.boolean(),
  standingPassMaxActivePerProfile: z.number().int().min(1).max(5),
}).strict();

export const issueStandingPassSchema = z.object({
  returningProfileId: z.uuid().nullable().optional(),
  fullName: z.string().trim().min(2).max(160),
  contactNumber: z.string().trim().min(7).max(32),
  email: z.string().trim().email().max(320).nullable().optional(),
  homeAddress: z.string().trim().max(300).nullable().optional(),
  gender: z.enum(['Male', 'Female']).nullable().optional(),
  category: standingPassCategorySchema.default('frequent_visitor'),
  label: z.string().trim().max(120).nullable().optional(),
  purpose: z.string().trim().min(2).max(300).default('Frequent Campus Visit'),
  validityDays: z.number().int().min(1).max(3650).nullable().optional(),
  validUntil: z.iso.datetime().nullable().optional(),
  allowAfterHours: z.boolean().default(false),
  allowedGate: z.string().trim().max(80).nullable().optional(),
  vehicle: z.object({
    vehicleType: z.enum(['car', 'motorcycle', 'van', 'suv', 'truck', 'bicycle', 'other']),
    plateNumber: z.string().trim().min(3).max(16),
    color: z.string().trim().min(2).max(40).optional(),
    makeModel: z.string().trim().max(100).optional(),
  }).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  photoDataUrl: z.string().trim().min(20).max(7_000_000).nullable().optional(),
  sourcePhotoEvidenceId: z.uuid().nullable().optional(),
}).strict().refine(
  (data) => Boolean((data.photoDataUrl && data.photoDataUrl.length > 0) || data.sourcePhotoEvidenceId),
  {
    message: 'Visitor face photo is required.',
    path: ['photoDataUrl'],
  },
);

export const getStandingPassDetailSchema = z.object({
  standingPassId: z.uuid(),
}).strict();

export const updateStandingPassStatusSchema = z.object({
  standingPassId: z.uuid(),
  status: standingPassStatusSchema,
  reason: z.string().trim().max(300).nullable().optional(),
}).strict();

export function getStandingPassCategoryMeta(category: string | null | undefined) {
  return (
    STANDING_PASS_CATEGORIES.find((c) => c.value === category) ??
    STANDING_PASS_CATEGORIES[STANDING_PASS_CATEGORIES.length - 1]
  );
}

export function formatStandingPassStatusLabel(status: StandingPassStatus): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'suspended':
      return 'Suspended';
    case 'revoked':
      return 'Revoked';
  }
}
