// Operator account management (今日設定 → 帳號), end to end on the demo Emulator.
// Synthetic identities only: operatorA invites the dedicated `invitee` identity, the invitee joins by signing in,
// then operatorA deletes it again. operatorB and the other seeded identities are never touched here.

import { test, expect, openGoogleSession } from './fixtures';
import { E2E_IDENTITIES, createGoogleEmulatorUser } from './helpers/auth';
import { settings } from './helpers/navigation';
import { documentExists, removeDocument } from './helpers/seed';

const INVITEE = E2E_IDENTITIES.invitee;

test.describe('帳號管理', () => {
  test('邀請 email → 對方登入自動加入 → 刪除後回到尚未獲准；自己那列不能刪', async ({ authedPage, browser }) => {
    // Two signed-in sessions and several Firestore round trips (same budget as the other multi-session specs).
    test.setTimeout(90_000);
    const invitee = await createGoogleEmulatorUser(INVITEE.email);
    try {
      const page = authedPage;
      await settings(page, '帳號');
      await expect(page.getByRole('heading', { name: '目前帳號' })).toBeVisible();

      const selfRow = page.getByRole('listitem').filter({ hasText: E2E_IDENTITIES.operatorA.email });
      await expect(selfRow).toContainText('（目前登入）');
      await expect(selfRow.getByRole('button', { name: '刪除' })).toHaveCount(0);

      await page.getByLabel('Google email').fill(INVITEE.email.toUpperCase());
      await page.getByRole('button', { name: '邀請', exact: true }).click();
      const inviteRow = page.getByRole('listitem').filter({ hasText: INVITEE.email });
      await expect(inviteRow.getByRole('button', { name: '取消邀請' })).toBeVisible();

      const other = await openGoogleSession(browser, INVITEE.email);
      try {
        // The invite is claimed on first sign-in: wait until the invitee's own operators document and no invite remain,
        // then make sure its page is not the "not approved" screen (operatorA still holds the system).
        await expect.poll(() => documentExists('operators', invitee.localId), { timeout: 20_000 }).toBe(true);
        await expect.poll(() => documentExists('operatorInvites', INVITEE.email), { timeout: 20_000 }).toBe(false);
        await expect(other.page.getByLabel('尚未獲准使用')).toHaveCount(0, { timeout: 20_000 });

        // The page reads the list when it opens, so open it again after the invitee joined.
        await settings(page, '學生');
        await settings(page, '帳號');
        const joinedRow = page.getByRole('listitem').filter({ hasText: INVITEE.email });
        await expect(joinedRow.getByRole('button', { name: '刪除', exact: true })).toBeVisible({ timeout: 20_000 });
        await expect(joinedRow.getByRole('button', { name: '取消邀請' })).toHaveCount(0);

        await joinedRow.getByRole('button', { name: '刪除', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '刪除帳號' }).click();
        await expect(page.getByRole('listitem').filter({ hasText: INVITEE.email })).toHaveCount(0);

        await expect(other.page.getByLabel('尚未獲准使用')).toBeVisible({ timeout: 20_000 });
      } finally {
        await other.close();
      }
    } finally {
      await removeDocument('operators', invitee.localId);
      await removeDocument('operatorInvites', INVITEE.email);
    }
  });
});
