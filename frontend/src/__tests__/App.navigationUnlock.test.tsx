import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { atFirstCommit } from '../test/atFirstCommit';

// #813: real shell and real 菜單與開帳 page; only the Firebase edges are replaced.
const mocks = vi.hoisted(() => ({
  firebase: {
    fbError: null,
    fb: { auth: {}, db: {} },
    access: { ok: true, profile: { uid: 'uid-a', email: 'a@example.test' } },
    lease: { epoch: 4 },
  },
  loadSnapshot: vi.fn(),
  ensureDay: vi.fn(),
}));

vi.mock('../appMode', async importOriginal => ({
  ...(await importOriginal<typeof import('../appMode')>()),
  validateAppModeConfig: () => ({ ok: true as const }),
}));
vi.mock('../providers/FirebaseProvider', () => ({
  FirebaseProvider: ({ children }: { children: ReactNode }) => children,
  useDataHead: () => null,
}));
vi.mock('../hooks/useFirebase', () => ({ useFirebase: () => mocks.firebase }));
vi.mock('../auth/AuthGate', () => ({ AuthGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('../components/cloud/CloudPendingRecoveryBoundary', () => ({
  CloudPendingRecoveryBoundary: ({ children }: { children: (hasUnresolvedPendingCommands: boolean) => ReactNode }) => children(false),
}));
vi.mock('../firebase/cloudDayCloseRepository', () => ({
  createCloudLedgerReader: () => ({ read: () => new Promise(() => {}) }),
}));
vi.mock('../firebase/cloudDayVendorRepository', () => ({
  createCloudDayVendorRepository: () => ({
    loadSnapshot: mocks.loadSnapshot,
    commitDayVendorIntent: mocks.ensureDay,
    cleanupConfirmedIntent: async () => true,
  }),
}));
vi.mock('../firebase/cloudRecoveryReader', () => ({ getCloudRecoveryReader: () => ({ assertCurrent: vi.fn() }) }));
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: { uid: 'uid-a' } }) }));
vi.mock('../components/cloud/CloudOrdersPage', () => ({ CloudOrdersPage: () => null }));

import App from '../App';

const missingDay = {
  dayId: '2026-10-20', selectionDate: '2026-10-15', day: null, vendors: [], seq: 10, datasetId: 'demo', goLiveDate: '2026-10-15',
};
const createdDay = {
  ...missingDay,
  day: {
    dayId: '2026-10-20', status: 'open', revision: 1, menu: null, openingCash: null, openedBy: null, openedAt: null,
    totals: {
      activeTransactionCount: 0, bentoCount: 0, otherMealCount: 0, mealTotal: 0, retainedReceipts: 0,
      cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
    },
    lastSettlementRevision: 0, lastCommandId: 'c', updatedAt: '2026-10-15T00:00:00.000Z',
  },
  seq: 11,
};

describe('cloud navigation unlocks when the page is usable again (#813)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('ignores F4 while the command is in flight and obeys it as soon as the menu form appears', async () => {
    mocks.loadSnapshot.mockResolvedValueOnce(missingDay).mockResolvedValue(createdDay);
    let confirm!: () => void;
    mocks.ensureDay.mockImplementation((intent: { input: { commandId: string } }) => new Promise(resolve => {
      confirm = () => resolve({
        ok: true,
        receipt: { commandId: intent.input.commandId, seq: 11, committedAt: '2026-10-15T02:00:00.000Z', kind: 'EnsureDay', targets: { dayId: '2026-10-20' }, result: {} },
      });
    }));
    render(<App />);
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(await screen.findByRole('button', { name: '建立空白營業日' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '學生' })).toBeDisabled());
    fireEvent.keyDown(window, { key: 'F4' });
    expect(screen.getByRole('button', { name: '菜單與開帳' })).toHaveAttribute('aria-current', 'page');

    const pressed = atFirstCommit(
      () => screen.queryByRole('button', { name: '儲存菜單' }) !== null,
      () => fireEvent.keyDown(window, { key: 'F4' }),
    );
    confirm();
    await pressed();
    expect(await screen.findByRole('button', { name: '新增供應商' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: '今日設定' })).toBeNull();
  });
});
