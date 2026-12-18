import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialMarketplaceState } from './seed.ts';
import {
  acceptJobMatch,
  createAndOptionallyPublishJob,
  sendMatchChatMessage,
  submitMatchReview,
  topUpWallet,
} from './engine.ts';
import { computeWalletSummary } from './eligibility.ts';
import { isMatchChatExpired, isMatchChatOpen } from './chatLifecycle.ts';
import { formatLedgerDescription } from '../i18n/walletFormatting.ts';
import type { WalletLedgerEntry } from './types.ts';

test('formatLedgerDescription localizes all known backend ledger templates without mutating raw entries', () => {
  const jobs = [
    { id: 'job_101', title: 'إصلاح تسريب مطبخ', craftId: 'cat_plumbing' },
  ];
  const categories = [
    { id: 'cat_plumbing', nameAr: 'سباكة', nameEn: 'Plumbing' },
  ];

  const cases: Array<{
    entry: WalletLedgerEntry;
    expectAr: string;
    expectEn: string;
    expectDetailValues: string[];
  }> = [
    {
      entry: {
        id: 'led_match_c_job_101',
        userId: 'cust_nour',
        entryType: 'MATCH_FEE',
        amountEgp: -20,
        referenceId: null,
        idempotencyKey: 'match_c_job_101',
        noteAr: 'Match Fee consumed on First-Valid-Accept for job job_101',
        noteEn: 'Match Fee consumed on First-Valid-Accept for job job_101',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
      expectAr: 'رسوم مطابقة للطلب: إصلاح تسريب مطبخ',
      expectEn: 'Match fee for request: إصلاح تسريب مطبخ',
      expectDetailValues: ['job_101', 'led_match_c_job_101', 'match_c_job_101'],
    },
    {
      entry: {
        id: 'led_match_p_job_101',
        userId: 'prov_hassan',
        entryType: 'MATCH_FEE',
        amountEgp: -20,
        referenceId: null,
        idempotencyKey: 'match_p_job_101',
        noteAr: 'Provider Match Fee consumed on First-Valid-Accept for job job_101',
        noteEn: 'Provider Match Fee consumed on First-Valid-Accept for job job_101',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
      expectAr: 'رسوم قبول الطلب: إصلاح تسريب مطبخ',
      expectEn: 'Match acceptance fee for request: إصلاح تسريب مطبخ',
      expectDetailValues: ['job_101', 'led_match_p_job_101'],
    },
    {
      entry: {
        id: 'led_promo_c_job_101',
        userId: 'cust_nour',
        entryType: 'PROMOTION_COVERAGE',
        amountEgp: 20,
        referenceId: null,
        idempotencyKey: 'promo_c_job_101',
        noteAr: 'Temporary free-match gift credit (promo_abc) applied for job job_101',
        noteEn: 'Temporary free-match gift credit (promo_abc) applied for job job_101',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
      expectAr: 'تغطية هدية مطابقة مجانية للطلب: إصلاح تسريب مطبخ',
      expectEn: 'Free-match gift coverage applied to request: إصلاح تسريب مطبخ',
      expectDetailValues: ['promo_abc', 'job_101'],
    },
    {
      entry: {
        id: 'led_pay_1',
        userId: 'cust_nour',
        entryType: 'TOP_UP',
        amountEgp: 50,
        referenceId: 'pay_1',
        idempotencyKey: 'paymob_tx_998877',
        noteAr: 'Paymob wallet top-up (SANDBOX · tx #998877)',
        noteEn: 'Paymob wallet top-up (SANDBOX · tx #998877)',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
      expectAr: 'شحن رصيد المحفظة عبر Paymob (تجريبي)',
      expectEn: 'Wallet top-up via Paymob (Sandbox)',
      expectDetailValues: ['998877', 'pay_1', 'paymob_tx_998877'],
    },
    {
      entry: {
        id: 'led_rev_1',
        userId: 'cust_nour',
        entryType: 'TECHNICAL_REFUND',
        amountEgp: -50,
        referenceId: 'pay_1',
        idempotencyKey: 'paymob_rev_pay_1',
        noteAr: 'Paymob REFUNDED full wallet reversal (-50 EGP · tx #998877)',
        noteEn: 'Paymob REFUNDED full wallet reversal (-50 EGP · tx #998877)',
        createdAt: '2026-12-15T10:05:00.000Z',
      },
      expectAr: 'عكس عملية شحن Paymob (استرداد)',
      expectEn: 'Paymob top-up reversal (Refund)',
      expectDetailValues: ['998877'],
    },
  ];

  for (const c of cases) {
    const snapshot = structuredClone(c.entry);
    const ar = formatLedgerDescription(c.entry, { locale: 'ar', jobs, categories });
    const en = formatLedgerDescription(c.entry, { locale: 'en', jobs, categories });
    assert.equal(ar.title, c.expectAr);
    assert.equal(en.title, c.expectEn);
    if (c.expectDetailValues.includes('job_101')) {
      assert.equal(ar.subtitle, 'سباكة');
      assert.equal(en.subtitle, 'Plumbing');
    } else {
      assert.equal(ar.subtitle, undefined);
      assert.equal(en.subtitle, undefined);
    }
    for (const val of c.expectDetailValues) {
      assert.ok(
        ar.details.some((d) => d.value === val),
        `Expected detail value "${val}" in formatted details`
      );
    }
    assert.deepEqual(c.entry, snapshot, 'Original WalletLedgerEntry must never be mutated');
  }

  // Fallback for unknown custom notes
  const unknownNote: WalletLedgerEntry = {
    id: 'led_custom_1',
    userId: 'cust_nour',
    entryType: 'ADMIN_ADJUSTMENT',
    amountEgp: 15,
    referenceId: null,
    idempotencyKey: 'adj_1',
    noteAr: 'تسوية يدوية خاصة #42',
    noteEn: 'Manual audit reconciliation #42',
    createdAt: '2026-12-15T10:10:00.000Z',
  };
  assert.equal(
    formatLedgerDescription(unknownNote, { locale: 'ar' }).title,
    'تسوية يدوية خاصة #42'
  );
  assert.equal(
    formatLedgerDescription(unknownNote, { locale: 'en' }).title,
    'Manual audit reconciliation #42'
  );

  // 7. Admin wallet adjustment template
  const adminAdjEntry: WalletLedgerEntry = {
    id: 'led_admin_adj_1',
    userId: 'cust_nour',
    entryType: 'ADMIN_ADJUSTMENT',
    amountEgp: 50,
    referenceId: null,
    idempotencyKey: 'admin_adj_1',
    noteAr: 'Admin wallet adjustment (+50 EGP)',
    noteEn: 'Admin wallet adjustment (+50 EGP)',
    createdAt: '2026-12-15T10:11:00.000Z',
  };
  assert.equal(
    formatLedgerDescription(adminAdjEntry, { locale: 'ar' }).title,
    'تعديل إداري لرصيد المحفظة'
  );
  assert.equal(
    formatLedgerDescription(adminAdjEntry, { locale: 'en' }).title,
    'Admin wallet adjustment'
  );

  // 8. Admin TOP_UP / TECHNICAL_REFUND / ADMIN_ADJUSTMENT ledger entry templates
  const adminRefundEntry: WalletLedgerEntry = {
    id: 'led_admin_ref_1',
    userId: 'cust_nour',
    entryType: 'TECHNICAL_REFUND',
    amountEgp: 20,
    referenceId: null,
    idempotencyKey: 'admin_ref_1',
    noteAr: 'Admin TECHNICAL_REFUND ledger entry (+20 EGP)',
    noteEn: 'Admin TECHNICAL_REFUND ledger entry (+20 EGP)',
    createdAt: '2026-12-15T10:12:00.000Z',
  };
  assert.equal(
    formatLedgerDescription(adminRefundEntry, { locale: 'ar' }).title,
    'استرداد تقني إداري للمحفظة'
  );
  assert.equal(
    formatLedgerDescription(adminRefundEntry, { locale: 'en' }).title,
    'Admin technical refund'
  );

  const adminTopUpEntry: WalletLedgerEntry = {
    ...adminRefundEntry,
    id: 'led_admin_topup_1',
    entryType: 'TOP_UP',
    noteAr: 'Admin TOP_UP ledger entry (+100 EGP)',
    noteEn: 'Admin TOP_UP ledger entry (+100 EGP)',
  };
  assert.equal(
    formatLedgerDescription(adminTopUpEntry, { locale: 'ar' }).title,
    'قيد شحن إداري للمحفظة'
  );
  assert.equal(
    formatLedgerDescription(adminTopUpEntry, { locale: 'en' }).title,
    'Admin wallet top-up entry'
  );

  // 9. Final balance closure forfeit template
  const fullForfeitEntry: WalletLedgerEntry = {
    id: 'led_forfeit_full_1',
    userId: 'cust_nour',
    entryType: 'ACCOUNT_DELETION_FORFEIT',
    amountEgp: -150,
    referenceId: 'del_req_1',
    idempotencyKey: 'account_deletion_forfeit:del_req_1',
    noteAr: 'تسوية إغلاق الرصيد المتبقي (150 ج.م) عند حذف الحساب نهائياً',
    noteEn: 'Final balance closure forfeit (150 EGP) upon permanent account deletion',
    createdAt: '2026-12-15T10:13:00.000Z',
  };
  assert.equal(
    formatLedgerDescription(fullForfeitEntry, { locale: 'ar' }).title,
    'تسوية إغلاق الرصيد المتبقي عند حذف الحساب نهائياً'
  );
  assert.equal(
    formatLedgerDescription(fullForfeitEntry, { locale: 'en' }).title,
    'Final balance closure settlement upon permanent account deletion'
  );

  // 10. Seed defaults unified to 24h communication window and 5 EGP min top-up
  const defaultSeed = createInitialMarketplaceState('2026-12-15T10:00:00.000Z');
  assert.equal(defaultSeed.settings.communicationWindowHours, 24);
  assert.equal(defaultSeed.settings.minTopUpEgp, 5);
});

test('24h communication window transitions cleanly to read-only at and after expiry without altering MATCHED status or review eligibility', () => {
  const baseTime = '2026-12-15T10:00:00.000Z';
  let state = createInitialMarketplaceState(baseTime);
  state = {
    ...state,
    settings: {
      ...state.settings,
      communicationWindowHours: 24,
    },
  };

  // Top up customer & provider cleanly
  const cTop = topUpWallet(state, {
    userId: 'cust_nour',
    amountEgp: 100,
    idempotencyKey: 'idem_c_24h',
    nowIso: baseTime,
  });
  assert.equal(cTop.ok, true);
  if (!cTop.ok) return;
  state = cTop.state;

  const pTop = topUpWallet(state, {
    userId: 'prov_hassan',
    amountEgp: 100,
    idempotencyKey: 'idem_p_24h',
    nowIso: baseTime,
  });
  assert.equal(pTop.ok, true);
  if (!pTop.ok) return;
  state = pTop.state;

  const pub = createAndOptionallyPublishJob(state, {
    customerId: 'cust_nour',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.962, lng: 31.259 },
    addressDetails: 'شارع 9، المعادي، عمارة 22',
    title: 'إصلاح تسريب حنفية المطبخ',
    description: 'تغيير قلب حنفية وفحص المحبس الرئيسي',
    budgetText: '400 ج.م',
    publishImmediately: true,
    nowIso: baseTime,
  });
  assert.equal(pub.ok, true);
  if (!pub.ok) return;
  state = pub.state;

  const acceptIso = '2026-12-15T10:05:00.000Z';
  const acc = acceptJobMatch(state, {
    jobId: pub.data.job.id,
    providerId: 'prov_hassan',
    nowIso: acceptIso,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;
  state = acc.state;

  const match = acc.data.match;
  const expiresMs = Date.parse(match.communicationWindowUntil);
  assert.equal(expiresMs - Date.parse(acceptIso), 24 * 3_600_000);

  // 1ms before expiry -> OPEN
  const beforeIso = new Date(expiresMs - 1).toISOString();
  assert.equal(isMatchChatOpen(match.communicationWindowUntil, expiresMs - 1), true);
  assert.equal(isMatchChatExpired(match.communicationWindowUntil, expiresMs - 1), false);
  const okMsg = sendMatchChatMessage(state, {
    matchId: match.id,
    senderId: 'cust_nour',
    body: 'في انتظارك الساعة 3',
    nowIso: beforeIso,
  });
  assert.equal(okMsg.ok, true);
  if (!okMsg.ok) return;
  state = okMsg.state;

  // At exact expiry -> EXPIRED / read-only
  const exactIso = new Date(expiresMs).toISOString();
  assert.equal(isMatchChatOpen(match.communicationWindowUntil, expiresMs), false);
  assert.equal(isMatchChatExpired(match.communicationWindowUntil, expiresMs), true);
  const exactMsg = sendMatchChatMessage(state, {
    matchId: match.id,
    senderId: 'prov_hassan',
    body: 'رسالة عند انتهاء المهلة',
    nowIso: exactIso,
  });
  assert.equal(exactMsg.ok, false);
  assert.equal(exactMsg.code, 'COMM_WINDOW_CLOSED');

  // After expiry -> EXPIRED / read-only, MATCHED status & contacts preserved, review works
  const afterIso = new Date(expiresMs + 3_600_000).toISOString();
  const afterMsg = sendMatchChatMessage(state, {
    matchId: match.id,
    senderId: 'cust_nour',
    body: 'رسالة بعد 25 ساعة',
    nowIso: afterIso,
  });
  assert.equal(afterMsg.ok, false);
  assert.equal(afterMsg.code, 'COMM_WINDOW_CLOSED');

  const jobAfter = state.jobs.find((j) => j.id === pub.data.job.id);
  assert.equal(jobAfter?.status, 'MATCHED');
  assert.ok(match.customerPhoneRevealed);
  assert.ok(match.providerPhoneRevealed);
  assert.equal(state.chatMessages.filter((m) => m.matchId === match.id).length, 1);

  const reviewRes = submitMatchReview(state, {
    matchId: match.id,
    customerId: 'cust_nour',
    rating: 5,
    comment: 'خدمة ممتازة بعد انتهاء نافذة المحادثة',
    nowIso: afterIso,
  });
  assert.equal(reviewRes.ok, true);

  // Non-destructive wallet math check
  const custWallet = computeWalletSummary({
    userId: 'cust_nour',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: afterIso,
  });
  assert.equal(custWallet.bookBalanceEgp, custWallet.reservedBalanceEgp + custWallet.availableBalanceEgp);
  assert.ok(custWallet.availableBalanceEgp >= 0);
});
