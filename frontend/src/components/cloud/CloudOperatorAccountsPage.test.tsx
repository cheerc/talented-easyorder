import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Firestore } from 'firebase/firestore';
import { CloudOperatorAccountsPage } from './CloudOperatorAccountsPage';

const mocks = vi.hoisted(() => ({
  listOperators: vi.fn(),
  listOperatorInvites: vi.fn(),
  inviteOperator: vi.fn(),
  cancelOperatorInvite: vi.fn(),
  deleteOperator: vi.fn(),
}));

vi.mock('../../firebase/operatorAccountRepository', async importOriginal => ({
  ...await importOriginal<typeof import('../../firebase/operatorAccountRepository')>(),
  listOperators: mocks.listOperators,
  listOperatorInvites: mocks.listOperatorInvites,
  inviteOperator: mocks.inviteOperator,
  cancelOperatorInvite: mocks.cancelOperatorInvite,
  deleteOperator: mocks.deleteOperator,
}));

const db = { name: 'accounts-db' } as unknown as Firestore;
const SELF = { uid: 'uid-self', email: 'self@example.test', displayName: '自己', active: true };
const OTHER = { uid: 'uid-other', email: 'other@example.test', displayName: '同事', active: true };
const BROKEN = { uid: 'uid-broken', email: null, displayName: 'uid-broken', active: true };

const flush = async () => act(async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); });

async function renderPage() {
  render(<CloudOperatorAccountsPage db={db} operatorUid={SELF.uid} operatorEmail={SELF.email} />);
  await flush();
  return userEvent.setup();
}

function row(email: string): HTMLElement {
  return screen.getByText(email).closest('li') as HTMLElement;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.listOperators.mockResolvedValue([SELF, OTHER, BROKEN]);
  mocks.listOperatorInvites.mockResolvedValue([{ email: 'pending@example.test', invitedByEmail: SELF.email, createdAtMs: 0 }]);
  mocks.inviteOperator.mockImplementation(async (_db: unknown, _actor: unknown, email: string) => email.trim().toLowerCase());
  mocks.cancelOperatorInvite.mockResolvedValue(undefined);
  mocks.deleteOperator.mockResolvedValue(undefined);
});

describe('CloudOperatorAccountsPage（帳號頁）', () => {
  it('列出帳號與等待中的邀請；自己那列沒有刪除鈕並標示目前登入', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { name: '目前帳號' })).toBeTruthy();
    const selfRow = row(SELF.email);
    expect(within(selfRow).getByText('（目前登入）')).toBeTruthy();
    expect(within(selfRow).queryByRole('button', { name: '刪除' })).toBeNull();
    expect(within(row(OTHER.email)).getByRole('button', { name: '刪除' })).toBeTruthy();
    expect(within(row('pending@example.test')).getByRole('button', { name: '取消邀請' })).toBeTruthy();
  });

  it('資料不完整的帳號不提供刪除，改提示由維護者處理', async () => {
    await renderPage();
    const brokenRow = screen.getAllByText('uid-broken')[0]!.closest('li') as HTMLElement;
    expect(within(brokenRow).queryByRole('button', { name: '刪除' })).toBeNull();
    expect(within(brokenRow).getByText('請由維護者處理')).toBeTruthy();
  });

  it('刪除要先確認；取消就不刪，確認後經 repository 刪除並重讀名單', async () => {
    const user = await renderPage();
    await user.click(within(row(OTHER.email)).getByRole('button', { name: '刪除' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(mocks.deleteOperator).not.toHaveBeenCalled();

    mocks.listOperators.mockResolvedValue([SELF, BROKEN]);
    await user.click(within(row(OTHER.email)).getByRole('button', { name: '刪除' }));
    await user.click(screen.getByRole('button', { name: '刪除帳號' }));
    await flush();
    expect(mocks.deleteOperator).toHaveBeenCalledTimes(1);
    expect(mocks.deleteOperator).toHaveBeenCalledWith(db, SELF.uid, expect.objectContaining({ uid: OTHER.uid, email: OTHER.email }));
    expect(screen.queryByText(OTHER.email)).toBeNull();
  });

  it('邀請把 email 交給 repository（含目前名單），成功後清空欄位並重讀', async () => {
    const user = await renderPage();
    mocks.listOperatorInvites.mockResolvedValue([
      { email: 'new@example.test', invitedByEmail: SELF.email, createdAtMs: 0 },
      { email: 'pending@example.test', invitedByEmail: SELF.email, createdAtMs: 0 },
    ]);
    const input = screen.getByLabelText('Google email');
    await user.type(input, ' New@Example.test ');
    await user.click(screen.getByRole('button', { name: '邀請' }));
    await flush();
    expect(mocks.inviteOperator).toHaveBeenCalledWith(
      db,
      { uid: SELF.uid, email: SELF.email },
      ' New@Example.test ',
      expect.arrayContaining([SELF.email, OTHER.email]),
    );
    expect((input as HTMLInputElement).value).toBe('');
    expect(screen.getByText('new@example.test')).toBeTruthy();
  });

  it('邀請失敗顯示原因，不清空欄位；送出中按鈕停用', async () => {
    let reject!: (error: Error) => void;
    mocks.inviteOperator.mockImplementation(() => new Promise((_, r) => { reject = r; }));
    const user = await renderPage();
    const input = screen.getByLabelText('Google email');
    await user.type(input, 'bad');
    await user.click(screen.getByRole('button', { name: '邀請' }));
    expect(screen.getByRole('button', { name: '邀請中…' })).toBeDisabled();
    await act(async () => reject(new Error('請輸入正確的 Google email。')));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('請輸入正確的 Google email。');
    expect((input as HTMLInputElement).value).toBe('bad');
  });

  it('取消邀請經 repository', async () => {
    const user = await renderPage();
    mocks.listOperatorInvites.mockResolvedValue([]);
    await user.click(within(row('pending@example.test')).getByRole('button', { name: '取消邀請' }));
    await flush();
    expect(mocks.cancelOperatorInvite).toHaveBeenCalledWith(db, 'pending@example.test');
    expect(screen.queryByText('pending@example.test')).toBeNull();
  });

  it('讀取失敗時顯示錯誤', async () => {
    mocks.listOperators.mockRejectedValue(new Error('permission-denied'));
    await renderPage();
    expect(screen.getByRole('alert').textContent).toContain('讀取帳號失敗');
  });
});
