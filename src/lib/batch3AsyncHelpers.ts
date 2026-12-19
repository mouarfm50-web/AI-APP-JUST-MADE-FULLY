/**
 * Pure async state-safety, identity-guard, and form-sync helpers for Batch 3.
 * Keeps concurrency, self-review Segregation of Duties, role-assignment target
 * resolution, and customer address pre-fill rules deterministic and unit-testable.
 */

export interface RoleAssignAccountLike {
  email?: string | null;
  userId?: string | null;
}

/**
 * MEDIUM-05: Resolves the identifier to send when assigning PROFILE_REVIEW_ADMIN.
 * Prefers a trimmed non-empty email and safely falls back to userId when the
 * account summary has an empty email.
 */
export function resolveRoleAssignTargetIdentifier(
  account: RoleAssignAccountLike | null | undefined
): string {
  if (!account) return '';
  const email = (account.email ?? '').trim();
  if (email.length > 0) return email;
  return (account.userId ?? '').trim();
}

export interface ReviewTargetIdentity {
  profileId?: string | null;
  profileOwnerId?: string | null;
  email?: string | null;
}

export interface ReviewerActorIdentity {
  uid?: string | null;
  email?: string | null;
}

/**
 * AUD-R2-05 / AUD-R1-03: Segregation of Duties UI guard for Profile Review.
 * Determines whether the currently selected profile belongs to the signed-in reviewer.
 *
 * Identity precedence:
 * 1. If both actor (`uid`) and profile (`profileOwnerId` / `profileId`) provide stable
 *    non-empty IDs, compare IDs authoritatively — matching IDs return `true`, and
 *    distinct stable IDs return `false` even if emails happen to collide.
 * 2. Only when a stable ID is missing on either side, fall back to case-insensitive
 *    trimmed email equality (requiring both emails to be non-empty).
 */
export function isSelfProfileReview(
  profile: ReviewTargetIdentity | null | undefined,
  actor: ReviewerActorIdentity | null | undefined
): boolean {
  if (!profile || !actor) return false;

  const actorUid = (actor.uid ?? '').trim();
  const profileIds = [profile.profileOwnerId, profile.profileId]
    .map((v) => (v ?? '').trim())
    .filter((v) => v.length > 0);

  if (actorUid.length > 0 && profileIds.length > 0) {
    return profileIds.includes(actorUid);
  }

  const actorEmail = (actor.email ?? '').trim().toLowerCase();
  const profileEmail = (profile.email ?? '').trim().toLowerCase();
  if (actorEmail.length > 0 && profileEmail.length > 0) {
    return actorEmail === profileEmail;
  }

  return false;
}

/**
 * AUD-R2-10: Returns true only if an effect/request has neither been cancelled
 * nor superseded by a newer monotonic request sequence number.
 */
export function isLatestRequest(
  activeSeq: number,
  requestSeq: number,
  cancelled = false
): boolean {
  return !cancelled && activeSeq === requestSeq;
}

/**
 * AUD-R2-02 / AUD-R2-05: Ensures an older completed async mutation cannot clear
 * the busy/in-flight state of a newer active mutation.
 */
export function shouldClearBusyToken(activeToken: number, requestToken: number): boolean {
  return activeToken === requestToken;
}

/**
 * Safely executes a boolean-returning (or void-returning legacy) callback without
 * ever leaking an unhandled rejection. Resolves `true` ONLY when the callback
 * resolves strictly to `true`.
 */
export async function settleBooleanMutation(
  fn: () => Promise<boolean> | boolean
): Promise<boolean> {
  try {
    const result = await fn();
    return result === true;
  } catch {
    return false;
  }
}

/**
 * AUD-R2-04: Computes the next address details value when customer profile
 * hydration or persona switching runs.
 * - Switching customers always resets to the new customer's defaultAddress.
 * - When the current user has edited or cleared the field (`isDirty === true`),
 *   preserves `currentAddress` without auto-refilling `defaultAddress`.
 * - When untouched (`isDirty === false`), pre-fills `defaultAddress` only if
 *   `currentAddress` is empty.
 */
export function computeNextAddressDetailsOnSync(params: {
  currentAddress: string;
  defaultAddress?: string | null;
  isDirty: boolean;
  switchedCustomer: boolean;
}): string {
  if (params.switchedCustomer) {
    return params.defaultAddress ?? '';
  }
  if (params.isDirty) {
    return params.currentAddress;
  }
  if (!params.currentAddress && params.defaultAddress) {
    return params.defaultAddress;
  }
  return params.currentAddress;
}
