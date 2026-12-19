import type { PurchaseCashTier, WalkingDeliverySettings } from './walkingDelivery.ts';

export type { PurchaseCashTier, WalkingDeliverySettings } from './walkingDelivery.ts';

export type Locale = 'ar' | 'en';

export type UserRole = 'CUSTOMER' | 'PROVIDER' | 'ADMIN';

export type AdminRole = 'SUPER_ADMIN' | 'ADMIN' | 'PROFILE_REVIEW_ADMIN';

export type AdminAssignmentStatus = 'ACTIVE' | 'REVOKED';

export type ProfileTargetType = 'CUSTOMER' | 'PROVIDER';

export type ProfileReviewDecisionType =
  | 'APPROVED'
  | 'REJECTED'
  | 'CHANGES_REQUESTED';

export type AccountStatus =
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'PENDING_DELETION'
  | 'DELETION_PROCESSING'
  | 'DELETION_BLOCKED'
  | 'DELETED';

export type KycStatus =
  | 'DRAFT'
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'SUSPENDED';

export type ProviderType =
  | 'CRAFTSMAN'
  | 'SHOP_STORE'
  | 'TRADER_MERCHANT'
  | 'SERVICE_PROVIDER'
  | 'HYBRID';

export type ActivityType = 'SERVICES' | 'PRODUCTS_AND_GOODS' | 'BOTH';

export type JobActivityType = 'SERVICES' | 'PRODUCTS_AND_GOODS';

export type JobStatus = 'DRAFT' | 'OPEN' | 'MATCHED' | 'EXPIRED';

export type ReservationStatus = 'ACTIVE' | 'CONSUMED' | 'RELEASED';

export type FeeSide = 'CUSTOMER' | 'PROVIDER';

export type FeeResolverScope =
  | 'CATEGORY_OVERRIDE'
  | 'PARENT_OVERRIDE'
  | 'ACTIVITY_DEFAULT'
  | 'GENERAL_DEFAULT';

export type LedgerEntryType =
  | 'TOP_UP'
  | 'MATCH_FEE'
  | 'PROMOTION_COVERAGE'
  | 'TECHNICAL_REFUND'
  | 'ADMIN_ADJUSTMENT'
  | 'ACCOUNT_DELETION_FORFEIT';

export type PromotionTargetRole = 'CUSTOMER' | 'PROVIDER';

export type PromotionAudience = 'CUSTOMER' | 'PROVIDER' | 'BOTH';

export type PromotionCreditStatus = 'ACTIVE' | 'USED' | 'EXPIRED';

export type CorrectionFieldKey =
  | 'base_location'
  | 'base_location_address'
  | 'national_id_front_url'
  | 'national_id_back_url'
  | 'storefront_photo_url'
  | 'profile_photo_url'
  | 'verification_doc_url';

export type AdminKycAction =
  | 'APPROVE'
  | 'REJECT'
  | 'REQUEST_CORRECTION'
  | 'SET_DELAY_REASON'
  | 'SUSPEND';

export type CategoryRequestType =
  | 'ADD_SECONDARY'
  | 'REMOVE_SECONDARY'
  | 'CHANGE_PRIMARY';

export type WorkflowRequestStatus =
  | 'PENDING_REVIEW'
  | 'AWAITING_PROVIDER_CONFIRMATION'
  | 'APPROVED'
  | 'REJECTED'
  | 'DECLINED';

export type NotificationType =
  | 'JOB_AVAILABLE'
  | 'MATCH_CREATED'
  | 'JOB_EXPIRED'
  | 'KYC_APPROVED'
  | 'KYC_REJECTED'
  | 'CORRECTION_REQUIRED'
  | 'KYC_RESUBMITTED'
  | 'ACCOUNT_SUSPENDED'
  | 'ACCOUNT_REACTIVATED'
  | 'CATEGORY_UPDATED'
  | 'RECLASSIFICATION_UPDATED'
  | 'PROMOTION_GRANTED';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface AdminRegion {
  id: string;
  nameAr: string;
  nameEn: string;
  governorateAr: string;
  governorateEn: string;
  center: GeoPoint;
  isActive: boolean;
}

export interface ServiceCategory {
  id: string;
  slug: string;
  nameAr: string;
  nameEn: string;
  parentId: string | null;
  activityApplicability: ActivityType;
  isActive: boolean;
  /** Optional category-level open window override in minutes */
  openWindowMinutes: number | null;
  /** Optional plain-text Arabic guidance card notice (max 500 chars) */
  noticeAr?: string | null;
  /** Optional plain-text English guidance card notice (max 500 chars) */
  noticeEn?: string | null;
}

export interface CategoryReferenceReport {
  categoryId: string;
  total: number;
  providersPrimary: number;
  providersSecondary: number;
  services: number;
  jobs: number;
  matches: number;
  categoryRequests: number;
  feeConfigs: number;
  childCategories: number;
}

export interface MatchFeeConfig {
  id: string;
  side: FeeSide;
  scope: FeeResolverScope;
  categoryId: string | null;
  activityType: JobActivityType | null;
  amountEgp: number;
  updatedAt: string;
}

export interface PlatformSettings {
  jobOpenWindowMinutes: number;
  maxOpenWindowMinutes: number;
  communicationWindowHours: number;
  minTopUpEgp: number;
  chatRateLimitPerMinute: number;
  broadcastFanoutLimit: number;
  defaultCustomerFeeEgp: number;
  defaultProviderFeeEgp: number;
  defaultCommercialFeeEgp: number;
}

export interface CustomerProfile {
  id: string;
  role: 'CUSTOMER';
  fullNameAr: string;
  fullNameEn: string;
  phone: string;
  email: string;
  emailVerified?: boolean;
  regionId: string;
  defaultAddress?: string | null;
  accountStatus: AccountStatus;
  suspensionReasonVisible: string | null;
  suspensionNoteInternal: string | null;
  profileReviewStatus?: KycStatus;
  profileReviewReason?: string | null;
  profileReviewRound?: number;
  reviewVersion?: number;
  profilePhotoUrl?: string | null;
  verificationDocUrl?: string | null;
  createdAt: string;
}

export interface ProviderServiceListing {
  id: string;
  providerId: string;
  categoryId: string;
  titleAr: string;
  titleEn: string;
  activityType: JobActivityType;
  isActive: boolean;
}

export interface KycReviewTask {
  id: string;
  providerId: string;
  reviewRound: number;
  status: 'OPEN' | 'RESOLVED';
  requestedFields: Partial<Record<CorrectionFieldKey, string>>;
  adminNote: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ProviderProfile {
  id: string;
  role: 'PROVIDER';
  fullNameAr: string;
  fullNameEn: string;
  phone: string;
  email: string;
  emailVerified?: boolean;
  accountStatus: AccountStatus;
  suspensionReasonVisible: string | null;
  suspensionNoteInternal: string | null;
  kycStatus: KycStatus;
  kycRejectionReason: string | null;
  kycDelayReason: string | null;
  reviewRound: number;
  reviewVersion?: number;
  providerType: ProviderType;
  activityType: ActivityType;
  primaryCategoryId: string;
  secondaryCategoryIds: string[];
  workRegionIds: string[];
  baseLocation: GeoPoint;
  geohash5?: string;
  geohash6?: string;
  baseLocationAddress: string;
  customMatchRadiusMeters: number; // 300 - 5000
  isAvailable: boolean;
  nationalIdFrontUrl: string;
  nationalIdBackUrl: string;
  storefrontPhotoUrl: string | null;
  ratingAverage: number;
  ratingCount: number;
  completedMatchesCount: number;
  createdAt: string;
}

export interface AdminUser {
  id: string;
  role: 'ADMIN';
  adminRole?: AdminRole;
  fullNameAr: string;
  fullNameEn: string;
  email: string;
  titleAr: string;
  titleEn: string;
}

export interface AdminRoleAssignment {
  userId: string;
  email: string;
  fullNameAr: string;
  fullNameEn: string;
  baseUserRole: 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
  adminRole: AdminRole;
  status: AdminAssignmentStatus;
  assignedById: string;
  assignedByName: string;
  assignedAt: string;
  revokedById: string | null;
  revokedByName: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  updatedAt: string;
}

export interface AdminRoleHistoryEntry {
  id: string;
  action: 'ASSIGNED' | 'REVOKED';
  targetUserId: string;
  targetEmail: string;
  targetName: string;
  previousRole: AdminRole | 'NONE';
  newRole: AdminRole | 'NONE';
  actorId: string;
  actorName: string;
  actorRole: AdminRole;
  reason: string;
  createdAt: string;
}

export interface ProfileReviewRecord {
  id: string;
  profileId: string;
  profileOwnerId: string;
  profileType: ProfileTargetType;
  reviewerId: string;
  reviewerName: string;
  reviewerRole: AdminRole;
  previousStatus: KycStatus;
  newStatus: KycStatus;
  decisionType: ProfileReviewDecisionType;
  reason: string | null;
  internalNote: string | null;
  reviewRound: number;
  previousVersion: number;
  newVersion: number;
  requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
  createdAt: string;
}

export interface ProfileReviewNote {
  id: string;
  profileId: string;
  profileOwnerId: string;
  profileType: ProfileTargetType;
  reviewerId: string;
  reviewerName: string;
  reviewerRole: AdminRole;
  note: string;
  createdAt: string;
}

export interface WalletLedgerEntry {
  id: string;
  userId: string;
  entryType: LedgerEntryType;
  amountEgp: number; // positive credit or negative debit
  referenceId: string | null;
  idempotencyKey: string | null;
  noteAr: string;
  noteEn: string;
  createdAt: string;
}

export interface CustomerReservation {
  id: string;
  jobId: string;
  customerId: string;
  grossFeeEgp: number;
  promotionCreditId: string | null;
  promotionCoverageEgp: number;
  reservedAmountEgp: number;
  status: ReservationStatus;
  createdAt: string;
  resolvedAt: string | null;
}

export interface PromotionCredit {
  id: string;
  userId: string;
  titleAr: string;
  titleEn: string;
  note?: string | null;
  grantGroupId?: string | null;
  targetRole: PromotionTargetRole;
  discountType: 'FREE_MATCH';
  status: PromotionCreditStatus;
  validFrom: string;
  expiresAt: string;
  usedAt: string | null;
  matchId: string | null;
  earmarkedJobId?: string | null;
  createdAt?: string;
}

export interface JobCommercialSnapshot {
  jobId: string;
  currency: 'EGP';
  customerGrossFeeEgp: number;
  customerResolverScope: FeeResolverScope;
  providerGrossFeeEgp: number;
  providerResolverScope: FeeResolverScope;
  openWindowMinutes: number;
  openWindowSource: 'CATEGORY_OVERRIDE' | 'PARENT_OVERRIDE' | 'GLOBAL_DEFAULT';
  capturedAt: string;
}

export interface JobRequest {
  id: string;
  customerId: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  location: GeoPoint;
  geohash5?: string;
  geohash6?: string;
  addressDetails: string;
  title: string;
  description: string;
  budgetText: string;
  /** Suggested delivery fee in EGP (excluding item cost) — mandatory for Walking Delivery */
  deliveryFeeEgp?: number | null;
  /** Mandatory approximate cash tier for purchases — Walking Delivery only */
  purchaseCashTier?: PurchaseCashTier | null;
  /** Server-computed distance rounded to nearest 50m for open job cards */
  approximateDistanceMeters?: number | null;
  /** True when exact coordinates were intentionally redacted by the server prior to matching */
  coordinatesRedacted?: boolean;
  status: JobStatus;
  snapshot: JobCommercialSnapshot | null;
  publishedAt: string | null;
  expiresAt: string | null;
  expiredReason: string | null;
  eligibleProviderCountAtPublish: number;
  createdAt: string;
  updatedAt: string;
}

export interface MatchRecord {
  id: string;
  jobId: string;
  customerId: string;
  providerId: string;
  craftId: string;
  activityType: JobActivityType;
  customerGrossFeeEgp: number;
  customerPromotionCoverageEgp: number;
  customerNetPaidEgp: number;
  providerGrossFeeEgp: number;
  providerPromotionCoverageEgp: number;
  providerNetPaidEgp: number;
  customerPhoneRevealed: string;
  providerPhoneRevealed: string;
  customerDisplayName?: string;
  providerDisplayName?: string;
  jobTitle?: string;
  communicationWindowUntil: string;
  createdAt: string;
}

export interface MatchChatMessage {
  id: string;
  matchId: string;
  senderId: string;
  senderRole: 'CUSTOMER' | 'PROVIDER';
  body: string;
  createdAt: string;
}

export interface MatchReview {
  id: string;
  matchId: string;
  jobId: string;
  customerId: string;
  providerId: string;
  rating: number; // 1..5
  comment: string;
  isHidden: boolean;
  moderationNote: string | null;
  createdAt: string;
}

export interface CategoryChangeRequest {
  id: string;
  providerId: string;
  requestType: CategoryRequestType;
  targetCategoryId: string;
  retainOldPrimaryAsSecondary: boolean;
  reconciliationPlan: Array<{
    serviceId: string;
    action: 'REMAP' | 'WITHDRAW';
    newCategoryId?: string;
  }>;
  status: WorkflowRequestStatus;
  reason: string;
  adminNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface ProviderReclassificationRequest {
  id: string;
  providerId: string;
  initiatedBy: 'PROVIDER' | 'ADMIN';
  targetProviderType: ProviderType;
  targetActivityType: ActivityType;
  storefrontPhotoUrl: string | null;
  status: WorkflowRequestStatus;
  reason: string;
  adminNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface AppNotification {
  id: string;
  userId: string;
  type: NotificationType;
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  read: boolean;
  referenceId: string | null;
  createdAt: string;
}

export interface AuditLogEntry {
  id: string;
  actorId: string;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string;
  summaryAr: string;
  summaryEn: string;
  createdAt: string;
}

export type AdminMessageCategory =
  | 'TRADE_CHANGE'
  | 'SECONDARY_TRADE'
  | 'KYC_REVIEW'
  | 'COMPLAINT_REPLY'
  | 'ACCOUNT_NOTICE';

export type AdminMessageDecision = 'APPROVED' | 'REJECTED' | 'REPLIED' | 'INFO';

export interface AdminMessageRecord {
  id: string;
  recipientUid: string;
  category: AdminMessageCategory;
  decision: AdminMessageDecision;
  subjectAr: string;
  subjectEn: string;
  body: string;
  relatedEntityId: string | null;
  createdAt: string;
  readAt: string | null;
}

export type ComplaintCategory =
  | 'WALLET_PAYMENT'
  | 'PARTY_COMPLAINT'
  | 'JOB_MATCH_ISSUE'
  | 'TECHNICAL_ISSUE'
  | 'SUGGESTION_OTHER';

export type ComplaintStatus = 'OPEN' | 'REPLIED' | 'CLOSED';

export type ComplaintUserRoleContext = 'CUSTOMER' | 'PROVIDER';

export interface ComplaintRecord {
  id: string;
  uid: string;
  userRoleContext: ComplaintUserRoleContext;
  userName: string;
  userPhone: string;
  category: ComplaintCategory;
  relatedJobId: string | null;
  relatedJobSummary: string | null;
  subject: string;
  message: string;
  status: ComplaintStatus;
  adminReply: string | null;
  repliedByAdminUid: string | null;
  repliedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MarketplaceState {
  settings: PlatformSettings;
  walkingDeliverySettings: WalkingDeliverySettings;
  regions: AdminRegion[];
  categories: ServiceCategory[];
  feeConfigs: MatchFeeConfig[];
  customers: CustomerProfile[];
  providers: ProviderProfile[];
  providerServices: ProviderServiceListing[];
  admin: AdminUser;
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  jobs: JobRequest[];
  matches: MatchRecord[];
  chatMessages: MatchChatMessage[];
  reviews: MatchReview[];
  kycTasks: KycReviewTask[];
  categoryRequests: CategoryChangeRequest[];
  reclassificationRequests: ProviderReclassificationRequest[];
  notifications: AppNotification[];
  auditLogs: AuditLogEntry[];
  adminRoleAssignments?: AdminRoleAssignment[];
  adminRoleHistory?: AdminRoleHistoryEntry[];
  profileReviews?: ProfileReviewRecord[];
  profileReviewNotes?: ProfileReviewNote[];
  adminMessages?: AdminMessageRecord[];
  complaints?: ComplaintRecord[];
}

export interface WalletSummary {
  bookBalanceEgp: number;
  reservedBalanceEgp: number;
  availableBalanceEgp: number;
  activeReservationsCount: number;
  activePromotionCreditsCount: number;
}

export type AccountDeletionRequestStatus =
  | 'PENDING_DELETION'
  | 'DELETION_PROCESSING'
  | 'DELETION_BLOCKED'
  | 'CANCELLED'
  | 'DELETED';

export type DeletionBlockerCode =
  | 'SOLE_FOUNDER_OWNERSHIP'
  | 'ACTIVE_MATCH_OBLIGATION'
  | 'PENDING_PAYMOB_TRANSACTION'
  | 'ACTIVE_REFUND_OR_SETTLEMENT'
  | 'OPEN_DISPUTE'
  | 'SECURITY_RESTRICTION'
  | 'WALLET_INTEGRITY_FAILURE'
  | 'STORAGE_CLEANUP_RETRY_PENDING'
  | 'AUTH_CLEANUP_RETRY_PENDING';

export type DeletionBlockerCategory =
  | 'PERMANENT_USER_ACTION'
  | 'TEMPORARY_RETRYABLE'
  | 'TECHNICAL_RETRYABLE'
  | 'INTEGRITY_FAILURE';

export interface AccountDeletionBlocker {
  code: DeletionBlockerCode;
  category: DeletionBlockerCategory;
  messageEn: string;
  messageAr: string;
  actionRequiredEn: string;
  actionRequiredAr: string;
}

export interface AccountDeletionStepsCompleted {
  financialClosure: boolean;
  personalDataCleanup: boolean;
  storageCleanup: boolean;
  firebaseAuthCleanup: boolean;
  finalized: boolean;
}

export interface AccountDeletionRequestRecord {
  id: string;
  uid: string;
  role: 'CUSTOMER' | 'PROVIDER';
  status: AccountDeletionRequestStatus;
  requestedAt: string;
  gracePeriodEndsAt: string;
  cancelledAt: string | null;
  cancelledBy: string | null;
  processedAt: string | null;
  currency: 'EGP';
  balanceAtRequest: number;
  balanceAtExecution: number | null;
  acknowledgedBalanceForfeiture: boolean;
  acknowledgedAt: string | null;
  forfeitLedgerEntryId: string | null;
  anonymizedRef: string | null;
  blockReasons: AccountDeletionBlocker[];
  lastBlockerCheckAt: string | null;
  nextRetryAt: string | null;
  processingLeaseOwner: string | null;
  processingLeaseExpiresAt: string | null;
  attempts: number;
  lastError: string | null;
  failedStep: string | null;
  refreshTokensRevoked: boolean;
  cancelledOpenJobsCount: number;
  cancelledDraftJobsCount: number;
  releasedPromotionsCount: number;
  expiredPromotionsCount: number;
  pendingStorageObjectPaths: string[];
  deletedStorageObjectPaths: string[];
  stepsCompleted: AccountDeletionStepsCompleted;
  createdAt: string;
  updatedAt: string;
}

export interface AccountDeletionStatusSnapshot {
  uid: string;
  accountStatus: AccountStatus;
  currency: 'EGP';
  wallet: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  };
  requiresForfeitureAcknowledgment: boolean;
  gracePeriodDays: number;
  reauthMaxAgeSeconds: number;
  confirmationPhrases: {
    en: string;
    ar: string;
  };
  canRequestDeletion: boolean;
  canCancelDeletion: boolean;
  remainingGracePeriodMs: number | null;
  activeRequest: AccountDeletionRequestRecord | null;
  blockers: AccountDeletionBlocker[];
}

