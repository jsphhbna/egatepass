/**
 * Shared TypeScript contracts for Standing / Frequent Visitor Passes (Phase 1).
 * Consumed by Phase 2 backend routes, AdminSettings, AdminRecords, and Gate/Scanner UI.
 */

export type StandingPassCategory =
  | 'parent_guardian'
  | 'supplier_delivery'
  | 'contractor'
  | 'alumni_vip'
  | 'pta_officer'
  | 'frequent_visitor'
  | 'other';

export type StandingPassStatus = 'active' | 'suspended' | 'revoked';

export interface StandingPassPolicySettings {
  standingPassesEnabled: boolean;
  standingPassDefaultValidityDays: number | null; // null = never expires until revoked
  standingPassEnforceCampusHours: boolean;
  standingPassMaxActivePerProfile: number;
}

export interface StandingVisitorPass {
  id: string;
  publicReference: string;
  returningProfileId: string | null;
  fullName: string;
  contactNumber: string;
  email: string | null;
  homeAddress: string | null;
  gender: 'Male' | 'Female' | null;
  category: StandingPassCategory;
  label: string | null;
  purpose: string;
  status: StandingPassStatus;
  validFrom: string;
  validUntil: string | null;
  allowAfterHours: boolean;
  allowedGate: string | null;
  vehicleType: string | null;
  plateNumber: string | null;
  plateKey: string | null;
  vehicleColor: string | null;
  vehicleMakeModel: string | null;
  activePassId: string | null;
  isCurrentlyInside: boolean;
  totalVisits: number;
  lastScannedAt: string | null;
  issuedBy: string | null;
  revokedBy: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  notes: string | null;
  hasPhoto: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IssueStandingPassResponse {
  standingPass: StandingVisitorPass;
  qrToken: string; // Raw token returned once upon issuance for QR rendering/printing
}

export interface StandingPassDetailResponse {
  standingPass: StandingVisitorPass;
  qrToken: string | null; // Deterministically derived for passes issued with token_nonce; null for legacy digest-only passes
}
