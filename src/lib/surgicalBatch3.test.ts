import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeNextAddressDetailsOnSync,
  isLatestRequest,
  isSelfProfileReview,
  resolveRoleAssignTargetIdentifier,
  settleBooleanMutation,
  shouldClearBusyToken,
} from './batch3AsyncHelpers.ts';

const ROOT = process.cwd();
const readRepoFile = (relPath: string): string =>
  fs.readFileSync(path.join(ROOT, relPath), 'utf8');

// ============================================================================
// Workstream A — MEDIUM-05 targetIdentifier fallback & async token safety
// ============================================================================

test('Workstream A (MEDIUM-05): resolveRoleAssignTargetIdentifier prefers trimmed email and falls back to userId', () => {
  assert.equal(
    resolveRoleAssignTargetIdentifier({ email: '  reviewer@sanayee.app  ', userId: 'uid_1' }),
    'reviewer@sanayee.app'
  );
  assert.equal(
    resolveRoleAssignTargetIdentifier({ email: '', userId: 'uid_empty_email' }),
    'uid_empty_email'
  );
  assert.equal(
    resolveRoleAssignTargetIdentifier({ email: '   ', userId: '  uid_ws_email  ' }),
    'uid_ws_email'
  );
  assert.equal(
    resolveRoleAssignTargetIdentifier({ email: null, userId: 'uid_null_email' }),
    'uid_null_email'
  );
  assert.equal(resolveRoleAssignTargetIdentifier({ email: '', userId: '' }), '');
  assert.equal(resolveRoleAssignTargetIdentifier(null), '');
});

test('Workstream A: settleBooleanMutation resolves true only on strict true and catches rejections without leaking', async () => {
  assert.equal(await settleBooleanMutation(async () => true), true);
  assert.equal(await settleBooleanMutation(() => true), true);
  assert.equal(await settleBooleanMutation(async () => false), false);
  assert.equal(
    await settleBooleanMutation(async () => {
      throw new Error('NETWORK_FAILURE');
    }),
    false
  );
});

test('Workstream A/C: shouldClearBusyToken prevents an older completed mutation from clearing a newer active lock', () => {
  assert.equal(shouldClearBusyToken(1, 1), true);
  assert.equal(shouldClearBusyToken(2, 1), false);
  assert.equal(shouldClearBusyToken(2, 2), true);
});

test('Workstream A (Structural): App.tsx, AdminWorkspace.tsx, and AdminRolesPanel.tsx satisfy async Promise<boolean> and refresh contracts', () => {
  const appSrc = readRepoFile('src/App.tsx');
  const adminWsSrc = readRepoFile('src/components/AdminWorkspace.tsx');
  const rolesSrc = readRepoFile('src/components/AdminRolesPanel.tsx');

  // All 10 admin handlers + 2 profile review handlers + accept job + 4 secondary handlers are async in App.tsx
  for (const handlerName of [
    'onAssignProfileReviewAdmin={async',
    'onRevokeProfileReviewAdmin={async',
    'onSetAccountStatus={async',
    'onUpsertFeeConfig={async',
    'onUpdateSettings={async',
    'onDecideCategoryRequest={async',
    'onDecideReclassification={async',
    'onAdminInitiateReclassification={async',
    'onToggleReviewVisibility={async',
    'onRunMaintenance={async',
    'onDecideProfileReview={async',
    'onAddProfileNote={async',
    'onAcceptJob={async',
    'onSubmitCategoryRequest={async',
    'onSubmitReclassification={async',
    'onRespondReclassification={async',
    'onPublishDraft={async',
  ]) {
    assert.ok(appSrc.includes(handlerName), `Expected ${handlerName} in src/App.tsx`);
  }

  // Account status mutation increments cloudProfileRefreshNonce on Cloud success
  const setAccountStatusIdx = appSrc.indexOf('onSetAccountStatus={async');
  const upsertFeeIdx = appSrc.indexOf('onUpsertFeeConfig={async');
  assert.ok(setAccountStatusIdx > 0 && upsertFeeIdx > setAccountStatusIdx);
  const setAccountStatusBlock = appSrc.slice(setAccountStatusIdx, upsertFeeIdx);
  assert.ok(
    setAccountStatusBlock.includes('setCloudProfileRefreshNonce((n) => n + 1)'),
    'Expected onSetAccountStatus to increment cloudProfileRefreshNonce on Cloud success'
  );

  // AdminWorkspace passes cloudProfileRefreshNonce to AdminRolesPanel
  assert.ok(
    adminWsSrc.includes('cloudProfileRefreshNonce={cloudProfileRefreshNonce}'),
    'Expected AdminWorkspace to pass cloudProfileRefreshNonce to AdminRolesPanel'
  );

  // AdminRolesPanel accepts cloudProfileRefreshNonce and uses resolveRoleAssignTargetIdentifier (no raw acc.email fallback bug)
  assert.ok(rolesSrc.includes('cloudProfileRefreshNonce?: number'));
  assert.ok(rolesSrc.includes('resolveRoleAssignTargetIdentifier(acc)'));
  assert.equal(rolesSrc.includes('targetIdentifier: acc.email'), false);
});

// ============================================================================
// Workstream B — Provider Job Acceptance Full-Lifecycle In-Flight Lock
// ============================================================================

test('Workstream B (Structural): ProviderWorkspace locks acceptingJobId before both standard and Walking Delivery flows', () => {
  const provSrc = readRepoFile('src/components/ProviderWorkspace.tsx');
  const startIdx = provSrc.indexOf('const handleAcceptFeedJob = async');
  const endIdx = provSrc.indexOf('const handleRefreshFeed = useCallback', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const block = provSrc.slice(startIdx, endIdx);

  const lockPos = block.indexOf('setAcceptingJobId(jobId)');
  const walkingBranchPos = block.indexOf('isWalkingDeliveryCategory(craftId)');
  const awaitAcceptPos = block.indexOf('await settleBooleanMutation(() => onAcceptJob(jobId))');
  const finallyPos = block.indexOf('finally');

  assert.ok(lockPos > 0 && walkingBranchPos > lockPos, 'setAcceptingJobId must run BEFORE walking-delivery branch');
  assert.ok(awaitAcceptPos > lockPos, 'Standard accept must be awaited inside the locked try block');
  assert.ok(finallyPos > awaitAcceptPos, 'setAcceptingJobId(null) must be released in finally');
  assert.ok(provSrc.includes('disabled={Boolean(acceptingJobId)}'));
});

// ============================================================================
// Workstream C — Profile Review Self-Review Guard & Independent Locks
// ============================================================================

test('Workstream C (AUD-R2-05): isSelfProfileReview detects own profile accurately and avoids email-collision false positives', () => {
  // Exact match on profileOwnerId
  assert.equal(
    isSelfProfileReview(
      { profileId: 'prof_1', profileOwnerId: 'uid_reviewer', email: 'other@example.com' },
      { uid: 'uid_reviewer', email: 'reviewer@example.com' }
    ),
    true
  );

  // Exact match on profileId
  assert.equal(
    isSelfProfileReview(
      { profileId: 'uid_reviewer', profileOwnerId: '', email: 'a@example.com' },
      { uid: 'uid_reviewer', email: 'b@example.com' }
    ),
    true
  );

  // Different stable UIDs MUST NOT false-positive even if emails happen to match
  assert.equal(
    isSelfProfileReview(
      { profileId: 'uid_target', profileOwnerId: 'uid_target', email: 'shared@example.com' },
      { uid: 'uid_reviewer', email: 'SHARED@example.com' }
    ),
    false
  );

  // Missing stable ID on either side falls back to case-insensitive trimmed email equality
  assert.equal(
    isSelfProfileReview(
      { profileId: '', profileOwnerId: '', email: '  Admin@Sanayee.App ' },
      { uid: 'uid_reviewer', email: 'admin@sanayee.app' }
    ),
    true
  );
  assert.equal(
    isSelfProfileReview(
      { profileId: 'uid_target', profileOwnerId: 'uid_target', email: 'admin@sanayee.app' },
      { uid: '', email: 'ADMIN@sanayee.app' }
    ),
    true
  );

  // Missing or empty fields fail closed to false
  assert.equal(
    isSelfProfileReview({ profileId: '', profileOwnerId: '', email: '' }, { uid: '', email: '' }),
    false
  );
  assert.equal(isSelfProfileReview(null, { uid: 'uid_reviewer', email: 'a@b.com' }), false);
  assert.equal(isSelfProfileReview({ profileId: 'uid_1' }, null), false);
});

test('Workstream C (Structural): ProfileReviewPanel enforces self-review UI guard and independent decision/note locks', () => {
  const reviewSrc = readRepoFile('src/components/ProfileReviewPanel.tsx');
  assert.ok(reviewSrc.includes('isSelfProfileReview(selectedProfile, actor)'));
  assert.ok(reviewSrc.includes('data-testid="self-review-guard-banner"'));
  assert.ok(reviewSrc.includes('disabled={isSelfReview || isSubmittingDecision}'));
  assert.ok(reviewSrc.includes('isSubmittingNote'));
  assert.ok(reviewSrc.includes('busy={isSubmittingDecision}'));
});

// ============================================================================
// Workstream D — Customer Address Auto-Refill Fix & Secondary Form Locks
// ============================================================================

test('Workstream D (AUD-R2-04): computeNextAddressDetailsOnSync prevents auto-refill after clearing or editing while preserving customer-switch prefill', () => {
  // User clears field -> isDirty=true -> stays empty even when defaultAddress exists
  assert.equal(
    computeNextAddressDetailsOnSync({
      currentAddress: '',
      defaultAddress: '12 Road 9, Maadi',
      isDirty: true,
      switchedCustomer: false,
    }),
    ''
  );

  // User types custom address -> isDirty=true -> stays custom even when defaultAddress hydrates
  assert.equal(
    computeNextAddressDetailsOnSync({
      currentAddress: '5 Nile Corniche, Zamalek',
      defaultAddress: '12 Road 9, Maadi',
      isDirty: true,
      switchedCustomer: false,
    }),
    '5 Nile Corniche, Zamalek'
  );

  // Untouched empty field hydrates defaultAddress cleanly
  assert.equal(
    computeNextAddressDetailsOnSync({
      currentAddress: '',
      defaultAddress: '12 Road 9, Maadi',
      isDirty: false,
      switchedCustomer: false,
    }),
    '12 Road 9, Maadi'
  );

  // Switching customer resets cleanly to new customer's defaultAddress
  assert.equal(
    computeNextAddressDetailsOnSync({
      currentAddress: 'Old Customer Custom Address',
      defaultAddress: 'New Customer Default',
      isDirty: true,
      switchedCustomer: true,
    }),
    'New Customer Default'
  );
  assert.equal(
    computeNextAddressDetailsOnSync({
      currentAddress: 'Old Customer Custom Address',
      defaultAddress: null,
      isDirty: true,
      switchedCustomer: true,
    }),
    ''
  );
});

test('Workstream D (Structural): CustomerWorkspace removes addressDetails from prefill deps and marks contactDirtyRef on address change', () => {
  const custSrc = readRepoFile('src/components/CustomerWorkspace.tsx');
  const syncStart = custSrc.indexOf('// Sync customer profile auto-fill');
  const syncEnd = custSrc.indexOf('// Keep selected category pointed', syncStart);
  assert.ok(syncStart > 0 && syncEnd > syncStart);
  const syncEffect = custSrc.slice(syncStart, syncEnd);

  // Dependency array must NOT contain addressDetails
  const depsStart = syncEffect.lastIndexOf('], [');
  const depsBlock = syncEffect.slice(depsStart);
  assert.equal(depsBlock.includes('addressDetails'), false);

  // job-address-input onChange sets contactDirtyRef.current = true
  const addrInputIdx = custSrc.indexOf('data-testid="job-address-input"');
  const addrInputBlock = custSrc.slice(addrInputIdx, addrInputIdx + 260);
  assert.ok(addrInputBlock.includes('contactDirtyRef.current = true;'));
  assert.ok(custSrc.includes('Boolean(publishingDraftId)'));
});

// ============================================================================
// Workstream E — Uncancelled Async Effect Guards (Out-of-Order Race Simulation)
// ============================================================================

test('Workstream E (AUD-R2-10): isLatestRequest drops stale success AND stale error responses on rapid account switch or unmount', async () => {
  assert.equal(isLatestRequest(3, 3, false), true);
  assert.equal(isLatestRequest(3, 2, false), false);
  assert.equal(isLatestRequest(3, 3, true), false);

  // Simulate rapid switch from User A (slow request #1) to User B (fast request #2)
  let activeSeq = 0;
  let stateValue: string | null = null;
  let errorValue: string | null = null;

  const runGuardedFetch = async (
    fetchImpl: () => Promise<string>,
    isCancelled: () => boolean
  ) => {
    const reqSeq = ++activeSeq;
    try {
      const value = await fetchImpl();
      if (!isLatestRequest(activeSeq, reqSeq, isCancelled())) return;
      stateValue = value;
    } catch (err) {
      if (!isLatestRequest(activeSeq, reqSeq, isCancelled())) return;
      errorValue = (err as Error).message;
    }
  };

  let resolveUserA!: (v: string) => void;
  let rejectUserAError!: (e: Error) => void;
  let cancelledA = false;

  const slowUserASuccess = runGuardedFetch(
    () => new Promise<string>((resolve) => { resolveUserA = resolve; }),
    () => cancelledA
  );

  // User switches to User B before User A resolves
  cancelledA = true;
  activeSeq += 1;
  await runGuardedFetch(async () => 'USER_B_DATA', () => false);
  assert.equal(stateValue, 'USER_B_DATA');

  // Now stale User A resolves late — MUST NOT overwrite User B
  resolveUserA('STALE_USER_A_DATA');
  await slowUserASuccess;
  assert.equal(stateValue, 'USER_B_DATA');
  assert.equal(errorValue, null);

  // Also test stale rejection path: User B triggers refresh, then unmounts before rejection arrives
  let unmounted = false;
  const failingBeforeUnmount = runGuardedFetch(
    () => new Promise<string>((_resolve, reject) => { rejectUserAError = reject; }),
    () => unmounted
  );
  unmounted = true;
  activeSeq += 1;
  rejectUserAError(new Error('STALE_NETWORK_ERROR'));
  await failingBeforeUnmount;
  assert.equal(errorValue, null);
});

test('Workstream E (Structural): WalletPanel and AccountDeletionPanel guard async effects across success and catch paths', () => {
  const walletSrc = readRepoFile('src/components/WalletPanel.tsx');
  const delSrc = readRepoFile('src/components/AccountDeletionPanel.tsx');

  assert.ok(walletSrc.includes('paymobTxSeqRef'));
  assert.ok(walletSrc.includes('paymobConfigSeqRef'));
  assert.ok(walletSrc.includes('let cancelled = false;'));
  assert.ok(walletSrc.includes('cancelled = true;'));
  assert.ok(walletSrc.includes('.catch(() => {'));

  assert.ok(delSrc.includes('statusReqSeqRef'));
  assert.ok(delSrc.includes('let cancelled = false;'));
  assert.ok(delSrc.includes('cancelled = true;'));
  assert.ok(delSrc.includes('} catch {'));
});

// ============================================================================
// Hard Red Line — firestore.indexes.json Immutability Check
// ============================================================================

test('Hard Red Line: firestore.indexes.json SHA-256 remains strictly unmodified', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'));
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  assert.equal(sha, '3505ae686be4d4a8c014f77d8bed93423ad7590d8f11a99b94205ff49023a3ac');
});
