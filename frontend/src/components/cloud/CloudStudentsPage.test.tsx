// UI contract tests use a controlled repository mock. They do not claim Firestore or Rules proof.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Firestore } from 'firebase/firestore';
import type { CloudStudentList, CloudStudentRecord } from '../../firebase/cloudStudentRepository';
import type { CommandReceipt, CommandResult } from '../../domain/cloudCommands';
import { FaceBridgeRepositoryError } from '../../firebase/faceBridgeRepository';
import { CloudStudentsPage } from './CloudStudentsPage';

const repository = vi.hoisted(() => ({
  list: vi.fn(),
  createStudent: vi.fn(),
  changeStudentCode: vi.fn(),
  editStudent: vi.fn(),
  setStudentStatus: vi.fn(),
  readOpeningDay: vi.fn(),
  ensureOpeningDay: vi.fn(),
  correctOpening: vi.fn(),
  readCommand: vi.fn(),
  createRefund: vi.fn(),
  deleteStudent: vi.fn(),
  commitStudentCommand: vi.fn(),
  confirmPendingIntent: vi.fn(),
  cleanupConfirmedIntent: vi.fn(),
}));

const faceRepository = vi.hoisted(() => ({
  readStudentBindings: vi.fn(),
  removeBinding: vi.fn(),
}));

const currentAuth = vi.hoisted(() => ({ uid: 'uid-a' }));
const headMock = vi.hoisted(() => ({ current: null as { seq: number; lastCommandId: string; datasetId: string; targets: Record<string, unknown> } | null }));

vi.mock('../../providers/FirebaseProvider', () => ({ useDataHead: () => headMock.current }));

vi.mock('../../firebase/cloudStudentRepository', () => ({
  createCloudStudentRepository: () => repository,
}));

vi.mock('../../firebase/faceBridgeRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../../firebase/faceBridgeRepository')>();
  return { ...actual, createFaceBridgeRepository: () => faceRepository };
});

vi.mock('../../firebase/cloudRecoveryReader', () => ({
  getCloudRecoveryReader: () => ({ assertCurrent: vi.fn() }),
}));

vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: { uid: currentAuth.uid } }),
}));

function student(studentId: string, overrides: Partial<CloudStudentRecord> = {}): CloudStudentRecord {
  return {
    studentId,
    studentCode: overrides.studentCode ?? studentId,
    displayName: '測試學生',
    aliases: [],
    status: 'active',
    openingBalance: { amount: 0, asOfDate: '2026-01-01', note: '', createdAt: '2026-01-01T00:00:00.000Z' },
    currentBalance: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
    lastCommandId: 'prior-command',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function snapshot(students: CloudStudentRecord[] = []): CloudStudentList {
  return { students, seq: 0, datasetId: 'demo-dataset', goLiveDate: '2026-01-01' };
}

function receipt(commandId: string, kind: CommandReceipt['kind'], studentId: string): CommandReceipt {
  return {
    commandId,
    seq: 1,
    committedAt: '2026-01-02T00:00:00.000Z',
    kind,
    targets: { studentId },
    result: {},
  };
}

function successful(commandId: string, kind: CommandReceipt['kind'], studentId: string): CommandResult {
  return { ok: true, receipt: receipt(commandId, kind, studentId) };
}

function renderPage(
  props: Partial<{ leaseEpoch: number; identityKey: string }> = {},
  onNavigationStateChange?: (identityKey: string, state: 'recovering' | 'revoked' | 'resolved') => void,
) {
  return render(
    <CloudStudentsPage
      db={{} as Firestore}
      leaseEpoch={props.leaseEpoch ?? 4}
      identityKey={props.identityKey ?? 'uid-a:4'}
      onNavigationStateChange={onNavigationStateChange}
    />,
  );
}

function openCreateForm() {
  fireEvent.click(screen.getByRole('button', { name: '新增學生' }));
}

function fillCreateForm(input: { id?: string; name?: string; amount?: string; mode?: string }) {
  fireEvent.change(screen.getByLabelText('學員編號'), { target: { value: input.id ?? '001' } });
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: input.name ?? '新學生' } });
  if (input.amount !== undefined) {
    fireEvent.change(screen.getByLabelText(/期初結餘/), { target: { value: input.amount } });
  }
  if (input.mode) {
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(input.mode) }));
  }
}

function openRowMenu(row: HTMLElement) {
  const summary = row.querySelector('details.cloud-students__more > summary');
  if (!summary) throw new Error('row menu summary is missing');
  fireEvent.click(summary);
}

describe('CloudStudentsPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    currentAuth.uid = 'uid-a';
    headMock.current = null;
    vi.stubGlobal('crypto', { randomUUID: vi.fn().mockReturnValue('cmd-ui-001') });
    repository.list.mockResolvedValue(snapshot());
    repository.createStudent.mockResolvedValue(successful('cmd-ui-001', 'CreateStudent', '001'));
    repository.changeStudentCode.mockResolvedValue(successful('cmd-ui-001', 'ChangeStudentCode', '001'));
    repository.editStudent.mockResolvedValue(successful('cmd-ui-001', 'EditStudent', '001'));
    repository.setStudentStatus.mockResolvedValue(successful('cmd-ui-001', 'SetStudentStatus', '001'));
    repository.readCommand.mockResolvedValue(null);
    repository.confirmPendingIntent.mockResolvedValue({ status: 'not-found' });
    repository.readOpeningDay.mockResolvedValue({ dayId: '2026-01-01', revision: 3, status: 'open' });
    repository.ensureOpeningDay.mockResolvedValue({ ok: true, receipt: { ...receipt('cmd-ui-001', 'EnsureDay', '001'), targets: { dayId: '2026-01-01' } } });
    repository.correctOpening.mockResolvedValue(successful('cmd-ui-001', 'CorrectOpening', '001'));
    repository.commitStudentCommand.mockImplementation(intent => {
      if (intent.kind === 'create') return repository.createStudent(intent.input);
      if (intent.kind === 'edit') return repository.editStudent(intent.input);
      if (intent.kind === 'change-code') return repository.changeStudentCode(intent.input);
      if (intent.kind === 'status') return repository.setStudentStatus(intent.input);
      if (intent.kind === 'ensure-day') return repository.ensureOpeningDay(intent.input);
      if (intent.kind === 'refund') return repository.createRefund(intent.input);
      if (intent.kind === 'delete') return repository.deleteStudent(intent.input);
      return repository.correctOpening(intent.input);
    });
  });

  it('shows the exact student ID string, including leading zeroes, from the complete repository result', async () => {
    repository.list.mockResolvedValue(snapshot([student('001')]));
    renderPage();

    expect(await screen.findByTestId('cloud-student-row-001')).toBeInTheDocument();
    expect(screen.getByTestId('cloud-student-row-001')).toHaveTextContent('001');
    expect(repository.list).toHaveBeenCalledTimes(1);
  });

  it('renders the manual create form in a focus-managed modal and confirms dirty-draft dismissal', async () => {
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    const trigger = screen.getByRole('button', { name: '新增學生' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: '新增學生' });
    const form = within(dialog).getByRole('form', { name: '新增學生' });
    const studentCode = within(form).getByLabelText('學員編號');
    expect(dialog).toContainElement(form);
    expect(document.activeElement).toBe(studentCode);
    fireEvent.change(studentCode, { target: { value: '987' } });

    fireEvent.click(within(form).getByRole('button', { name: '取消' }));
    const confirmation = within(dialog).getByRole('group', { name: '新增學生草稿離開確認' });
    expect(confirmation).toHaveTextContent('尚未送出的草稿會被捨棄');
    fireEvent.click(within(confirmation).getByRole('button', { name: '取消離開' }));
    expect(within(dialog).getByLabelText('學員編號')).toHaveValue('987');

    fireEvent.keyDown(window, { key: 'Escape', cancelable: true });
    fireEvent.click(within(dialog).getByRole('button', { name: '捨棄草稿' }));
    expect(screen.queryByRole('dialog', { name: '新增學生' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('uses EmptyState for empty and unmatched student lists', async () => {
    renderPage();
    const emptyTitle = await screen.findByText('目前伺服器名單是空的，請手動新增學生。');
    expect(emptyTitle.closest('.empty-title')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('搜尋編號、姓名或別名'), { target: { value: '不存在' } });
    const noMatches = screen.getByText('找不到符合「不存在」的學生。');
    expect(noMatches.closest('.empty-title')).not.toBeNull();
  });

  it('marks negative account balances as debts but leaves positive and zero balances normal', async () => {
    repository.list.mockResolvedValue(snapshot([
      student('uuid-201', { studentCode: '201', currentBalance: -40, openingBalance: { amount: -20, asOfDate: '2026-01-01', note: '', createdAt: '2026-01-01T00:00:00.000Z' } }),
      student('uuid-202', { studentCode: '202', currentBalance: 15 }),
      student('uuid-203', { studentCode: '203', currentBalance: 0, status: 'inactive' }),
    ]));
    renderPage();

    const debtRow = await screen.findByTestId('cloud-student-row-201');
    expect(debtRow.querySelector('.cloud-students__balance')).toHaveTextContent('−$40 欠款');
    expect(debtRow.querySelector('.cloud-students__balance .cloud-account-balance__debt')).toHaveTextContent('欠款');
    expect(debtRow.querySelector('.cloud-students__balance .badge-ui')).toBeNull();
    expect(debtRow).not.toHaveTextContent('NT$');
    fireEvent.click(within(debtRow).getByText('查看期初資料'));
    expect(debtRow).toHaveTextContent('期初結餘−$20 欠款');
    expect(within(debtRow).getAllByText('欠款')).toHaveLength(2);

    const positiveRow = screen.getByTestId('cloud-student-row-202');
    expect(positiveRow).toHaveTextContent('$15');
    expect(positiveRow).not.toHaveTextContent('NT$');
    expect(within(positiveRow).queryByText('欠款')).toBeNull();
    expect(within(positiveRow).getByText('使用中')).toHaveClass('badge-ui', 'badge-ok');
    const zeroRow = screen.getByTestId('cloud-student-row-203');
    expect(zeroRow).toHaveTextContent('$0');
    expect(zeroRow).not.toHaveTextContent('NT$');
    expect(within(zeroRow).queryByText('欠款')).toBeNull();
    expect(within(zeroRow).getByText('已停用')).toHaveClass('badge-ui', 'badge-neutral');
  });

  it('requires an explicit opening amount and opening mode before creating', async () => {
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ amount: undefined });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('期初結餘必須明確輸入整數');
    expect(repository.createStudent).not.toHaveBeenCalled();
  });

  it('sends a negative opening balance with the explicitly selected new-student date and waits for a server list reload', async () => {
    repository.list
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot([student('001', {
        displayName: '新學生',
        openingBalance: { amount: -25, asOfDate: '2026-01-02', note: '', createdAt: '2026-01-02T00:00:00.000Z' },
        currentBalance: -25,
        lastCommandId: 'cmd-ui-001',
      })]));
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ amount: '-25', mode: '建立新學生' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

    await waitFor(() => expect(repository.createStudent).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      studentCode: '001',
      displayName: '新學生',
      openingBalance: expect.objectContaining({ amount: -25, note: '' }),
    })));
    expect(repository.createStudent.mock.calls[0][0].openingBalance.asOfDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(repository.list).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/已確認 新增 001 完成/)).toBeInTheDocument();
  });

  it('allows duplicate names and edits only name and aliases at the expected revision', async () => {
    repository.createStudent.mockResolvedValue(successful('cmd-ui-001', 'CreateStudent', '002'));
    repository.list
      .mockResolvedValueOnce(snapshot([student('001', { displayName: '相同姓名', revision: 3 })]))
      .mockResolvedValueOnce(snapshot([
        student('001', { displayName: '相同姓名', revision: 3 }),
        student('002', { displayName: '相同姓名', revision: 1, currentBalance: 0 }),
      ]))
      .mockResolvedValueOnce(snapshot([
        student('001', { displayName: '相同姓名', revision: 3 }),
        student('002', { displayName: '改過姓名', aliases: ['小乙'], revision: 2 }),
      ]));
    renderPage();
    await screen.findByTestId('cloud-student-row-001');
    openCreateForm();
    fillCreateForm({ id: '002', name: '相同姓名', amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByTestId('cloud-student-row-002');

    const row = screen.getByTestId('cloud-student-row-002');
    fireEvent.click(within(row).getByRole('button', { name: '編輯姓名與別名' }));
    const editForm = within(row).getByRole('form', { name: '編輯學生 002' });
    fireEvent.change(within(editForm).getByLabelText('姓名'), { target: { value: '改過姓名' } });
    fireEvent.change(within(editForm).getByLabelText('別名'), { target: { value: '小乙' } });
    fireEvent.click(within(editForm).getByRole('button', { name: '儲存姓名與別名' }));

    await waitFor(() => expect(repository.editStudent).toHaveBeenCalledWith({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      studentId: '002',
      expectedRevision: 1,
      displayName: '改過姓名',
      aliases: ['小乙'],
    }));
    expect(await screen.findByTestId('cloud-student-row-002')).toHaveTextContent('改過姓名');
  });

  it('requires a human status reason and sends it with the captured revision', async () => {
    repository.list
      .mockResolvedValueOnce(snapshot([student('001', { revision: 5 })]))
      .mockResolvedValueOnce(snapshot([student('001', { status: 'inactive', revision: 6 })]));
    renderPage();
    const row = await screen.findByTestId('cloud-student-row-001');
    openRowMenu(row);
    fireEvent.click(within(row).getByRole('button', { name: '停用' }));
    fireEvent.click(within(row).getByRole('button', { name: '確認停用' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('請輸入具體的停用或恢復原因');
    expect(repository.setStudentStatus).not.toHaveBeenCalled();

    fireEvent.change(within(row).getByLabelText('原因（必填）'), { target: { value: '操作員確認此帳戶重複，暫時停用' } });
    fireEvent.click(within(row).getByRole('button', { name: '確認停用' }));
    await waitFor(() => expect(repository.setStudentStatus).toHaveBeenCalledWith({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      studentId: '001',
      expectedRevision: 5,
      status: 'inactive',
      reason: '操作員確認此帳戶重複，暫時停用',
    }));
    expect(await screen.findByText('已停用')).toBeInTheDocument();
  });

  it('keeps an unknown command ID and frozen payload for receipt lookup and same-ID retry', async () => {
    const reportNavigationState = vi.fn();
    repository.createStudent
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } })
      .mockResolvedValueOnce(successful('cmd-ui-001', 'CreateStudent', '001'));
    repository.list
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot([student('001', { displayName: '新學生' })]));
    renderPage({}, reportNavigationState);
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    expect(await screen.findByText('結果確認中，請勿重複建立／修改。')).toBeInTheDocument();
    expect(repository.createStudent).toHaveBeenCalledTimes(1);
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'recovering');

    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    expect(await screen.findByText(/伺服器目前尚未找到這筆命令/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '以相同命令編號重試' }));
    await waitFor(() => expect(repository.createStudent).toHaveBeenCalledTimes(2));
    expect(repository.createStudent.mock.calls[0][0]).toEqual(repository.createStudent.mock.calls[1][0]);
    expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/已確認 新增 001 完成/)).toBeInTheDocument();
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'resolved');
  });

  it('drops every sensitive field on lease loss while retaining only the command ID', async () => {
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.confirmPendingIntent.mockRejectedValueOnce({ code: 'LEASE_LOST', message: 'lease changed' });
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    const form = within(screen.getByRole('form', { name: '新增學生' }));
    fireEvent.change(form.getByLabelText('學員編號'), { target: { value: '077' } });
    fireEvent.change(form.getByRole('textbox', { name: /^姓名$/ }), { target: { value: '敏感姓名' } });
    fireEvent.change(form.getByRole('textbox', { name: /別名（逗號、頓號/ }), { target: { value: '敏感別名' } });
    fireEvent.change(form.getByLabelText(/期初結餘/), { target: { value: '-7' } });
    fireEvent.click(form.getByRole('radio', { name: /沿用既有核對結餘/ }));
    fireEvent.change(form.getByLabelText('期初備註（選填，最多 500 字）'), { target: { value: '敏感備註' } });
    fireEvent.click(form.getByRole('button', { name: '建立學生' }));
    await screen.findByText('結果確認中，請勿重複建立／修改。');

    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    expect(await screen.findByText('其他人已登入或登入已失效；操作內容已清除。')).toBeInTheDocument();
    expect(screen.getByText(/命令編號 cmd-ui-001/)).toBeInTheDocument();
    expect(screen.queryByText('查詢原命令結果')).not.toBeInTheDocument();
    const pageText = screen.getByRole('main', { name: '雲端學生名單' }).textContent ?? '';
    for (const sensitiveValue of ['077', '敏感姓名', '敏感別名', '敏感備註']) {
      expect(pageText).not.toContain(sensitiveValue);
    }
  });

  it('keeps a confirmed receipt when list reload fails and retries only the server list', async () => {
    const reportNavigationState = vi.fn();
    repository.list
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce({ code: 'OFFLINE', message: 'offline' })
      .mockResolvedValueOnce(snapshot([student('001', { displayName: '新學生' })]));
    renderPage({}, reportNavigationState);
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

    expect(await screen.findByText('已找到伺服器回執，名單尚待再次讀取。')).toBeInTheDocument();
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'recovering');
    expect(screen.getByText(/命令編號 cmd-ui-001/)).toBeInTheDocument();
    expect(screen.queryByText(/伺服器命令序號/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查詢原命令結果' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新讀取伺服器名單' }));

    expect(await screen.findByText(/已確認 新增 001 完成/)).toBeInTheDocument();
    expect(repository.list).toHaveBeenCalledTimes(3);
    expect(repository.confirmPendingIntent).not.toHaveBeenCalled();
    await waitFor(() => expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'resolved'));
  });

  it('keeps receipt recovery locked when the completed list belongs to a different dataset', async () => {
    const reportNavigationState = vi.fn();
    let resolveReplacementList!: (value: CloudStudentList) => void;
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.confirmPendingIntent.mockResolvedValueOnce({
      status: 'matched', receipt: receipt('cmd-ui-001', 'CreateStudent', '001'),
    });
    repository.cleanupConfirmedIntent.mockResolvedValueOnce(true);
    repository.list
      .mockResolvedValueOnce({ ...snapshot(), datasetId: 'dataset-A' })
      .mockReturnValueOnce(new Promise(resolve => { resolveReplacementList = resolve; }))
      .mockResolvedValueOnce({
        ...snapshot([student('replacement-student', { studentCode: '999', displayName: 'B 資料集學生' })]),
        datasetId: 'dataset-B',
      });
    renderPage({}, reportNavigationState);
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ id: '001', name: 'A 資料集學生', amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByText('結果確認中，請勿重複建立／修改。');

    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await waitFor(() => expect(repository.list).toHaveBeenCalledTimes(2));
    await act(async () => resolveReplacementList({
      ...snapshot([student('replacement-student', { studentCode: '999', displayName: 'B 資料集學生' })]),
      datasetId: 'dataset-B',
    }));

    expect(screen.queryByTestId('cloud-student-row-999')).not.toBeInTheDocument();
    const recoveryHeading = screen.getByText('已找到伺服器回執，名單尚待再次讀取。');
    const recovery = recoveryHeading.closest('section');
    if (!recovery) throw new Error('Receipt confirmation panel was not rendered');
    expect(recovery).toHaveTextContent('命令編號 cmd-ui-001');
    expect(recovery).not.toHaveTextContent(/伺服器命令序號/);
    expect(screen.getByText(/資料集已變更/)).toBeInTheDocument();
    expect(screen.queryByText('B 資料集學生')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '新增學生' })).not.toBeInTheDocument();
    expect(screen.queryByText(/已確認 新增 001 完成/)).not.toBeInTheDocument();
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'recovering');

    fireEvent.click(screen.getByRole('button', { name: '重新讀取伺服器名單' }));
    await waitFor(() => expect(repository.list).toHaveBeenCalledTimes(3));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const repeatedRecovery = screen.getByText('已找到伺服器回執，名單尚待再次讀取。').closest('section');
    if (!repeatedRecovery) throw new Error('Receipt confirmation panel was not retained after reload');
    expect(repeatedRecovery).toHaveTextContent('命令編號 cmd-ui-001');
    expect(screen.getByText(/資料集已變更/)).toBeInTheDocument();
    expect(screen.queryByTestId('cloud-student-row-999')).not.toBeInTheDocument();
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'recovering');
  });

  it('checks a same-ID receipt with a read-only semantic query and never replays the commit', async () => {
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.confirmPendingIntent.mockRejectedValueOnce({ code: 'INVALID_INPUT', message: 'commandId 已用於不同的命令內容' });
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ id: '001', name: '原學生', amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByText('結果確認中，請勿重複建立／修改。');

    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));

    expect(await screen.findByText(/命令編號已存在，但伺服器內容與原操作不符/)).toBeInTheDocument();
    expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(1);
    expect(repository.createStudent).toHaveBeenCalledTimes(1);
    expect(repository.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/已確認 新增/)).not.toBeInTheDocument();
  });

  it('allows a read-only query at ten seconds but requires a fresh absence after the original settles before retry', async () => {
    vi.useFakeTimers();
    try {
      let settleOriginal!: (result: CommandResult) => void;
      repository.createStudent.mockReturnValueOnce(new Promise<CommandResult>(resolve => { settleOriginal = resolve; }));
      renderPage();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

      expect(screen.queryByRole('button', { name: '查詢原命令結果' })).not.toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(9_999); });
      expect(screen.queryByRole('button', { name: '查詢原命令結果' })).not.toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(screen.getByText(/結果確認中，勿重新收款/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(1);
      expect(repository.createStudent).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).not.toBeInTheDocument();

      await act(async () => { settleOriginal({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } }); });
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: '以相同命令編號重試' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(repository.createStudent).toHaveBeenCalledTimes(2);
      expect(repository.createStudent.mock.calls[0][0]).toEqual(repository.createStudent.mock.calls[1][0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a late null query authorize retry when it started before the original settled', async () => {
    vi.useFakeTimers();
    try {
      let settleOriginal!: (result: CommandResult) => void;
      let resolveEarlyQuery!: (result: { status: 'not-found' }) => void;
      repository.createStudent.mockReturnValueOnce(new Promise<CommandResult>(resolve => { settleOriginal = resolve; }));
      repository.confirmPendingIntent.mockReturnValueOnce(new Promise<{ status: 'not-found' }>(resolve => { resolveEarlyQuery = resolve; }));
      renderPage();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      await act(async () => { vi.advanceTimersByTime(10_000); });
      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      expect(repository.confirmPendingIntent).toHaveBeenCalledOnce();

      await act(async () => settleOriginal({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } }));
      await act(async () => resolveEarlyQuery({ status: 'not-found' }));

      expect(repository.createStudent).toHaveBeenCalledOnce();
      expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).not.toBeInTheDocument();
      expect(screen.getByText(/這次查詢開始時原命令仍在送出中；未找到結果不能授權重試/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: '以相同命令編號重試' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '以相同命令編號重試' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(repository.createStudent).toHaveBeenCalledTimes(2);
      expect(repository.createStudent.mock.calls[0][0]).toEqual(repository.createStudent.mock.calls[1][0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not authorize a retry when the fenced receipt service read fails', async () => {
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.confirmPendingIntent.mockRejectedValueOnce({ code: 'UNKNOWN_RESULT', message: 'reader unavailable' });
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByText('結果確認中，請勿重複建立／修改。');

    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    expect(await screen.findByText(/查詢錯誤不代表命令不存在/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '以相同命令編號重試' })).not.toBeInTheDocument();
    expect(repository.createStudent).toHaveBeenCalledTimes(1);
  });

  it('offers no list reload control while the frozen command is unresolved (#710 P2)', async () => {
    let resolveCommand!: (result: CommandResult) => void;
    repository.createStudent.mockReturnValueOnce(new Promise<CommandResult>(resolve => {
      resolveCommand = resolve;
    }));
    repository.list.mockResolvedValueOnce(snapshot());
    // Head ahead of the list (seq 0): the notice would show if `hidden={progressActive || busy}` were broken (#728).
    headMock.current = { seq: 5, lastCommandId: 'cmd-5', datasetId: 'demo-dataset', targets: {} };
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    // Idle: the setup really renders the notice.
    expect(await screen.findByTestId('data-updated-notice')).toBeInTheDocument();
    openCreateForm();
    fireEvent.change(screen.getByLabelText('學員編號'), { target: { value: '077' } });
    fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '敏感姓名' } });
    fireEvent.change(screen.getByLabelText(/別名（逗號、頓號/), { target: { value: '敏感別名' } });
    fireEvent.change(screen.getByLabelText(/期初結餘/), { target: { value: '-7' } });
    fireEvent.click(screen.getByRole('radio', { name: /沿用既有核對結餘/ }));
    fireEvent.change(screen.getByLabelText('期初備註（選填，最多 500 字）'), { target: { value: '敏感備註' } });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

    // Before ten seconds only the progress bar says "sending" (#585): no recovery panel.
    await waitFor(() => expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true'));
    // The standing header button is gone; the notice is hidden while a command is in flight, so no reload control is reachable.
    expect(screen.queryByTestId('data-updated-notice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重新載入|重新讀取/ })).not.toBeInTheDocument();
    await act(async () => resolveCommand({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } }));
    expect(screen.getByText(/命令編號 cmd-ui-001/)).toBeInTheDocument();
    // Unknown result: only the read-only receipt query is offered, never a list reload.
    expect(screen.getByRole('button', { name: '查詢原命令結果' })).toBeInTheDocument();
    expect(screen.queryByTestId('data-updated-notice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重新載入|重新讀取/ })).not.toBeInTheDocument();
    expect(repository.list).toHaveBeenCalledTimes(1);
  });

  it('blocks same-identity retries after an initial list authorization denial', async () => {
    const reportNavigationState = vi.fn();
    const db = {} as Firestore;
    repository.list.mockRejectedValueOnce({ code: 'LEASE_LOST', message: 'lease changed' });
    const view = render(
      <CloudStudentsPage db={db} leaseEpoch={4} identityKey="uid-a:4" onNavigationStateChange={reportNavigationState} />,
    );

    expect(await screen.findByText(/登入狀態已失效/)).toBeInTheDocument();
    expect(reportNavigationState).toHaveBeenLastCalledWith('uid-a:4', 'revoked');
    view.rerender(
      <CloudStudentsPage
        db={db}
        leaseEpoch={4}
        identityKey="uid-a:4"
        onNavigationStateChange={reportNavigationState}
      />,
    );
    // The kept unavailable-section button is not disabled by the revoke state; the same-identity latch inside the loader blocks it.
    const reload = within(screen.getByRole('region', { name: '學生名單未載入' })).getByRole('button', { name: '重新載入伺服器名單' });
    fireEvent.click(reload);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(repository.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/重新載入整頁會再次向伺服器驗證/)).toBeInTheDocument();
  });

  it('clears the frozen command after a read-only receipt query loses authorization and offers no list reload', async () => {
    let rejectReceiptRead!: (error: unknown) => void;
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.list.mockResolvedValueOnce(snapshot());
    repository.confirmPendingIntent.mockReturnValueOnce(new Promise((_, reject) => {
      rejectReceiptRead = reject;
    }));
    // Head ahead of the list (seq 0): the notice shows when idle. While the receipt is queried the page holds no list (pageSeq null), so this
    // case does not exercise `hidden`; the in-flight case above does (#728).
    headMock.current = { seq: 5, lastCommandId: 'cmd-5', datasetId: 'demo-dataset', targets: {} };
    renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    // Idle: the setup really renders the notice.
    expect(await screen.findByTestId('data-updated-notice')).toBeInTheDocument();
    openCreateForm();
    fillCreateForm({ id: '088', name: '另一敏感姓名', amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByText('結果確認中，請勿重複建立／修改。');
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await waitFor(() => expect(repository.confirmPendingIntent).toHaveBeenCalledTimes(1));
    // While the receipt query runs no list reload control is reachable (header button removed, notice hidden, panel has none).
    expect(screen.queryByTestId('data-updated-notice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重新載入|重新讀取/ })).not.toBeInTheDocument();

    await act(async () => rejectReceiptRead({ code: 'UNAUTHORIZED', message: 'token revoked' }));
    expect(await screen.findByText('其他人已登入或登入已失效；操作內容已清除。')).toBeInTheDocument();

    expect(screen.getByText('命令編號 cmd-ui-001')).toBeInTheDocument();
    const pageText = screen.getByRole('main', { name: '雲端學生名單' }).textContent ?? '';
    for (const sensitiveValue of ['088', '另一敏感姓名']) {
      expect(pageText).not.toContain(sensitiveValue);
    }
    expect(repository.list).toHaveBeenCalledTimes(1);
  });

  it('clears old identity data immediately and ignores an old list promise after identity changes', async () => {
    let resolveOld!: (value: CloudStudentList) => void;
    repository.list
      .mockResolvedValueOnce({ ...snapshot([student('OLD-PII', { displayName: '前一位操作員資料' })]), seq: 4 })
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(snapshot([student('NEW-PII', { displayName: '目前操作員資料' })]));
    headMock.current = { seq: 5, lastCommandId: 'cmd-5', datasetId: 'demo-dataset', targets: {} };
    const view = renderPage({ identityKey: 'uid-a:4' });
    expect(await screen.findByText('前一位操作員資料')).toBeInTheDocument();
    // The second (still pending) list is started from the remaining entry: the data-updated notice.
    fireEvent.click(within(await screen.findByTestId('data-updated-notice')).getByRole('button', { name: '重新載入' }));
    await waitFor(() => expect(repository.list).toHaveBeenCalledTimes(2));

    view.rerender(<CloudStudentsPage db={{} as Firestore} leaseEpoch={5} identityKey="uid-b:5" />);
    expect(screen.queryByText('前一位操作員資料')).not.toBeInTheDocument();
    expect(await screen.findByText('目前操作員資料')).toBeInTheDocument();

    await act(async () => resolveOld(snapshot([student('OLD-PII', { displayName: '前一位操作員資料' })])));
    expect(screen.queryByText('前一位操作員資料')).not.toBeInTheDocument();
    expect(screen.getByText('目前操作員資料')).toBeInTheDocument();
  });

  it.each([
    ['Auth UID', (db: Firestore) => {
      currentAuth.uid = 'uid-b';
      return { db, leaseEpoch: 4, identityKey: 'uid-a:4' };
    }],
    ['lease epoch', (db: Firestore) => ({ db, leaseEpoch: 5, identityKey: 'uid-a:4' })],
    ['Firestore instance', () => ({ db: {} as Firestore, leaseEpoch: 4, identityKey: 'uid-a:4' })],
  ])('invalidates a pending command immediately when the %s scope changes', async (_label, nextScope) => {
    let resolveCommand!: (result: CommandResult) => void;
    repository.commitStudentCommand.mockReturnValueOnce(new Promise(resolve => { resolveCommand = resolve; }));
    const db = {} as Firestore;
    const view = render(
      <CloudStudentsPage db={db} leaseEpoch={4} identityKey="uid-a:4" />,
    );
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ id: '097', name: '待清除敏感姓名', amount: '8', mode: '建立新學生' });
    fireEvent.change(screen.getByLabelText(/別名（逗號、頓號/), { target: { value: '待清除敏感別名' } });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    // Before ten seconds only the progress bar says "sending" (#585): no recovery panel.
    await waitFor(() => expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true'));

    view.rerender(<CloudStudentsPage {...nextScope(db)} />);

    const main = screen.getByRole('main', { name: '雲端學生名單' });
    expect(main.textContent).not.toContain('待清除敏感姓名');
    expect(main.textContent).not.toContain('待清除敏感別名');
    expect(main.textContent).not.toContain('097');
    expect(screen.queryByText(/命令編號 cmd-ui-001/)).not.toBeInTheDocument();

    await act(async () => resolveCommand({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'late response' } }));
    expect(screen.queryByText(/命令編號 cmd-ui-001/)).not.toBeInTheDocument();
    expect(screen.getByRole('main', { name: '雲端學生名單' }).textContent).not.toContain('待清除敏感姓名');
    expect(repository.confirmPendingIntent).not.toHaveBeenCalled();
  });

  it('does not confirm, clean the journal, or reload after a pending receipt read settles after unmount', async () => {
    let resolveReceipt!: (result: { status: 'matched'; receipt: CommandReceipt }) => void;
    repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
    repository.confirmPendingIntent.mockReturnValueOnce(new Promise(resolve => { resolveReceipt = resolve; }));
    const view = renderPage();
    await screen.findByText(/目前伺服器名單是空的/);
    openCreateForm();
    fillCreateForm({ id: '096', name: '卸載後不得回填', amount: '0', mode: '沿用既有核對結餘' });
    fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
    await screen.findByText(/命令編號 cmd-ui-001/);
    fireEvent.click(screen.getByRole('button', { name: '查詢原命令結果' }));
    await waitFor(() => expect(repository.confirmPendingIntent).toHaveBeenCalledOnce());

    view.unmount();

    await act(async () => resolveReceipt({
      status: 'matched', receipt: receipt('cmd-ui-001', 'CreateStudent', '096'),
    }));
    expect(repository.cleanupConfirmedIntent).not.toHaveBeenCalled();
    expect(repository.list).toHaveBeenCalledTimes(1);
  });

  it('sorts students numerically by studentCode', async () => {
    repository.list.mockResolvedValue(snapshot([
      student('uuid-100', { studentCode: '100', displayName: '學生一百' }),
      student('uuid-002', { studentCode: '002', displayName: '學生二號' }),
      student('uuid-010', { studentCode: '010', displayName: '學生十號' }),
    ]));
    renderPage();

    await screen.findByTestId('cloud-student-row-002');
    const rows = screen.getAllByTestId(/^cloud-student-row-/);
    expect(rows[0]).toHaveTextContent('002');
    expect(rows[1]).toHaveTextContent('010');
    expect(rows[2]).toHaveTextContent('100');
  });

  it('renders gap rows for missing student codes and prefills code on click', async () => {
    repository.list.mockResolvedValue(snapshot([
      student('uuid-002', { studentCode: '002', displayName: '學生二號' }),
      student('uuid-005', { studentCode: '005', displayName: '學生五號' }),
    ]));
    renderPage();

    await screen.findByTestId('cloud-student-row-002');
    // 001 is missing (single gap)
    expect(screen.getByTestId('cloud-student-gap-001')).toHaveTextContent('001 尚無人使用');
    // 003..004 are missing (consecutive gap)
    expect(screen.getByTestId('cloud-student-gap-003')).toHaveTextContent('003–004 尚無人使用（2 個號碼）');

    // Click gap row 003–004 to prefill 003 into create form
    fireEvent.click(screen.getByTestId('cloud-student-gap-003'));
    const form = screen.getByRole('form', { name: '新增學生' });
    expect(within(form).getByLabelText('學員編號')).toHaveValue('003');
  });

  it('hides gap rows when searching', async () => {
    repository.list.mockResolvedValue(snapshot([
      student('uuid-002', { studentCode: '002', displayName: '學生二號' }),
      student('uuid-005', { studentCode: '005', displayName: '學生五號' }),
    ]));
    renderPage();

    await screen.findByTestId('cloud-student-row-002');
    expect(screen.getByTestId('cloud-student-gap-001')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('搜尋編號、姓名或別名'), { target: { value: '二號' } });
    expect(screen.queryByTestId('cloud-student-gap-001')).not.toBeInTheDocument();
    expect(screen.getByTestId('cloud-student-row-002')).toBeInTheDocument();
    expect(screen.queryByTestId('cloud-student-row-005')).not.toBeInTheDocument();
  });

  it('supports changing student code with ChangeStudentCode command and reason', async () => {
    repository.list
      .mockResolvedValueOnce(snapshot([
        student('uuid-002', { studentCode: '002', displayName: '王小明', revision: 2 }),
      ]))
      .mockResolvedValueOnce(snapshot([
        student('uuid-002', { studentCode: '015', displayName: '王小明', revision: 3 }),
      ]));
    renderPage();

    await screen.findByTestId('cloud-student-row-002');
    const row = screen.getByTestId('cloud-student-row-002');
    openRowMenu(row);
    fireEvent.click(within(row).getByRole('button', { name: '改編號' }));

    const codeForm = within(row).getByRole('form', { name: '改編號 002' });
    fireEvent.change(within(codeForm).getByLabelText('新編號'), { target: { value: '015' } });
    fireEvent.change(within(codeForm).getByLabelText('改號原因（必填）'), { target: { value: '調班改號' } });
    fireEvent.click(within(codeForm).getByRole('button', { name: '確認改號' }));

    await waitFor(() => expect(repository.changeStudentCode).toHaveBeenCalledWith({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      studentId: 'uuid-002',
      expectedRevision: 2,
      studentCode: '015',
      reason: '調班改號',
    }));
  });

  it('corrects an opening amount and note with a reason, both revisions, and a balance preview', async () => {
    const original = student('uuid-001', {
      studentCode: '001',
      revision: 4,
      currentBalance: 250,
      openingBalance: { amount: 100, asOfDate: '2026-01-01', note: '舊帳', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    repository.list
      .mockResolvedValueOnce(snapshot([original]))
      .mockResolvedValueOnce(snapshot([{ ...original, revision: 5, currentBalance: 230, openingBalance: { ...original.openingBalance, amount: 80, note: '核對後' } }]));
    renderPage();
    const row = await screen.findByTestId('cloud-student-row-001');
    openRowMenu(row);
    fireEvent.click(within(row).getByRole('button', { name: '更正期初' }));
    const form = await within(row).findByRole('form', { name: '更正期初 001' });
    expect(repository.readOpeningDay).toHaveBeenCalledWith('2026-01-01');
    expect(within(form).getByText(/期初日 2026-01-01 不變/)).toBeInTheDocument();
    expect(within(form).getByLabelText(/期初結餘/)).toHaveValue('100');

    fireEvent.click(within(form).getByRole('button', { name: '確認更正期初' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('期初金額與備註都沒有變更');

    fireEvent.change(within(form).getByLabelText(/期初結餘/), { target: { value: '80' } });
    fireEvent.change(within(form).getByLabelText(/期初備註/), { target: { value: '核對後' } });
    const preview = within(form).getByLabelText('期初更正預覽');
    expect(preview).toHaveTextContent(/期初\s*\$100 → \$80/);
    expect(preview).toHaveTextContent(/目前結餘\s*\$250 → \$230/);
    expect(preview).not.toHaveTextContent('NT$');
    fireEvent.click(within(form).getByRole('button', { name: '確認更正期初' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('請輸入具體的期初更正原因');
    expect(repository.correctOpening).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText('更正原因（必填）'), { target: { value: '對帳發現少記 20 元' } });
    fireEvent.click(within(form).getByRole('button', { name: '確認更正期初' }));
    await waitFor(() => expect(repository.correctOpening).toHaveBeenCalledWith({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      studentId: 'uuid-001',
      dayId: '2026-01-01',
      expectedStudentRevision: 4,
      expectedDayRevision: 3,
      amount: 80,
      note: '核對後',
      reason: '對帳發現少記 20 元',
    }));
    expect(await screen.findByText(/已確認 更正 001 期初為/)).toBeInTheDocument();
  });

  it('creates the missing opening day first and never sends a correction against a closed day', async () => {
    repository.list.mockResolvedValue(snapshot([student('uuid-001', { studentCode: '001' })]));
    repository.readOpeningDay.mockResolvedValueOnce(null);
    renderPage();
    let row = await screen.findByTestId('cloud-student-row-001');
    openRowMenu(row);
    fireEvent.click(within(row).getByRole('button', { name: '更正期初' }));
    fireEvent.click(await within(row).findByRole('button', { name: '先建立營業日 2026-01-01' }));
    await waitFor(() => expect(repository.ensureOpeningDay).toHaveBeenCalledWith({
      commandId: 'cmd-ui-001',
      leaseEpoch: 4,
      dayId: '2026-01-01',
    }));
    expect(await screen.findByText(/請再按該學生的「更正期初」繼續/)).toBeInTheDocument();
    expect(repository.correctOpening).not.toHaveBeenCalled();

    repository.readOpeningDay.mockResolvedValueOnce({ dayId: '2026-01-01', revision: 7, status: 'closed' });
    row = await screen.findByTestId('cloud-student-row-001');
    openRowMenu(row);
    fireEvent.click(within(row).getByRole('button', { name: '更正期初' }));
    expect(await within(row).findByText(/已關帳。請先到「日結」頁填寫原因重開該日/)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '確認更正期初' })).not.toBeInTheDocument();
    expect(repository.correctOpening).not.toHaveBeenCalled();
  });

  // #585 P2: a command is answered quietly: no text panel while sending, the page keeps its content while it re-reads after the
  // receipt, and the success sentence is a short toast (no sequence number).
  describe('#585 quiet command feedback', () => {
    const existing = () => student('002', { displayName: '既有學生' });
    const toastText = () => screen.getByTestId('toast').querySelector('.toast__text')?.textContent ?? null;

    it('shows no text panel while a command is being sent: only the progress bar, over the locked page', async () => {
      let resolveCreate!: (result: CommandResult) => void;
      repository.createStudent.mockReturnValueOnce(new Promise<CommandResult>(resolve => { resolveCreate = resolve; }));
      repository.list
        .mockResolvedValueOnce(snapshot([existing()]))
        .mockResolvedValueOnce(snapshot([existing(), student('001', { displayName: '新學生' })]));
      renderPage();
      await screen.findByText('既有學生');
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      await waitFor(() => expect(repository.createStudent).toHaveBeenCalledTimes(1));

      expect(screen.queryByRole('alert', { name: '命令結果確認' })).not.toBeInTheDocument();
      expect(screen.queryByText(/結果確認中/)).not.toBeInTheDocument();
      expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true');
      expect(screen.getByText('既有學生')).toBeInTheDocument();
      expect(screen.getByTestId('cloud-students-content')).toHaveAttribute('inert');

      await act(async () => resolveCreate(successful('cmd-ui-001', 'CreateStudent', '001')));
      await waitFor(() => expect(toastText()).toBe('已確認 新增 001 完成'));
      expect(screen.getByTestId('cloud-students-content')).not.toHaveAttribute('inert');
    });

    it('keeps the previous list in place, locked, while it re-reads after the receipt', async () => {
      let finishRead!: () => void;
      repository.list
        .mockResolvedValueOnce(snapshot([existing()]))
        .mockImplementationOnce(() => new Promise(resolve => {
          finishRead = () => resolve(snapshot([existing(), student('001', { displayName: '新學生' })]));
        }));
      renderPage();
      await screen.findByText('既有學生');
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      await waitFor(() => expect(repository.list).toHaveBeenCalledTimes(2));

      expect(screen.queryByText('正在從伺服器載入完整學生名單…')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert', { name: '命令結果確認' })).not.toBeInTheDocument();
      expect(screen.getByText('既有學生')).toBeInTheDocument();
      expect(screen.getByTestId('cloud-students-content')).toHaveAttribute('inert');
      expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
      expect(screen.getByTestId('command-progress')).toHaveAttribute('data-active', 'true');

      await act(async () => finishRead());
      await waitFor(() => expect(toastText()).toBe('已確認 新增 001 完成'));
      expect(screen.getByText('新學生')).toBeInTheDocument();
      expect(screen.getByTestId('cloud-students-content')).not.toHaveAttribute('inert');
      expect(screen.queryByText(/命令序號|名單已重新載入/)).not.toBeInTheDocument();
    });

    it('does not keep the previous list when the lease is lost during the re-read (fail closed)', async () => {
      let failRead!: () => void;
      repository.list
        .mockResolvedValueOnce(snapshot([existing()]))
        .mockImplementationOnce(() => new Promise((_, reject) => {
          failRead = () => reject({ code: 'LEASE_LOST', message: 'lease changed' });
        }));
      renderPage();
      await screen.findByText('既有學生');
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      await waitFor(() => expect(repository.list).toHaveBeenCalledTimes(2));
      expect(screen.getByText('既有學生')).toBeInTheDocument();

      await act(async () => failRead());
      expect(await screen.findByText(/登入狀態已失效/)).toBeInTheDocument();
      expect(screen.queryByText('既有學生')).not.toBeInTheDocument();
      expect(screen.queryByTestId('cloud-students-content')).not.toBeInTheDocument();
    });

    it('brings the recovery panel back when the re-read after a quick receipt fails', async () => {
      repository.list
        .mockResolvedValueOnce(snapshot([existing()]))
        .mockRejectedValueOnce({ code: 'OFFLINE', message: 'offline' });
      renderPage();
      await screen.findByText('既有學生');
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

      expect(await screen.findByText('已找到伺服器回執，名單尚待再次讀取。')).toBeInTheDocument();
      expect(screen.queryByTestId('cloud-students-content')).not.toBeInTheDocument();
    });
  });

  describe('#587 P2 data updated elsewhere', () => {
    const head = (seq: number) => ({ seq, lastCommandId: `cmd-${seq}`, datasetId: 'demo-dataset', targets: {} });

    it('shows the notice when the data head is ahead of the list, and its button reloads the list', async () => {
      repository.list
        .mockResolvedValueOnce({ ...snapshot([student('001')]), seq: 4 })
        .mockResolvedValueOnce({ ...snapshot([student('001'), student('002')]), seq: 5 });
      headMock.current = head(5);
      renderPage();
      await screen.findByTestId('cloud-student-row-001');
      const notice = await screen.findByTestId('data-updated-notice');
      expect(notice).toHaveTextContent('其他裝置已更新資料。');
      fireEvent.click(within(notice).getByRole('button', { name: '重新載入' }));
      expect(await screen.findByTestId('cloud-student-row-002')).toBeInTheDocument();
      expect(repository.list).toHaveBeenCalledTimes(2);
    });

    it('shows nothing when the list is at the head, or there is no head', async () => {
      repository.list.mockResolvedValue({ ...snapshot([student('001')]), seq: 5 });
      headMock.current = head(5);
      const view = renderPage();
      await screen.findByTestId('cloud-student-row-001');
      expect(screen.queryByTestId('data-updated-notice')).toBeNull();
      headMock.current = null;
      view.unmount();
      renderPage();
      await screen.findByTestId('cloud-student-row-001');
      expect(screen.queryByTestId('data-updated-notice')).toBeNull();
    });

    it('does not take the page’s own command for another device (hidden while a command is being confirmed)', async () => {
      repository.list.mockResolvedValue({ ...snapshot(), seq: 4 });
      repository.createStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
      headMock.current = head(4);
      const view = renderPage();
      await screen.findByText(/目前伺服器名單是空的/);
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      expect(await screen.findByText('結果確認中，請勿重複建立／修改。')).toBeInTheDocument();
      headMock.current = head(5);
      view.rerender(<CloudStudentsPage db={{} as Firestore} leaseEpoch={4} identityKey="uid-a:4" />);
      expect(screen.queryByTestId('data-updated-notice')).toBeNull();
    });
  });

  describe('#648 P7 explanations in HelpTip, warnings in Callout', () => {
    function openTip(name: string) {
      const button = screen.getByRole('button', { name });
      fireEvent.focus(button);
      return screen.getByRole('tooltip');
    }

    it('puts the list rules and the data-source note in HelpTip, with no details block or footnote', async () => {
      repository.list.mockResolvedValue(snapshot([student('001')]));
      renderPage();
      await screen.findByTestId('cloud-student-row-001');
      expect(document.querySelector('details.cloud-students__intro-details')).toBeNull();
      expect(screen.queryByText('名單由伺服器完整載入。期初結餘在新增學生時建立；之後只能以「更正期初」修改金額與備註，期初日不變，並須填寫原因。')).toBeNull();
      expect(openTip('名單規則說明')).toHaveTextContent('只能以「更正期初」修改金額與備註');
      fireEvent.blur(screen.getByRole('button', { name: '名單規則說明' }));
      expect(screen.queryByText(/不會儲存在本機離線草稿/)).toBeNull();
      expect(openTip('學生資料來源說明')).toHaveTextContent('不會儲存在本機離線草稿');
    });

    it('keeps the revoked-authorization notice visible as a warn Callout', async () => {
      repository.list.mockRejectedValueOnce({ code: 'LEASE_LOST', message: 'lease changed' });
      renderPage();
      const text = await screen.findByText(/登入狀態已失效/);
      expect(text.closest('.callout-warn')).not.toBeNull();
    });

    it('keeps the discard warning visible as a warn Callout', async () => {
      renderPage();
      await screen.findByText(/目前伺服器名單是空的/);
      openCreateForm();
      const dialog = screen.getByRole('dialog', { name: '新增學生' });
      fireEvent.change(within(dialog).getByLabelText('學員編號'), { target: { value: '987' } });
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
      const confirmation = within(dialog).getByRole('group', { name: '新增學生草稿離開確認' });
      expect(within(confirmation).getByText('尚未送出的草稿會被捨棄。').closest('.callout-warn')).not.toBeNull();
    });

    it('splits the create form notes: money check stays visible, code format and date basis go to HelpTip', async () => {
      renderPage();
      await screen.findByText(/目前伺服器名單是空的/);
      openCreateForm();
      const form = screen.getByRole('form', { name: '新增學生' });
      const money = within(form).getByText(/請自行核對實際結餘/);
      expect(money.closest('.callout-warn')).not.toBeNull();
      expect(money).toHaveTextContent('輸入 0 才代表零元');
      expect(money).not.toHaveTextContent('正規化');
      const dateBlock = within(form).getByText(/日期不符時請先確認連線與系統時間/);
      expect(dateBlock.closest('.callout-warn')).not.toBeNull();
      expect(dateBlock).not.toHaveTextContent('瀏覽器日期只用於顯示與預填');
      expect(form.querySelector('small')).toBeNull();
      fireEvent.focus(within(form).getByRole('button', { name: '編號正規化說明' }));
      expect(screen.getByRole('tooltip')).toHaveTextContent('001、099、1000');
      fireEvent.blur(within(form).getByRole('button', { name: '編號正規化說明' }));
      fireEvent.focus(within(form).getByRole('button', { name: '期初日期說明' }));
      expect(screen.getByRole('tooltip')).toHaveTextContent('瀏覽器日期只用於顯示與預填');
    });
  });
  describe('#710 P2: no standing reload button; the panel re-read is the receipt entry', () => {
    it('has no standing 「重新載入名單」 button in the page header once the list is loaded', async () => {
      renderPage();
      await screen.findByText(/目前伺服器名單是空的/);
      expect(screen.queryByRole('button', { name: '重新載入名單' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '新增學生' })).toBeInTheDocument();
    });

    it('re-reads only the list from the recovery panel after a confirmed receipt, keeping the same command and writing nothing new', async () => {
      repository.list
        .mockResolvedValueOnce(snapshot())
        .mockRejectedValueOnce({ code: 'OFFLINE', message: 'offline' })
        .mockResolvedValueOnce(snapshot([student('001', { displayName: '新學生' })]));
      renderPage();
      await screen.findByText(/目前伺服器名單是空的/);
      openCreateForm();
      fillCreateForm({ amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));

      expect(await screen.findByText('已找到伺服器回執，名單尚待再次讀取。')).toBeInTheDocument();
      expect(screen.getByText(/命令編號 cmd-ui-001/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重新載入名單' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '重新讀取伺服器名單' }));

      expect(await screen.findByText(/已確認 新增 001 完成/)).toBeInTheDocument();
      expect(repository.createStudent).toHaveBeenCalledTimes(1);
      expect(repository.list).toHaveBeenCalledTimes(3);
      expect(repository.confirmPendingIntent).not.toHaveBeenCalled();
    });
  });

  describe('P2 刪除帳號（退款 → 移除刷臉綁定 → 刪除）', () => {
    type ServerBinding = { enrollmentId: string; bindingRevision: number };
    let uuid = 0;
    let serverStudents: CloudStudentRecord[] = [];
    let serverBindings: ServerBinding[] = [];

    const taipeiToday = () => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(new Date());
      const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
      return `${part('year')}-${part('month')}-${part('day')}`;
    };

    function bindingRecord(item: ServerBinding, studentId: string) {
      return {
        schemaVersion: 1, enrollmentId: item.enrollmentId, deviceUid: 'device-synthetic', label: '', codeHint: '',
        requestedAtIso: '2026-01-01T00:00:00.000Z', requestedAtMs: 0, faceRevision: 1, bindingRevision: item.bindingRevision,
        state: 'bound', decisionLeaseEpoch: 4, studentId, studentCode: '001', decidedAtIso: null, decidedAtMs: null,
      };
    }

    function account(overrides: Partial<CloudStudentRecord> = {}): CloudStudentRecord {
      return student('uuid-1', { studentCode: '001', displayName: '合成甲', revision: 5, ...overrides });
    }

    beforeEach(() => {
      uuid = 0;
      serverStudents = [];
      serverBindings = [];
      vi.stubGlobal('crypto', { randomUUID: vi.fn(() => `id-${++uuid}`) });
      repository.list.mockImplementation(async () => snapshot(serverStudents.map(item => ({ ...item }))));
      repository.readOpeningDay.mockImplementation(async (dayId: string) => ({ dayId, revision: 3, status: 'open' }));
      repository.createRefund.mockImplementation(async input => {
        serverStudents = serverStudents.map(item => item.studentId === input.studentId
          ? { ...item, currentBalance: item.currentBalance - input.amount, revision: item.revision + 1 }
          : item);
        return { ok: true, receipt: { ...receipt(input.commandId, 'CreateRefund', input.studentId), targets: { transactionId: input.transactionId, studentId: input.studentId, dayId: input.dayId } } };
      });
      repository.deleteStudent.mockImplementation(async input => {
        serverStudents = serverStudents.map(item => item.studentId === input.studentId
          ? { ...item, status: 'deleted', revision: item.revision + 1 }
          : item);
        return successful(input.commandId, 'DeleteStudent', input.studentId);
      });
      faceRepository.readStudentBindings.mockImplementation(async (studentId: string) => ({
        bindings: serverBindings.map(item => bindingRecord(item, studentId)),
        overflow: false,
      }));
      faceRepository.removeBinding.mockImplementation(async (input: { enrollmentId: string; expectedBindingRevision: number }) => {
        serverBindings = serverBindings.filter(item => item.enrollmentId !== input.enrollmentId);
        return { enrollmentId: input.enrollmentId, state: 'removed', studentId: null, bindingRevision: input.expectedBindingRevision + 1 };
      });
    });

    async function openDeleteDialog(code = '001') {
      const row = await screen.findByTestId(`cloud-student-row-${code}`);
      openRowMenu(row);
      fireEvent.click(within(row).getByRole('button', { name: '刪除帳號' }));
      const dialog = await screen.findByRole('dialog', { name: `刪除帳號 ${code}` });
      await within(dialog).findByText(/將移除刷臉綁定 \d+ 個|刷臉綁定超過 100 個/);
      return dialog;
    }

    function typeReason(dialog: HTMLElement, value = '合成：重複建立的帳號') {
      fireEvent.change(within(dialog).getByLabelText('刪除理由（必填）'), { target: { value } });
    }

    it('deletes a zero-balance account with a required reason, hides it everywhere on this page, and frees its code', async () => {
      serverStudents = [account({ currentBalance: 0, revision: 4 })];
      renderPage();
      const dialog = await openDeleteDialog();

      expect(dialog).toHaveTextContent('目前結餘');
      expect(dialog).toHaveTextContent('將移除刷臉綁定 0 個');
      expect(dialog).not.toHaveTextContent('將退款');
      expect(within(dialog).getByText('刪除後此帳戶的交易不能再更正，要更正請先處理')).toBeInTheDocument();
      const confirm = within(dialog).getByRole('button', { name: '確認刪除' });
      expect(document.activeElement).toBe(within(dialog).getByLabelText('刪除理由（必填）'));
      expect(confirm).toBeDisabled();
      typeReason(dialog, '   ');
      expect(confirm).toBeDisabled();
      typeReason(dialog, '合'.repeat(501));
      expect(confirm).toBeDisabled();
      typeReason(dialog);
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);

      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledWith({
        commandId: 'id-1',
        leaseEpoch: 4,
        studentId: 'uuid-1',
        expectedRevision: 4,
        reason: '合成：重複建立的帳號',
      }));
      expect(repository.createRefund).not.toHaveBeenCalled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(await screen.findByText(/已確認 刪除帳號 001 完成/)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '刪除帳號 001' })).not.toBeInTheDocument());
      expect(screen.queryByTestId('cloud-student-row-001')).not.toBeInTheDocument();
      expect(screen.getByText('學生文件 1／500（含已刪除 1）')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('搜尋編號、姓名或別名'), { target: { value: '合成甲' } });
      expect(screen.getByText('找不到符合「合成甲」的學生。')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('搜尋編號、姓名或別名'), { target: { value: '' } });

      openCreateForm();
      fillCreateForm({ id: '001', name: '合成乙', amount: '0', mode: '沿用既有核對結餘' });
      fireEvent.click(screen.getByRole('button', { name: '建立學生' }));
      await waitFor(() => expect(repository.createStudent).toHaveBeenCalledWith(expect.objectContaining({ studentCode: '001', displayName: '合成乙' })));
    });

    it('refunds a positive balance in full for Taipei today, removes every face binding, re-reads them, then deletes', async () => {
      serverStudents = [account({ currentBalance: 150, revision: 5 })];
      serverBindings = [{ enrollmentId: 'enr-1', bindingRevision: 2 }, { enrollmentId: 'enr-2', bindingRevision: 3 }];
      renderPage();
      const dialog = await openDeleteDialog();
      expect(dialog).toHaveTextContent('將退款 $150');
      expect(dialog).toHaveTextContent('將移除刷臉綁定 2 個');
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(1));
      const today = taipeiToday();
      expect(repository.readOpeningDay).toHaveBeenCalledWith(today);
      expect(repository.createRefund).toHaveBeenCalledTimes(1);
      const refund = repository.createRefund.mock.calls[0][0];
      expect(refund).toEqual({
        commandId: expect.any(String),
        transactionId: expect.any(String),
        leaseEpoch: 4,
        studentId: 'uuid-1',
        dayId: today,
        expectedStudentRevision: 5,
        expectedDayRevision: 3,
        amount: 150,
        reason: '合成：重複建立的帳號',
      });
      expect(refund.commandId).not.toBe(refund.transactionId);
      expect(faceRepository.removeBinding.mock.calls.map(call => call[0])).toEqual([
        { enrollmentId: 'enr-1', expectedBindingRevision: 2, leaseEpoch: 4 },
        { enrollmentId: 'enr-2', expectedBindingRevision: 3, leaseEpoch: 4 },
      ]);
      expect(repository.deleteStudent.mock.calls[0][0]).toMatchObject({ studentId: 'uuid-1', expectedRevision: 6, leaseEpoch: 4 });
      expect(repository.deleteStudent.mock.calls[0][0].commandId).not.toBe(refund.commandId);

      const refundOrder = repository.createRefund.mock.invocationCallOrder[0];
      const removeOrders = faceRepository.removeBinding.mock.invocationCallOrder;
      const lastBindingRead = faceRepository.readStudentBindings.mock.invocationCallOrder.at(-1)!;
      const deleteOrder = repository.deleteStudent.mock.invocationCallOrder[0];
      expect(refundOrder).toBeLessThan(removeOrders[0]);
      expect(removeOrders[1]).toBeLessThan(lastBindingRead);
      expect(lastBindingRead).toBeLessThan(deleteOrder);
      expect(await screen.findByText(/已確認 刪除帳號 001 完成/)).toBeInTheDocument();
    });

    it('reads the latest account from the server when the dialog opens and shows that balance, not the older list', async () => {
      serverStudents = [account({ currentBalance: 150, revision: 5 })];
      renderPage();
      expect(await screen.findByTestId('cloud-student-row-001')).toHaveTextContent('$150');
      // A face order on another device lowers the balance after the list was read.
      serverStudents = [account({ currentBalance: 130, revision: 6 })];
      const listReadsBeforeOpen = repository.list.mock.calls.length;
      const dialog = await openDeleteDialog();

      await waitFor(() => expect(dialog).toHaveTextContent('將退款 $130'));
      expect(dialog).not.toHaveTextContent('將退款 $150');
      expect(repository.list.mock.calls.length).toBeGreaterThan(listReadsBeforeOpen);
      expect(repository.createRefund).not.toHaveBeenCalled();
    });

    it('stops before any command when the balance changed after the dialog showed it, then refunds the new amount on a second press', async () => {
      serverStudents = [account({ currentBalance: 150, revision: 5 })];
      renderPage();
      const dialog = await openDeleteDialog();
      await waitFor(() => expect(dialog).toHaveTextContent('將退款 $150'));
      typeReason(dialog);
      // Between opening the dialog and pressing confirm, a face order lowers the balance to 120.
      serverStudents = [account({ currentBalance: 120, revision: 6 })];
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      expect(await within(dialog).findByText(/結餘已變更為 \$120，請確認後再按一次/)).toBeInTheDocument();
      expect(dialog).toHaveTextContent('將退款 $120');
      expect(dialog).not.toHaveTextContent('將退款 $150');
      expect(repository.readOpeningDay).not.toHaveBeenCalled();
      expect(repository.createRefund).not.toHaveBeenCalled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
      expect(screen.getByTestId('cloud-student-row-001')).toBeInTheDocument();

      const confirm = within(dialog).getByRole('button', { name: '確認刪除' });
      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);
      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(1));
      expect(repository.createRefund).toHaveBeenCalledTimes(1);
      expect(repository.createRefund.mock.calls[0][0]).toMatchObject({ studentId: 'uuid-1', amount: 120, expectedStudentRevision: 6 });
      expect(repository.deleteStudent.mock.calls[0][0]).toMatchObject({ studentId: 'uuid-1', expectedRevision: 7 });
      // The refunded cash stays named on the page after the dialog closes, not replaced by the delete toast alone.
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '刪除帳號 001' })).not.toBeInTheDocument());
      expect(screen.getByText(/已刪除帳號 001.*已退款 \$120/)).toBeInTheDocument();
    });

    it('stops before any command when the account went into debt after the dialog showed a refund', async () => {
      serverStudents = [account({ currentBalance: 50, revision: 5 })];
      renderPage();
      const dialog = await openDeleteDialog();
      await waitFor(() => expect(dialog).toHaveTextContent('將退款 $50'));
      typeReason(dialog);
      serverStudents = [account({ currentBalance: -20, revision: 6 })];
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      expect(await within(dialog).findByText(/結餘已變更為/)).toBeInTheDocument();
      expect(within(dialog).getByText('尚有欠款 20 元，請先收款再刪除')).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent('將退款');
      expect(within(dialog).getByRole('button', { name: '確認刪除' })).toBeDisabled();
      expect(repository.createRefund).not.toHaveBeenCalled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
    });

    it('sends an unknown refund result to recovery, retries it only with the same command ID, then skips the refund on the next press', async () => {
      serverStudents = [account({ currentBalance: 150, revision: 5 })];
      const refundOnServer = repository.createRefund.getMockImplementation()!;
      repository.createRefund.mockImplementationOnce(async () => ({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } }));
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      expect(await within(dialog).findByText('結果確認中，請勿重複建立／修改。')).toBeInTheDocument();
      expect(within(dialog).getByText(/上一步結果確認中/)).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: '確認刪除' })).toBeDisabled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: '查詢原命令結果' }));
      expect(await within(dialog).findByText(/伺服器目前尚未找到這筆命令/)).toBeInTheDocument();
      repository.createRefund.mockImplementationOnce(refundOnServer);
      fireEvent.click(within(dialog).getByRole('button', { name: '以相同命令編號重試' }));

      await waitFor(() => expect(repository.createRefund).toHaveBeenCalledTimes(2));
      expect(repository.createRefund.mock.calls[1][0]).toEqual(repository.createRefund.mock.calls[0][0]);
      expect(await within(dialog).findByText(/已退款 \$150/)).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent('將退款');
      expect(repository.deleteStudent).not.toHaveBeenCalled();

      const confirm = within(dialog).getByRole('button', { name: '確認刪除' });
      await waitFor(() => expect(confirm).toBeEnabled());
      fireEvent.click(confirm);
      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(1));
      expect(repository.createRefund).toHaveBeenCalledTimes(2);
      expect(repository.deleteStudent.mock.calls[0][0]).toMatchObject({ studentId: 'uuid-1', expectedRevision: 6 });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '刪除帳號 001' })).not.toBeInTheDocument());
      expect(screen.getByText(/已刪除帳號 001.*已退款 \$150/)).toBeInTheDocument();
    });

    it('blocks deleting an account in debt and asks to collect first', async () => {
      serverStudents = [account({ currentBalance: -90 })];
      renderPage();
      const dialog = await openDeleteDialog();
      expect(within(dialog).getByText('尚有欠款 90 元，請先收款再刪除')).toBeInTheDocument();
      typeReason(dialog);
      const confirm = within(dialog).getByRole('button', { name: '確認刪除' });
      expect(confirm).toBeDisabled();
      fireEvent.click(confirm);
      expect(repository.createRefund).not.toHaveBeenCalled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
    });

    it('after the refund succeeded and the delete failed, keeps the zero-balance account and resumes with only the delete', async () => {
      serverStudents = [account({ currentBalance: 150, revision: 5 })];
      repository.deleteStudent.mockResolvedValueOnce({ ok: false, error: { code: 'REVISION_CONFLICT', message: '資料已變更' } });
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      expect(await within(dialog).findByText(/從中斷處繼續/)).toBeInTheDocument();
      expect(repository.createRefund).toHaveBeenCalledTimes(1);
      expect(repository.deleteStudent).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(dialog).toHaveTextContent('將移除刷臉綁定 0 個'));
      expect(dialog).not.toHaveTextContent('將退款');
      expect(screen.getByTestId('cloud-student-row-001')).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(2));
      expect(repository.createRefund).toHaveBeenCalledTimes(1);
      expect(repository.deleteStudent.mock.calls[1][0]).toMatchObject({ studentId: 'uuid-1', expectedRevision: 6 });
      expect(repository.deleteStudent.mock.calls[1][0].commandId).not.toBe(repository.deleteStudent.mock.calls[0][0].commandId);
      expect(await screen.findByText(/已確認 刪除帳號 001 完成/)).toBeInTheDocument();
      expect(screen.queryByTestId('cloud-student-row-001')).not.toBeInTheDocument();
    });

    it('sends an unknown delete result to the existing recovery and retries only with the same command ID', async () => {
      serverStudents = [account({ currentBalance: 0, revision: 4 })];
      repository.deleteStudent.mockResolvedValueOnce({ ok: false, error: { code: 'UNKNOWN_RESULT', message: 'unknown' } });
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));

      expect(await within(dialog).findByText('結果確認中，請勿重複建立／修改。')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: '確認刪除' })).toBeDisabled();
      fireEvent.click(within(dialog).getByRole('button', { name: '查詢原命令結果' }));
      expect(await within(dialog).findByText(/伺服器目前尚未找到這筆命令/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: '以相同命令編號重試' }));

      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(2));
      expect(repository.deleteStudent.mock.calls[1][0]).toEqual(repository.deleteStudent.mock.calls[0][0]);
      expect(await screen.findByText(/已確認 刪除帳號 001 完成/)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '刪除帳號 001' })).not.toBeInTheDocument());
      expect(repository.createRefund).not.toHaveBeenCalled();
    });

    it('stops before the refund when today is not open, or is closed', async () => {
      serverStudents = [account({ currentBalance: 50 })];
      repository.readOpeningDay.mockResolvedValueOnce(null);
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      expect(await within(dialog).findByText(/今天要先開帳（或重開）才能退款/)).toBeInTheDocument();

      repository.readOpeningDay.mockResolvedValueOnce({ dayId: taipeiToday(), revision: 9, status: 'closed' });
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      await waitFor(() => expect(repository.readOpeningDay).toHaveBeenCalledTimes(2));
      expect(within(dialog).getByText(/今天要先開帳（或重開）才能退款/)).toBeInTheDocument();
      expect(repository.createRefund).not.toHaveBeenCalled();
      expect(faceRepository.removeBinding).not.toHaveBeenCalled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
    });

    it('stops when the face binding read overflows, and sends no command', async () => {
      serverStudents = [account({ currentBalance: 0 })];
      faceRepository.readStudentBindings.mockResolvedValue({ bindings: [], overflow: true });
      renderPage();
      const dialog = await openDeleteDialog();
      expect(within(dialog).getByText(/刷臉綁定超過 100 個，請先到刷臉頁處理/)).toBeInTheDocument();
      typeReason(dialog);
      expect(within(dialog).getByRole('button', { name: '確認刪除' })).toBeDisabled();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
    });

    it('does not delete while a binding is still on the server after removal', async () => {
      serverStudents = [account({ currentBalance: 0 })];
      serverBindings = [{ enrollmentId: 'enr-1', bindingRevision: 2 }];
      faceRepository.removeBinding.mockResolvedValue({ enrollmentId: 'enr-1', state: 'removed', studentId: null, bindingRevision: 3 });
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      expect(await within(dialog).findByText(/仍有刷臉綁定/)).toBeInTheDocument();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
    });

    it('stops at a failed binding removal, then resumes from the server state on the next press', async () => {
      serverStudents = [account({ currentBalance: 0, revision: 4 })];
      serverBindings = [{ enrollmentId: 'enr-1', bindingRevision: 2 }];
      faceRepository.removeBinding.mockRejectedValueOnce(new FaceBridgeRepositoryError('REVISION_CONFLICT', '綁定已變更'));
      renderPage();
      const dialog = await openDeleteDialog();
      typeReason(dialog);
      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      expect(await within(dialog).findByText(/移除刷臉綁定未完成/)).toBeInTheDocument();
      expect(repository.deleteStudent).not.toHaveBeenCalled();
      expect(screen.getByTestId('cloud-student-row-001')).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: '確認刪除' }));
      await waitFor(() => expect(repository.deleteStudent).toHaveBeenCalledTimes(1));
      expect(faceRepository.removeBinding).toHaveBeenCalledTimes(2);
      expect(repository.deleteStudent.mock.calls[0][0]).toMatchObject({ studentId: 'uuid-1', expectedRevision: 4 });
    });

    it('hides deleted accounts from the list, shows their codes as free, and counts all student documents', async () => {
      serverStudents = [
        student('uuid-a', { studentCode: '001', displayName: '合成一' }),
        student('uuid-b', { studentCode: '002', displayName: '合成已刪', status: 'deleted' }),
        student('uuid-c', { studentCode: '003', displayName: '合成三', status: 'inactive' }),
      ];
      renderPage();
      expect(await screen.findByTestId('cloud-student-row-001')).toBeInTheDocument();
      expect(screen.queryByTestId('cloud-student-row-002')).not.toBeInTheDocument();
      expect(screen.getByTestId('cloud-student-gap-002')).toHaveTextContent('002 尚無人使用');
      expect(screen.getByTestId('cloud-student-row-003')).toBeInTheDocument();
      expect(screen.getByText('學生文件 3／500（含已刪除 1）')).toBeInTheDocument();
      expect(screen.getByText('2 / 2 位')).toBeInTheDocument();
      expect(screen.queryByText(/接近 500 上限/)).not.toBeInTheDocument();
      expect(screen.queryByText('合成已刪')).not.toBeInTheDocument();
    });

    it('warns once the student documents, deleted ones included, reach 450', async () => {
      const many = (active: number, deleted: number) => [
        ...Array.from({ length: active }, (_, index) => student(`uuid-a${index}`, { studentCode: String(index + 1).padStart(3, '0') })),
        ...Array.from({ length: deleted }, (_, index) => student(`uuid-d${index}`, { studentCode: String(index + 1).padStart(3, '0'), status: 'deleted' })),
      ];
      serverStudents = many(49, 400);
      const first = renderPage();
      expect(await screen.findByText('學生文件 449／500（含已刪除 400）')).toBeInTheDocument();
      expect(screen.queryByText(/接近 500 上限/)).not.toBeInTheDocument();
      first.unmount();

      serverStudents = many(50, 400);
      renderPage();
      expect(await screen.findByText('學生文件 450／500（含已刪除 400）')).toBeInTheDocument();
      expect(screen.getByText(/接近 500 上限/).closest('.callout-ui')).not.toBeNull();
    });
  });
});
