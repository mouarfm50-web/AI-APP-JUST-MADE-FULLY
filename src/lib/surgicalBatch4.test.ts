import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  complaintStatusChipClass,
  labelAuditAction,
  labelShortfallStatus,
  statusColorClass,
} from '../i18n/translations.ts';
import {
  mergeOpenJobsIntoList,
  shouldApplyOpenJobsPollResult,
} from './openJobsSync.ts';
import type { JobRequest } from '../domain/types.ts';

const ROOT = process.cwd();

function readText(relPath: string): string {
  return fs.readFileSync(path.resolve(ROOT, relPath), 'utf8');
}

// =============================================================================
// Hard Red Line: firestore.indexes.json MUST remain unmodified
// =============================================================================

test('Hard Red Line: firestore.indexes.json SHA-256 remains unmodified', () => {
  const buf = fs.readFileSync(path.resolve(ROOT, 'firestore.indexes.json'));
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  assert.equal(
    sha,
    '3505ae686be4d4a8c014f77d8bed93423ad7590d8f11a99b94205ff49023a3ac'
  );
});

// =============================================================================
// Workstream A: Arabic/RTL Localization, Breadcrumb & UI Polish
// =============================================================================

test('Workstream A1: App.tsx breadcrumb explicitly handles adminTab === walking_delivery before Audit Log fallback', () => {
  const appSrc = readText('src/App.tsx');
  const wdIdx = appSrc.indexOf("if (adminTab === 'walking_delivery')");
  const auditFallbackIdx = appSrc.indexOf("return isAr ? 'سجل التدقيق' : 'Audit Log';");
  assert.ok(wdIdx > 0, 'walking_delivery breadcrumb branch must exist');
  assert.ok(auditFallbackIdx > wdIdx, 'walking_delivery branch must precede Audit Log fallback');
  assert.match(appSrc, /إعدادات توصيل المشي/);
  assert.match(appSrc, /Walking Delivery Settings/);
});

test('Workstream A2: labelShortfallStatus and labelAuditAction localize known codes cleanly in Arabic & English', () => {
  assert.equal(labelShortfallStatus('OPEN_SHORTFALL', 'ar'), 'عجز مفتوح');
  assert.equal(labelShortfallStatus('OPEN_SHORTFALL', 'en'), 'Open Shortfall');
  assert.equal(labelShortfallStatus('PARTIALLY_RECOVERED', 'ar'), 'مسترد جزئياً');
  assert.equal(labelShortfallStatus('PARTIALLY_RECOVERED', 'en'), 'Partially Recovered');
  assert.equal(labelShortfallStatus('RECOVERED', 'ar'), 'تمت التسوية بالكامل');
  assert.equal(labelShortfallStatus('RECOVERED', 'en'), 'Recovered');
  assert.equal(labelShortfallStatus('CUSTOM_FALLBACK', 'en'), 'Custom Fallback');

  assert.equal(labelAuditAction('WALKING_DELIVERY_SETTINGS_UPDATED', 'ar'), 'تحديث إعدادات توصيل المشي');
  assert.equal(labelAuditAction('WALKING_DELIVERY_SETTINGS_UPDATED', 'en'), 'Walking Delivery Settings Updated');
  assert.equal(labelAuditAction('REVERSAL_SHORTFALL_RECOVERED', 'ar'), 'تسوية عجز الاسترداد بالكامل');
  assert.equal(labelAuditAction('ADMIN_ROLE_ASSIGNED', 'en'), 'Admin Role Assigned');
  assert.equal(labelAuditAction('FUTURE_AUDIT_EVENT', 'en'), 'Future Audit Event');
  assert.match(labelAuditAction('FUTURE_AUDIT_EVENT', 'ar'), /^إجراء \(Future Audit Event\)$/);
});

test('Workstream A3: complaintStatusChipClass fixes OPEN complaint contrast without altering job OPEN statusColorClass', () => {
  const openChip = complaintStatusChipClass('OPEN');
  assert.match(openChip, /bg-amber-50/);
  assert.match(openChip, /border-amber-200/);
  assert.match(openChip, /text-\[#B45309\]/);
  assert.doesNotMatch(openChip, /text-\[#15803D\]/);

  const repliedChip = complaintStatusChipClass('REPLIED');
  assert.match(repliedChip, /bg-emerald-50/);
  assert.match(repliedChip, /text-\[#15803D\]/);

  const closedChip = complaintStatusChipClass('CLOSED');
  assert.match(closedChip, /bg-stone-100/);
  assert.match(closedChip, /text-stone-600/);

  // Job OPEN semantic color remains green
  assert.equal(statusColorClass('OPEN'), 'text-[#15803D]');
});

test('Workstream A structural checks: raw enums, phone LTR, audit LTR fallback, and localized copy', () => {
  const adminSrc = readText('src/components/AdminWorkspace.tsx');
  const rolesSrc = readText('src/components/AdminRolesPanel.tsx');
  const providerSrc = readText('src/components/ProviderWorkspace.tsx');
  const deletionSrc = readText('src/components/AccountDeletionPanel.tsx');
  const complaintsSrc = readText('src/components/ComplaintsSupportPanel.tsx');

  // AdminWorkspace checks
  assert.doesNotMatch(adminSrc, /· \{sf\.status\}/);
  assert.match(adminSrc, /labelShortfallStatus\(sf\.status, locale\)/);
  assert.doesNotMatch(adminSrc, /NO-CARD|NO-WALLET/);
  assert.match(adminSrc, /البطاقات مفعّلة/);
  assert.doesNotMatch(adminSrc, /\(\$\{ledgerEntryType\}\)/);
  assert.match(adminSrc, /labelLedgerType\(ledgerEntryType, locale\)/);
  assert.match(adminSrc, /labelAuditAction\(entry\.action, locale\)/);
  assert.match(adminSrc, /<span dir="ltr" className="inline-block text-start">/);
  assert.match(adminSrc, /complaintStatusChipClass\(\s*cmp\.status\s*\)/);
  assert.match(adminSrc, /<span dir="ltr" className="font-mono-num">\s*\{cmp\.userPhone\}\s*<\/span>/);

  // ComplaintsSupportPanel check
  assert.match(complaintsSrc, /complaintStatusChipClass\(\s*cmp\.status\s*\)/);

  // AdminRolesPanel role history localization
  assert.doesNotMatch(rolesSrc, /\{h\.previousRole\} → \{h\.newRole\}/);
  assert.match(rolesSrc, /labelAdminRole\(h\.previousRole, locale\)/);
  assert.match(rolesSrc, /labelAdminRole\(h\.newRole, locale\)/);

  // ProviderWorkspace raw enum & meter unit localization
  assert.doesNotMatch(providerSrc, /resets verification status to PENDING_REVIEW/);
  assert.match(providerSrc, /resets verification status to "Pending Review"/);
  assert.match(providerSrc, /\{isAr \? ' م' : 'm'\}/);

  // AccountDeletionPanel Arabic localized "Deleted Account"
  assert.doesNotMatch(deletionSrc, /تُستبدل هويتك الظاهرة بـ "Deleted Account"/);
  assert.match(deletionSrc, /تُستبدل هويتك الظاهرة بـ «حساب محذوف»/);
});

test('Workstream A RTL guard: zero physical directional Tailwind classes in App.tsx and src/components/*.tsx', () => {
  const files = [
    path.resolve(ROOT, 'src/App.tsx'),
    ...fs
      .readdirSync(path.resolve(ROOT, 'src/components'))
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => path.resolve(ROOT, 'src/components', f)),
  ];
  const physicalRegex = /\b(ml|mr|pl|pr)-[0-9[]|\btext-(left|right)\b/g;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const matches = content.match(physicalRegex);
    assert.equal(
      matches,
      null,
      `Found physical directional CSS classes in ${path.relative(ROOT, file)}: ${matches?.join(', ')}`
    );
  }
});

// =============================================================================
// Workstream B: Mobile UX Ergonomics (Horizontal Tab Scroll & dvh Modals)
// =============================================================================

test('Workstream B1: dense multi-tab bars are horizontally scrollable on mobile with shrink-0 and focus rings', () => {
  const targets = [
    { file: 'src/components/AdminWorkspace.tsx', testId: 'admin-subnav' },
    { file: 'src/components/ProviderWorkspace.tsx', testId: 'provider-subnav' },
    { file: 'src/components/ProviderWorkspace.tsx', testId: 'provider-profile-subnav' },
    { file: 'src/components/CustomerWorkspace.tsx', testId: 'customer-subnav' },
    { file: 'src/components/ProfileReviewPanel.tsx', testId: 'unified-review-tabs' },
  ];

  for (const target of targets) {
    const src = readText(target.file);
    const idx = src.indexOf(`data-testid="${target.testId}"`);
    assert.ok(idx >= 0, `${target.file} should define data-testid="${target.testId}"`);
    const snippet = src.slice(idx, idx + 1200);
    assert.match(snippet, /flex-nowrap/, `${target.testId} must use flex-nowrap on mobile`);
    assert.match(snippet, /overflow-x-auto/, `${target.testId} must use overflow-x-auto`);
    assert.match(snippet, /shrink-0/, `${target.testId} tab buttons must use shrink-0`);
    assert.match(
      snippet,
      /focus-visible:ring-2/,
      `${target.testId} tab buttons must preserve visible keyboard focus ring`
    );
  }
});

test('Workstream B2: modals and drawers enforce dvh sizing and internal scroll safety', () => {
  const chatSrc = readText('src/components/MatchChatModal.tsx');
  assert.match(chatSrc, /h-\[100dvh\]/);
  assert.match(chatSrc, /max-h-\[38dvh\]/);
  assert.match(chatSrc, /flex-1 min-h-0 overflow-y-auto/);

  const notifSrc = readText('src/components/NotificationsPanel.tsx');
  assert.match(notifSrc, /h-\[100dvh\]/);

  const confirmSrc = readText('src/components/ConfirmDialog.tsx');
  assert.match(confirmSrc, /max-h-\[90dvh\]/);

  const adminSrc = readText('src/components/AdminWorkspace.tsx');
  const conflictIdx = adminSrc.indexOf('category-reference-conflict-modal');
  assert.ok(conflictIdx >= 0);
  const conflictSnippet = adminSrc.slice(conflictIdx, conflictIdx + 350);
  assert.match(conflictSnippet, /max-h-\[90dvh\]/);
  assert.match(conflictSnippet, /overflow-y-auto/);
  assert.match(conflictSnippet, /overscroll-contain/);
});

// =============================================================================
// Workstream C1: Provider 30s Polling Decoupling & Staleness Guards
// =============================================================================

test('Workstream C1: shouldApplyOpenJobsPollResult blocks stale syncSeq, superseded pollSeq, inactive session, and failed responses', () => {
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: true,
      syncSeqAtStart: 5,
      currentSyncSeq: 5,
      pollSeqAtStart: 3,
      currentPollSeq: 3,
      ok: true,
      jobs: [],
    }),
    true
  );

  // Full cloud sync started/completed after poll began -> discard stale poll
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: true,
      syncSeqAtStart: 5,
      currentSyncSeq: 6,
      pollSeqAtStart: 3,
      currentPollSeq: 3,
      ok: true,
      jobs: [{ id: 'j1' }],
    }),
    false
  );

  // Newer poll superseded this older poll -> discard
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: true,
      syncSeqAtStart: 5,
      currentSyncSeq: 5,
      pollSeqAtStart: 3,
      currentPollSeq: 4,
      ok: true,
      jobs: [{ id: 'j1' }],
    }),
    false
  );

  // Session ended or user switched -> discard
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: false,
      syncSeqAtStart: 5,
      currentSyncSeq: 5,
      pollSeqAtStart: 3,
      currentPollSeq: 3,
      ok: true,
      jobs: [{ id: 'j1' }],
    }),
    false
  );

  // Failed or malformed response -> do not overwrite existing jobs
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: true,
      syncSeqAtStart: 5,
      currentSyncSeq: 5,
      pollSeqAtStart: 3,
      currentPollSeq: 3,
      ok: false,
      jobs: [],
    }),
    false
  );
  assert.equal(
    shouldApplyOpenJobsPollResult({
      isSessionActive: true,
      syncSeqAtStart: 5,
      currentSyncSeq: 5,
      pollSeqAtStart: 3,
      currentPollSeq: 3,
      ok: true,
      jobs: null,
    }),
    false
  );
});

test('Workstream C1: mergeOpenJobsIntoList preserves non-OPEN & own OPEN jobs while refreshing remote OPEN jobs', () => {
  const makeJob = (overrides: Partial<JobRequest>): JobRequest => ({
    id: 'job_default',
    customerId: 'cust_other',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.96, lng: 31.26 },
    addressDetails: '',
    title: 'Default',
    description: 'Desc',
    budgetText: '100',
    status: 'OPEN',
    expiredReason: null,
    eligibleProviderCountAtPublish: 2,
    snapshot: {
      jobId: 'job_default',
      currency: 'EGP',
      customerGrossFeeEgp: 20,
      providerGrossFeeEgp: 20,
      customerResolverScope: 'GENERAL_DEFAULT',
      providerResolverScope: 'GENERAL_DEFAULT',
      openWindowMinutes: 15,
      openWindowSource: 'GLOBAL_DEFAULT',
      capturedAt: '2026-12-19T00:00:00.000Z',
    },
    publishedAt: '2026-12-19T00:00:00.000Z',
    expiresAt: '2026-12-19T00:15:00.000Z',
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  });

  const prevJobs: JobRequest[] = [
    makeJob({ id: 'job_matched', status: 'MATCHED', customerId: 'cust_other' }),
    makeJob({ id: 'job_mine_open', status: 'OPEN', customerId: 'uid_me' }),
    makeJob({ id: 'job_stale_open', status: 'OPEN', customerId: 'cust_other' }),
  ];

  const merged = mergeOpenJobsIntoList(
    prevJobs,
    [
      {
        id: 'job_fresh_wd',
        customerId: 'cust_2',
        craftId: 'cat_walking_delivery',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Fresh Walking Delivery',
        description: 'Deliver pharmacy bag',
        deliveryFeeEgp: 35,
        purchaseCashTier: '250_TO_500',
        approximateDistanceMeters: 420,
        createdAt: '2026-12-19T01:00:00.000Z',
        expiresAt: '2026-12-19T01:15:00.000Z',
      },
    ],
    'uid_me'
  );

  const ids = merged.map((j) => j.id).sort();
  assert.deepEqual(ids, ['job_fresh_wd', 'job_matched', 'job_mine_open']);
  const wd = merged.find((j) => j.id === 'job_fresh_wd')!;
  assert.equal(wd.deliveryFeeEgp, 35);
  assert.equal(wd.purchaseCashTier, '250_TO_500');
  assert.equal(wd.approximateDistanceMeters, 420);
  assert.equal(wd.coordinatesRedacted, true);
});

test('Workstream C1: ProviderWorkspace 30s auto-refresh routes to onRefreshOpenJobsWithLiveLocation', () => {
  const providerSrc = readText('src/components/ProviderWorkspace.tsx');
  const intervalIdx = providerSrc.indexOf('window.setInterval');
  assert.ok(intervalIdx > 0);
  const block = providerSrc.slice(intervalIdx, intervalIdx + 500);
  assert.match(block, /if \(onRefreshOpenJobsWithLiveLocation\)/);
  assert.match(block, /onRefreshOpenJobsWithLiveLocation\(coords\)/);
});
