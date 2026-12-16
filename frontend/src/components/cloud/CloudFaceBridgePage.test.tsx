import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Firestore } from 'firebase/firestore';
import type { ComponentType, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FaceBindingRecord, FaceOrderEventRecord } from '../../domain/faceBridge';
import type { CloudStudentList, CloudStudentRecord } from '../../firebase/cloudStudentRepository';
import { FaceBridgeRepositoryError } from '../../firebase/faceBridgeRepository';

const mocks = vi.hoisted(() => {
  const db = { name: 'face-test-db' } as unknown as Firestore;
  return {
    db,
    listBindings: vi.fn(),
    bindEnrollment: vi.fn(),
    unbindBinding: vi.fn(),
    removeBinding: vi.fn(),
    readStation: vi.fn(),
    listTodayRecentEvents: vi.fn(),
    listCloudStudents: vi.fn(),
    readLedger: vi.fn(),
    firebase: {
      fbError: null,
      fb: { auth: {}, db },
      access: { ok: true as const, profile: { uid: 'uid-a', email: 'a@example.test' } },
      lease: { isHolder: true, epoch: 7 },
    },
  };
});

vi.mock('../../firebase/faceBridgeRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../../firebase/faceBridgeRepository')>();
  return {
    ...actual,
    listBindings: mocks.listBindings,
    bindEnrollment: mocks.bindEnrollment,
    unbindBinding: mocks.unbindBinding,
    removeBinding: mocks.removeBinding,
    readStation: mocks.readStation,
    listTodayRecentEvents: mocks.listTodayRecentEvents,
    createFaceBridgeRepository: () => ({
      listBindings: mocks.listBindings,
      bindEnrollment: mocks.bindEnrollment,
      unbindBinding: mocks.unbindBinding,
      removeBinding: mocks.removeBinding,
      readStation: mocks.readStation,
      listTodayRecentEvents: mocks.listTodayRecentEvents,
    }),
  };
});

vi.mock('../../firebase/cloudStudentRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../../firebase/cloudStudentRepository')>();
  return {
    ...actual,
    listCloudStudents: mocks.listCloudStudents,
  };
});

vi.mock('../../appMode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../appMode')>()),
  validateAppModeConfig: () => ({ ok: true as const }),
}));
vi.mock('../../providers/FirebaseProvider', () => ({
  FirebaseProvider: ({ children }: { children: ReactNode }) => children,
  useFirebaseOptional: () => mocks.firebase,
  useDataHead: () => null,
}));
vi.mock('../../hooks/useFirebase', () => ({ useFirebase: () => mocks.firebase }));
vi.mock('../../auth/AuthGate', () => ({ AuthGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('./CloudPendingRecoveryBoundary', () => ({
  CloudPendingRecoveryBoundary: ({ children }: { children: (hasUnresolvedPendingCommands: boolean) => ReactNode }) => children(false),
}));
vi.mock('./CloudStudentsPage', () => ({ CloudStudentsPage: () => <section aria-label="students stub" /> }));
vi.mock('./CloudDayVendorsPage', () => ({ CloudDayVendorsPage: () => <section aria-label="day-vendors stub" /> }));
vi.mock('../../firebase/cloudRecoveryReader', () => ({ getCloudRecoveryReader: () => ({ assertCurrent: vi.fn() }) }));
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: { uid: 'uid-a' } }) }));
vi.mock('../../firebase/cloudDayCloseRepository', () => ({
  createCloudLedgerReader: () => ({ read: mocks.readLedger }),
}));

import App from '../../App';
import { CloudFaceBridgePage } from './CloudFaceBridgePage';

const STUDENT_1: CloudStudentRecord = {
  studentId: '11111111-1111-4111-8111-111111111111',
  studentCode: '001',
  displayName: '合成學生甲',
  aliases: [],
  status: 'active',
  openingBalance: { amount: 0, asOfDate: '2026-12-01', note: '', createdAt: '2026-12-01T00:00:00.000Z' },
  currentBalance: 100,
  createdAt: '2026-12-01T00:00:00.000Z',
  revision: 1,
  lastCommandId: '00000000-0000-4000-8000-000000000001',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const STUDENT_2: CloudStudentRecord = {
  ...STUDENT_1,
  studentId: '22222222-2222-4222-8222-222222222222',
  studentCode: '002',
  displayName: '合成學生乙',
  aliases: ['阿乙'],
};

const STUDENT_INACTIVE: CloudStudentRecord = {
  ...STUDENT_1,
  studentId: '44444444-4444-4444-8444-444444444444',
  studentCode: '003',
  displayName: '合成停用學生',
  status: 'inactive',
};

const STUDENT_LIST: CloudStudentList = {
  students: [STUDENT_1, STUDENT_2, STUDENT_INACTIVE],
  seq: 5,
  datasetId: 'demo-dataset',
  goLiveDate: '2026-12-01',
};

function makeBinding(overrides: Partial<FaceBindingRecord> = {}): FaceBindingRecord {
  return {
    schemaVersion: 1,
    enrollmentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    deviceUid: 'demo-face-device-01',
    label: '平板學員甲',
    codeHint: '001',
    requestedAtIso: '2026-12-03T01:00:00.000Z',
    requestedAtMs: Date.parse('2026-12-03T01:00:00.000Z'),
    faceRevision: 1,
    bindingRevision: 1,
    state: 'pending',
    decisionLeaseEpoch: null,
    studentId: null,
    studentCode: null,
    decidedAtIso: null,
    decidedAtMs: null,
    ...overrides,
  };
}

/** Types into the row's account search box and clicks the matching result; returns the row element. */
async function pickAccount(user: ReturnType<typeof userEvent.setup>, name: RegExp, student: CloudStudentRecord): Promise<HTMLElement> {
  const input = await screen.findByRole('combobox', { name });
  const row = input.closest('li') as HTMLElement;
  await user.type(input, student.studentCode);
  await user.click(await within(row).findByRole('option', { name: new RegExp(student.displayName) }));
  return row;
}

describe('CloudFaceBridgePage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.listCloudStudents.mockResolvedValue(STUDENT_LIST);
    mocks.readLedger.mockResolvedValue({ today: '2026-12-03', goLiveDate: '2026-12-01', anomalies: [], closedDays: [], seq: 5 });
    mocks.readStation.mockResolvedValue(null);
    mocks.listTodayRecentEvents.mockResolvedValue([]);
  });

  it('displays pending, bound (including inactive account badge) lists, folds legacy revoked into pending, and confirms binding with arrow preview and button lock', async () => {
    const user = userEvent.setup();
    const pending = makeBinding({ enrollmentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', label: '待綁甲', codeHint: '001', state: 'pending', bindingRevision: 1 });
    const boundInactive = makeBinding({
      enrollmentId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      label: '已綁停用',
      codeHint: '003',
      state: 'bound',
      studentId: STUDENT_INACTIVE.studentId,
      bindingRevision: 2,
      decisionLeaseEpoch: 7,
      decidedAtIso: '2026-12-03T01:10:00.000Z',
      decidedAtMs: Date.parse('2026-12-03T01:10:00.000Z'),
    });
    const revoked = makeBinding({
      enrollmentId: 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f',
      label: '舊版停用丙',
      codeHint: '',
      state: 'revoked',
      bindingRevision: 3,
      decisionLeaseEpoch: 7,
      decidedAtIso: '2026-12-03T01:20:00.000Z',
      decidedAtMs: Date.parse('2026-12-03T01:20:00.000Z'),
    });

    let resolveBind!: (value: unknown) => void;
    mocks.listBindings
      .mockResolvedValueOnce([pending, boundInactive, revoked])
      .mockResolvedValueOnce([
        { ...pending, state: 'bound', studentId: STUDENT_1.studentId, bindingRevision: 2 },
        boundInactive,
        revoked,
      ]);
    mocks.bindEnrollment.mockImplementation(() => new Promise(resolve => { resolveBind = resolve; }));

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    expect(await screen.findByRole('heading', { name: '刷臉平板' })).toBeVisible();
    expect(screen.getByText('待綁甲')).toBeVisible();
    expect(screen.getByText('已綁停用')).toBeVisible();
    expect(screen.getByText('帳戶已停用')).toBeVisible();
    // Contract v2: no 已停用 section or count; a legacy `revoked` row is listed under 待綁定 and can only be bound or removed
    expect(screen.queryByRole('region', { name: '已停用' })).toBeNull();
    const pendingSection = screen.getByRole('region', { name: '待綁定' });
    const legacyRow = within(pendingSection).getByText('舊版停用丙').closest('li') as HTMLElement;
    expect(within(legacyRow).getByText('待綁定')).toBeVisible();
    expect(within(legacyRow).queryByRole('button', { name: '取消綁定' })).toBeNull();
    expect(within(legacyRow).getByRole('button', { name: '移除綁定' })).toBeVisible();
    expect(screen.getByText(/待綁定 2 · 已綁定 1/)).toBeVisible();
    expect(screen.queryByText(/已停用 \d/)).toBeNull();

    // Select student and open confirm dialog
    const pendingRow = await pickAccount(user, /待綁甲/, STUDENT_1);
    await user.click(within(pendingRow).getByRole('button', { name: '綁定帳戶' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/待綁甲 → 001 合成學生甲/)).toBeVisible();

    // Confirm: button locks while submitting
    const confirmBtn = within(dialog).getByRole('button', { name: '確認綁定' });
    await user.click(confirmBtn);
    expect(confirmBtn).toBeDisabled();
    expect(mocks.bindEnrollment).toHaveBeenCalledTimes(1);
    expect(mocks.bindEnrollment).toHaveBeenCalledWith({
      enrollmentId: pending.enrollmentId,
      studentId: STUDENT_1.studentId,
      expectedBindingRevision: 1,
      leaseEpoch: 7,
    });

    resolveBind({
      enrollmentId: pending.enrollmentId,
      state: 'bound',
      studentId: STUDENT_1.studentId,
      bindingRevision: 2,
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(mocks.listBindings).toHaveBeenCalledTimes(2));
  });

  it('P2: never offers a deleted account when binding; its freed code finds only the new account', async () => {
    const user = userEvent.setup();
    const deleted: CloudStudentRecord = { ...STUDENT_1, status: 'deleted', currentBalance: 0 };
    const reused: CloudStudentRecord = {
      ...STUDENT_1,
      studentId: '55555555-5555-4555-8555-555555555555',
      displayName: '合成新學生',
    };
    mocks.listCloudStudents.mockResolvedValue({ ...STUDENT_LIST, students: [deleted, reused, STUDENT_2] });
    mocks.listBindings.mockResolvedValue([makeBinding({ label: '平板丁', codeHint: '001', bindingRevision: 1 })]);

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    const input = await screen.findByRole('combobox', { name: /平板丁/ });
    const row = input.closest('li') as HTMLElement;
    await user.type(input, '001');
    const options = await within(row).findAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('合成新學生');
    await user.clear(input);
    await user.type(input, STUDENT_1.displayName);
    expect(within(row).queryByRole('option')).toBeNull();
    expect(within(row).getByText('沒有符合的帳戶')).toBeInTheDocument();
  });

  it('allows binding to an inactive account with a visible warning in the confirmation dialog', async () => {
    const user = userEvent.setup();
    const pending = makeBinding({ label: '平板乙', codeHint: '003', bindingRevision: 1 });
    mocks.listBindings
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([{ ...pending, state: 'bound', studentId: STUDENT_INACTIVE.studentId, bindingRevision: 2 }]);
    mocks.bindEnrollment.mockResolvedValue({
      enrollmentId: pending.enrollmentId,
      state: 'bound',
      studentId: STUDENT_INACTIVE.studentId,
      bindingRevision: 2,
    });

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    const row = await pickAccount(user, /平板乙/, STUDENT_INACTIVE);
    await user.click(within(row).getByRole('button', { name: '綁定帳戶' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/平板乙 → 003 合成停用學生/)).toBeVisible();
    expect(within(dialog).getByText(/此帳戶目前已停用/)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: '確認綁定' }));
    await waitFor(() => expect(mocks.bindEnrollment).toHaveBeenCalledWith({
      enrollmentId: pending.enrollmentId,
      studentId: STUDENT_INACTIVE.studentId,
      expectedBindingRevision: 1,
      leaseEpoch: 7,
    }));
    expect(await screen.findByText('帳戶已停用')).toBeVisible();
  });

  it('fails stale confirmation after device/staff change, never auto-retries with new revision, reloads and forces re-confirm', async () => {
    const user = userEvent.setup();
    const initial = makeBinding({ label: '舊平板名', codeHint: '001', bindingRevision: 1 });
    const updatedByDevice = makeBinding({ label: '裝置改後名', codeHint: '099', faceRevision: 2, bindingRevision: 2 });

    mocks.listBindings
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([updatedByDevice]);
    mocks.bindEnrollment.mockRejectedValueOnce(
      new FaceBridgeRepositoryError('REVISION_CONFLICT', '這筆刷臉註冊的資料在確認期間已有變動，請重新確認最新內容後再操作。'),
    );

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    const row = await pickAccount(user, /舊平板名/, STUDENT_1);
    await user.click(within(row).getByRole('button', { name: '綁定帳戶' }));

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '確認綁定' }));

    // Must call bindEnrollment ONLY ONCE with stale revision 1 (never auto-retry with revision 2)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.bindEnrollment).toHaveBeenCalledTimes(1);
    expect(mocks.bindEnrollment).toHaveBeenCalledWith({
      enrollmentId: initial.enrollmentId,
      studentId: STUDENT_1.studentId,
      expectedBindingRevision: 1,
      leaseEpoch: 7,
    });

    // Shows failure reason AND reloads server state showing new label, forcing user to re-confirm
    expect(await screen.findByRole('alert')).toHaveTextContent('確認期間已有變動');
    expect(await screen.findByText('裝置改後名')).toBeVisible();
    expect(screen.queryByText('舊平板名')).toBeNull();
  });

  it('supports rebind, unbind (back to pending), and remove flows with confirmation dialogs', async () => {
    const user = userEvent.setup();
    const bound = makeBinding({
      label: '已綁甲',
      state: 'bound',
      studentId: STUDENT_1.studentId,
      bindingRevision: 2,
      decisionLeaseEpoch: 7,
      decidedAtIso: '2026-12-03T01:00:00.000Z',
      decidedAtMs: Date.parse('2026-12-03T01:00:00.000Z'),
    });
    const rebound = { ...bound, studentId: STUDENT_2.studentId, bindingRevision: 3 };
    const unbound = { ...rebound, state: 'pending' as const, studentId: null, bindingRevision: 4 };

    mocks.listBindings
      .mockResolvedValueOnce([bound])
      .mockResolvedValueOnce([rebound])
      .mockResolvedValueOnce([unbound])
      .mockResolvedValueOnce([]);
    mocks.bindEnrollment.mockResolvedValue({ enrollmentId: bound.enrollmentId, state: 'bound', studentId: STUDENT_2.studentId, bindingRevision: 3 });
    mocks.unbindBinding.mockResolvedValue({ enrollmentId: bound.enrollmentId, state: 'pending', studentId: null, bindingRevision: 4 });
    mocks.removeBinding.mockResolvedValue({ enrollmentId: bound.enrollmentId, state: 'removed', studentId: null, bindingRevision: 5 });

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    // Rebind 001 -> 002
    const row = await pickAccount(user, /已綁甲/, STUDENT_2);
    await user.click(within(row).getByRole('button', { name: '改綁帳戶' }));
    expect(within(screen.getByRole('dialog')).getByText(/已綁甲 → 002 合成學生乙/)).toBeVisible();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認改綁' }));
    await waitFor(() => expect(mocks.bindEnrollment).toHaveBeenCalledWith({
      enrollmentId: bound.enrollmentId,
      studentId: STUDENT_2.studentId,
      expectedBindingRevision: 2,
      leaseEpoch: 7,
    }));

    // Unbind: bound -> pending, the row moves to 待綁定 and no 已停用 section appears
    const rowAfterRebind = (await screen.findByRole('combobox', { name: /已綁甲/ })).closest('li, tr') as HTMLElement;
    await user.click(within(rowAfterRebind).getByRole('button', { name: '取消綁定' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認取消綁定' }));
    await waitFor(() => expect(mocks.unbindBinding).toHaveBeenCalledWith({
      enrollmentId: bound.enrollmentId,
      expectedBindingRevision: 3,
      leaseEpoch: 7,
    }));

    const rowAfterUnbind = (await screen.findByRole('combobox', { name: /已綁甲/ })).closest('li, tr') as HTMLElement;
    expect(within(screen.getByRole('region', { name: '待綁定' })).getByText('已綁甲')).toBeVisible();
    expect(screen.queryByRole('region', { name: '已停用' })).toBeNull();
    expect(within(rowAfterUnbind).queryByRole('button', { name: '取消綁定' })).toBeNull();

    // Remove: the confirmation says the tablet data is deleted on its next sync and cannot be undone
    await user.click(within(rowAfterUnbind).getByRole('button', { name: '移除綁定' }));
    expect(within(screen.getByRole('dialog')).getByText('平板下次同步時會一併刪除這個人的照片與註冊資料，無法復原；要再刷臉須在平板重新註冊。')).toBeVisible();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認移除' }));
    await waitFor(() => expect(mocks.removeBinding).toHaveBeenCalledWith({
      enrollmentId: bound.enrollmentId,
      expectedBindingRevision: 4,
      leaseEpoch: 7,
    }));
    expect(await screen.findByText('目前沒有刷臉註冊資料')).toBeVisible();
  });

  it('shows unavailable alert when business limit (100) is exceeded and does not render a partial list', async () => {
    mocks.listBindings.mockRejectedValueOnce(
      new FaceBridgeRepositoryError('LIMIT_EXCEEDED', '刷臉綁定數量已超過 100 筆上限，無法顯示完整清單，請先清理不需要的綁定或聯絡維護者。'),
    );

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('超過 100 筆上限');
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('handles LEASE_LOST rejection by reporting revoked navigation state, showing reason, and leaving no partial bound state', async () => {
    const user = userEvent.setup();
    const onNavChange = vi.fn();
    const pending = makeBinding({ label: '失權測試', bindingRevision: 1 });
    mocks.listBindings.mockResolvedValueOnce([pending]);
    mocks.bindEnrollment.mockRejectedValueOnce(
      new FaceBridgeRepositoryError('LEASE_LOST', '無法儲存變更：可能有其他人已登入，或登入已失效。請重新登入後再試。'),
    );

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" onNavigationStateChange={onNavChange} />);

    const row = await pickAccount(user, /失權測試/, STUDENT_1);
    await user.click(within(row).getByRole('button', { name: '綁定帳戶' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認綁定' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('登入已失效');
    expect(onNavChange).toHaveBeenCalledWith('uid-a:7', 'revoked');
    // Fail-closed: binding rows cleared, no optimistic bound display
    expect(screen.queryByText('已綁定')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('unlocks dialog and navigation and shows offline reason when bindEnrollment rejects with OFFLINE', async () => {
    const user = userEvent.setup();
    const onNavChange = vi.fn();
    const pending = makeBinding({ label: '離線測試', bindingRevision: 1 });
    mocks.listBindings
      .mockResolvedValueOnce([pending])
      .mockRejectedValueOnce(new FaceBridgeRepositoryError('OFFLINE', '無法連線確認刷臉綁定資料，請檢查網路後重試'));
    mocks.bindEnrollment.mockRejectedValueOnce(
      new FaceBridgeRepositoryError('OFFLINE', '無法連線儲存刷臉綁定變更，請重新載入確認最新狀態'),
    );

    render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" onNavigationStateChange={onNavChange} />);

    const row = await pickAccount(user, /離線測試/, STUDENT_1);
    await user.click(within(row).getByRole('button', { name: '綁定帳戶' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認綁定' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onNavChange).toHaveBeenCalledWith('uid-a:7', 'recovering');
    expect(onNavChange).toHaveBeenLastCalledWith('uid-a:7', 'resolved');
    expect(onNavChange).not.toHaveBeenCalledWith('uid-a:7', 'revoked');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some(el => /無法連線儲存/.test(el.textContent ?? ''))).toBe(true);
    expect(screen.getByRole('button', { name: '重新載入' })).toBeEnabled();
  });

  it('wires 刷臉平板 into App F3 今日設定 sub-navigation', async () => {
    mocks.listBindings.mockResolvedValue([]);
    render(<App />);
    fireEvent.keyDown(window, { key: 'F3' });
    const nav = screen.getByRole('navigation', { name: '今日設定' });
    const faceButton = within(nav).getByRole('button', { name: '刷臉平板' });
    fireEvent.click(faceButton);
    expect(await screen.findByRole('heading', { name: '刷臉平板' })).toBeVisible();
    expect(faceButton).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('main', { name: '刷臉平板' })).toBeInTheDocument();
  });

  it('renders consumer status bar for active, other-tab, and unavailable modes with reason and Taipei heartbeat time', async () => {
    mocks.listBindings.mockResolvedValue([]);
    const Page = CloudFaceBridgePage as unknown as ComponentType<Record<string, unknown>>;

    const { rerender } = render(
      <Page
        db={mocks.db}
        leaseEpoch={7}
        identityKey="uid-a:7"
        consumerStatus={{
          mode: 'active',
          reason: null,
          lastHeartbeatAtIso: '2026-12-06T04:15:30.000Z',
          lastHeartbeatAtMs: Date.parse('2026-12-06T04:15:30.000Z'),
          quotaHalted: false,
          sweepIntervalMs: 60_000,
          scopeKey: 'uid-a:7:demo-dataset',
        }}
      />,
    );

    const statusRegion = await screen.findByRole('region', { name: '刷臉訂餐處理狀態' });
    expect(within(statusRegion).getByText('本分頁處理中')).toBeVisible();
    expect(within(statusRegion).getByText(/2026-12-06 12:15:30/)).toBeVisible();
    // Must not leak engineering jargon
    expect(statusRegion.textContent).not.toMatch(/epoch|seq|tombstone/i);

    rerender(
      <Page
        db={mocks.db}
        leaseEpoch={7}
        identityKey="uid-a:7"
        consumerStatus={{
          mode: 'other-tab',
          reason: '目前由另一個已開啟的櫃台分頁處理刷臉訂餐。',
          lastHeartbeatAtIso: null,
          lastHeartbeatAtMs: null,
          quotaHalted: false,
          sweepIntervalMs: 60_000,
          scopeKey: 'uid-a:7:demo-dataset',
        }}
      />,
    );
    expect(within(screen.getByRole('region', { name: '刷臉訂餐處理狀態' })).getByText('由其他分頁處理')).toBeVisible();
    expect(screen.getByText(/另一個已開啟的櫃台分頁/)).toBeVisible();

    rerender(
      <Page
        db={mocks.db}
        leaseEpoch={7}
        identityKey="uid-a:7"
        consumerStatus={{
          mode: 'unavailable',
          reason: '此瀏覽器不支援多開分頁協調，刷臉訂餐自動處理未啟動。',
          lastHeartbeatAtIso: null,
          lastHeartbeatAtMs: null,
          quotaHalted: false,
          sweepIntervalMs: 60_000,
          scopeKey: 'uid-a:7:demo-dataset',
        }}
      />,
    );
    expect(within(screen.getByRole('region', { name: '刷臉訂餐處理狀態' })).getByText('未啟動')).toBeVisible();
    expect(screen.getByText(/不支援多開分頁協調/)).toBeVisible();
  });

  it('loads today recent events ONLY on manual refresh button click (no live listener) and shows time, tablet label, and localized result', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T04:00:10.000Z'));
    try {
      const user = userEvent.setup();
      const bindingA = makeBinding({
        enrollmentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        label: '合成平板甲',
        state: 'bound',
        studentId: STUDENT_1.studentId,
        bindingRevision: 2,
        decisionLeaseEpoch: 7,
        decidedAtIso: '2026-12-06T01:00:00.000Z',
        decidedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
      });
      mocks.listBindings.mockResolvedValue([bindingA]);

      const acceptedEvent: FaceOrderEventRecord = {
        schemaVersion: 1,
        eventId: '3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34',
        deviceUid: 'demo-face-device-01',
        enrollmentId: bindingA.enrollmentId,
        faceRevision: 1,
        bindingRevision: 2,
        action: 'order',
        createdAtIso: '2026-12-06T03:45:12.000Z',
        createdAtMs: Date.parse('2026-12-06T03:45:12.000Z'),
        state: 'accepted',
        claim: {
          commandId: '1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8',
          transactionId: '97f7d09e-9445-5974-a946-c5250e4473e2',
          studentFingerprint: '5bbe5b2a7bc13988e948ea6238f0e792cdd5775ee5caf207f55c7e83132bd1fe',
          bindingRevision: 2,
          datasetId: 'demo-dataset',
          leaseEpoch: 7,
          claimedAtIso: '2026-12-06T03:45:13.000Z',
          claimedAtMs: Date.parse('2026-12-06T03:45:13.000Z'),
        },
        result: {
          code: 'ORDERED',
          commandId: '1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8',
          transactionId: '97f7d09e-9445-5974-a946-c5250e4473e2',
          leaseEpoch: 7,
          handledAtIso: '2026-12-06T03:45:14.000Z',
          handledAtMs: Date.parse('2026-12-06T03:45:14.000Z'),
        },
      };
      const rejectedEvent: FaceOrderEventRecord = {
        ...acceptedEvent,
        eventId: '4f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b35',
        enrollmentId: '99999999-9999-4999-8999-999999999999',
        createdAtIso: '2026-12-06T03:40:05.000Z',
        createdAtMs: Date.parse('2026-12-06T03:40:05.000Z'),
        state: 'rejected',
        claim: null,
        result: {
          code: 'ALREADY_ORDERED',
          commandId: null,
          transactionId: null,
          leaseEpoch: 7,
          handledAtIso: '2026-12-06T03:40:06.000Z',
          handledAtMs: Date.parse('2026-12-06T03:40:06.000Z'),
        },
      };
      mocks.readStation.mockResolvedValue({
        schemaVersion: 1,
        heartbeatAtIso: '2026-12-06T04:00:00.000Z',
        heartbeatAtMs: Date.parse('2026-12-06T04:00:00.000Z'),
        leaseEpoch: 7,
      });
      mocks.listTodayRecentEvents.mockResolvedValue([acceptedEvent, rejectedEvent]);

      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);
      await screen.findByText('合成平板甲');

      // Manual refresh only: ZERO calls to listTodayRecentEvents on initial mount!
      expect(mocks.listTodayRecentEvents).not.toHaveBeenCalled();

      const eventsSection = screen.getByRole('region', { name: '今天的刷臉事件' });
      const refreshBtn = within(eventsSection).getByRole('button', { name: '重新載入今日事件' });
      await user.click(refreshBtn);

      await waitFor(() => expect(mocks.listTodayRecentEvents).toHaveBeenCalledTimes(1));
      expect(mocks.listTodayRecentEvents).toHaveBeenCalledWith('2026-12-06', 20);
      expect(await within(eventsSection).findByText('11:45:12')).toBeVisible();
      expect(within(eventsSection).getByText('合成平板甲')).toBeVisible();
      expect(within(eventsSection).getByText('訂餐成功')).toBeVisible();
      expect(within(eventsSection).getByText('11:40:05')).toBeVisible();
      expect(within(eventsSection).getByText('今天已訂')).toBeVisible();
      // Never expose raw studentId or eventId in the event list UI
      expect(eventsSection.textContent).not.toContain(STUDENT_1.studentId);
      expect(eventsSection.textContent).not.toContain(acceptedEvent.eventId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not anchor manual today query to a previous-day stale station heartbeat, while still displaying the last heartbeat', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T02:00:00.000Z')); // Taipei 2026-12-07 10:00:00
    try {
      const user = userEvent.setup();
      mocks.listBindings.mockResolvedValue([]);
      mocks.readStation.mockResolvedValue({
        schemaVersion: 1,
        heartbeatAtIso: '2026-12-06T04:00:00.000Z', // Previous day Taipei 2026-12-06 12:00:00
        heartbeatAtMs: Date.parse('2026-12-06T04:00:00.000Z'),
        leaseEpoch: 6,
      });
      mocks.listTodayRecentEvents.mockResolvedValue([]);

      render(
        <CloudFaceBridgePage
          db={mocks.db}
          leaseEpoch={7}
          identityKey="uid-a:7"
          consumerStatus={{
            mode: 'other-tab',
            reason: '目前由另一個已開啟的櫃台分頁處理刷臉訂餐。',
            lastHeartbeatAtIso: null,
            lastHeartbeatAtMs: null,
            quotaHalted: false,
            sweepIntervalMs: 60_000,
            scopeKey: 'uid-a:7:demo-dataset',
          }}
        />,
      );
      await screen.findByRole('region', { name: '今天的刷臉事件' });

      const eventsSection = screen.getByRole('region', { name: '今天的刷臉事件' });
      await user.click(within(eventsSection).getByRole('button', { name: '重新載入今日事件' }));

      await waitFor(() => expect(mocks.listTodayRecentEvents).toHaveBeenCalledTimes(1));
      // Must query today (2026-12-07), NOT the stale previous-day station date (2026-12-06).
      expect(mocks.listTodayRecentEvents).toHaveBeenCalledWith('2026-12-07', 20);
      // Stale station heartbeat is still preserved for display in the status panel.
      expect(screen.getByRole('region', { name: '刷臉訂餐處理狀態' })).toHaveTextContent('2026-12-06 12:00:00');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('account search (same lookup as F1)', () => {
    const rowOf = (name: RegExp) => screen.getByRole('combobox', { name }).closest('li') as HTMLElement;

    it('finds accounts by code, name or alias, and each row keeps its own query and unique element ids', async () => {
      const user = userEvent.setup();
      mocks.listBindings.mockResolvedValue([
        makeBinding({ enrollmentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', label: '待綁甲' }),
        makeBinding({ enrollmentId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e', label: '待綁乙' }),
      ]);
      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

      const first = await screen.findByRole('combobox', { name: /待綁甲/ });
      const second = screen.getByRole('combobox', { name: /待綁乙/ });
      expect(screen.queryByRole('option')).toBeNull();

      await user.type(first, '阿乙');
      expect(within(rowOf(/待綁甲/)).getByRole('option', { name: /002 合成學生乙/ })).toBeVisible();
      expect(within(rowOf(/待綁乙/)).queryByRole('option')).toBeNull();
      expect(second).toHaveValue('');

      await user.clear(first);
      await user.type(first, '1');
      expect(within(rowOf(/待綁甲/)).getAllByRole('option').map(option => option.textContent)).toEqual(['001 合成學生甲']);
      await user.clear(first);
      await user.type(first, '學生');
      expect(within(rowOf(/待綁甲/)).getAllByRole('option')).toHaveLength(3);
      await user.type(second, '學生');

      const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
      expect(new Set(ids).size).toBe(ids.length);
      const listbox = within(rowOf(/待綁乙/)).getByRole('listbox');
      expect(second).toHaveAttribute('aria-controls', listbox.id);
      expect(second).toHaveAttribute('aria-expanded', 'true');
    });

    it('moves with ArrowDown, selects with Enter, ignores Enter while an IME is composing, and can be cleared', async () => {
      const user = userEvent.setup();
      mocks.listBindings.mockResolvedValue([makeBinding({ label: '待綁甲' })]);
      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

      const input = await screen.findByRole('combobox', { name: /待綁甲/ });
      await user.type(input, '學生');
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
      expect(within(rowOf(/待綁甲/)).getAllByRole('option')).toHaveLength(3);

      await user.keyboard('{ArrowDown}');
      expect(within(rowOf(/待綁甲/)).getByRole('option', { name: /002/ })).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{Enter}');

      expect(screen.queryByRole('combobox', { name: /待綁甲/ })).toBeNull();
      expect(document.querySelector('.cloud-face-bridge__chosen-text')).toHaveTextContent('已選擇：002 合成學生乙');
      expect(screen.getByRole('button', { name: '綁定帳戶' })).toBeEnabled();

      await user.click(screen.getByRole('button', { name: /重新選擇帳戶/ }));
      expect(await screen.findByRole('combobox', { name: /待綁甲/ })).toHaveValue('');
      expect(screen.getByRole('button', { name: '綁定帳戶' })).toBeDisabled();
    });

    it('starts a bound row on its current account; rebinding needs a different pick and can be undone', async () => {
      const user = userEvent.setup();
      mocks.listBindings.mockResolvedValue([makeBinding({
        label: '已綁甲',
        state: 'bound',
        studentId: STUDENT_1.studentId,
        bindingRevision: 2,
        decisionLeaseEpoch: 7,
        studentCode: STUDENT_1.studentCode,
      })]);
      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

      const input = await screen.findByRole('combobox', { name: /已綁甲/ });
      expect(screen.getByRole('button', { name: '改綁帳戶' })).toBeDisabled();
      expect(document.querySelector('.cloud-face-bridge__chosen')).toBeNull();

      await user.type(input, '001');
      await user.click(within(rowOf(/已綁甲/)).getByRole('option', { name: /001/ }));
      expect(screen.getByRole('button', { name: '改綁帳戶' })).toBeDisabled();

      const row = await pickAccount(user, /已綁甲/, STUDENT_2);
      expect(within(row).getByRole('button', { name: '改綁帳戶' })).toBeEnabled();
      await user.click(within(row).getByRole('button', { name: /重新選擇帳戶/ }));
      expect(await screen.findByRole('combobox', { name: /已綁甲/ })).toBeVisible();
      expect(screen.getByRole('button', { name: '改綁帳戶' })).toBeDisabled();
    });

    it.each([null, '099'])('refreshes the same account when its snapshot is %s', async (studentCode) => {
      const user = userEvent.setup();
      const bound = { ...makeBinding({ label: '已綁甲', state: 'bound', studentId: STUDENT_1.studentId,
        bindingRevision: 2, decisionLeaseEpoch: 7 }), studentCode };
      mocks.listBindings.mockResolvedValue([bound]);
      mocks.bindEnrollment.mockResolvedValue({ enrollmentId: bound.enrollmentId, state: 'bound',
        studentId: STUDENT_1.studentId, bindingRevision: 3 });
      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);
      const row = await pickAccount(user, /已綁甲/, STUDENT_1);
      const button = within(row).getByRole('button', { name: '改綁帳戶' });
      expect(button).toBeEnabled();
      await user.click(button);
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認改綁' }));
      await waitFor(() => expect(mocks.bindEnrollment).toHaveBeenCalledExactlyOnceWith({
        enrollmentId: bound.enrollmentId, studentId: STUDENT_1.studentId, expectedBindingRevision: 2, leaseEpoch: 7,
      }));
    });

    it('says when nothing matches and keeps binding disabled', async () => {
      const user = userEvent.setup();
      mocks.listBindings.mockResolvedValue([makeBinding({ label: '待綁甲' })]);
      render(<CloudFaceBridgePage db={mocks.db} leaseEpoch={7} identityKey="uid-a:7" />);

      await user.type(await screen.findByRole('combobox', { name: /待綁甲/ }), '999');
      expect(screen.getByText('沒有符合的帳戶')).toBeVisible();
      expect(screen.getByRole('button', { name: '綁定帳戶' })).toBeDisabled();
    });
  });
});
