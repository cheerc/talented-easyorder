import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudLedgerReport, CloudAuditRangeSnapshot } from '../../domain/cloudLedgerReport';

const currentAuth = vi.hoisted(() => ({ uid: 'uid-a' as string | null }));
const headMock = vi.hoisted(() => ({ current: null as { seq: number; lastCommandId: string; datasetId: string; targets: Record<string, unknown> } | null }));

vi.mock('../../providers/FirebaseProvider', () => ({ useDataHead: () => headMock.current }));

const mocks = vi.hoisted(() => ({
  repositoryOptions: vi.fn(),
  readSummary: vi.fn(),
  readReport: vi.fn(),
  readAuditRange: vi.fn(),
  readAccessEvents: vi.fn(),
  recordExport: vi.fn(),
  recordPrint: vi.fn(),
  confirmPendingIntent: vi.fn(),
  cleanupConfirmedIntent: vi.fn(),
}));

const invokeCapturedEventListener = (listener: EventListenerOrEventListenerObject, event: Event) => {
  if (typeof listener === 'function') listener.call(window, event);
  else listener.handleEvent(event);
};

vi.mock('../../firebase/cloudReadRepository', () => ({
  createCloudReadRepository: () => ({
    readSummary: mocks.readSummary,
    readReport: mocks.readReport,
    readAuditRange: mocks.readAuditRange,
    readAccessEvents: mocks.readAccessEvents,
  }),
}));
vi.mock('../../firebase/cloudReportActionRepository', () => ({
  createCloudReportActionRepository: (_db: unknown, options: unknown) => {
    mocks.repositoryOptions(options);
    return {
    recordExport: mocks.recordExport,
    recordPrint: mocks.recordPrint,
    confirmPendingIntent: mocks.confirmPendingIntent,
    cleanupConfirmedIntent: mocks.cleanupConfirmedIntent,
    };
  },
}));
vi.mock('../../firebase/cloudRecoveryReader', () => ({
  getCloudRecoveryReader: () => ({ assertCurrent: vi.fn() }),
}));
vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: currentAuth.uid ? { uid: currentAuth.uid } : null }),
}));

import { CloudReportPage } from './CloudReportPage';

const range = { kind: 'today' as const, startDate: '2026-10-19', endDate: '2026-10-19' };
const report = {
  datasetId: 'dataset-a', sourceSeq: 11, goLiveDate: '2026-10-01', leaseToday: '2026-10-19', leaseEpoch: 4,
  range, scope: { studentId: null }, complete: true,
  summary: {
    activeTransactionCount: 1, orderCount: 1, bentoCount: 1, otherMealCount: 0, mealTotal: 55,
    orderUnpaid: null, totalIncome: 20, totalExpense: 0, totalRefund: 0, netCash: 20,
  },
  students: [{ studentId: 'student-a', studentCode: '001', displayName: '林小明', aliases: ['小明'] }],
  days: [{ businessDate: '2026-10-19', exists: true, status: 'open', revision: 3, openingCash: 100,
    totals: { activeTransactionCount: 1, bentoCount: 1, otherMealCount: 0, mealTotal: 55,
      retainedReceipts: 20, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0 },
    lastSettlementRevision: 0, backfillReason: null, settlements: [], postCloseEntries: [], effectiveCash: null }],
  transactions: [{ transactionId: 'transaction-a', studentId: 'student-a', businessDate: '2026-10-19',
    type: 'order', mealKind: 'bento', mealPrice: 55, paidAmount: 20, amount: -35,
    studentNameSnapshot: '林小明', menuNameSnapshot: '雞腿便當', vendorNameSnapshot: '阿姨',
    status: 'active', createdAt: '2026-10-19T04:00:00.000Z', createdSeq: 10, operatorUid: 'operator-a',
    operatorEmail: 'a@example.test', sourceDevice: 'pc', note: '', revision: 1, lastCommandId: 'create-a',
    updatedAt: '2026-10-19T04:00:00.000Z', backfilled: false, sourceSeq: 10, afterBalance: 965,
    balanceApplicability: 'verified' }],
  mergedTransactions: [], settlements: [], postCloseEntries: [],
} as unknown as CloudLedgerReport;
const audit = {
  datasetId: 'dataset-a', sourceSeq: 11, goLiveDate: '2026-10-01', leaseToday: '2026-10-19', leaseEpoch: 4,
  range, scope: { studentId: null }, complete: true,
  rows: [{ commandId: 'cmd-a', kind: 'CreateOrder', seq: 10, leaseEpoch: 4, businessDate: '2026-10-19',
    studentId: 'student-a', actorUid: 'operator-a', actorEmail: 'a@example.test',
    committedAt: '2026-10-19T04:00:00.000Z', reason: null, before: null, after: null,
    attributedDate: '2026-10-19', dateBasis: 'business-date' }],
} as unknown as CloudAuditRangeSnapshot;
// #691 P8: the report no longer reads access events. The mock stays so that a read would be caught.
const accessEvents: Record<string, unknown> = {
  datasetId: 'dataset-a', sourceSeq: 11, goLiveDate: '2026-10-01', leaseToday: '2026-10-19', leaseEpoch: 4,
  range, complete: true,
  rows: [
    { epoch: 3, kind: 'acquire', at: '2026-10-19T01:00:00.000Z', actorEmail: 'first@example.test',
      previousHolderState: 'none', previousHolderEmail: null },
    { epoch: 4, kind: 'takeover', at: '2026-10-19T04:00:00.000Z', actorEmail: 'second@example.test',
      previousHolderState: 'known', previousHolderEmail: 'first@example.test' },
    { epoch: 5, kind: 'release', at: '2026-10-19T09:30:00.000Z', actorEmail: 'second@example.test',
      previousHolderState: 'unrecorded', previousHolderEmail: null },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}


/** P16f2 S10: the range audit is read when the export is asked for, so the command is recorded a moment after the click. */
async function clickAuditExport() {
  const calls = mocks.recordExport.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: '匯出稽核 CSV' }));
  await waitFor(() => expect(mocks.recordExport.mock.calls.length).toBeGreaterThan(calls));
}

// #682：畫面提示不可出現來源序號、資料版本、各種版本欄位、revision(s)、payload、command、seq 等工程用語（保留「命令編號」）。
const ENGINEERING_TERMS = /來源序號|資料序號|資料版本|稽核版本|學生版本|營業日版本|交易版本|revisions?|payload|command(?!\s*編號)|\bseq\b/i;

describe('CloudReportPage', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.resetAllMocks();
    currentAuth.uid = 'uid-a';
    mocks.readSummary.mockResolvedValue({ leaseToday: '2026-10-19' });
    mocks.readReport.mockResolvedValue(report);
    mocks.readAuditRange.mockResolvedValue(audit);
    mocks.readAccessEvents.mockImplementation(async input => ({
      ...accessEvents, leaseEpoch: input.leaseEpoch, range: input.range,
    }));
    mocks.recordExport.mockImplementation(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 12, kind: 'RecordExport' } }));
    mocks.recordPrint.mockImplementation(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 12, kind: 'RecordPrint' } }));
    mocks.confirmPendingIntent.mockResolvedValue({ status: 'not-found' });
    mocks.cleanupConfirmedIntent.mockResolvedValue(true);
  });

  it('keeps exports disabled until the complete report and matching audit snapshot are loaded', async () => {
    let finishReport!: (value: CloudLedgerReport) => void;
    mocks.readReport.mockReturnValueOnce(new Promise(resolve => { finishReport = resolve; }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:loading" />);

    expect(screen.queryByRole('button', { name: '匯出稽核 CSV' })).toBeNull();
    await act(async () => { finishReport(report); });
    await screen.findByTestId('report-ready');
    expect(screen.getByRole('button', { name: '匯出稽核 CSV' })).toBeEnabled();
  });

  it('uses badges for day and transaction states, and marks only a negative after-balance as debt', async () => {
    const negativeTransaction = { ...report.transactions[0], amount: -35, afterBalance: -40 };
    mocks.readReport.mockResolvedValue({
      ...report,
      days: [{ ...report.days[0], status: 'reopened' }],
      transactions: [negativeTransaction],
    } as unknown as CloudLedgerReport);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:debt" />);
    await screen.findByTestId('report-ready');

    const summary = screen.getByRole('region', { name: '區間日摘要' });
    const dayCells = within(within(summary).getAllByRole('row')[1]).getAllByRole('cell');
    expect(within(dayCells[1]).getByText('已重開')).toHaveClass('badge-ui', 'badge-warn');

    const details = screen.getByRole('region', { name: '完整交易明細' });
    const cells = within(within(details).getAllByRole('row')[1]).getAllByRole('cell');
    expect(within(cells[3]).getByText('有效')).toHaveClass('badge-ui', 'badge-ok');
    expect(cells[5]).toHaveTextContent('−$35');
    expect(cells[5].querySelector('.badge-warn')).toBeNull();
    expect(cells[6]).toHaveTextContent('−$40 欠款');
    expect(within(cells[6]).getByText('欠款')).toHaveClass('cloud-account-balance__debt');
    expect(within(cells[6]).getByText('−$40')).toBeInTheDocument();
  });

  describe('操作人顯示（#668）：不顯示原始 UID', () => {
    const self = { uid: 'uid-self', name: '測試操作員甲' };
    const closedReport = () => {
      const day = report.days[0];
      return {
        ...report,
        days: [{
          ...day, status: 'closed', lastSettlementRevision: 1,
          settlements: [{
            businessDate: '2026-10-19', revision: 1, status: 'closed', openingCash: 100, expectedCash: 120, countedCash: 120,
            difference: 0, note: '', actorUid: 'uid-settler', actorEmail: 'settler@example.test', sourceSeq: 10,
            committedAt: '2026-10-19T10:00:00.000Z', lastCommandId: 'cmd-settle', totals: day.totals,
          }],
          postCloseEntries: [
            { entryId: 'entry-self', businessDate: '2026-10-19', settlementRevision: 1, direction: 'income', amount: 30,
              reason: '補收甲', createdBy: 'uid-self', createdAt: '2026-10-19T11:00:00.000Z', commandId: 'cmd-e1', countedInEffectiveCash: true },
            { entryId: 'entry-other', businessDate: '2026-10-19', settlementRevision: 1, direction: 'expense', amount: 10,
              reason: '補付乙', createdBy: 'uid-someone-else', createdAt: '2026-10-19T12:00:00.000Z', commandId: 'cmd-e2', countedInEffectiveCash: true },
          ],
        }],
      } as unknown as CloudLedgerReport;
    };

    it('日結現金欄顯示操作者 email，補記列依標籤規則顯示名稱，畫面上沒有原始 UID', async () => {
      mocks.readReport.mockResolvedValue(closedReport());
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="uid-self:4:operator-label" operatorSelf={self} />);
      await screen.findByTestId('report-ready');

      const summary = screen.getByRole('region', { name: '區間日摘要' });
      expect(within(summary).getByText(/settler@example\.test/)).toBeInTheDocument();
      expect(within(summary).getByText(/補收甲 · 測試操作員甲 ·/)).toBeInTheDocument();
      expect(within(summary).getByText(/補付乙 · 其他操作員 ·/)).toBeInTheDocument();
      for (const uid of ['uid-settler', 'uid-self', 'uid-someone-else']) {
        expect(screen.queryByText(new RegExp(uid))).not.toBeInTheDocument();
      }
    });

    it('完整交易明細的操作者欄顯示 operatorEmail，不顯示 operatorUid', async () => {
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="uid-self:4:operator-email" operatorSelf={self} />);
      await screen.findByTestId('report-ready');

      const details = screen.getByRole('region', { name: '完整交易明細' });
      expect(within(details).getByText(/a@example\.test · /)).toBeInTheDocument();
      expect(within(details).queryByText(/operator-a/)).not.toBeInTheDocument();
    });
  });

  it('uses EmptyState for an empty report and for no matching accounts', async () => {
    mocks.readReport.mockResolvedValue({ ...report, days: [], transactions: [], mergedTransactions: [] } as unknown as CloudLedgerReport);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:empty" />);
    await screen.findByTestId('report-ready');

    const summary = screen.getByRole('region', { name: '區間日摘要' });
    expect(within(summary).getByText('此區間沒有營業日資料。').closest('.empty-title')).not.toBeNull();
    const details = screen.getByRole('region', { name: '完整交易明細' });
    expect(within(details).getByText('此範圍沒有帳戶交易。').closest('.empty-title')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('搜尋帳戶'), { target: { value: '不存在' } });
    expect(screen.getByText('沒有符合的帳戶。未選取時輸出範圍仍是全部帳戶。').closest('.empty-title')).not.toBeNull();
  });

  it('records the frozen H/range/scope before downloading the full audit CSV', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:audit-export" />);
    await screen.findByTestId('report-ready');

    await clickAuditExport();
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
    expect(mocks.recordExport).toHaveBeenCalledWith(expect.objectContaining({
      exportType: 'audit', sourceSeq: 11, leaseEpoch: 4, range, scope: { studentId: null },
    }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('已發起匯出');
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    anchorClick.mockRestore();
  });

  it('does not download when an export receipt arrives after the page unmounts', async () => {
    let finish!: (result: unknown) => void;
    mocks.recordExport.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:review');
    const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:late-export" />);
    await screen.findByTestId('report-ready');

    await clickAuditExport();
    const input = mocks.recordExport.mock.calls[0][0];
    view.unmount();
    await act(async () => {
      finish({ ok: true, receipt: { commandId: input.commandId, kind: 'RecordExport', seq: 12 } });
    });

    expect(click).toHaveBeenCalledTimes(0);
    click.mockRestore();
    vi.restoreAllMocks();
  });

  it('shows the print surface after the matching receipt and removes it after native afterprint', async () => {
    const pending = deferred<{ ok: true; receipt: { commandId: string; kind: string; seq: number } }>();
    mocks.recordPrint.mockReturnValueOnce(pending.promise);
    let printParent: HTMLElement | null = null;
    let printText = '';
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      const surface = document.querySelector<HTMLElement>('.cloud-report__print');
      printParent = surface?.parentElement ?? null;
      printText = surface?.textContent ?? '';
    });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:print-gate" />);
    await screen.findByTestId('report-ready');

    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await waitFor(() => expect(mocks.recordPrint).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('article', { name: '本次固定列印內容' })).toBeNull();
    expect(print).not.toHaveBeenCalled();

    const input = mocks.recordPrint.mock.calls[0][0];
    await act(async () => {
      pending.resolve({ ok: true, receipt: { commandId: input.commandId, kind: 'RecordPrint', seq: 12 } });
      await pending.promise;
    });

    expect(print).toHaveBeenCalledTimes(1);
    const surface = document.querySelector<HTMLElement>('.cloud-report__print');
    expect(printParent).toBe(document.body);
    expect(printText).toContain('transaction-a');
    expect(printText).not.toMatch(/H=|來源序號/);
    expect(surface).not.toBeNull();
    expect(surface).toHaveAttribute('data-source-seq', '11');
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    await waitFor(() => expect(document.querySelector('.cloud-report__print')).toBeNull());
  });

  it('prints account balances the same way as the screen: −$N 欠款 for debt, thousands for credit (#687)', async () => {
    const debt = { ...report.transactions[0], transactionId: 'transaction-debt', amount: -35, afterBalance: -1234 };
    const credit = { ...report.transactions[0], transactionId: 'transaction-credit', amount: 35, afterBalance: 1500 };
    mocks.readReport.mockResolvedValue({ ...report, transactions: [debt, credit] } as unknown as CloudLedgerReport);
    vi.spyOn(window, 'print').mockImplementation(() => undefined);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:print-balance" />);
    await screen.findByTestId('report-ready');
    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await waitFor(() => expect(mocks.recordPrint).toHaveBeenCalledTimes(1));
    const surface = await screen.findByRole('article', { name: '本次固定列印內容' });
    const rows = within(surface).getAllByRole('row');
    const debtRow = rows.find(row => row.textContent?.includes('transaction-debt'))!;
    const creditRow = rows.find(row => row.textContent?.includes('transaction-credit'))!;
    expect(within(debtRow).getAllByRole('cell').at(-1)).toHaveTextContent('−$1,234 欠款');
    expect(within(creditRow).getAllByRole('cell').at(-1)).toHaveTextContent('$1,500');
    expect(within(creditRow).getAllByRole('cell').at(-1)).not.toHaveTextContent('欠款');
  });

  it('queries an unknown export read-only and resends with the same command only after an explicit retry click', async () => {
    mocks.recordExport
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'outcome unknown' } })
      .mockImplementationOnce(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 12, kind: 'RecordExport' } }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry');
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:unknown-retry" />);
    await screen.findByTestId('report-ready');

    await clickAuditExport();
    const outputRegion = await screen.findByRole('region', { name: '輸出命令確認' });
    expect(outputRegion).toHaveTextContent('匯出稽核 CSV');
    expect(outputRegion).not.toHaveTextContent(/Paudit|H=/);
    const firstInput = mocks.recordExport.mock.calls[0][0];
    expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();
    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'not-found' });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));

    await screen.findByText(/伺服器目前尚未找到這筆命令/);
    expect(mocks.confirmPendingIntent).toHaveBeenCalledWith(expect.objectContaining({ commandId: firstInput.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.recordExport).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '以相同命令編號重試' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(mocks.recordExport).toHaveBeenCalledTimes(2);
    expect(mocks.recordExport.mock.calls[1][0]).toEqual(firstInput);
    expect(screen.getByRole('status')).toHaveTextContent('已發起匯出');
    expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledTimes(1);
  });

  for (const kind of ['export', 'print'] as const) {
    for (const liveSourceSeq of [11, 12] as const) {
      it(`confirms a direct-unmount ${kind} receipt without output at live H=${liveSourceSeq}, then allows a fresh action`, async () => {
        const oldPending = deferred<{ ok: true; receipt: { commandId: string; kind: string; seq: number } }>();
        const record = kind === 'export' ? mocks.recordExport : mocks.recordPrint;
        record.mockReturnValueOnce(oldPending.promise);
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue(`blob:cross-mount-${kind}-${liveSourceSeq}`);
        const identityKey = `operator-a:4:cross-mount-${kind}-${liveSourceSeq}`;
        const firstView = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
        await screen.findByTestId('report-ready');
        if (kind === 'print') fireEvent.change(screen.getByLabelText('列印標示日期'), { target: { value: '2026-10-19' } });

        fireEvent.click(screen.getByRole('button', { name: kind === 'export' ? '匯出稽核 CSV' : '記錄後列印目前完整明細' }));
        await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
        const originalInput = record.mock.calls[0][0];
        expect(originalInput.sourceSeq).toBe(11);
        firstView.unmount();

        mocks.readReport.mockImplementation(async request => ({
          ...report, sourceSeq: liveSourceSeq, leaseEpoch: request.leaseEpoch,
          range: request.range, scope: { studentId: request.studentId },
        }));
        mocks.readAuditRange.mockImplementation(async request => ({
          ...audit, sourceSeq: liveSourceSeq, leaseEpoch: request.leaseEpoch,
          range: request.range, scope: { studentId: request.studentId },
        }));
        const navigation = vi.fn();
        const remounted = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey}
          onNavigationStateChange={navigation} />);
        await screen.findByTestId('report-ready');
        expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', String(liveSourceSeq));
        await screen.findByRole('region', { name: '輸出命令確認' });
        expect(download).not.toHaveBeenCalled();
        expect(print).not.toHaveBeenCalled();
        expect(record).toHaveBeenCalledTimes(1);

        mocks.confirmPendingIntent.mockRejectedValueOnce(new Error('receipt read unavailable'));
        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await screen.findByText('目前無法安全確認原命令；查詢錯誤不代表命令不存在，暫不可重試。');
        expect(mocks.confirmPendingIntent).toHaveBeenLastCalledWith(expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
        expect(screen.getByRole('region', { name: '輸出命令確認' })).toBeInTheDocument();

        mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'not-found' });
        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await screen.findByText('尚無收據；原快照未保留，不會重送。請再次查詢原命令收據。');
        expect(mocks.confirmPendingIntent).toHaveBeenLastCalledWith(expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
        expect(record).toHaveBeenCalledTimes(1);

        mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'matched', receipt: { commandId: originalInput.commandId, kind: kind === 'export' ? 'RecordExport' : 'RecordPrint', seq: 12 } });
        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await screen.findByText('原稽核已確認；原快照未保留，本次未發起輸出。請重新查詢後另行確認輸出。');
        expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
        expect(screen.getByRole('button', { name: '查詢完整報表' })).toBeEnabled();
        expect(download).not.toHaveBeenCalled();
        expect(print).not.toHaveBeenCalled();
        expect(record).toHaveBeenCalledTimes(1);
        expect(mocks.confirmPendingIntent).toHaveBeenCalledTimes(3);
        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledTimes(1);
        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledWith(
          expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a', expect.any(Function),
        );
        expect(navigation).toHaveBeenLastCalledWith(identityKey, 'resolved');

        const reportsBeforeRequery = mocks.readReport.mock.calls.length;
        fireEvent.click(screen.getByRole('button', { name: '查詢完整報表' }));
        await waitFor(() => expect(mocks.readReport).toHaveBeenCalledTimes(reportsBeforeRequery + 1));
        await screen.findByTestId('report-ready');
        expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', String(liveSourceSeq));
        if (kind === 'print') fireEvent.change(screen.getByLabelText('列印標示日期'), { target: { value: '2026-10-19' } });
        fireEvent.click(screen.getByRole('button', { name: kind === 'export' ? '匯出稽核 CSV' : '記錄後列印目前完整明細' }));

        await waitFor(() => expect(record).toHaveBeenCalledTimes(2));
        if (kind === 'export') await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
        else {
          await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
          act(() => { window.dispatchEvent(new Event('afterprint')); });
        }
        const newInput = record.mock.calls[1][0];
        expect(newInput.commandId).not.toBe(originalInput.commandId);
        expect(newInput.sourceSeq).toBe(liveSourceSeq);
        expect(record).toHaveBeenCalledTimes(2);

        await act(async () => {
          oldPending.resolve({
            ok: true, receipt: { commandId: originalInput.commandId, kind: kind === 'export' ? 'RecordExport' : 'RecordPrint', seq: 12 },
          });
          await oldPending.promise;
        });
        expect(download).toHaveBeenCalledTimes(kind === 'export' ? 1 : 0);
        expect(print).toHaveBeenCalledTimes(kind === 'print' ? 1 : 0);
        remounted.unmount();
      });
    }
  }

  it('keeps a newer recovery identity when a stale old-owner callback settles late', async () => {
    const oldPending = deferred<{ ok: true; receipt: { commandId: string; kind: string; seq: number } }>();
    const newPending = deferred<{ ok: true; receipt: { commandId: string; kind: string; seq: number } }>();
    mocks.recordExport.mockReturnValueOnce(oldPending.promise).mockReturnValueOnce(newPending.promise);
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:late-old-owner');
    const identityKey = 'operator-a:4:late-old-owner-preserves-new-identity';
    const firstView = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
    await screen.findByTestId('report-ready');
    await clickAuditExport();
    const oldInput = mocks.recordExport.mock.calls[0][0];
    firstView.unmount();

    mocks.readReport.mockResolvedValue({ ...report, sourceSeq: 12 });
    mocks.readAuditRange.mockResolvedValue({ ...audit, sourceSeq: 12 });
    const secondView = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
    await screen.findByTestId('report-ready');
    await screen.findByRole('region', { name: '輸出命令確認' });
    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'matched', receipt: { commandId: oldInput.commandId, kind: 'RecordExport', seq: 12 } });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await screen.findByText('原稽核已確認；原快照未保留，本次未發起輸出。請重新查詢後另行確認輸出。');
    fireEvent.click(screen.getByRole('button', { name: '查詢完整報表' }));
    await screen.findByTestId('report-ready');

    await clickAuditExport();
    await waitFor(() => expect(mocks.recordExport).toHaveBeenCalledTimes(2));
    const newInput = mocks.recordExport.mock.calls[1][0];
    expect(newInput.commandId).not.toBe(oldInput.commandId);
    expect(newInput.sourceSeq).toBe(12);

    await act(async () => {
      oldPending.resolve({ ok: true, receipt: { commandId: oldInput.commandId, kind: 'RecordExport', seq: 12 } });
      await oldPending.promise;
    });
    expect(download).not.toHaveBeenCalled();
    // The newer command is still in flight (quiet before ten seconds, #585): the progress bar and the locked controls prove it
    // was kept, and the late old-owner result neither cleared it nor produced a download.
    expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true');
    expect(screen.getByRole('button', { name: '匯出稽核 CSV' })).toBeDisabled();

    secondView.unmount();
    await act(async () => {
      newPending.resolve({ ok: true, receipt: { commandId: newInput.commandId, kind: 'RecordExport', seq: 13 } });
      await newPending.promise;
    });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
    await screen.findByTestId('report-ready');
    await screen.findByRole('region', { name: '輸出命令確認' });
    expect(mocks.recordExport).toHaveBeenCalledTimes(2);
    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'matched', receipt: { commandId: newInput.commandId, kind: 'RecordExport', seq: 13 } });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await screen.findByText('原稽核已確認；原快照未保留，本次未發起輸出。請重新查詢後另行確認輸出。');
    expect(download).not.toHaveBeenCalled();
    expect(mocks.recordExport).toHaveBeenCalledTimes(2);
  });

  it('keeps a pending recovery identity scoped to its original identity and lease epoch', async () => {
    const pending = deferred<{ ok: true; receipt: { commandId: string; kind: string; seq: number } }>();
    mocks.recordExport.mockReturnValueOnce(pending.promise);
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const originalIdentity = 'operator-a:4:scope-bound-recovery';
    const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={originalIdentity} />);
    await screen.findByTestId('report-ready');
    await clickAuditExport();
    const originalInput = mocks.recordExport.mock.calls[0][0];
    view.unmount();

    mocks.readReport.mockImplementation(async request => ({
      ...report, leaseEpoch: request.leaseEpoch, range: request.range, scope: { studentId: request.studentId },
    }));
    mocks.readAuditRange.mockImplementation(async request => ({
      ...audit, leaseEpoch: request.leaseEpoch, range: request.range, scope: { studentId: request.studentId },
    }));
    const otherScope = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-b:4:other-scope" />);
    await screen.findByTestId('report-ready');
    expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
    otherScope.rerender(<CloudReportPage db={{} as never} leaseEpoch={5} identityKey={originalIdentity} />);
    await screen.findByTestId('report-ready');
    expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
    expect(mocks.confirmPendingIntent).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve({ ok: true, receipt: { commandId: originalInput.commandId, kind: 'RecordExport', seq: 12 } });
      await pending.promise;
    });
    expect(download).not.toHaveBeenCalled();
    otherScope.unmount();

    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={originalIdentity} />);
    await screen.findByTestId('report-ready');
    await screen.findByRole('region', { name: '輸出命令確認' });
    expect(mocks.confirmPendingIntent).not.toHaveBeenCalled();
  });

  it('keeps the complete print model available for same-mount unknown recovery', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    mocks.recordPrint.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'print outcome unknown' } });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:same-mount-print-recovery" />);
    await screen.findByTestId('report-ready');
    fireEvent.change(screen.getByLabelText('列印標示日期'), { target: { value: '2026-10-19' } });
    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await screen.findByRole('region', { name: '輸出命令確認' });
    const originalInput = mocks.recordPrint.mock.calls[0][0];
    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'matched', receipt: { commandId: originalInput.commandId, kind: 'RecordPrint', seq: 12 } });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    expect(mocks.confirmPendingIntent).toHaveBeenCalledWith(expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.recordPrint).toHaveBeenCalledTimes(1);
    expect(mocks.recordPrint.mock.calls[0][0]).toEqual(originalInput);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
  });

  it('confirms a minimal H11 receipt without output, then allows an explicit new H12 export', async () => {
    const identityKey = 'operator-a:4:minimal-export-advanced-head';
    const browserClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:minimal-export-advanced-head');
    const navigation = vi.fn();
    mocks.recordExport.mockResolvedValueOnce({ ok: false, error: { code: 'LEASE_LOST', message: 'lease lost' } });
    const firstView = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey}
      onNavigationStateChange={navigation} />);
    await screen.findByTestId('report-ready');
    expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', '11');
    await clickAuditExport();
    await screen.findByRole('alert');
    const originalInput = mocks.recordExport.mock.calls[0][0];
    expect(originalInput.sourceSeq).toBe(11);
    firstView.unmount();

    mocks.readReport.mockResolvedValue({ ...report, sourceSeq: 12 });
    mocks.readAuditRange.mockResolvedValue({ ...audit, sourceSeq: 12 });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} onNavigationStateChange={navigation} />);
    await screen.findByTestId('report-ready');
    await screen.findByRole('region', { name: '輸出命令確認' });

    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'not-found' });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await screen.findByText('尚無收據；原快照未保留，不會重送。請再次查詢原命令收據。');
    expect(screen.getByRole('region', { name: '輸出命令確認' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查詢原命令結果' })).toBeEnabled();
    expect(mocks.confirmPendingIntent).toHaveBeenLastCalledWith(expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.recordExport).toHaveBeenCalledTimes(1);

    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'matched', receipt: { commandId: originalInput.commandId, kind: 'RecordExport', seq: 12 } });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await screen.findByText('原稽核已確認；原快照未保留，本次未發起輸出。請重新查詢後另行確認輸出。');
    expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
    expect(screen.getByRole('button', { name: '查詢完整報表' })).toBeEnabled();
    expect(browserClick).not.toHaveBeenCalled();
    expect(mocks.recordExport).toHaveBeenCalledTimes(1);
    expect(mocks.confirmPendingIntent).toHaveBeenNthCalledWith(1, expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.confirmPendingIntent).toHaveBeenNthCalledWith(2, expect.objectContaining({ commandId: originalInput.commandId }), 'dataset-a', 'uid-a');
    expect(navigation).toHaveBeenLastCalledWith(identityKey, 'resolved');

    const readsBeforeRequery = mocks.readReport.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '查詢完整報表' }));
    await waitFor(() => expect(mocks.readReport).toHaveBeenCalledTimes(readsBeforeRequery + 1));
    await screen.findByTestId('report-ready');
    expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', '12');
    await clickAuditExport();
    await waitFor(() => expect(browserClick).toHaveBeenCalledTimes(1));
    const newInput = mocks.recordExport.mock.calls[1][0];
    expect(newInput.commandId).not.toBe(originalInput.commandId);
    expect(newInput.sourceSeq).toBe(12);
    expect(mocks.recordExport).toHaveBeenCalledTimes(2);
  });

  it('keeps an unconfirmed minimal export identity available after receipt reads fail or find no receipt', async () => {
    const identityKey = 'operator-a:4:minimal-export-unconfirmed';
    mocks.recordExport.mockResolvedValueOnce({ ok: false, error: { code: 'LEASE_LOST', message: 'lease lost' } });
    const firstView = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
    await screen.findByTestId('report-ready');
    await clickAuditExport();
    expect(await screen.findByRole('alert')).toHaveTextContent('lease lost');
    const input = mocks.recordExport.mock.calls[0][0];
    expect(input.commandId).toBeTruthy();
    firstView.unmount();

    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
    await screen.findByTestId('report-ready');
    await screen.findByRole('region', { name: '輸出命令確認' });
    expect(screen.getByText('有一筆先前的輸出尚未確認；請核對目前帳戶與資料後重新確認。')).toBeInTheDocument();
    mocks.confirmPendingIntent.mockRejectedValueOnce(new Error('temporary receipt read failure'));
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await screen.findByText('目前無法安全確認原命令；查詢錯誤不代表命令不存在，暫不可重試。');
    expect(screen.getByRole('region', { name: '輸出命令確認' })).toBeInTheDocument();
    expect(screen.getByText('有一筆先前的輸出尚未確認；請核對目前帳戶與資料後重新確認。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查詢原命令結果' })).toBeEnabled();

    mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'not-found' });
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await waitFor(() => expect(mocks.confirmPendingIntent).toHaveBeenCalledTimes(2));
    expect(await mocks.confirmPendingIntent.mock.results[1].value).toEqual({ status: 'not-found' });
    expect(screen.getByRole('status')).toHaveTextContent('尚無收據；原快照未保留，不會重送。請再次查詢原命令收據。');
    expect(screen.getByRole('region', { name: '輸出命令確認' })).toBeInTheDocument();
    expect(mocks.confirmPendingIntent).toHaveBeenNthCalledWith(1, expect.objectContaining({ commandId: input.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.confirmPendingIntent).toHaveBeenNthCalledWith(2, expect.objectContaining({ commandId: input.commandId }), 'dataset-a', 'uid-a');
    expect(mocks.recordExport).toHaveBeenCalledTimes(1);
  });

  it('cleans a confirmed print surface when window.print throws synchronously', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => { throw new Error('print unavailable'); });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:print-throws" />);
    await screen.findByTestId('report-ready');
    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await screen.findByText('稽核已確認；瀏覽器無法啟動列印。請重新查詢後另行發起列印。');

    expect(print).toHaveBeenCalledTimes(1);
    expect(mocks.recordPrint).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.cloud-report__print')).toBeNull();
    expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
    expect(screen.getByRole('button', { name: '記錄後列印目前完整明細' })).toBeEnabled();
  });

  it('ignores a late afterprint callback from an old owner when a new owner has an active print', async () => {
    const nativeAddEventListener = window.addEventListener.bind(window);
    const capturedAfterPrint: { current: EventListenerOrEventListenerObject | null } = { current: null };
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'afterprint') capturedAfterPrint.current = listener;
      nativeAddEventListener(type, listener, options);
    });
    mocks.recordPrint.mockImplementation(async input => ({
      ok: true, receipt: { commandId: input.commandId, kind: 'RecordPrint', seq: 12 },
    }));
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:print-old-owner" />);
    await screen.findByTestId('report-ready');
    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await screen.findByText('已發起列印。');
    expect(document.querySelector('.cloud-report__print')).not.toBeNull();
    const staleAfterPrint = capturedAfterPrint.current;

    view.rerender(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-b:4:print-new-owner" />);
    await screen.findByTestId('report-ready');
    await waitFor(() => expect(document.querySelector('.cloud-report__print')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '記錄後列印目前完整明細' }));
    await screen.findByText('已發起列印。');
    const currentSurface = document.querySelector('.cloud-report__print');
    expect(currentSurface).not.toBeNull();
    expect(print).toHaveBeenCalledTimes(2);

    act(() => {
      if (staleAfterPrint) invokeCapturedEventListener(staleAfterPrint, new Event('afterprint'));
    });
    expect(document.querySelector('.cloud-report__print')).toBe(currentSurface);
    expect(screen.getByTestId('report-ready')).toBeVisible();
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    await waitFor(() => expect(document.querySelector('.cloud-report__print')).toBeNull());
  });

  it('does not combine a report and an audit with different source sequence numbers: nothing is recorded or downloaded', async () => {
    mocks.readAuditRange.mockResolvedValueOnce({ ...audit, sourceSeq: 12 });
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:mismatch" />);
    await screen.findByTestId('report-ready');

    fireEvent.click(screen.getByRole('button', { name: '匯出稽核 CSV' }));
    const message = await screen.findByText('報表與稽核資料對不上，請重新查詢完整資料。');
    expect(message).toBeVisible();
    expect(message.textContent).not.toMatch(ENGINEERING_TERMS);
    expect(mocks.recordExport).not.toHaveBeenCalled();
    expect(screen.getByTestId('report-ready')).toBeVisible();
    expect(screen.getByRole('button', { name: '匯出稽核 CSV' })).toBeEnabled();
  });

  it('reads the range audit only when the audit export is asked for (P16f2 S10), not with the report', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:lazy');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:lazy-audit" />);
    await screen.findByTestId('report-ready');
    expect(mocks.readReport).toHaveBeenCalledTimes(1);
    expect(mocks.readAuditRange).not.toHaveBeenCalled();

    await clickAuditExport();
    expect(mocks.readAuditRange).toHaveBeenCalledTimes(1);
    expect(mocks.readAuditRange).toHaveBeenCalledWith({ range, studentId: null, leaseEpoch: 4 });
    expect(mocks.readReport).toHaveBeenCalledTimes(1);
  });

  it('shows a failed audit read as a message and leaves the report and the other exports usable', async () => {
    mocks.readAuditRange.mockRejectedValueOnce(Object.assign(new Error('audit unavailable'), { code: 'OFFLINE' }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:audit-failure" />);
    await screen.findByTestId('report-ready');

    fireEvent.click(screen.getByRole('button', { name: '匯出稽核 CSV' }));
    expect(await screen.findByText(/audit unavailable/)).toBeVisible();
    expect(mocks.recordExport).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '匯出原始交易 CSV' })).toBeEnabled();
  });

  it.each(['匯出原始交易 CSV', '匯出合併交易 CSV'])('%s appends each account\'s student number, blank for the cashier', async button => {
    const { buildCloudMergedTransactions } = await import('../../domain/cloudLedgerReport');
    const order = report.transactions[0]!;
    const cashier = {
      ...order, transactionId: 'transaction-cashier', studentId: '__cashier__', studentNameSnapshot: '櫃台',
      type: 'expense' as const, mealKind: null, createdSeq: 11, sourceSeq: 11,
    };
    const transactions = [order, cashier];
    mocks.readReport.mockResolvedValue({
      ...report, transactions, mergedTransactions: buildCloudMergedTransactions(transactions),
    });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:student-code');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={`operator-a:4:student-code-${button}`} />);
    await screen.findByTestId('report-ready');

    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    const [header, ...rows] = (await (createObjectURL.mock.calls[0]![0] as Blob).text()).split('\n');
    expect(header!.split(',').at(-1)).toBe('student_code');
    expect(rows.find(row => row.includes('"student-a"'))).toMatch(/,"001"$/);
    expect(rows.find(row => row.includes('"__cashier__"'))).toMatch(/,""$/);
  });

  // #600 (CheerC 2026-11-03): the P13d2 paper number is removed; a former `紙本X：` prefix is ordinary note text.
  describe('former paper-number notes (#600)', () => {
    const base = report.transactions[0]!;
    const backfilledOrder = { ...base, transactionId: 'transaction-order', backfilled: true, note: '紙本A-0001：前天補登' };
    const backfilledPayment = {
      ...base, transactionId: 'transaction-payment', type: 'payment' as const, mealKind: null, mealPrice: 0, paidAmount: 55,
      amount: 55, createdSeq: 11, sourceSeq: 11, backfilled: true, note: '紙本B-0002：', afterBalance: 1_020,
    };
    const withFormerPrefixes = async () => {
      const { buildCloudMergedTransactions } = await import('../../domain/cloudLedgerReport');
      const transactions = [backfilledOrder, backfilledPayment];
      mocks.readReport.mockResolvedValue({
        ...report, transactions, mergedTransactions: buildCloudMergedTransactions(transactions),
      });
    };

    it('shows each row\'s whole note as written, with no number tag; 補登 stays', async () => {
      await withFormerPrefixes();
      const { container } = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:paper-original" />);
      const note = await screen.findByText('紙本A-0001：前天補登');
      const row = note.closest('tr')!;
      expect(row).toHaveTextContent('補登');
      expect(screen.getByText('紙本B-0002：')).toBeVisible();
      expect(screen.queryByTestId('report-paper-refs-transaction-order')).toBeNull();
      expect(container.querySelector('.cloud-report__paper-tag')).toBeNull();
    });
  });

  describe('no access handover section (#691 P8)', () => {
    it('shows no handover region or help button and never reads access events, for all accounts and for one account', async () => {
      mocks.readReport.mockImplementation(async input => ({ ...report, scope: { studentId: input.studentId } }));
      mocks.readAuditRange.mockImplementation(async input => ({ ...audit, scope: { studentId: input.studentId } }));
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:no-handover" />);
      await screen.findByTestId('report-ready');

      expect(screen.queryByRole('region', { name: /交接/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /交接/ })).toBeNull();
      expect(document.body.textContent).not.toMatch(/使用權|租約|持有人|交接/);
      expect(mocks.readAccessEvents).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText('搜尋帳戶'), { target: { value: '001' } });
      fireEvent.click(screen.getByRole('button', { name: '選取 林小明（001）' }));
      await waitFor(() => expect(mocks.readReport).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'student-a' })));
      await screen.findByText(/帳戶 student-a/);
      expect(mocks.readAccessEvents).not.toHaveBeenCalled();
    });
  });

  it('#707 shows the weekday on table date cells while the day-close button keeps the plain date', async () => {
    mocks.readReport.mockImplementation(async input => ({ ...report, scope: { studentId: input.studentId } }));
    mocks.readAuditRange.mockImplementation(async input => ({ ...audit, scope: { studentId: input.studentId } }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:weekday" />);
    await screen.findByTestId('report-ready');
    // 2026-10-19 is a Monday (literal oracle, not computed).
    expect((await screen.findAllByRole('cell', { name: '2026-10-19（一）' })).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: '開啟日結 2026-10-19' }).length).toBeGreaterThan(0);
  });

  it('#707 shows the weekday on the print-date option label while its value stays the plain date', async () => {
    mocks.readReport.mockImplementation(async input => ({ ...report, scope: { studentId: input.studentId } }));
    mocks.readAuditRange.mockImplementation(async input => ({ ...audit, scope: { studentId: input.studentId } }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:print-option" />);
    await screen.findByTestId('report-ready');
    // 2026-10-19 is a Monday (literal oracle, not computed).
    const option = within(screen.getByLabelText('列印標示日期')).getByRole('option', { name: '2026-10-19（一）' });
    expect(option).toHaveValue('2026-10-19');
  });

  it('P2: finds a deleted account by its old name, marks it （已刪除）, and still selects it to show its old transactions', async () => {
    const withTombstone = {
      ...report,
      students: [
        { studentId: 'student-a', studentCode: '001', displayName: '林小明', aliases: ['小明'], status: 'deleted' },
        { studentId: 'student-b', studentCode: '001', displayName: '陳新生', aliases: [], status: 'active' },
      ],
    } as unknown as CloudLedgerReport;
    mocks.readReport.mockImplementation(async input => ({ ...withTombstone, scope: { studentId: input.studentId } }));
    mocks.readAuditRange.mockImplementation(async input => ({ ...audit, scope: { studentId: input.studentId } }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:deleted-candidate" />);
    await screen.findByTestId('report-ready');

    fireEvent.change(screen.getByLabelText('搜尋帳戶'), { target: { value: '林小明' } });
    const candidates = screen.getByLabelText('候選帳戶');
    expect(within(candidates).getByRole('button', { name: '選取 林小明（001）（已刪除）' })).toHaveTextContent('林小明（001）（已刪除）');
    fireEvent.change(screen.getByLabelText('搜尋帳戶'), { target: { value: '001' } });
    expect(within(screen.getByLabelText('候選帳戶')).getByRole('button', { name: '選取 陳新生（001）' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByLabelText('候選帳戶')).getByRole('button', { name: '選取 林小明（001）（已刪除）' }));
    await waitFor(() => expect(mocks.readReport).toHaveBeenCalledWith(expect.objectContaining({ studentId: 'student-a' })));
    await screen.findByText(/帳戶 student-a/);
    expect(screen.getAllByText(/雞腿便當/).length).toBeGreaterThan(0);
  });

  it('routes a date to day close and the selected account plus range to account history', async () => {
    const onOpenDayClose = vi.fn();
    const onOpenAccountHistory = vi.fn();
    mocks.readReport.mockImplementation(async input => ({ ...report, scope: { studentId: input.studentId } }));
    mocks.readAuditRange.mockImplementation(async input => ({ ...audit, scope: { studentId: input.studentId } }));
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:route"
      onOpenDayClose={onOpenDayClose} onOpenAccountHistory={onOpenAccountHistory} />);
    await screen.findByTestId('report-ready');
    fireEvent.change(screen.getByLabelText('搜尋帳戶'), { target: { value: '001' } });
    fireEvent.click(screen.getByRole('button', { name: '選取 林小明（001）' }));
    await waitFor(() => expect(mocks.readReport).toHaveBeenCalledWith(expect.objectContaining({
      studentId: 'student-a', range,
    })));
    fireEvent.click(screen.getByRole('button', { name: '開啟查帳：林小明' }));
    expect(onOpenAccountHistory).toHaveBeenCalledWith('student-a', range);
    fireEvent.click(screen.getAllByRole('button', { name: '開啟日結 2026-10-19' }).at(-1)!);
    expect(onOpenDayClose).toHaveBeenCalledWith('2026-10-19');
  });

  for (const kind of ['export', 'print'] as const) {
    for (const phase of ['record', 'recovery'] as const) {
      for (const invalidation of ['unmount', 'identity change', 'lease epoch change'] as const) {
        for (const outcome of ['success', 'late rejection'] as const) {
          it(`${kind} ${phase} ignores ${outcome} after ${invalidation}`, async () => {
            const pending = deferred<{
              ok?: boolean;
              receipt?: { commandId: string; kind: string; seq: number };
              error?: { code: string; message: string };
            }>();
            const record = kind === 'export' ? mocks.recordExport : mocks.recordPrint;
            const browserClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
            const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
            vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owner-check');
            const navigation = vi.fn();
            const originalIdentity = `operator-a:4:${kind}-${phase}-${invalidation}-${outcome}`;
            const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={originalIdentity}
              onNavigationStateChange={navigation} />);
            await screen.findByTestId('report-ready');

            if (phase === 'recovery') {
              record.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
            } else {
              record.mockReturnValueOnce(pending.promise);
            }
            const trigger = kind === 'export'
              ? screen.getByRole('button', { name: '匯出稽核 CSV' })
              : screen.getByRole('button', { name: '記錄後列印目前完整明細' });
            const recorded = record.mock.calls.length;
            fireEvent.click(trigger);
            await waitFor(() => expect(record.mock.calls.length).toBeGreaterThan(recorded));
            const input = record.mock.calls.at(-1)![0];

            if (phase === 'recovery') {
              await screen.findByRole('region', { name: '輸出命令確認' });
              mocks.confirmPendingIntent.mockImplementationOnce(() => pending.promise.then(late => ({
                status: 'matched' as const, receipt: late.receipt,
              })));
              fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
              await waitFor(() => expect(mocks.confirmPendingIntent).toHaveBeenCalledWith(expect.objectContaining({ commandId: input.commandId }), 'dataset-a', 'uid-a'));
            }

            if (invalidation === 'unmount') {
              view.unmount();
            } else {
              mocks.readReport.mockImplementation(async request => ({
                ...report, leaseEpoch: request.leaseEpoch, range: request.range, scope: { studentId: request.studentId },
              }));
              mocks.readAuditRange.mockImplementation(async request => ({
                ...audit, leaseEpoch: request.leaseEpoch, range: request.range, scope: { studentId: request.studentId },
              }));
              view.rerender(<CloudReportPage db={{} as never}
                leaseEpoch={invalidation === 'lease epoch change' ? 5 : 4}
                identityKey={invalidation === 'identity change' ? `${originalIdentity}:changed` : originalIdentity}
                onNavigationStateChange={navigation} />);
              await screen.findByTestId('report-ready');
            }
            navigation.mockClear();

            await act(async () => {
              if (outcome === 'success') {
                pending.resolve({ ok: true, receipt: {
                  commandId: input.commandId, kind: kind === 'export' ? 'RecordExport' : 'RecordPrint', seq: 12,
                } });
              } else {
                pending.reject(Object.assign(new Error('late owner denial'), { code: 'UNAUTHORIZED' }));
              }
            });

            expect(browserClick).not.toHaveBeenCalled();
            expect(print).not.toHaveBeenCalled();
            expect(navigation).not.toHaveBeenCalled();
            if (invalidation !== 'unmount') {
              expect(screen.getByTestId('report-ready')).toBeVisible();
              expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
              expect(screen.queryByText(/late owner denial|已發起匯出|已發起列印/)).toBeNull();
            }
          });
        }
      }
    }
  }

  describe('same-page command recovery (P13b2b3b)', () => {
    type Outcome = { ok: boolean; receipt?: { commandId: string; kind: string; seq: number }; error?: { code: string; message: string } };
    const flush = () => act(async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); });
    const advancePrompt = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    const kinds = [
      { kind: 'export', trigger: '匯出稽核 CSV', receiptKind: 'RecordExport' },
      { kind: 'print', trigger: '記錄後列印目前完整明細', receiptKind: 'RecordPrint' },
    ] as const;

    afterEach(() => { vi.useRealTimers(); });

    async function startPending(kind: 'export' | 'print', identityKey: string, onNavigationStateChange?: () => void) {
      const original = deferred<Outcome>();
      const record = kind === 'export' ? mocks.recordExport : mocks.recordPrint;
      record.mockReturnValueOnce(original.promise);
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pending');
      const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey}
        onNavigationStateChange={onNavigationStateChange} />);
      await screen.findByTestId('report-ready');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fireEvent.click(screen.getByRole('button', {
        name: kind === 'export' ? '匯出稽核 CSV' : '記錄後列印目前完整明細',
      }));
      await flush();
      const input = record.mock.calls[0][0];
      return { original, record, download, print, input };
    }

    it('creates the action repository with the registered Lite recovery reader', async () => {
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:reader-option" />);
      await screen.findByTestId('report-ready');
      expect(mocks.repositoryOptions).toHaveBeenCalledWith(expect.objectContaining({
        recoveryReader: expect.objectContaining({ assertCurrent: expect.any(Function) }),
      }));
    });

    it('clears the screen and sends nothing when the authenticated uid is unavailable', async () => {
      currentAuth.uid = null;
      const navigation = vi.fn();
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:no-uid"
        onNavigationStateChange={navigation} />);
      await screen.findByTestId('report-ready');
      fireEvent.click(screen.getByRole('button', { name: '匯出稽核 CSV' }));
      await flush();
      expect(mocks.recordExport).not.toHaveBeenCalled();
      expect(navigation).toHaveBeenLastCalledWith('operator-a:4:no-uid', 'revoked');
      expect(screen.queryByTestId('report-ready')).toBeNull();
    });

    for (const { kind, trigger, receiptKind } of kinds) {
      it(`${kind}: shows the ten-second prompt with the original ID and lets a read-only query run while the original is in flight`, async () => {
        const { original, record, download, print, input } = await startPending(kind, `operator-a:4:${kind}-inflight-query`);
        expect(screen.queryByRole('button', { name: '查詢原命令結果' })).toBeNull();
        // Before ten seconds only the progress bar says "sending" (#585): no recovery region, no sending text.
        expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
        expect(screen.queryByText(/命令送出中/)).toBeNull();
        expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true');

        await advancePrompt();
        const region = screen.getByRole('region', { name: '輸出命令確認' });
        expect(region).toHaveTextContent('結果確認中，勿重新收款');
        expect(region).toHaveTextContent(input.commandId);

        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await flush();
        expect(mocks.confirmPendingIntent).toHaveBeenCalledTimes(1);
        expect(mocks.confirmPendingIntent).toHaveBeenCalledWith(
          expect.objectContaining({ commandId: input.commandId }), 'dataset-a', 'uid-a',
        );
        expect(screen.getByRole('region', { name: '輸出命令確認' })).toHaveTextContent('原命令仍在送出中');
        expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();
        expect(record).toHaveBeenCalledTimes(1);
        expect(download).not.toHaveBeenCalled();
        expect(print).not.toHaveBeenCalled();

        // The original, once it lands, still outputs exactly once; nothing was confirmed early by the query.
        await act(async () => { original.resolve({ ok: true, receipt: { commandId: input.commandId, kind: receiptKind, seq: 12 } }); });
        await flush();
        expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(1);
        void trigger;
      });

      it(`${kind}: a query-confirmed receipt cleans the journal once and outputs once; the late original never outputs again`, async () => {
        const navigation = vi.fn();
        const { original, record, download, print, input } = await startPending(kind, `operator-a:4:${kind}-query-first`, navigation);
        await advancePrompt();
        mocks.confirmPendingIntent.mockResolvedValueOnce({
          status: 'matched', receipt: { commandId: input.commandId, kind: receiptKind, seq: 12 },
        });
        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await flush();

        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledTimes(1);
        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledWith(
          expect.objectContaining({ commandId: input.commandId }), 'dataset-a', 'uid-a', expect.any(Function),
        );
        expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('status')).toHaveTextContent(kind === 'export' ? '已發起匯出' : '已發起列印');
        expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
        expect(navigation).toHaveBeenLastCalledWith(`operator-a:4:${kind}-query-first`, 'resolved');
  
        await act(async () => { original.resolve({ ok: true, receipt: { commandId: input.commandId, kind: receiptKind, seq: 12 } }); });
        await flush();
        expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1);
        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
      });

      it(`${kind}: a late failure of the original submission never overrides a query-confirmed receipt`, async () => {
        const { original, download, print, input } = await startPending(kind, `operator-a:4:${kind}-late-failure`);
        await advancePrompt();
        mocks.confirmPendingIntent.mockResolvedValueOnce({
          status: 'matched', receipt: { commandId: input.commandId, kind: receiptKind, seq: 12 },
        });
        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await flush();
        expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1);

        await act(async () => { original.resolve({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'late unknown' } }); });
        await flush();
        expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
        expect(screen.queryByText(/結果尚未確認|late unknown/)).toBeNull();
        expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1);
      });

      it(`${kind}: a not-found query on an already-failed original never resends by itself and unlocks one explicit same-ID retry`, async () => {
        const record = kind === 'export' ? mocks.recordExport : mocks.recordPrint;
        record
          .mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } })
          .mockImplementationOnce(async (input: { commandId: string }) => ({
            ok: true, receipt: { commandId: input.commandId, kind: receiptKind, seq: 12 },
          }));
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:explicit-retry');
        const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
        render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={`operator-a:4:${kind}-explicit-retry`} />);
        await screen.findByTestId('report-ready');
        fireEvent.click(screen.getByRole('button', { name: trigger }));
        await screen.findByRole('region', { name: '輸出命令確認' });
        const input = record.mock.calls[0][0];

        fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
        await screen.findByText(/伺服器目前尚未找到這筆命令/);
        expect(record).toHaveBeenCalledTimes(1);
        expect(kind === 'export' ? download : print).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: '以相同命令編號重試' }));
        await waitFor(() => expect(record).toHaveBeenCalledTimes(2));
        expect(record.mock.calls[1][0]).toEqual(input);
        await waitFor(() => expect(kind === 'export' ? download : print).toHaveBeenCalledTimes(1));
        expect(mocks.cleanupConfirmedIntent).toHaveBeenCalledTimes(1);
      });
    }

    it('does not authorize a retry when the original settled while the query was running', async () => {
      const { original, record, input } = await startPending('export', 'operator-a:4:settle-during-query');
      await advancePrompt();
      const query = deferred<{ status: 'not-found' }>();
      mocks.confirmPendingIntent.mockReturnValueOnce(query.promise);
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await flush();
      await act(async () => { original.resolve({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } }); });
      await flush();
      await act(async () => { query.resolve({ status: 'not-found' }); });
      await flush();
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();
      expect(screen.getByRole('region', { name: '輸出命令確認' })).toHaveTextContent('不能授權重試');
      expect(record).toHaveBeenCalledTimes(1);
      expect(input.commandId).toBeTruthy();

      // A fresh query that starts after the original settled may authorize it.
      mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'not-found' });
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await flush();
      expect(screen.getByRole('button', { name: '以相同命令編號重試' })).toBeEnabled();
    });

    it('never unlocks a retry after a different dataset, a failed read or maintenance', async () => {
      mocks.recordExport.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:no-unlock" />);
      await screen.findByTestId('report-ready');
      await clickAuditExport();
      await screen.findByRole('region', { name: '輸出命令確認' });

      mocks.confirmPendingIntent.mockResolvedValueOnce({ status: 'different-dataset' });
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await screen.findByText(/資料集已變更/);
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();

      mocks.confirmPendingIntent.mockRejectedValueOnce(Object.assign(new Error('maintenance'), { code: 'MAINTENANCE' }));
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await screen.findByText(/系統維護中/);
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();

      mocks.confirmPendingIntent.mockRejectedValueOnce(new Error('read failed'));
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await screen.findByText(/目前無法安全確認原命令/);
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).toBeNull();
      expect(mocks.recordExport).toHaveBeenCalledTimes(1);
    });

    it('still outputs once and reports the leftover when the local journal cleanup fails after a confirmed receipt', async () => {
      mocks.recordExport.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cleanup-failure');
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:cleanup-failure" />);
      await screen.findByTestId('report-ready');
      await clickAuditExport();
      await screen.findByRole('region', { name: '輸出命令確認' });
      const input = mocks.recordExport.mock.calls[0][0];
      mocks.confirmPendingIntent.mockResolvedValueOnce({
        status: 'matched', receipt: { commandId: input.commandId, kind: 'RecordExport', seq: 12 },
      });
      mocks.cleanupConfirmedIntent.mockRejectedValueOnce(new Error('journal busy'));
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await screen.findByText(/本機命令追蹤清理未完成/);
      expect(download).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('region', { name: '輸出命令確認' })).toBeNull();
    });
  });
});

describe('CloudReportPage: #587 P2 data updated elsewhere', () => {
  afterEach(() => vi.restoreAllMocks());

  const head = (seq: number) => ({ seq, lastCommandId: `cmd-${seq}`, datasetId: 'dataset-a', targets: {} });

  beforeEach(() => {
    vi.resetAllMocks();
    currentAuth.uid = 'uid-a';
    headMock.current = null;
    mocks.readSummary.mockResolvedValue({ leaseToday: '2026-10-19' });
    mocks.readReport.mockResolvedValue(report);
    mocks.readAuditRange.mockResolvedValue(audit);
    mocks.readAccessEvents.mockImplementation(async input => ({
      ...accessEvents, leaseEpoch: input.leaseEpoch, range: input.range,
    }));
    mocks.recordExport.mockImplementation(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 12, kind: 'RecordExport' } }));
    mocks.recordPrint.mockImplementation(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 12, kind: 'RecordPrint' } }));
    mocks.confirmPendingIntent.mockResolvedValue({ status: 'not-found' });
    mocks.cleanupConfirmedIntent.mockResolvedValue(true);
  });

  it('shows the notice when the data head is ahead of the report, and its button reads the same range again', async () => {
    headMock.current = head(12);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:notice" />);
    const notice = await screen.findByTestId('data-updated-notice');
    expect(notice).toHaveTextContent('其他裝置已更新資料。');
    expect(mocks.readReport).toHaveBeenCalledTimes(1);
    mocks.readReport.mockResolvedValue({ ...report, sourceSeq: 12 } as unknown as CloudLedgerReport);
    mocks.readAuditRange.mockResolvedValue({ ...audit, sourceSeq: 12 } as unknown as CloudAuditRangeSnapshot);
    mocks.readAccessEvents.mockImplementation(async input => ({
      ...accessEvents, sourceSeq: 12, leaseEpoch: input.leaseEpoch, range: input.range,
    }));
    fireEvent.click(within(notice).getByRole('button', { name: '重新載入' }));
    await waitFor(() => expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', '12'));
    expect(mocks.readReport).toHaveBeenCalledTimes(2);
    expect(mocks.readReport.mock.calls[1][0].range).toEqual(range);
    expect(screen.queryByTestId('data-updated-notice')).toBeNull();
  });

  for (const kind of ['export', 'print'] as const) {
    it(`does not take the page's own ${kind} receipt for another device, but still shows a later write of another device`, async () => {
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      vi.spyOn(window, 'print').mockImplementation(() => undefined);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue(`blob:own-${kind}`);
      headMock.current = head(11);
      const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={`operator-a:4:own-${kind}`} />);
      await screen.findByTestId('report-ready');
      if (kind === 'print') fireEvent.change(screen.getByLabelText('列印標示日期'), { target: { value: '2026-10-19' } });
      const record = kind === 'export' ? mocks.recordExport : mocks.recordPrint;
      fireEvent.click(screen.getByRole('button', { name: kind === 'export' ? '匯出稽核 CSV' : '記錄後列印目前完整明細' }));
      await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
      await screen.findByText(kind === 'export' ? /已發起匯出/ : /已發起列印/);

      // a print surface keeps the page locked until the browser reports afterprint
      if (kind === 'print') act(() => { window.dispatchEvent(new Event('afterprint')); });

      // the receipt of this very command (seq 12) moves the head, and the page does not read again after it
      headMock.current = head(12);
      view.rerender(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={`operator-a:4:own-${kind}`} />);
      expect(screen.queryByTestId('data-updated-notice')).toBeNull();

      // another device writing after it still shows the notice
      if (kind === 'print') act(() => { window.dispatchEvent(new Event('afterprint')); });
      headMock.current = head(13);
      view.rerender(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={`operator-a:4:own-${kind}`} />);
      expect(screen.getByTestId('data-updated-notice')).toBeInTheDocument();
    });
  }

  it('#596 still shows the notice when another device wrote before the page\'s own receipt', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:own-gap');
    mocks.recordExport.mockImplementation(async input => ({ ok: true, receipt: { commandId: input.commandId, seq: 13, kind: 'RecordExport' } }));
    headMock.current = head(11);
    const view = render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:own-gap" />);
    await screen.findByTestId('report-ready');
    fireEvent.click(screen.getByRole('button', { name: '匯出稽核 CSV' }));
    await waitFor(() => expect(mocks.recordExport).toHaveBeenCalledTimes(1));
    await screen.findByText(/已發起匯出/);
    // seq 12 was written by another device; the own receipt is seq 13, so the report never saw 12
    headMock.current = head(13);
    view.rerender(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:own-gap" />);
    expect(screen.getByTestId('data-updated-notice')).toBeInTheDocument();
  });

  it('shows nothing when the report is at the head, or there is no head', async () => {
    headMock.current = head(11);
    render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey="operator-a:4:at-head" />);
    await screen.findByTestId('report-ready');
    expect(screen.queryByTestId('data-updated-notice')).toBeNull();
  });
  describe('#648 P5 F2 report page uses the unified UI style', () => {
    async function renderReady(identityKey: string) {
      headMock.current = head(11);
      render(<CloudReportPage db={{} as never} leaseEpoch={4} identityKey={identityKey} />);
      await screen.findByTestId('report-ready');
      return screen.getByRole('region', { name: '雲端報表' });
    }

    it('shows no engineering terms in the visible page, keeping the data version in a machine-readable attribute', async () => {
      const page = await renderReady('operator-a:4:p5-terms');
      expect(page.textContent).not.toMatch(/H=|來源序號/);
      expect(page.textContent).not.toMatch(ENGINEERING_TERMS);
      expect(page).toHaveTextContent('報表與稽核資料須一致才可匯出');
      expect(Array.from(page.querySelectorAll('dt')).map(dt => dt.textContent)).not.toContain('dataset');
      expect(screen.getByTestId('report-ready')).toHaveAttribute('data-source-seq', '11');
    });

    it('moves usage explanations into HelpTip buttons and does not leave them as page text', async () => {
      const page = await renderReady('operator-a:4:p5-help');
      for (const name of ['報表說明', '區間日摘要說明', '交易明細說明', '輸出說明']) {
        expect(within(page).getByRole('button', { name })).toBeInTheDocument();
      }
      expect(page.textContent).not.toContain('日期範圍由伺服器台北日期');
      expect(page.textContent).not.toContain('日摘要與選定帳戶明細分開呈現');
      expect(page.textContent).not.toContain('輸出使用全部');
      expect(page.textContent).not.toContain('唯讀記錄：');
      fireEvent.click(within(page).getByRole('button', { name: '報表說明' }));
      expect(await screen.findByRole('tooltip')).toHaveTextContent('日期範圍由伺服器台北日期 2026-10-19');
      expect(screen.getByRole('tooltip').textContent).not.toMatch(/資料版本|資料序號/);
      fireEvent.click(within(page).getByRole('button', { name: '報表說明' }));
      fireEvent.click(within(page).getByRole('button', { name: '輸出說明' }));
      expect(await screen.findByRole('tooltip')).toHaveTextContent('輸出固定目前日期與帳戶範圍');
      expect(screen.getByRole('tooltip').textContent).not.toMatch(/資料版本|資料序號/);
    });

    it('keeps money, blocked-action and incomplete-data sentences visible (R7)', async () => {
      const page = await renderReady('operator-a:4:p5-callout');
      expect(page).toHaveTextContent('現金存量不會跨日加總，未提供訂餐欠款推估');
      expect(page).toHaveTextContent('日結與關帳後補記僅支援全部帳戶範圍');
      expect(page).toHaveTextContent('僅在報表與稽核資料一致時顯示');
      expect(page).toHaveTextContent('日摘要與日結數字維持全日口徑');
      fireEvent.change(within(page).getByLabelText('日期範圍'), { target: { value: 'custom' } });
      expect(page).toHaveTextContent('自訂最多 31 日，超出時不會截短');
    });

    it('wraps the tables in the shared wrapper and right-aligns amount and count cells with dt-num', async () => {
      const page = await renderReady('operator-a:4:p5-tables');
      const tables = Array.from(page.querySelectorAll('table.dt'));
      expect(tables).toHaveLength(2);
      for (const table of tables) expect(table.parentElement).toHaveClass('dt-wrap');

      const numericCols = (name: string, headers: string[]) => {
        const table = page.querySelector(`section[aria-labelledby="${name}"] table`) as HTMLTableElement;
        const heads = Array.from(table.querySelectorAll('thead th'));
        for (const header of headers) {
          const index = heads.findIndex(th => th.textContent === header);
          expect(index, header).toBeGreaterThanOrEqual(0);
          expect(heads[index], `th ${header}`).toHaveClass('dt-num');
          for (const row of Array.from(table.querySelectorAll('tbody tr'))) {
            expect(row.children[index], `td ${header}`).toHaveClass('dt-num');
          }
        }
      };
      numericCols('cloud-report-summary-heading', ['份數', '餐費', '收款留存', '櫃台收入／支出', '帳戶退款']);
      numericCols('cloud-report-detail-heading', ['金額／份數', '完整歷史餘額']);
    });
  });
});
