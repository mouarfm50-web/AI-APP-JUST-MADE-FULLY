import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function readSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

test('Customer Workspace uses طلباتي والمحادثات / My Requests & Chats while preserving internal jobs tab key', () => {
  const customerSrc = readSource('src/components/CustomerWorkspace.tsx');
  const appSrc = readSource('src/App.tsx');

  assert.ok(customerSrc.includes("isAr ? 'طلباتي والمحادثات' : 'My Requests & Chats'"));
  assert.ok(appSrc.includes("if (customerTab === 'jobs') return isAr ? 'طلباتي والمحادثات' : 'My Requests & Chats';"));
  assert.equal(customerSrc.includes('طلباتي والمطابقات'), false);
  assert.equal(customerSrc.includes('My Jobs & Matches'), false);
  assert.equal(appSrc.includes('طلباتي والمطابقات'), false);
  assert.equal(appSrc.includes('My Jobs & Matches'), false);
  assert.ok(customerSrc.includes("activeTab === 'jobs'"));
});

test('WalletPanel enforces cleaned main view, [5,10,20,50] presets, default 20, no webhook jargon, and Records sub-tabs', () => {
  const walletSrc = readSource('src/components/WalletPanel.tsx');

  assert.ok(walletSrc.includes('const QUICK_TOPUP_PRESETS_EGP = [5, 10, 20, 50] as const;'));
  assert.ok(walletSrc.includes("useState<string>('20')"));
  assert.ok(walletSrc.includes('eligibleTopUpPresets'));
  assert.ok(walletSrc.includes('preset >= effectiveMinTopUpEgp && preset <= effectiveMaxTopUpEgp'));
  assert.ok(walletSrc.includes('displayedReservedEgp > 0'));
  assert.ok(walletSrc.includes('wallet-tab-main'));
  assert.ok(walletSrc.includes('wallet-tab-records'));
  assert.ok(walletSrc.includes('wallet-records-tab-ledger'));
  assert.ok(walletSrc.includes('wallet-records-tab-topups'));
  assert.ok(walletSrc.includes('wallet-records-tab-reservations-gifts'));
  assert.ok(walletSrc.includes('wallet-pending-payments-notice'));
  assert.ok(walletSrc.includes('formatLedgerDescription'));

  // No developer Webhook / HMAC jargon in user-facing copy
  assert.equal(walletSrc.includes('Webhook'), false);
  assert.equal(walletSrc.includes('HMAC-SHA512'), false);
  assert.equal(walletSrc.includes('توقيع'), false);
});

test('MatchChatModal, CustomerWorkspace, and ProviderWorkspace share duration-neutral read-only copy and expired-chat button states', () => {
  const chatSrc = readSource('src/components/MatchChatModal.tsx');
  const custSrc = readSource('src/components/CustomerWorkspace.tsx');
  const provSrc = readSource('src/components/ProviderWorkspace.tsx');

  assert.ok(chatSrc.includes('isMatchChatExpired'));
  assert.ok(
    chatSrc.includes('انتهت نافذة المحادثة — المحادثة متاحة للقراءة والتقييم فقط.')
  );
  assert.ok(
    chatSrc.includes(
      'The chat window has ended — this conversation is now read-only for review and rating.'
    )
  );
  assert.equal(chatSrc.includes('(24 ساعة)'), false);
  assert.equal(chatSrc.includes('24-hour'), false);

  for (const src of [custSrc, provSrc]) {
    assert.ok(src.includes('isMatchChatExpired'));
    assert.ok(src.includes('انتهت نافذة المحادثة · للقراءة فقط'));
    assert.ok(src.includes('Chat ended · Read-only'));
    assert.ok(src.includes('سجل المحادثة والتقييم'));
    assert.ok(src.includes('Chat History & Rating'));
  }
});

test('Opening the Notifications drawer refreshes server admin messages with sessionGen/uid guard', () => {
  const appSrc = readSource('src/App.tsx');
  const btnIdx = appSrc.indexOf('data-testid="topbar-notifications-btn"');
  assert.ok(btnIdx > 0, 'topbar-notifications-btn must exist in App.tsx');
  const snippet = appSrc.slice(btnIdx, btnIdx + 600);
  assert.ok(snippet.includes('setShowNotifications(true)'));
  assert.ok(snippet.includes('fetchMyAdminMessagesFromServer()'));
  assert.ok(snippet.includes('isSessionActiveFor(sessionRefs, sessionGen, expectedUid)'));
  assert.ok(snippet.includes('setCloudAdminMessages(res.data.messages)'));
});
