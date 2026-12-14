import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';
import {
  createAdminRouter,
  ProfileReviewAdminService,
} from './profileReviewAdmin.ts';
import { PaymobPaymentService } from './paymob.ts';
import {
  executeTrustedBulkPromotionGrant,
  executeTrustedFinancialMaintenance,
  executeTrustedKycOrAccountTransition,
} from './trustedOperations.ts';
import {
  addProfileInternalReviewNote,
  assignProfileReviewAdminRole,
  decideProfileReview,
  revokeProfileReviewAdminRole,
  type AdminActorIdentity,
} from '../domain/profileReview.ts';
import { BASE_NOW_ISO, createInitialMarketplaceState } from '../domain/seed.ts';

const FOUNDER_HEADERS = {
  'x-actor-uid': 'admin_ops',
  'x-actor-email': 'coolmou245@gmail.com',
  'x-actor-email-verified': 'true',
  'x-actor-name': 'Sanayee Operations Admin',
};

const NOUR_HEADERS = {
  'x-actor-uid': 'cust_nour',
  'x-actor-email': 'nour.mansour@sanayee.eg',
  'x-actor-email-verified': 'true',
  'x-actor-name': 'Nour Mansour',
};

const HASSAN_HEADERS = {
  'x-actor-uid': 'prov_hassan',
  'x-actor-email': 'hassan.plumbing@sanayee.eg',
  'x-actor-email-verified': 'true',
  'x-actor-name': 'Hassan El-Masry',
};

const SALMA_HEADERS = {
  'x-actor-uid': 'cust_salma',
  'x-actor-email': 'salma.fathy@sanayee.eg',
  'x-actor-email-verified': 'true',
  'x-actor-name': 'Salma Fathy',
};

async function startTestAdminServer(service?: ProfileReviewAdminService): Promise<{
  baseUrl: string;
  service: ProfileReviewAdminService;
  close: () => Promise<void>;
}> {
  const adminService = service ?? new ProfileReviewAdminService(createInitialMarketplaceState(BASE_NOW_ISO));
  const paymobService = new PaymobPaymentService();
  const app = createApiApp(paymobService, {
    adminRouter: createAdminRouter(adminService),
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolveListen) => {
    const s = app.listen(0, '127.0.0.1', () => resolveListen(s));
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    service: adminService,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      ),
  };
}

async function apiJson(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('1 & 2. Unauthorized users are blocked while assigned PROFILE_REVIEW_ADMIN accesses queue, details, documents, and history', async () => {
  const { baseUrl, close } = await startTestAdminServer();
  try {
    // Unauthenticated -> 401
    const unauth = await apiJson(baseUrl, '/api/admin/profiles');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.code, 'UNAUTHENTICATED');

    // Regular verified Customer -> 403 (even if forging client role header!)
    const forgedCust = await apiJson(baseUrl, '/api/admin/profiles', {
      headers: {
        ...NOUR_HEADERS,
        'x-actor-role': 'SUPER_ADMIN',
      },
    });
    assert.equal(forgedCust.status, 403);
    assert.equal(forgedCust.json.code, 'FORBIDDEN_ADMIN_ACCESS');

    // Regular Provider -> 403
    const provTry = await apiJson(baseUrl, '/api/admin/profiles', { headers: HASSAN_HEADERS });
    assert.equal(provTry.status, 403);

    // Unverified email -> 403 EMAIL_NOT_VERIFIED
    const unverifiedFounder = await apiJson(baseUrl, '/api/admin/profiles', {
      headers: { ...FOUNDER_HEADERS, 'x-actor-email-verified': 'false' },
    });
    assert.equal(unverifiedFounder.status, 403);
    assert.equal(unverifiedFounder.json.code, 'EMAIL_NOT_VERIFIED');

    // Founder searches assignable verified accounts and assigns PROFILE_REVIEW_ADMIN to Nour
    const searchRes = await apiJson(baseUrl, '/api/admin/roles/search?q=nour.mansour@sanayee.eg', {
      headers: FOUNDER_HEADERS,
    });
    assert.equal(searchRes.status, 200);
    assert.equal((searchRes.json.accounts as unknown[]).length, 1);

    const assignRes = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: {
        targetIdentifier: 'nour.mansour@sanayee.eg',
        reason: 'Dedicated reviewer for Cairo onboarding queue',
      },
    });
    assert.equal(assignRes.status, 201);
    assert.equal((assignRes.json.assignment as Record<string, unknown>).adminRole, 'PROFILE_REVIEW_ADMIN');

    // Now Nour can read profiles queue (Customers + Providers), profile details, documents, and history
    const queueRes = await apiJson(baseUrl, '/api/admin/profiles', { headers: NOUR_HEADERS });
    assert.equal(queueRes.status, 200);
    const profiles = queueRes.json.profiles as Array<Record<string, unknown>>;
    assert.equal(profiles.length, 5); // 2 customers + 3 providers
    assert.ok(profiles.some((p) => p.profileId === 'cust_salma' && p.profileType === 'CUSTOMER'));
    assert.ok(profiles.some((p) => p.profileId === 'prov_tarek' && p.profileType === 'PROVIDER'));

    const detailRes = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek', {
      headers: NOUR_HEADERS,
    });
    assert.equal(detailRes.status, 200);
    const detailProfile = detailRes.json.profile as Record<string, unknown>;
    assert.equal(detailProfile.profileId, 'prov_tarek');
    assert.ok(Array.isArray(detailProfile.documents));
    assert.ok((detailProfile.documents as unknown[]).length >= 2);
    assert.ok(Array.isArray(detailRes.json.decisions));
    assert.ok(Array.isArray(detailRes.json.notes));
  } finally {
    await close();
  }
});

test('3, 4, 5, 6, 7. Customer approval, Provider approval, mandatory Reject reason, mandatory Request Changes, and private internal notes', async () => {
  const { baseUrl, service, close } = await startTestAdminServer();
  try {
    // Assign Nour as PROFILE_REVIEW_ADMIN
    const assignRes = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetIdentifier: 'cust_nour' },
    });
    assert.equal(assignRes.status, 201);

    // 5a. Rejection without reason MUST fail (400 REASON_REQUIRED)
    const rejectMissing = await apiJson(baseUrl, '/api/admin/profiles/cust_salma/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'REJECTED',
        reason: ' ',
        expectedVersion: 1,
      },
    });
    assert.equal(rejectMissing.status, 400);
    assert.equal(rejectMissing.json.code, 'REASON_REQUIRED');

    // 6a. Request Changes without explanation MUST fail (400 REASON_REQUIRED)
    const changesMissing = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'PROVIDER',
        decisionType: 'CHANGES_REQUESTED',
        reason: '',
        expectedVersion: 1,
      },
    });
    assert.equal(changesMissing.status, 400);
    assert.equal(changesMissing.json.code, 'REASON_REQUIRED');

    // 7. Add standalone internal note -> stored & audited, NEVER sent in user notification
    const notifCountBefore = service
      .getState()
      .notifications.filter((n) => n.userId === 'prov_tarek').length;
    const noteRes = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek/notes', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'PROVIDER',
        note: 'INTERNAL_SECRET_FLAG: Cross-checked national ID hologram clarity.',
      },
    });
    assert.equal(noteRes.status, 201);
    const notifCountAfterNote = service
      .getState()
      .notifications.filter((n) => n.userId === 'prov_tarek').length;
    assert.equal(notifCountAfterNote, notifCountBefore);

    // 6b. Request Changes with mandatory explanation -> keeps PENDING_REVIEW, opens task, increments version to 2
    const changesOk = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'PROVIDER',
        decisionType: 'CHANGES_REQUESTED',
        reason: 'Please upload a clearer photo of the back of your National ID.',
        internalNote: 'INTERNAL_CHECK_NOTE: Slight glare on top corner.',
        requestedFields: { national_id_back_url: 'Glare obscures address line' },
        expectedVersion: 1,
      },
    });
    assert.equal(changesOk.status, 200);
    assert.equal(changesOk.json.newStatus, 'PENDING_REVIEW');
    assert.equal(changesOk.json.newVersion, 2);

    // Verify internalNote NEVER leaks into provider notifications
    const tarekNotifs = service
      .getState()
      .notifications.filter((n) => n.userId === 'prov_tarek');
    assert.ok(tarekNotifs.length > notifCountBefore);
    for (const notif of tarekNotifs) {
      assert.equal(notif.bodyEn.includes('INTERNAL_CHECK_NOTE'), false);
      assert.equal(notif.bodyAr.includes('INTERNAL_CHECK_NOTE'), false);
      assert.equal(notif.bodyEn.includes('INTERNAL_SECRET_FLAG'), false);
    }

    // 4. Approve Provider (prov_tarek) at version 2 -> APPROVED, version 3
    const approveProv = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'PROVIDER',
        decisionType: 'APPROVED',
        internalNote: 'Re-verified ID documents cleanly.',
        expectedVersion: 2,
      },
    });
    assert.equal(approveProv.status, 200);
    assert.equal(approveProv.json.newStatus, 'APPROVED');
    assert.equal(approveProv.json.newVersion, 3);

    // 5b. Reject Customer (cust_salma) with mandatory reason -> REJECTED, version 2
    const rejectCust = await apiJson(baseUrl, '/api/admin/profiles/cust_salma/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'REJECTED',
        reason: 'Submitted utility verification image is unreadable.',
        expectedVersion: 1,
      },
    });
    assert.equal(rejectCust.status, 200);
    assert.equal(rejectCust.json.newStatus, 'REJECTED');
    assert.equal(rejectCust.json.newVersion, 2);

    // 3. Approve Customer (cust_salma) at version 2 -> APPROVED, version 3
    const approveCust = await apiJson(baseUrl, '/api/admin/profiles/cust_salma/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        expectedVersion: 2,
      },
    });
    assert.equal(approveCust.status, 200);
    assert.equal(approveCust.json.newStatus, 'APPROVED');
    assert.equal(approveCust.json.newVersion, 3);

    // Verify full review record integrity on prov_tarek
    const histRes = await apiJson(baseUrl, '/api/admin/profiles/prov_tarek', {
      headers: NOUR_HEADERS,
    });
    const decisions = histRes.json.decisions as Array<Record<string, unknown>>;
    assert.equal(decisions.length, 2);
    const latest = decisions[0];
    assert.equal(latest.profileId, 'prov_tarek');
    assert.equal(latest.profileOwnerId, 'prov_tarek');
    assert.equal(latest.profileType, 'PROVIDER');
    assert.equal(latest.reviewerId, 'cust_nour');
    assert.equal(latest.reviewerRole, 'PROFILE_REVIEW_ADMIN');
    assert.equal(latest.previousStatus, 'PENDING_REVIEW');
    assert.equal(latest.newStatus, 'APPROVED');
    assert.equal(latest.decisionType, 'APPROVED');
    assert.equal(latest.previousVersion, 2);
    assert.equal(latest.newVersion, 3);
    assert.ok(typeof latest.createdAt === 'string' && latest.createdAt.length > 10);
  } finally {
    await close();
  }
});

test('8, 9, 10, 11, 12. PROFILE_REVIEW_ADMIN is strictly blocked from wallets, ledgers, fees, settings, payments, maintenance, account suspension, and role escalation', async () => {
  const { baseUrl, service, close } = await startTestAdminServer();
  try {
    // Assign Nour as PROFILE_REVIEW_ADMIN
    const assignRes = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetIdentifier: 'cust_nour' },
    });
    assert.equal(assignRes.status, 201);

    const ledgerCountBefore = service.getState().ledgers.length;
    const settingsBefore = { ...service.getState().settings };
    const feesBefore = JSON.stringify(service.getState().feeConfigs);

    // 8. Attempted wallet modification -> 403
    const walletTry = await apiJson(baseUrl, '/api/admin/wallet/adjust', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { userId: 'cust_nour', amountEgp: 500, idempotencyKey: 'hack_wallet_1' },
    });
    assert.equal(walletTry.status, 403);
    assert.equal(walletTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 9. Attempted Ledger modification -> 403
    const ledgerTry = await apiJson(baseUrl, '/api/admin/ledger/entry', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { userId: 'cust_nour', amountEgp: 250, idempotencyKey: 'hack_ledger_1' },
    });
    assert.equal(ledgerTry.status, 403);
    assert.equal(ledgerTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 10a. Attempted Match Fee modification -> 403
    const feeTry = await apiJson(baseUrl, '/api/admin/fees', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { craftId: 'cat_plumbing', customerFeeEgp: 0, providerFeeEgp: 0 },
    });
    assert.equal(feeTry.status, 403);
    assert.equal(feeTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 10b. Attempted Platform Settings modification -> 403
    const settingsTry = await apiJson(baseUrl, '/api/admin/settings', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { minTopUpEgp: 1, defaultCustomerFeeEgp: 0 },
    });
    assert.equal(settingsTry.status, 403);
    assert.equal(settingsTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 12a. Attempted Payment / Paymob administration -> 403
    const payTry = await apiJson(baseUrl, '/api/admin/payments/config', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {},
    });
    assert.equal(payTry.status, 403);
    assert.equal(payTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 12b. Attempted Financial Maintenance -> 403
    const maintTry = await apiJson(baseUrl, '/api/admin/maintenance/run', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {},
    });
    assert.equal(maintTry.status, 403);
    assert.equal(maintTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 12c. Attempted Account Suspension -> 403
    const suspendTry = await apiJson(baseUrl, '/api/admin/accounts/status', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        userId: 'prov_hassan',
        targetRole: 'PROVIDER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Unauthorized suspension attempt',
        internalNote: 'Should be blocked',
      },
    });
    assert.equal(suspendTry.status, 403);
    assert.equal(suspendTry.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // 11a. PROFILE_REVIEW_ADMIN trying to view/assign/revoke roles -> 403
    const listRolesTry = await apiJson(baseUrl, '/api/admin/roles', { headers: NOUR_HEADERS });
    assert.equal(listRolesTry.status, 403);

    const assignByReviewerTry = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { targetIdentifier: 'cust_salma' },
    });
    assert.equal(assignByReviewerTry.status, 403);

    const revokeByReviewerTry = await apiJson(baseUrl, '/api/admin/roles/revoke', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: { targetUserId: 'cust_nour', reason: 'Self revoke' },
    });
    assert.equal(revokeByReviewerTry.status, 403);

    // 11b. Regular user attempting self-assignment -> 403
    const selfAssignTry = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: SALMA_HEADERS,
      body: { targetIdentifier: 'cust_salma' },
    });
    assert.equal(selfAssignTry.status, 403);

    // 11c. Even Founder cannot escalate target to ADMIN/SUPER_ADMIN through this endpoint -> 403
    const escalateTry = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetIdentifier: 'cust_salma', targetRole: 'SUPER_ADMIN' },
    });
    assert.equal(escalateTry.status, 403);
    assert.equal(escalateTry.json.code, 'ROLE_ESCALATION_BLOCKED');

    // 11d. Founder cannot self-assign or modify Founder role -> 403
    const founderSelfTry = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetIdentifier: 'coolmou245@gmail.com' },
    });
    assert.equal(founderSelfTry.status, 403);
    assert.equal(founderSelfTry.json.code, 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN');

    // Verify ZERO mutation to financial / commercial state
    assert.equal(service.getState().ledgers.length, ledgerCountBefore);
    assert.deepEqual(service.getState().settings, settingsBefore);
    assert.equal(JSON.stringify(service.getState().feeConfigs), feesBefore);

    // 12d. Trusted backend executors also strictly reject PROFILE_REVIEW_ADMIN for financial/account ops
    const reviewerTrustedActor = {
      uid: 'cust_nour',
      role: 'PROFILE_REVIEW_ADMIN' as const,
      emailVerified: true,
    };
    const state = service.getState();
    const maintDomain = executeTrustedFinancialMaintenance(state, {
      actor: reviewerTrustedActor,
      nowIso: BASE_NOW_ISO,
    });
    assert.equal(maintDomain.ok, false);
    if (!maintDomain.ok) assert.equal(maintDomain.code, 'FORBIDDEN_MAINTENANCE_CALLER');

    const promoDomain = executeTrustedBulkPromotionGrant(state, {
      actor: reviewerTrustedActor,
      scope: 'ALL_USERS',
      code: 'HACK_PROMO',
      titleAr: 'اختبار',
      titleEn: 'Test',
      discountType: 'FIXED_EGP',
      valueEgp: 10,
      validDays: 7,
      onlyActiveAccounts: true,
      maxFinancialExposureEgp: 500,
      nowIso: BASE_NOW_ISO,
    });
    assert.equal(promoDomain.ok, false);
    if (!promoDomain.ok) assert.equal(promoDomain.code, 'ADMIN_REQUIRED');

    const suspendKycDomain = executeTrustedKycOrAccountTransition(state, {
      kind: 'KYC',
      actor: reviewerTrustedActor,
      providerId: 'prov_hassan',
      action: 'SUSPEND',
      reason: 'Unauthorized suspend',
      nowIso: BASE_NOW_ISO,
    });
    assert.equal(suspendKycDomain.ok, false);
    if (!suspendKycDomain.ok) assert.equal(suspendKycDomain.code, 'FORBIDDEN_ACCOUNT_CONTROL');

    const suspendAccountDomain = executeTrustedKycOrAccountTransition(state, {
      kind: 'ACCOUNT_STATUS',
      actor: reviewerTrustedActor,
      userId: 'cust_salma',
      userRole: 'CUSTOMER',
      nextStatus: 'SUSPENDED',
      reasonVisible: 'Unauthorized',
      noteInternal: 'Unauthorized',
      nowIso: BASE_NOW_ISO,
    });
    assert.equal(suspendAccountDomain.ok, false);
    if (!suspendAccountDomain.ok) assert.equal(suspendAccountDomain.code, 'FORBIDDEN_ACCOUNT_CONTROL');
  } finally {
    await close();
  }
});

test('13. Concurrent review decisions on the same profile version allow exactly one winner and reject the second with 409', async () => {
  const { baseUrl, service, close } = await startTestAdminServer();
  try {
    // Assign two separate PROFILE_REVIEW_ADMIN users (Nour & Hassan)
    assert.equal(
      (
        await apiJson(baseUrl, '/api/admin/roles/assign', {
          method: 'POST',
          headers: FOUNDER_HEADERS,
          body: { targetIdentifier: 'cust_nour' },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await apiJson(baseUrl, '/api/admin/roles/assign', {
          method: 'POST',
          headers: FOUNDER_HEADERS,
          body: { targetIdentifier: 'prov_hassan' },
        })
      ).status,
      201
    );

    // Both reviewers concurrently submit conflicting decisions on prov_tarek at expectedVersion: 1
    const [resA, resB] = await Promise.all([
      apiJson(baseUrl, '/api/admin/profiles/prov_tarek/decision', {
        method: 'POST',
        headers: NOUR_HEADERS,
        body: {
          profileType: 'PROVIDER',
          decisionType: 'APPROVED',
          expectedVersion: 1,
        },
      }),
      apiJson(baseUrl, '/api/admin/profiles/prov_tarek/decision', {
        method: 'POST',
        headers: HASSAN_HEADERS,
        body: {
          profileType: 'PROVIDER',
          decisionType: 'REJECTED',
          reason: 'Conflicting concurrent rejection',
          expectedVersion: 1,
        },
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const loser = resA.status === 409 ? resA : resB;
    assert.equal(loser.json.code, 'CONCURRENT_REVIEW_CONFLICT');

    // Exactly ONE new review record was persisted for prov_tarek and version is 2 (never 3)
    const tarekReviews = (service.getState().profileReviews ?? []).filter(
      (r) => r.profileId === 'prov_tarek'
    );
    assert.equal(tarekReviews.length, 1);
    const tarek = service.getState().providers.find((p) => p.id === 'prov_tarek');
    assert.equal(tarek?.reviewVersion, 2);
  } finally {
    await close();
  }
});

test('15. Immediate role revocation revokes permissions on the very next request and preserves append-only history', async () => {
  const { baseUrl, close } = await startTestAdminServer();
  try {
    // Assign Nour
    const assign = await apiJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetIdentifier: 'cust_nour', reason: 'Shift reviewer' },
    });
    assert.equal(assign.status, 201);

    // Nour currently has access
    const beforeRevoke = await apiJson(baseUrl, '/api/admin/profiles', { headers: NOUR_HEADERS });
    assert.equal(beforeRevoke.status, 200);

    // Revocation without reason fails
    const badRevoke = await apiJson(baseUrl, '/api/admin/roles/revoke', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetUserId: 'cust_nour', reason: '' },
    });
    assert.equal(badRevoke.status, 400);
    assert.equal(badRevoke.json.code, 'REASON_REQUIRED');

    // Founder revokes Nour's role
    const revoke = await apiJson(baseUrl, '/api/admin/roles/revoke', {
      method: 'POST',
      headers: FOUNDER_HEADERS,
      body: { targetUserId: 'cust_nour', reason: 'Completed review shift rotation' },
    });
    assert.equal(revoke.status, 200);

    // IMMEDIATELY on next call, Nour loses all review access (read & write -> 403)
    const afterRevokeRead = await apiJson(baseUrl, '/api/admin/profiles', {
      headers: NOUR_HEADERS,
    });
    assert.equal(afterRevokeRead.status, 403);
    assert.equal(afterRevokeRead.json.code, 'FORBIDDEN_ADMIN_ACCESS');

    const afterRevokeWrite = await apiJson(baseUrl, '/api/admin/profiles/cust_salma/decision', {
      method: 'POST',
      headers: NOUR_HEADERS,
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
      },
    });
    assert.equal(afterRevokeWrite.status, 403);

    // Founder inspects role assignment list and append-only history
    const rolesState = await apiJson(baseUrl, '/api/admin/roles', { headers: FOUNDER_HEADERS });
    assert.equal(rolesState.status, 200);
    assert.equal((rolesState.json.activeAssignments as unknown[]).length, 0);
    const history = rolesState.json.history as Array<Record<string, unknown>>;
    assert.equal(history.length, 2);
    assert.equal(history[0].action, 'REVOKED');
    assert.equal(history[0].previousRole, 'PROFILE_REVIEW_ADMIN');
    assert.equal(history[0].newRole, 'NONE');
    assert.equal(history[1].action, 'ASSIGNED');
  } finally {
    await close();
  }
});

test('14 & 16. Firestore security rules enforce strict isolation & append-only logs, and WEBHOOK_ONLY_MODE blocks all /api/admin/* routes', async () => {
  // Static security audit of firestore.rules
  const rulesText = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');

  // Tiered helpers exist and flat isAdmin() is gone
  assert.ok(rulesText.includes('function isSuperAdmin()'));
  assert.ok(rulesText.includes('function isFullAdmin()'));
  assert.ok(rulesText.includes('function isProfileReviewAdmin()'));
  assert.equal(rulesText.includes('function isAdmin()'), false);

  // Financial, settings, payment, and admin collections strictly require isFullAdmin() or isSuperAdmin()
  const walletsIdx = rulesText.indexOf('match /wallets/{userId}');
  const promotionsIdx = rulesText.indexOf('match /promotions/{promoId}');
  const walletsBlock = rulesText.slice(walletsIdx, promotionsIdx);
  assert.ok(walletsBlock.includes('isFullAdmin()'));
  assert.equal(walletsBlock.includes('isProfileReviewAdmin()'), false);
  assert.equal(walletsBlock.includes('canReviewProfiles()'), false);

  const settingsIdx = rulesText.indexOf('match /platform_settings/{settingId}');
  const auditIdx = rulesText.indexOf('match /audit_logs/{logId}');
  const settingsBlock = rulesText.slice(settingsIdx, auditIdx);
  assert.ok(settingsBlock.includes('allow create, update, delete: if false;'));
  assert.equal(settingsBlock.includes('isProfileReviewAdmin()'), false);

  const paymentsIdx = rulesText.indexOf('match /payment_transactions/{paymentId}');
  const paymentsBlock = rulesText.slice(paymentsIdx);
  assert.ok(paymentsBlock.includes('isFullAdmin()'));
  assert.ok(paymentsBlock.includes('allow create, update, delete: if false;'));
  assert.equal(paymentsBlock.includes('isProfileReviewAdmin()'), false);

  // Admins collection & role history strictly locked to isSuperAdmin() with no self-assignment
  const adminsIdx = rulesText.indexOf('match /admins/{adminId}');
  const historyIdx = rulesText.indexOf('match /admin_role_history/{entryId}');
  const reviewsIdx = rulesText.indexOf('match /profile_reviews/{reviewId}');
  const adminsBlock = rulesText.slice(adminsIdx, historyIdx);
  const roleHistoryBlock = rulesText.slice(historyIdx, reviewsIdx);
  assert.ok(adminsBlock.includes('adminId != request.auth.uid'));
  assert.ok(adminsBlock.includes("request.resource.data.adminRole == 'PROFILE_REVIEW_ADMIN'"));
  assert.ok(adminsBlock.includes('allow delete: if false;'));
  assert.ok(roleHistoryBlock.includes('allow update, delete: if false;'));

  // Append-only guarantees on profile_reviews and profile_review_notes
  const notesIdx = rulesText.indexOf('match /profile_review_notes/{noteId}');
  const usersIdx = rulesText.indexOf('match /users/{userId}');
  const profileReviewsBlock = rulesText.slice(reviewsIdx, notesIdx);
  const profileNotesBlock = rulesText.slice(notesIdx, usersIdx);
  assert.ok(profileReviewsBlock.includes('allow update, delete: if false;'));
  assert.ok(profileReviewsBlock.includes('d.newVersion == d.previousVersion + 1'));
  assert.ok(profileNotesBlock.includes('allow update, delete: if false;'));

  // Domain-level validation: pure functions enforce unverified & suspended target blocks
  const baseState = createInitialMarketplaceState(BASE_NOW_ISO);
  const founderActor: AdminActorIdentity = {
    uid: 'admin_ops',
    email: 'coolmou245@gmail.com',
    displayName: 'Founder',
    emailVerified: true,
  };
  const unverifiedState = {
    ...baseState,
    customers: baseState.customers.map((c) =>
      c.id === 'cust_salma' ? { ...c, emailVerified: false } : c
    ),
  };
  const unverifiedAssign = assignProfileReviewAdminRole(unverifiedState, {
    actor: founderActor,
    targetIdentifier: 'cust_salma',
  });
  assert.equal(unverifiedAssign.ok, false);
  if (!unverifiedAssign.ok) assert.equal(unverifiedAssign.code, 'TARGET_EMAIL_UNVERIFIED');

  // Direct domain note & decision sanity check
  const assigned = assignProfileReviewAdminRole(baseState, {
    actor: founderActor,
    targetIdentifier: 'cust_nour',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(assigned.ok, true);
  if (assigned.ok) {
    const nourActor: AdminActorIdentity = {
      uid: 'cust_nour',
      email: 'nour.mansour@sanayee.eg',
      emailVerified: true,
    };
    const noted = addProfileInternalReviewNote(assigned.state, {
      actor: nourActor,
      profileId: 'cust_salma',
      profileType: 'CUSTOMER',
      note: 'Checked phone format and Cairo address.',
      nowIso: BASE_NOW_ISO,
    });
    assert.equal(noted.ok, true);
    if (noted.ok) {
      const decided = decideProfileReview(noted.state, {
        actor: nourActor,
        profileId: 'cust_salma',
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
        nowIso: BASE_NOW_ISO,
      });
      assert.equal(decided.ok, true);
      if (decided.ok) {
        const revoked = revokeProfileReviewAdminRole(decided.state, {
          actor: founderActor,
          targetUserId: 'cust_nour',
          reason: 'Done testing',
          nowIso: BASE_NOW_ISO,
        });
        assert.equal(revoked.ok, true);
      }
    }
  }

  // 16. Verify WEBHOOK_ONLY_MODE app strictly returns 404 on every /api/admin/* path
  const webhookApp = createWebhookOnlyApp(new PaymobPaymentService());
  const webhookServer = await new Promise<ReturnType<typeof webhookApp.listen>>((r) => {
    const s = webhookApp.listen(0, '127.0.0.1', () => r(s));
  });
  const addr = webhookServer.address() as AddressInfo;
  try {
    const adminProfiles404 = await apiJson(`http://127.0.0.1:${addr.port}`, '/api/admin/profiles', {
      headers: FOUNDER_HEADERS,
    });
    assert.equal(adminProfiles404.status, 404);
    assert.equal(adminProfiles404.json.code, 'NOT_FOUND');

    const adminRoles404 = await apiJson(`http://127.0.0.1:${addr.port}`, '/api/admin/roles', {
      headers: FOUNDER_HEADERS,
    });
    assert.equal(adminRoles404.status, 404);
  } finally {
    await new Promise<void>((r, rej) => webhookServer.close((e) => (e ? rej(e) : r())));
  }
});
