import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudAccountHistory, CloudAuditRangeSnapshot, CloudReportDay } from '../../domain/cloudLedgerReport';

const headMock = vi.hoisted(() => ({ current: null as { seq: number; lastCommandId: string; datasetId: string; targets: Record<string, unknown> } | null }));

vi.mock('../../providers/FirebaseProvider', () => ({ useDataHead: () => headMock.current }));

const mocks = vi.hoisted(() => ({
  readSummary: vi.fn(),
  readAccountHistory: vi.fn(),
  readAuditRange: vi.fn(),
  listStudents: vi.fn(),
}));

vi.mock('../../firebase/cloudReadRepository', () => ({
  createCloudReadRepository: () => ({
    readSummary: mocks.readSummary,
    readAccountHistory: mocks.readAccountHistory,
    readAuditRange: mocks.readAuditRange,
  }),
}));
vi.mock('../../firebase/cloudStudentRepository', () => ({
  createCloudStudentRepository: () => ({ list: mocks.listStudents }),
  listCloudStudents: mocks.listStudents,
}));

import { CloudAccountHistoryPage } from './CloudAccountHistoryPage';

const studentId = '11111111-1111-4111-8111-111111111111';
const date = '2026-10-18';
const range = { kind: 'custom' as const, startDate: date, endDate: date };
const student = {
  studentId, studentCode: '001', displayName: '林小明', aliases: ['小明'], status: 'active',
  openingBalance: { amount: 1_000, asOfDate: '2026-10-01', note: '', createdAt: `${date}T00:00:00.000Z` },
  currentBalance: 965, createdAt: `${date}T00:00:00.000Z`, revision: 8, lastCommandId: 'student-command', updatedAt: `${date}T00:00:00.000Z`,
};
const transaction = {
  transactionId: '22222222-2222-4222-8222-222222222222', studentId, businessDate: date, type: 'order', mealKind: 'bento',
  mealPrice: 55, paidAmount: 20, amount: -35, studentNameSnapshot: '林小明', menuNameSnapshot: '雞腿便當',
  vendorNameSnapshot: '阿姨', status: 'active', createdAt: `${date}T04:00:00.000Z`, createdSeq: 4,
  operatorUid: 'operator-a', operatorEmail: 'a@example.test', sourceDevice: 'pc', note: '', revision: 2,
  lastCommandId: 'create-command', updatedAt: `${date}T04:00:00.000Z`, backfilled: true, sourceSeq: 11,
  afterBalance: 965, balanceApplicability: 'verified',
};
const days = [{ businessDate: date, exists: true, status: 'open', revision: 3, openingCash: 100,
  totals: { activeTransactionCount: 1, bentoCount: 1, otherMealCount: 0, mealTotal: 55,
    retainedReceipts: 20, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0 },
  lastSettlementRevision: 0, backfillReason: '歷史補登', settlements: [], postCloseEntries: [], effectiveCash: null }] as unknown as CloudReportDay[];
const account = {
  datasetId: 'dataset-a', sourceSeq: 11, goLiveDate: '2026-10-01', leaseToday: '2026-10-19', leaseEpoch: 4,
  range, scope: { studentId }, complete: true, student: { studentId, studentCode: '001', displayName: '林小明', aliases: ['小明'] },
  studentStatus: 'active',
  openingBalance: 1_000, currentBalance: 965, days, settlements: [], postCloseEntries: [], transactions: [transaction],
} as unknown as CloudAccountHistory;
const audit = {
  datasetId: 'dataset-a', sourceSeq: 11, goLiveDate: '2026-10-01', leaseToday: '2026-10-19', leaseEpoch: 4,
  range, scope: { studentId }, complete: true,
  rows: [{ commandId: 'create-command', kind: 'CreateOrder', seq: 4, leaseEpoch: 4, businessDate: date, studentId,
    actorUid: 'operator-a', actorEmail: 'a@example.test', committedAt: `${date}T04:00:00.000Z`, reason: null,
    before: null, after: { transactionId: transaction.transactionId }, attributedDate: date, dateBasis: 'business-date' }],
} as unknown as CloudAuditRangeSnapshot;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('CloudAccountHistoryPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.readSummary.mockResolvedValue({ leaseToday: '2026-10-19' });
    mocks.listStudents.mockResolvedValue({ datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01', students: [student] });
    mocks.readAccountHistory.mockResolvedValue(account);
    mocks.readAuditRange.mockResolvedValue(audit);
  });

  describe('操作人顯示（#668）：一般區塊不顯示原始 UID', () => {
    const self = { uid: 'uid-self', name: '測試操作員甲' };
    const withSettlementAndEntries = () => ({
      ...account,
      days: [{ ...days[0], status: 'closed', lastSettlementRevision: 1 }],
      settlements: [{
        businessDate: date, revision: 1, status: 'closed', totals: days[0].totals!, openingCash: 100,
        expectedCash: 100, countedCash: 100, difference: 0, note: '', actorUid: 'uid-settler',
        actorEmail: 'settler@example.test', sourceSeq: 11, committedAt: `${date}T04:00:00.000Z`, lastCommandId: 'settlement-a',
      }],
      postCloseEntries: [
        { entryId: 'entry-self', dayId: date, businessDate: date, settlementRevision: 1, direction: 'income', amount: 30,
          reason: '補收甲', createdBy: 'uid-self', createdAt: new Date(`${date}T05:00:00.000Z`), commandId: 'cmd-e1', countedInEffectiveCash: true },
        { entryId: 'entry-other', dayId: date, businessDate: date, settlementRevision: 1, direction: 'expense', amount: 10,
          reason: '補付乙', createdBy: 'uid-someone-else', createdAt: new Date(`${date}T06:00:00.000Z`), commandId: 'cmd-e2', countedInEffectiveCash: true },
      ],
    });

    it('日結版本列顯示 actorEmail，補記列依標籤規則顯示名稱，不出現 UID', async () => {
      mocks.readAccountHistory.mockResolvedValue(withSettlementAndEntries());
      render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="uid-self:4" operatorSelf={self} initialStudentId={studentId} initialRange={range} />);
      await screen.findByTestId('account-history-ready');

      const section = screen.getByRole('heading', { name: /日結版本/ }).closest('section') as HTMLElement;
      expect(within(section).getByText(/settler@example\.test/)).toBeInTheDocument();
      expect(within(section).getByText(/補收甲 · 測試操作員甲 ·/)).toBeInTheDocument();
      expect(within(section).getByText(/補付乙 · 其他操作員 ·/)).toBeInTheDocument();
      for (const uid of ['uid-settler', 'uid-self', 'uid-someone-else']) {
        expect(within(section).queryByText(new RegExp(uid))).not.toBeInTheDocument();
      }
    });

    it('帳戶範圍稽核表只顯示 email，不顯示 UID；資料詳情內容不變', async () => {
      render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="uid-self:4" operatorSelf={self} initialStudentId={studentId} initialRange={range} />);
      await screen.findByTestId('account-history-ready');

      const section = screen.getByRole('heading', { name: '帳戶範圍稽核' }).closest('section') as HTMLElement;
      const cells = within(within(section).getAllByRole('row')[1]).getAllByRole('cell');
      expect(cells[2]).toHaveTextContent('a@example.test');
      expect(cells[2]).not.toHaveTextContent('operator-a');
      // 資料詳情（交易與稽核詳情）是查帳資訊，本次不動：仍列出建立者 UID。
      expect(screen.getByText('建立者').nextElementSibling).toHaveTextContent('operator-a · a@example.test');
    });
  });

  it('shows no balance until account history and audit agree', async () => {
    mocks.readAuditRange.mockResolvedValueOnce({ ...audit, sourceSeq: 12 });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('查帳、日結與稽核資料對不上；未顯示部分資料，請重新讀取。');
    expect(screen.queryByText('目前帳戶餘額')).toBeNull();
  });

  it('marks negative account balances as debt without warning-coloring a negative transaction amount', async () => {
    const negativeTransaction = { ...transaction, amount: -35, afterBalance: -40 };
    mocks.listStudents.mockResolvedValue({
      datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01',
      students: [{ ...student, openingBalance: { ...student.openingBalance, amount: -20 }, currentBalance: -40 }],
    });
    mocks.readAccountHistory.mockResolvedValue({
      ...account,
      openingBalance: -20,
      currentBalance: -40,
      transactions: [negativeTransaction],
      days: [{ ...days[0], status: 'reopened' }],
      settlements: [{
        businessDate: date, revision: 1, status: 'reopened', totals: days[0].totals!, openingCash: 100,
        expectedCash: 100, countedCash: null, difference: null, note: '', actorUid: 'operator-a',
        actorEmail: 'a@example.test', sourceSeq: 11, committedAt: `${date}T04:00:00.000Z`, lastCommandId: 'settlement-a',
      }],
    });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);

    await screen.findByTestId('account-history-ready');
    const balance = screen.getByText('目前帳戶餘額').nextElementSibling as HTMLElement;
    expect(balance).toHaveTextContent('−$40 欠款');
    expect(within(balance).getByText('欠款')).toHaveClass('cloud-account-balance__debt');
    expect(balance.querySelector('.badge-ui')).toBeNull();
    const opening = screen.getByText('期初餘額').nextElementSibling as HTMLElement;
    expect(opening).toHaveTextContent('−$20 欠款');
    expect(within(opening).getByText('欠款')).toHaveClass('cloud-account-balance__debt');
    expect(screen.getByText('使用中')).toHaveClass('badge-ui', 'badge-ok');

    const transactionSection = screen.getByRole('heading', { name: '區間交易' }).closest('section') as HTMLElement;
    const row = within(transactionSection).getAllByRole('row')[1];
    const cells = within(row).getAllByRole('cell');
    expect(cells[3]).toHaveTextContent('−$35');
    expect(cells[3].querySelector('.badge-warn')).toBeNull();
    expect(cells[4]).toHaveTextContent('−$40 欠款');
    expect(within(cells[4]).getByText('欠款')).toHaveClass('cloud-account-balance__debt');
    expect(within(cells[5]).getByText('有效')).toHaveClass('badge-ui', 'badge-ok');
    expect(within(cells[6]).getByText('已重開')).toHaveClass('badge-ui', 'badge-warn');
    const settlementSection = screen.getByRole('heading', { name: /日結版本/ }).closest('section') as HTMLElement;
    expect(within(settlementSection).getByText('已重開')).toHaveClass('badge-ui', 'badge-warn');
  });

  it('uses EmptyState for an unselected account and empty transaction, settlement, and audit ranges', async () => {
    const unselected = render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" />);
    const chooseAccount = await screen.findByText('請搜尋並選取目前學生名單中的帳戶。');
    expect(chooseAccount.closest('.empty-title')).not.toBeNull();
    unselected.unmount();

    mocks.readAccountHistory.mockResolvedValue({ ...account, transactions: [], settlements: [] });
    mocks.readAuditRange.mockResolvedValue({ ...audit, rows: [] });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:empty" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    expect(screen.getByText('此範圍沒有帳戶交易；歷史餘額已驗證。').closest('.empty-title')).not.toBeNull();
    expect(screen.getByText('此範圍沒有日結版本。').closest('.empty-title')).not.toBeNull();
    expect(screen.getByText('此範圍沒有帳戶稽核紀錄。').closest('.empty-title')).not.toBeNull();
  });

  it('reads the account, its range days and the audit only: no second report and no roster per query (P16f2 S11)', async () => {
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    expect(mocks.listStudents).toHaveBeenCalledTimes(1);
    expect(mocks.readAccountHistory).toHaveBeenCalledTimes(1);
    expect(mocks.readAuditRange).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '查詢完整歷史' }));
    await waitFor(() => expect(mocks.readAccountHistory).toHaveBeenCalledTimes(2));
    await screen.findByTestId('account-history-ready');
    expect(mocks.listStudents).toHaveBeenCalledTimes(1);
  });

  // #600 (CheerC 2026-11-03): the P13d2 paper number is removed; a former `紙本X：` prefix is ordinary note text.
  describe('former paper-number notes (#600)', () => {
    const numbered = { ...transaction, note: '紙本A-0123：前天補登' };
    const useNumbered = () => {
      mocks.readAccountHistory.mockResolvedValue({ ...account, transactions: [numbered] });
    };

    it('shows the whole note, prefix included, as the remark in the transaction details', async () => {
      useNumbered();
      render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);
      await screen.findByTestId('account-history-ready');
      expect(screen.queryByTestId('history-paper-ref')).toBeNull();
      expect(screen.getByText('交易備註').nextElementSibling).toHaveTextContent(/^紙本A-0123：前天補登$/);
    });
  });

  it('#707 shows the weekday on the transaction date cell and on the audit effective / original business date', async () => {
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    // 2026-10-18 is a Sunday (literal oracle, not computed).
    const auditRow = document.querySelector('tr[data-seq="4"]')!;
    expect(auditRow).toHaveTextContent('2026-10-18（日） · 營業日');
    expect(auditRow).toHaveTextContent('原營業日：2026-10-18（日）');
    expect(screen.getByRole('cell', { name: /^2026-10-18（日）\s*2026\/10\/18/ })).toBeInTheDocument();
  });

  it('F5 only reads: a past never-closed row has no correct or void action and points to the day-close backfill', async () => {
    const voided = { ...transaction, transactionId: '44444444-4444-4444-8444-444444444444', status: 'voided' };
    mocks.readAccountHistory.mockResolvedValue({ ...account, transactions: [transaction, voided] });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:read-only" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');

    const section = screen.getByRole('heading', { name: '區間交易' }).closest('section') as HTMLElement;
    const [, activeRow, voidedRow] = within(section).getAllByRole('row');
    expect(screen.queryByRole('button', { name: '更正' })).toBeNull();
    expect(screen.queryByRole('button', { name: '作廢' })).toBeNull();
    expect(within(activeRow).getByText('要更正請到日結頁補登這一天')).toBeVisible();
    expect(within(voidedRow).getByText('唯讀')).toBeVisible();
    expect(within(voidedRow).queryByText(/補登這一天/)).toBeNull();
  });

  it('keeps closed historical transactions read-only and directs cash differences to day close', async () => {
    mocks.readAccountHistory.mockResolvedValueOnce({ ...account, days: [{ ...days[0], status: 'reopened', lastSettlementRevision: 2 }] });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');

    expect(screen.getByText('唯讀；現金差額請到日結補記')).toBeVisible();
    expect(screen.queryByText(/補登這一天/)).toBeNull();
  });

  it('keeps today transactions read-only even when the day is open', async () => {
    const today = '2026-10-19';
    const todayRange = { kind: 'custom' as const, startDate: today, endDate: today };
    const todayTransaction = { ...transaction, businessDate: today, createdAt: `${today}T04:00:00.000Z` };
    mocks.readAccountHistory.mockResolvedValue({ ...account, range: todayRange, transactions: [todayTransaction],
      days: [{ ...days[0], businessDate: today, status: 'open', lastSettlementRevision: 0 }] });
    mocks.readAuditRange.mockResolvedValue({ ...audit, range: todayRange, rows: [{ ...audit.rows[0], businessDate: today, attributedDate: today, committedAt: `${today}T04:00:00.000Z` }] });

    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={todayRange} />);
    await screen.findByTestId('account-history-ready');

    expect(screen.getByText('唯讀')).toBeVisible();
    expect(screen.queryByText(/補登這一天/)).toBeNull();
  });

  it('P2: says why a deleted account cannot be corrected, with no backfill hint (opened from the report link)', async () => {
    mocks.listStudents.mockResolvedValue({ datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01', students: [{ ...student, status: 'deleted', currentBalance: 0 }] });
    mocks.readAccountHistory.mockResolvedValue({ ...account, studentStatus: 'deleted', currentBalance: 0 });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');

    expect(screen.getByText('已刪除')).toHaveClass('badge-ui');
    expect(screen.getByText('此帳戶已刪除，交易不能更正')).toBeVisible();
    expect(screen.queryByText(/補登這一天/)).toBeNull();
  });

  it('P2: never offers a deleted account as a candidate; its freed code finds only the new account', async () => {
    const reused = { ...student, studentId: '33333333-3333-4333-8333-333333333333', displayName: '陳新生', aliases: [] };
    mocks.listStudents.mockResolvedValue({ datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01', students: [{ ...student, status: 'deleted', currentBalance: 0 }, reused] });
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4" />);
    await screen.findByText('請搜尋並選取目前學生名單中的帳戶。');

    fireEvent.change(screen.getByLabelText('搜尋目前學生帳戶'), { target: { value: '林小明' } });
    expect(await screen.findByText('沒有符合「林小明」的目前帳戶。')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('搜尋目前學生帳戶'), { target: { value: '001' } });
    const candidates = await screen.findByLabelText('目前帳戶候選');
    expect(within(candidates).getAllByRole('button')).toHaveLength(1);
    expect(candidates).toHaveTextContent('陳新生（001）');
    expect(candidates).not.toHaveTextContent('林小明');
  });

  it('#799: picking the already selected account reads it again instead of staying on loading', async () => {
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:p799" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    fireEvent.change(screen.getByRole('textbox', { name: '搜尋目前學生帳戶' }), { target: { value: '001' } });
    fireEvent.click(screen.getByRole('button', { name: /林小明/ }));
    expect(await screen.findByTestId('account-history-ready')).toBeInTheDocument();
    expect(mocks.readAccountHistory).toHaveBeenCalledTimes(2);
  });

  it('#799: querying before any account is selected does not load, and the range is used once one is picked', async () => {
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:p799-none" />);
    const submit = screen.getByRole('button', { name: '查詢完整歷史' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.change(screen.getByRole('combobox', { name: '查帳日期範圍' }), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('查帳開始日期'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('查帳結束日期'), { target: { value: date } });
    fireEvent.click(submit);
    expect(submit).toBeEnabled();
    expect(screen.getByText('請搜尋並選取目前學生名單中的帳戶。')).toBeInTheDocument();
    expect(mocks.readAccountHistory).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: '搜尋目前學生帳戶' }), { target: { value: '001' } });
    fireEvent.click(screen.getByRole('button', { name: /林小明/ }));
    expect(await screen.findByTestId('account-history-ready')).toBeInTheDocument();
    expect(mocks.readAccountHistory).toHaveBeenCalledExactlyOnceWith({ range, studentId, leaseEpoch: 4 });
  });

  it('clears the account content and candidates after a read loses the lease', async () => {
    const navigation = vi.fn();
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4"
      initialStudentId={studentId} initialRange={range} onNavigationStateChange={navigation} />);
    await screen.findByTestId('account-history-ready');
    fireEvent.change(screen.getByLabelText('搜尋目前學生帳戶'), { target: { value: '林小明' } });

    mocks.readAccountHistory.mockRejectedValueOnce(Object.assign(new Error('lost lease'), { code: 'LEASE_LOST' }));
    fireEvent.click(screen.getByRole('button', { name: '查詢完整歷史' }));
    await screen.findByRole('alert');

    expect(navigation).toHaveBeenLastCalledWith('operator-a:4', 'revoked');
    expect(screen.queryByRole('button', { name: '林小明（001）' })).toBeNull();
    expect(screen.getByLabelText('搜尋目前學生帳戶')).toHaveValue('');
    expect(screen.queryByText('林小明')).toBeNull();
  });

  it('does not refill revoked account UI when sibling reads finish later', async () => {
    const navigation = vi.fn();
    const view = render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4"
      initialStudentId={studentId} initialRange={range} onNavigationStateChange={navigation} />);
    await screen.findByTestId('account-history-ready');
    fireEvent.change(screen.getByLabelText('搜尋目前學生帳戶'), { target: { value: '小明' } });

    const lateAudit = deferred<CloudAuditRangeSnapshot>();
    mocks.readAccountHistory.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { code: 'UNAUTHORIZED' }));
    mocks.readAuditRange.mockReturnValueOnce(lateAudit.promise);
    fireEvent.click(screen.getByRole('button', { name: '查詢完整歷史' }));
    await screen.findByRole('alert');
    expect(navigation).toHaveBeenLastCalledWith('operator-a:4', 'revoked');

    await act(async () => {
      lateAudit.resolve(audit);
    });
    expect(screen.getByLabelText('搜尋目前學生帳戶')).toHaveValue('');
    expect(screen.queryByRole('button', { name: '林小明（001）' })).toBeNull();
    expect(screen.queryByText('目前帳戶餘額')).toBeNull();
    view.unmount();
  });

  it('clears sensitive account UI when bootstrap is unauthorized', async () => {
    const navigation = vi.fn();
    const view = render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4"
      initialStudentId={studentId} initialRange={range} onNavigationStateChange={navigation} />);
    await screen.findByTestId('account-history-ready');
    fireEvent.change(screen.getByLabelText('搜尋目前學生帳戶'), { target: { value: '林小明' } });

    mocks.readSummary.mockRejectedValueOnce(Object.assign(new Error('lease lost'), { code: 'LEASE_LOST' }));
    view.rerender(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-b:4"
      initialStudentId={studentId} initialRange={range} onNavigationStateChange={navigation} />);
    await screen.findByRole('alert');

    expect(navigation).toHaveBeenLastCalledWith('operator-b:4', 'revoked');
    expect(screen.getByLabelText('搜尋目前學生帳戶')).toHaveValue('');
    expect(screen.queryByText('林小明')).toBeNull();
  });
});

describe('CloudAccountHistoryPage: #587 P2 data updated elsewhere', () => {
  const head = (seq: number) => ({ seq, lastCommandId: `cmd-${seq}`, datasetId: 'dataset-a', targets: {} });

  beforeEach(() => {
    vi.resetAllMocks();
    headMock.current = null;
    mocks.readSummary.mockResolvedValue({ leaseToday: '2026-10-19' });
    mocks.listStudents.mockResolvedValue({ datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01', students: [student] });
    mocks.readAccountHistory.mockResolvedValue(account);
    mocks.readAuditRange.mockResolvedValue(audit);
  });

  it('shows the notice when the data head is ahead of the account history, and its button reads it again', async () => {
    headMock.current = head(12);
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:p587-notice" initialStudentId={studentId} initialRange={range} />);
    const notice = await screen.findByTestId('data-updated-notice');
    expect(notice).toHaveTextContent('其他裝置已更新資料。');
    expect(mocks.readAccountHistory).toHaveBeenCalledTimes(1);
    mocks.readAccountHistory.mockResolvedValue({ ...account, sourceSeq: 12 } as unknown as CloudAccountHistory);
    mocks.readAuditRange.mockResolvedValue({ ...audit, sourceSeq: 12 } as unknown as CloudAuditRangeSnapshot);
    fireEvent.click(within(notice).getByRole('button', { name: '重新載入' }));
    await waitFor(() => expect(mocks.readAccountHistory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('account-history-ready')).toHaveAttribute('data-source-seq', '12'));
    expect(screen.queryByTestId('data-updated-notice')).toBeNull();
  });

  it('shows nothing when the history is at the head, or there is no head', async () => {
    headMock.current = head(11);
    render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:p587-at-head" initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    expect(screen.queryByTestId('data-updated-notice')).toBeNull();
  });
});

describe('CloudAccountHistoryPage: #648 P8 統一風格', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    headMock.current = null;
    mocks.readSummary.mockResolvedValue({ leaseToday: '2026-10-19' });
    mocks.listStudents.mockResolvedValue({ datasetId: 'dataset-a', seq: 11, goLiveDate: '2026-10-01', students: [student] });
    mocks.readAccountHistory.mockResolvedValue(account);
    mocks.readAuditRange.mockResolvedValue(audit);
  });

  const renderReady = async (key: string) => {
    const view = render(<CloudAccountHistoryPage db={{} as never} leaseEpoch={4} identityKey={key} initialStudentId={studentId} initialRange={range} />);
    await screen.findByTestId('account-history-ready');
    return view;
  };

  it('turns the source/balance intro into a HelpTip and keeps one short always-visible balance sentence', async () => {
    const { container } = await renderReady('operator-a:4:p8-intro');
    expect(container.querySelector('details.cloud-account-history__intro')).toBeNull();
    const tip = screen.getByRole('button', { name: '資料來源與餘額說明' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(tip);
    expect(screen.getByRole('tooltip')).toHaveTextContent('使用目前學生名單映射帳戶 ID');
    fireEvent.click(tip);
    const visible = screen.getByText(/不是交易當時餘額/);
    expect(visible.closest('.callout-ui')).not.toBeNull();
    expect(visible).toBeVisible();
  });

  it('shows no engineering terms on screen but keeps the data version in data attributes', async () => {
    const { container } = await renderReady('operator-a:4:p8-terms');
    expect(container).not.toHaveTextContent(/H=\d|來源序號|dataset /);
    expect(container).not.toHaveTextContent(/學生版本/);
    const ready = screen.getByTestId('account-history-ready');
    expect(ready).toHaveAttribute('data-source-seq', '11');
    expect(ready).toHaveAttribute('data-dataset-id', 'dataset-a');
    const auditSection = screen.getByRole('heading', { name: '帳戶範圍稽核' }).closest('section') as HTMLElement;
    const headers = within(auditSection).getAllByRole('columnheader').map(th => th.textContent);
    expect(headers.join('|')).not.toMatch(/seq|before \/ after/);
  });

  it('right-aligns the amount and balance columns of the transaction table', async () => {
    await renderReady('operator-a:4:p8-num');
    const section = screen.getByRole('heading', { name: '區間交易' }).closest('section') as HTMLElement;
    const heads = within(section).getAllByRole('columnheader');
    const numHeads = heads.filter(th => th.classList.contains('dt-num')).map(th => th.textContent);
    expect(numHeads).toEqual(['金額', '重算後餘額']);
    const cells = within(within(section).getAllByRole('row')[1]).getAllByRole('cell');
    expect(cells[3]).toHaveClass('dt-num');
    expect(cells[4]).toHaveClass('dt-num');
  });

  it('keeps the audit scope limit visible as a Callout and puts the date-basis note in a HelpTip', async () => {
    await renderReady('operator-a:4:p8-audit');
    const scope = screen.getByText(/本次稽核只涵蓋此帳戶與選定區間/);
    expect(scope.closest('.callout-ui')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '稽核日期歸屬說明' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('沒有營業日的操作依台北記錄日期列入');
  });
});

