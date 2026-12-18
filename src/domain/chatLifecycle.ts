/**
 * Pure communication-window lifecycle helpers shared by domain engine,
 * backend services, and UI workspaces/modals.
 *
 * Expiry boundary invariant:
 * - While `nowMs < expiresMs`, the communication window is OPEN.
 * - At and after `nowMs >= expiresMs` (or if the expiry timestamp is invalid),
 *   the communication window is EXPIRED (read-only for messages, while preserving
 *   job/match `MATCHED` status, contact details, chat history, and rating eligibility).
 */

export function parseCommunicationExpiryMs(communicationWindowUntil: string | null | undefined): number {
  if (typeof communicationWindowUntil !== 'string' || !communicationWindowUntil.trim()) {
    return Number.NaN;
  }
  return Date.parse(communicationWindowUntil);
}

export function isMatchChatOpen(
  communicationWindowUntil: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const expiresMs = parseCommunicationExpiryMs(communicationWindowUntil);
  return Number.isFinite(nowMs) && Number.isFinite(expiresMs) && nowMs < expiresMs;
}

export function isMatchChatExpired(
  communicationWindowUntil: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  return !isMatchChatOpen(communicationWindowUntil, nowMs);
}
