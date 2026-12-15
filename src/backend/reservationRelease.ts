/**
 * Strict Atomic Match Fee Reservation Release & Reconciliation Helper.
 *
 * Shared across `FirestoreAdminOperationsAdapter.runMaintenance`,
 * `FirestoreJobService.cancelJob`, and `FirestoreJobService.expireJob`.
 *
 * Core financial invariants enforced inside the caller's Firestore transaction:
 * 1. NEVER uses `Math.min(prevReserved, expected)` to silently convert a partial
 *    release into a `RELEASED` reservation.
 * 2. NEVER marks `job_reservations/{jobId}` as `RELEASED` unless the FULL
 *    reserved amount is verified and released atomically from `reservedBalance`
 *    back to `availableBalance`.
 * 3. Verifies finite wallet balances, wallet existence, ownership match,
 *    reservation amount match, and `bookBalance === reservedBalance + availableBalance >= 0`.
 * 4. On ANY discrepancy, leaves the wallet untouched, transitions the reservation
 *    to durable `RECONCILIATION_REQUIRED` (NOT `RELEASED`), writes an auditable
 *    `reservation_reconciliations/{jobId}` record, and appends an immutable
 *    `audit_logs` alert entry.
 * 5. Completely idempotent if re-executed on an already `RELEASED`, `CONSUMED`,
 *    or `RECONCILIATION_REQUIRED` reservation.
 */

import type {
  ProfileReviewDocRefLike,
  ProfileReviewDocSnapshotLike,
  ProfileReviewTransactionLike,
} from './firestoreProfileReviewAdapter.ts';

export type ReservationDiscrepancyCode =
  | 'MISSING_RESERVATION_RECORD'
  | 'INVALID_RESERVATION_STATUS'
  | 'RESERVATION_OWNER_MISMATCH'
  | 'RESERVATION_AMOUNT_INVALID'
  | 'RESERVATION_AMOUNT_MISMATCH'
  | 'WALLET_NOT_FOUND'
  | 'NON_FINITE_WALLET_BALANCE'
  | 'WALLET_INVARIANT_VIOLATION'
  | 'INSUFFICIENT_RESERVED_BALANCE';

export type ReservationReleaseTrigger =
  | 'MAINTENANCE_EXPIRE'
  | 'CUSTOMER_CANCEL'
  | 'JOB_EXPIRE';

export interface WalletBalanceSnapshot {
  bookBalance: number;
  reservedBalance: number;
  availableBalance: number;
}

export type StrictReservationReleaseOutcome =
  | {
      outcome: 'RELEASED';
      releasedAmountEgp: number;
      walletSnapshot: WalletBalanceSnapshot;
    }
  | {
      outcome: 'NO_RESERVATION_REQUIRED';
      releasedAmountEgp: 0;
      walletSnapshot: WalletBalanceSnapshot | null;
    }
  | {
      outcome: 'ALREADY_FINALIZED';
      existingStatus: string;
      releasedAmountEgp: 0;
      walletSnapshot: WalletBalanceSnapshot | null;
    }
  | {
      outcome: 'RECONCILIATION_REQUIRED';
      code: ReservationDiscrepancyCode;
      reason: string;
      releasedAmountEgp: 0;
      reconciliationId: string;
      walletSnapshot: WalletBalanceSnapshot | null;
    };

export function toPiastresStrict(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 100);
  if (!Number.isSafeInteger(rounded)) return null;
  return rounded;
}

export function fromPiastresStrict(cents: number): number {
  return Math.round(cents) / 100;
}

export function extractValidWalletCents(data: Record<string, unknown> | undefined): {
  ok: true;
  bookCents: number;
  reservedCents: number;
  availableCents: number;
  snapshot: WalletBalanceSnapshot;
} | {
  ok: false;
  code: 'WALLET_NOT_FOUND' | 'NON_FINITE_WALLET_BALANCE' | 'WALLET_INVARIANT_VIOLATION';
  reason: string;
} {
  if (!data) {
    return {
      ok: false,
      code: 'WALLET_NOT_FOUND',
      reason: 'Customer wallet document does not exist.',
    };
  }

  const bookCents = toPiastresStrict(data.bookBalance);
  const reservedCents = toPiastresStrict(data.reservedBalance);
  const availableCents = toPiastresStrict(data.availableBalance);

  if (
    bookCents === null ||
    reservedCents === null ||
    availableCents === null ||
    bookCents < 0 ||
    reservedCents < 0 ||
    availableCents < 0
  ) {
    return {
      ok: false,
      code: 'NON_FINITE_WALLET_BALANCE',
      reason: `Wallet contains non-finite or negative balances (book=${String(data.bookBalance)}, reserved=${String(data.reservedBalance)}, available=${String(data.availableBalance)}).`,
    };
  }

  if (bookCents !== reservedCents + availableCents) {
    return {
      ok: false,
      code: 'WALLET_INVARIANT_VIOLATION',
      reason: `Wallet accounting invariant violated: book(${fromPiastresStrict(bookCents)}) != reserved(${fromPiastresStrict(reservedCents)}) + available(${fromPiastresStrict(availableCents)}).`,
    };
  }

  return {
    ok: true,
    bookCents,
    reservedCents,
    availableCents,
    snapshot: {
      bookBalance: fromPiastresStrict(bookCents),
      reservedBalance: fromPiastresStrict(reservedCents),
      availableBalance: fromPiastresStrict(availableCents),
    },
  };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Executes strict atomic reservation release inside an active Firestore transaction.
 * Caller MUST have already read `resvSnap` and `walletSnap` before calling any write.
 */
export function releaseJobReservationStrictInTx(params: {
  tx: ProfileReviewTransactionLike;
  jobId: string;
  customerId: string;
  expectedJobFeeEgp: number | null;
  resvRef: ProfileReviewDocRefLike;
  resvSnap: ProfileReviewDocSnapshotLike;
  walletRef: ProfileReviewDocRefLike;
  walletSnap: ProfileReviewDocSnapshotLike;
  reconciliationRef: ProfileReviewDocRefLike;
  auditRef: ProfileReviewDocRefLike;
  promoRef?: ProfileReviewDocRefLike;
  promoSnap?: ProfileReviewDocSnapshotLike;
  triggerSource: ReservationReleaseTrigger;
  releaseReason: string;
  actorId: string;
  nowDate: Date;
}): StrictReservationReleaseOutcome {
  const {
    tx,
    jobId,
    customerId,
    expectedJobFeeEgp,
    resvRef,
    resvSnap,
    walletRef,
    walletSnap,
    reconciliationRef,
    auditRef,
    promoRef,
    promoSnap,
    triggerSource,
    releaseReason,
    actorId,
    nowDate,
  } = params;

  const clearEarmarkIfMatched = () => {
    if (!promoRef || !promoSnap?.exists) return;
    const pd = promoSnap.data();
    if (pd && pd.status === 'ACTIVE' && pd.earmarkedJobId === jobId) {
      tx.set(
        promoRef,
        {
          earmarkedJobId: null,
          updatedAt: nowDate,
        },
        { merge: true }
      );
    }
  };

  const expectedJobFeeCents =
    expectedJobFeeEgp !== null ? toPiastresStrict(expectedJobFeeEgp) : null;
  const walletCheck = extractValidWalletCents(
    walletSnap.exists ? walletSnap.data() : undefined
  );
  const currentWalletSnap = walletCheck.ok ? walletCheck.snapshot : null;

  const flagReconciliation = (
    code: ReservationDiscrepancyCode,
    reason: string,
    recordedResvCents: number | null
  ): StrictReservationReleaseOutcome => {
    const rawWallet = walletSnap.exists ? walletSnap.data() ?? {} : {};
    if (resvSnap.exists && resvSnap.data()) {
      tx.set(
        resvRef,
        {
          status: 'RECONCILIATION_REQUIRED',
          reconciliationCode: code,
          reconciliationReason: reason.slice(0, 400),
          reconciliationDetectedAt: nowDate,
          updatedAt: nowDate,
        },
        { merge: true }
      );
    }

    tx.set(reconciliationRef, {
      id: jobId,
      jobId,
      customerId,
      triggerSource,
      code,
      reason: reason.slice(0, 400),
      expectedAmountEgp:
        expectedJobFeeCents !== null
          ? fromPiastresStrict(expectedJobFeeCents)
          : recordedResvCents !== null
            ? fromPiastresStrict(recordedResvCents)
            : 0,
      reservationRecordedAmountEgp:
        recordedResvCents !== null ? fromPiastresStrict(recordedResvCents) : null,
      walletExists: Boolean(walletSnap.exists && walletSnap.data()),
      walletBookBalanceEgp: finiteOrNull(rawWallet.bookBalance),
      walletReservedBalanceEgp: finiteOrNull(rawWallet.reservedBalance),
      walletAvailableBalanceEgp: finiteOrNull(rawWallet.availableBalance),
      status: 'OPEN',
      actorId,
      detectedAt: nowDate,
      updatedAt: nowDate,
      resolvedAt: null,
      resolvedBy: null,
    });

    tx.set(auditRef, {
      id: auditRef.id,
      actorId,
      action: 'RESERVATION_RELEASE_RECONCILIATION_REQUIRED',
      targetType: 'JOB_RESERVATION',
      targetId: jobId,
      summary: `[${code}] ${reason.slice(0, 320)}`,
      createdAt: nowDate,
    });

    return {
      outcome: 'RECONCILIATION_REQUIRED',
      code,
      reason,
      releasedAmountEgp: 0,
      reconciliationId: jobId,
      walletSnapshot: currentWalletSnap,
    };
  };

  // 1. Missing reservation record handling
  if (!resvSnap.exists || !resvSnap.data()) {
    if (expectedJobFeeCents !== null && expectedJobFeeCents === 0) {
      return {
        outcome: 'NO_RESERVATION_REQUIRED',
        releasedAmountEgp: 0,
        walletSnapshot: currentWalletSnap,
      };
    }
    return flagReconciliation(
      'MISSING_RESERVATION_RECORD',
      `Expected active job_reservations/${jobId} for customer ${customerId} (fee=${String(expectedJobFeeEgp)} EGP), but document is missing.`,
      null
    );
  }

  const resvData = resvSnap.data()!;
  const resvStatus = typeof resvData.status === 'string' ? resvData.status : '';

  // 2. Idempotent handling if already finalized or already flagged for reconciliation
  if (
    resvStatus === 'RELEASED' ||
    resvStatus === 'CONSUMED' ||
    resvStatus === 'RECONCILIATION_REQUIRED'
  ) {
    return {
      outcome: 'ALREADY_FINALIZED',
      existingStatus: resvStatus,
      releasedAmountEgp: 0,
      walletSnapshot: currentWalletSnap,
    };
  }

  if (resvStatus !== 'ACTIVE') {
    return flagReconciliation(
      'INVALID_RESERVATION_STATUS',
      `job_reservations/${jobId} has unexpected status '${resvStatus}' (expected 'ACTIVE').`,
      toPiastresStrict(resvData.reservedAmountEgp)
    );
  }

  // 3. Verify ownership match
  const resvCustomerId = typeof resvData.customerId === 'string' ? resvData.customerId.trim() : '';
  if (!resvCustomerId || resvCustomerId !== customerId) {
    return flagReconciliation(
      'RESERVATION_OWNER_MISMATCH',
      `Reservation customerId (${resvCustomerId || 'missing'}) does not match job customerId (${customerId}).`,
      toPiastresStrict(resvData.reservedAmountEgp)
    );
  }

  // 4. Verify finite non-negative reservation amount & match against job fee (including earmarked promo coverage if any)
  const resvCents = toPiastresStrict(resvData.reservedAmountEgp);
  if (resvCents === null || resvCents < 0) {
    return flagReconciliation(
      'RESERVATION_AMOUNT_INVALID',
      `job_reservations/${jobId} has invalid reservedAmountEgp=${String(resvData.reservedAmountEgp)}.`,
      null
    );
  }

  const rawPromoId =
    typeof resvData.promotionCreditId === 'string' && resvData.promotionCreditId.trim()
      ? resvData.promotionCreditId.trim()
      : null;
  const rawPromoCov = resvData.promotionCoverageEgp;
  const promoCoverageCents =
    rawPromoCov === undefined || rawPromoCov === null ? 0 : toPiastresStrict(rawPromoCov);

  if (
    promoCoverageCents === null ||
    promoCoverageCents < 0 ||
    (rawPromoId !== null && promoCoverageCents <= 0) ||
    (rawPromoId === null && promoCoverageCents > 0)
  ) {
    return flagReconciliation(
      'RESERVATION_AMOUNT_INVALID',
      `job_reservations/${jobId} has inconsistent promotion coverage fields (promotionCreditId=${String(rawPromoId)}, promotionCoverageEgp=${String(rawPromoCov)}).`,
      resvCents
    );
  }

  if (expectedJobFeeCents !== null) {
    if (resvData.grossFeeEgp !== undefined && resvData.grossFeeEgp !== null) {
      const recordedGrossCents = toPiastresStrict(resvData.grossFeeEgp);
      if (recordedGrossCents === null || recordedGrossCents !== expectedJobFeeCents) {
        return flagReconciliation(
          'RESERVATION_AMOUNT_MISMATCH',
          `job_reservations/${jobId} grossFeeEgp (${String(resvData.grossFeeEgp)}) does not match job customerGrossFee (${fromPiastresStrict(expectedJobFeeCents)}).`,
          resvCents
        );
      }
    }

    const totalCoveredCents = resvCents + promoCoverageCents;
    if (totalCoveredCents !== expectedJobFeeCents) {
      return flagReconciliation(
        'RESERVATION_AMOUNT_MISMATCH',
        `job_reservations/${jobId} reservedAmountEgp (${fromPiastresStrict(resvCents)}) + promotionCoverageEgp (${fromPiastresStrict(promoCoverageCents)}) does not match job customerGrossFee (${fromPiastresStrict(expectedJobFeeCents)}).`,
        resvCents
      );
    }
  }

  // Zero-fee active reservation can be cleanly marked released without mutating wallet
  if (resvCents === 0) {
    tx.set(
      resvRef,
      {
        status: 'RELEASED',
        releasedAmountEgp: 0,
        releasedAt: nowDate,
        releaseReason,
        updatedAt: nowDate,
      },
      { merge: true }
    );
    clearEarmarkIfMatched();
    return {
      outcome: 'RELEASED',
      releasedAmountEgp: 0,
      walletSnapshot: currentWalletSnap ?? {
        bookBalance: 0,
        reservedBalance: 0,
        availableBalance: 0,
      },
    };
  }

  // 5. Verify wallet existence, finite numbers, and accounting invariant
  if (!walletCheck.ok) {
    return flagReconciliation(walletCheck.code, walletCheck.reason, resvCents);
  }

  // 6. Strict full-amount reservedBalance solvency check (ZERO Math.min silent truncation!)
  if (walletCheck.reservedCents < resvCents) {
    return flagReconciliation(
      'INSUFFICIENT_RESERVED_BALANCE',
      `Wallet wallets/${customerId} has reservedBalance=${fromPiastresStrict(walletCheck.reservedCents)} EGP, which is less than required full release=${fromPiastresStrict(resvCents)} EGP.`,
      resvCents
    );
  }

  // 7. Compute exact post-release balances in integer piastres and verify post-invariant
  const nextReservedCents = walletCheck.reservedCents - resvCents;
  const nextAvailableCents = walletCheck.availableCents + resvCents;
  if (
    nextReservedCents < 0 ||
    nextAvailableCents < 0 ||
    walletCheck.bookCents !== nextReservedCents + nextAvailableCents
  ) {
    return flagReconciliation(
      'WALLET_INVARIANT_VIOLATION',
      `Post-release invariant failed for wallets/${customerId}.`,
      resvCents
    );
  }

  const nextSnapshot: WalletBalanceSnapshot = {
    bookBalance: fromPiastresStrict(walletCheck.bookCents),
    reservedBalance: fromPiastresStrict(nextReservedCents),
    availableBalance: fromPiastresStrict(nextAvailableCents),
  };

  // 8. Atomic writes: restore full reserved amount to available & mark reservation RELEASED
  tx.set(
    walletRef,
    {
      ownerId: customerId,
      currency: 'EGP',
      bookBalance: nextSnapshot.bookBalance,
      reservedBalance: nextSnapshot.reservedBalance,
      availableBalance: nextSnapshot.availableBalance,
      updatedAt: nowDate,
    },
    { merge: true }
  );

  tx.set(
    resvRef,
    {
      status: 'RELEASED',
      releasedAmountEgp: fromPiastresStrict(resvCents),
      releasedAt: nowDate,
      releaseReason,
      updatedAt: nowDate,
    },
    { merge: true }
  );
  clearEarmarkIfMatched();

  return {
    outcome: 'RELEASED',
    releasedAmountEgp: fromPiastresStrict(resvCents),
    walletSnapshot: nextSnapshot,
  };
}
