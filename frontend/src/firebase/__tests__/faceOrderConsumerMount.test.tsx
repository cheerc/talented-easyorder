import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Firestore } from 'firebase/firestore';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FACE_EVENT_TTL_MS,
  FACE_HEARTBEAT_INTERVAL_MS,
  FACE_LIVE_PENDING_LIMIT,
  FACE_ORDER_NOTE,
  FACE_STATION_FRESH_MS,
  FACE_SWEEP_INTERVAL_MS,
  computeFaceStudentFingerprint,
  faceCommandIds,
  type FaceBindingRecord,
  type FaceDeviceRecord,
  type FaceOrderEventRecord,
  type FaceStationRecord,
} from '../../domain/faceBridge';
import type { CommandReceipt, CommandResult } from '../../domain/cloudCommands';
import type { CloudOrderSnapshot } from '../cloudOrderRepository';
import { FaceBridgeRepositoryError, type FaceEventPage, type SubscribePendingEventsInput } from '../faceBridgeRepository';

interface FakeLockEntry {
  name: string;
  signal?: AbortSignal;
  callback: (lock: { name: string; mode: 'exclusive' } | null) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function createFakeLockManager() {
  const held = new Set<string>();
  const queues = new Map<string, FakeLockEntry[]>();
  let grants = 0;
  let releases = 0;

  const abortErr = () => {
    const err = new Error('Lock request aborted');
    err.name = 'AbortError';
    return err;
  };

  const pump = (name: string) => {
    if (held.has(name)) return;
    const queue = queues.get(name);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal?.aborted) {
        next.reject(abortErr());
        continue;
      }
      held.add(name);
      grants += 1;
      Promise.resolve()
        .then(() => next.callback({ name, mode: 'exclusive' }))
        .then(
          result => {
            held.delete(name);
            releases += 1;
            next.resolve(result);
            pump(name);
          },
          error => {
            held.delete(name);
            releases += 1;
            next.reject(error);
            pump(name);
          },
        );
      return;
    }
  };

  const manager = {
    request(
      name: string,
      optionsOrCallback:
        | { mode?: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal }
        | ((lock: { name: string; mode: 'exclusive' } | null) => Promise<unknown>),
      maybeCallback?: (lock: { name: string; mode: 'exclusive' } | null) => Promise<unknown>,
    ): Promise<unknown> {
      const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;

      if (options.ifAvailable) {
        if (held.has(name)) {
          return Promise.resolve().then(() => callback(null));
        }
        held.add(name);
        grants += 1;
        return Promise.resolve()
          .then(() => callback({ name, mode: 'exclusive' }))
          .finally(() => {
            held.delete(name);
            releases += 1;
            pump(name);
          });
      }

      if (options.signal?.aborted) {
        return Promise.reject(abortErr());
      }

      return new Promise((resolve, reject) => {
        const entry: FakeLockEntry = { name, signal: options.signal, callback, resolve, reject };
        const queue = queues.get(name) ?? [];
        queue.push(entry);
        queues.set(name, queue);

        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            const list = queues.get(name);
            if (!list) return;
            const idx = list.indexOf(entry);
            if (idx >= 0) {
              list.splice(idx, 1);
              reject(abortErr());
            }
          }, { once: true });
        }

        pump(name);
      });
    },
    isHeld: (name: string) => held.has(name),
    stats: () => ({ grants, releases }),
  };

  return manager;
}

const mocks = vi.hoisted(() => {
  const db = { app: { name: '[DEFAULT]', options: { projectId: 'demo-easyorder' } } } as unknown as Firestore;
  return {
    db,
    firebase: {
      fbError: null as string | null,
      fb: { auth: {}, db },
      access: { ok: true as const, profile: { uid: 'uid-a', email: 'a@talented.com.tw' } },
      lease: { holderUid: 'uid-a', isKnown: true, isHolder: true, epoch: 1, updatedAt: new Date(), isExpired: false },
      autoSignOutDue: false,
      noteAutoSignOut: vi.fn(),
    },
    dataHead: { current: null as { seq: number; lastCommandId: string | null; datasetId: string; targets: Record<string, unknown> } | null },
    pendingRecords: [] as Array<{ commandId: string; datasetId: string; uid: string }>,
    journalListeners: [] as Array<(source: string) => void>,
    getPendingRecoveryContext: vi.fn(),
    confirmPendingPage: vi.fn(),
    readCommand: vi.fn(),
    createOrder: vi.fn(),
    loadOrderSnapshot: vi.fn(),
    refreshFromHead: vi.fn(),
    readLedger: vi.fn(),
    listCloudStudents: vi.fn(),
    listBindings: vi.fn(),
    readBinding: vi.fn(),
    readDevice: vi.fn(),
    readStation: vi.fn(),
    readOrderEvent: vi.fn(),
    readDayForFaceOrder: vi.fn(),
    readStudentForFaceOrder: vi.fn(),
    readDataHeadForFaceOrder: vi.fn(),
    readStudentDayOrders: vi.fn(),
    readStudentBindings: vi.fn(),
    writeHeartbeat: vi.fn(),
    claimOrderEvent: vi.fn(),
    writeEventResult: vi.fn(),
    subscribePendingEvents: vi.fn(),
    listPendingEventsPage: vi.fn(),
    listSweepEventsPage: vi.fn(),
    listTodayRecentEvents: vi.fn(),
    pendingSubscribers: [] as Array<{
      input: SubscribePendingEventsInput;
      onPage: (page: FaceEventPage) => void;
      onError: (err: FaceBridgeRepositoryError) => void;
      unsubscribed: boolean;
    }>,
    serverNowMs: Date.parse('2026-12-06T04:00:00.000Z'),
  };
});

vi.mock('../../appMode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../appMode')>()),
  validateAppModeConfig: () => ({ ok: true as const }),
}));

vi.mock('../../providers/FirebaseProvider', () => ({
  FirebaseProvider: ({ children }: { children: ReactNode }) => children,
  useFirebaseOptional: () => mocks.firebase,
  useDataHead: () => mocks.dataHead.current,
}));

vi.mock('../../hooks/useFirebase', () => ({
  useFirebase: () => mocks.firebase,
}));

vi.mock('../../auth/AuthGate', () => ({
  AuthGate: ({ children }: { children: ReactNode }) => (
    mocks.firebase.lease.isHolder ? children : <div data-testid="auth-gate-blocked">blocked</div>
  ),
}));

vi.mock('../../components/cloud/CloudStudentsPage', () => ({
  CloudStudentsPage: () => <section aria-label="students stub" />,
}));

vi.mock('../../components/cloud/CloudDayVendorsPage', () => ({
  CloudDayVendorsPage: () => <section aria-label="day-vendors stub" />,
}));

vi.mock('../cloudRecoveryReader', () => ({
  getCloudRecoveryReader: () => ({ assertCurrent: vi.fn() }),
}));

vi.mock('firebase/auth', () => ({
  getAuth: () => ({
    currentUser: {
      uid: mocks.firebase.access.profile.uid,
      email: mocks.firebase.access.profile.email,
      emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    },
  }),
}));

vi.mock('../cloudPendingJournal', async importOriginal => {
  const actual = await importOriginal<typeof import('../cloudPendingJournal')>();
  return {
    ...actual,
    cloudPendingJournalForRepository: () => ({
      namespace: 'test-journal',
      migrateLegacyOrderSlot: vi.fn(async () => 'empty'),
      readAll: vi.fn(async () => ({
        records: [...mocks.pendingRecords],
        total: mocks.pendingRecords.length,
        complete: true as const,
      })),
      removeIf: vi.fn(async (record: { commandId: string }, guard?: () => boolean) => {
        if (guard && !guard()) return false;
        const idx = mocks.pendingRecords.findIndex(item => item.commandId === record.commandId);
        if (idx < 0) return false;
        mocks.pendingRecords.splice(idx, 1);
        return true;
      }),
      dismiss: vi.fn(async (record: { commandId: string }, guard?: () => boolean) => {
        if (guard && !guard()) return false;
        const idx = mocks.pendingRecords.findIndex(item => item.commandId === record.commandId);
        if (idx < 0) return false;
        mocks.pendingRecords.splice(idx, 1);
        return true;
      }),
      subscribe: vi.fn((listener: (source: string) => void) => {
        mocks.journalListeners.push(listener);
        return () => {
          mocks.journalListeners = mocks.journalListeners.filter(item => item !== listener);
        };
      }),
      isInFlight: vi.fn(() => false),
      put: vi.fn(async () => undefined),
      registerInFlight: vi.fn(() => () => undefined),
    }),
  };
});

vi.mock('../cloudCommandRepository', () => ({
  createCloudCommandRepository: () => ({
    getPendingRecoveryContext: mocks.getPendingRecoveryContext,
    confirmPendingPage: mocks.confirmPendingPage,
    readCommand: mocks.readCommand,
  }),
}));

vi.mock('../cloudOrderRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../cloudOrderRepository')>();
  return {
    ...actual,
    createCloudOrderRepository: () => ({
      createOrder: mocks.createOrder,
      readCommand: mocks.readCommand,
      getPendingRecoveryContext: mocks.getPendingRecoveryContext,
      loadSnapshot: mocks.loadOrderSnapshot,
      refreshFromHead: mocks.refreshFromHead,
      confirmPendingIntent: vi.fn(async () => ({ status: 'not-found' })),
      cleanupConfirmedIntent: vi.fn(async () => true),
      createPayment: vi.fn(),
      createCashMovement: vi.fn(),
      createRefund: vi.fn(),
      mutateTransaction: vi.fn(),
    }),
  };
});

vi.mock('../cloudDayCloseRepository', () => ({
  createCloudLedgerReader: () => ({ read: mocks.readLedger }),
  isBackfilled: () => false,
}));

vi.mock('../cloudStudentRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../cloudStudentRepository')>();
  return {
    ...actual,
    listCloudStudents: mocks.listCloudStudents,
  };
});

vi.mock('../faceBridgeRepository', async importOriginal => {
  const actual = await importOriginal<typeof import('../faceBridgeRepository')>();
  return {
    ...actual,
    createFaceBridgeRepository: () => ({
      listBindings: mocks.listBindings,
      readBinding: mocks.readBinding,
      bindEnrollment: vi.fn(),
      unbindBinding: vi.fn(),
      removeBinding: vi.fn(),
      readDevice: mocks.readDevice,
      readStation: mocks.readStation,
      readOrderEvent: mocks.readOrderEvent,
      writeHeartbeat: mocks.writeHeartbeat,
      claimOrderEvent: mocks.claimOrderEvent,
      writeEventResult: mocks.writeEventResult,
      readStudentDayOrders: mocks.readStudentDayOrders,
      readStudentBindings: mocks.readStudentBindings,
      readDayForFaceOrder: mocks.readDayForFaceOrder,
      readStudentForFaceOrder: mocks.readStudentForFaceOrder,
      readDataHeadForFaceOrder: mocks.readDataHeadForFaceOrder,
      subscribePendingEvents: mocks.subscribePendingEvents,
      listPendingEventsPage: mocks.listPendingEventsPage,
      listSweepEventsPage: mocks.listSweepEventsPage,
      listTodayRecentEvents: mocks.listTodayRecentEvents,
    }),
  };
});

import App from '../../App';

const DATASET_ID = 'demo-face-dataset';
const DEVICE_UID = 'demo-face-device-01';
const ENROLLMENT_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';
const TODAY = '2026-12-06';

function makeEventId(index: number): string {
  return `3f2b8c1e-5d47-4a9b-8e21-${String(index).padStart(12, '0')}`;
}

function makePendingEvent(eventId: string, createdAtMs: number, overrides: Partial<FaceOrderEventRecord> = {}): FaceOrderEventRecord {
  return {
    schemaVersion: 1,
    eventId,
    deviceUid: DEVICE_UID,
    enrollmentId: ENROLLMENT_ID,
    faceRevision: 1,
    bindingRevision: 2,
    action: 'order',
    createdAtIso: new Date(createdAtMs).toISOString(),
    createdAtMs,
    state: 'pending',
    claim: null,
    result: null,
    ...overrides,
  };
}

function makeOrderSnapshot(seq: number, transactions: CloudOrderSnapshot['transactions'] = []): CloudOrderSnapshot {
  return {
    datasetId: DATASET_ID,
    seq,
    today: TODAY,
    goLiveDate: '2026-12-01',
    businessDate: TODAY,
    day: {
      dayId: TODAY,
      status: 'open',
      revision: 1 + seq,
      openingCash: 1000,
      openedBy: 'uid-a',
      openedAt: '2026-12-06T00:00:00.000Z',
      menu: {
        businessDate: TODAY,
        vendorId: 'v1',
        vendorNameSnapshot: '合成便當店',
        itemName: '招牌便當',
        price: 100,
        revision: 1,
        inheritedFromDate: null,
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      totals: {
        activeTransactionCount: transactions.length,
        bentoCount: transactions.length,
        otherMealCount: 0,
        mealTotal: transactions.length * 100,
        retainedReceipts: 0,
        cashierIncome: 0,
        cashierExpense: 0,
        accountRefunds: 0,
      },
      lastSettlementRevision: 0,
      lastCommandId: '00000000-0000-4000-8000-000000000001',
      updatedAt: '2026-12-06T00:00:00.000Z',
    },
    students: [{
      studentId: STUDENT_ID,
      studentCode: '001',
      displayName: '合成學生甲',
      aliases: [],
      status: 'active',
      openingBalance: { amount: 0, asOfDate: '2026-12-01', note: '', createdAt: '2026-12-01T00:00:00.000Z' },
      currentBalance: 300 - transactions.length * 100,
      createdAt: '2026-12-01T00:00:00.000Z',
      revision: 1 + seq,
      lastCommandId: '00000000-0000-4000-8000-000000000001',
      updatedAt: '2026-12-06T00:00:00.000Z',
    }],
    transactions,
    backfill: null,
    backfillDays: [],
    backfillDaysError: null,
  };
}

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realDateNow = Date.now.bind(Date);

async function flushMicrotasks(turns = 6): Promise<void> {
  const scheduleImmediate = (globalThis as unknown as { setImmediate: (cb: () => void) => void }).setImmediate;
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => scheduleImmediate(resolve));
  }
}

async function waitUntil(assertion: () => void, timeoutMs = 5_000): Promise<void> {
  const deadline = realDateNow() + timeoutMs;
  let lastError: unknown;
  while (realDateNow() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
    }
    await act(async () => {
      await new Promise<void>(resolve => realSetTimeout(resolve, 10));
    });
  }
  assertion();
  throw lastError;
}

describe('P4 faceOrderConsumer production App mount, Web Lock, timers, pagination & F1 draft/conflict', () => {
  let originalLocks: PropertyDescriptor | undefined;
  let fakeLocks: ReturnType<typeof createFakeLockManager>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(new Date('2026-12-06T04:00:00.000Z'));
    vi.clearAllMocks();

    originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    fakeLocks = createFakeLockManager();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      writable: true,
      value: fakeLocks,
    });

    mocks.serverNowMs = Date.parse('2026-12-06T04:00:00.000Z');
    mocks.firebase.access = { ok: true, profile: { uid: 'uid-a', email: 'a@talented.com.tw' } };
    mocks.firebase.lease = { holderUid: 'uid-a', isKnown: true, isHolder: true, epoch: 1, updatedAt: new Date(), isExpired: false };
    mocks.dataHead.current = { seq: 0, lastCommandId: null, datasetId: DATASET_ID, targets: {} };
    mocks.pendingRecords = [];
    mocks.journalListeners = [];
    mocks.pendingSubscribers = [];

    mocks.getPendingRecoveryContext.mockImplementation(async (leaseEpoch: number) => ({
      uid: mocks.firebase.access.profile.uid,
      datasetId: DATASET_ID,
      leaseEpoch,
      maintenance: false,
    }));
    mocks.confirmPendingPage.mockImplementation(async (records: unknown[]) => records.map(() => ({ status: 'not-found' })));
    mocks.readCommand.mockResolvedValue(null);
    mocks.readLedger.mockResolvedValue({ today: TODAY, goLiveDate: '2026-12-01', anomalies: [], closedDays: [], seq: 0 });
    mocks.listCloudStudents.mockResolvedValue({
      students: makeOrderSnapshot(0).students,
      seq: 0,
      datasetId: DATASET_ID,
      goLiveDate: '2026-12-01',
    });
    mocks.listBindings.mockResolvedValue([]);
    mocks.readStation.mockResolvedValue(null);
    mocks.listTodayRecentEvents.mockResolvedValue([]);
    mocks.loadOrderSnapshot.mockResolvedValue(makeOrderSnapshot(0));
    mocks.refreshFromHead.mockResolvedValue(null);

    const activeDevice: FaceDeviceRecord = {
      uid: DEVICE_UID,
      email: 'face-device-01@example.test',
      active: true,
      label: 'faceorder-01',
    };
    const boundRecord: FaceBindingRecord = {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_ID,
      deviceUid: DEVICE_UID,
      label: '合成平板甲',
      codeHint: '001',
      requestedAtIso: '2026-12-06T01:00:00.000Z',
      requestedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
      faceRevision: 1,
      bindingRevision: 2,
      state: 'bound',
      decisionLeaseEpoch: 1,
      studentId: STUDENT_ID,
      studentCode: null,
      decidedAtIso: '2026-12-06T01:05:00.000Z',
      decidedAtMs: Date.parse('2026-12-06T01:05:00.000Z'),
    };

    mocks.readDevice.mockResolvedValue(activeDevice);
    mocks.readBinding.mockResolvedValue(boundRecord);
    mocks.readDataHeadForFaceOrder.mockResolvedValue({
      datasetId: DATASET_ID,
      goLiveDate: '2026-12-01',
      maintenance: false,
      seq: 0,
    });
    mocks.readDayForFaceOrder.mockResolvedValue(makeOrderSnapshot(0).day);
    mocks.readStudentForFaceOrder.mockResolvedValue(makeOrderSnapshot(0).students[0]);
    mocks.readStudentDayOrders.mockResolvedValue({ transactions: [], overflow: false });
    mocks.readStudentBindings.mockResolvedValue({ bindings: [boundRecord], overflow: false });
    mocks.writeHeartbeat.mockImplementation(async (leaseEpoch: number): Promise<FaceStationRecord> => {
      const now = mocks.serverNowMs;
      return {
        schemaVersion: 1,
        heartbeatAtIso: new Date(now).toISOString(),
        heartbeatAtMs: now,
        leaseEpoch,
      };
    });
    mocks.claimOrderEvent.mockResolvedValue({ status: 'claimed' });
    mocks.writeEventResult.mockResolvedValue({ status: 'written' });
    mocks.createOrder.mockImplementation(async (input: { commandId: string; transactionId: string; studentId: string }): Promise<CommandResult> => ({
      ok: true,
      receipt: {
        commandId: input.commandId,
        kind: 'CreateOrder',
        seq: 1,
        committedAt: new Date(mocks.serverNowMs).toISOString(),
        targets: { transactionId: input.transactionId, studentId: input.studentId },
        result: { head: { datasetId: DATASET_ID } },
      },
    }));
    mocks.subscribePendingEvents.mockImplementation((
      input: SubscribePendingEventsInput,
      onPage: (page: FaceEventPage) => void,
      onError: (err: FaceBridgeRepositoryError) => void,
    ) => {
      const entry = { input, onPage, onError, unsubscribed: false };
      mocks.pendingSubscribers.push(entry);
      return () => { entry.unsubscribed = true; };
    });
    mocks.listPendingEventsPage.mockResolvedValue({ events: [], nextCursor: null, hasMore: false });
    mocks.listSweepEventsPage.mockResolvedValue({ events: [], nextCursor: null, hasMore: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalLocks) {
      Object.defineProperty(navigator, 'locks', originalLocks);
    } else {
      delete (navigator as unknown as { locks?: unknown }).locks;
    }
  });

  it('acquires easyorder-face-consumer Web Lock on confirmed mount, sends 20s heartbeats, and surfaces active status in UI', async () => {
    const view = render(<App />);
    await act(async () => { await flushMicrotasks(); });

    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(true);
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(1);
    expect(mocks.writeHeartbeat).toHaveBeenCalledWith(1);
    expect(mocks.pendingSubscribers).toHaveLength(1);

    // Advance 20s -> second heartbeat
    mocks.serverNowMs += FACE_HEARTBEAT_INTERVAL_MS;
    await act(async () => {
      vi.advanceTimersByTime(FACE_HEARTBEAT_INTERVAL_MS);
      await flushMicrotasks();
    });
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(2);

    // Open F3 > 刷臉平板 and verify live status bar shows active + latest heartbeat time
    fireEvent.keyDown(window, { key: 'F3' });
    const nav = screen.getByRole('navigation', { name: '今日設定' });
    fireEvent.click(within(nav).getByRole('button', { name: '刷臉平板' }));
    await act(async () => { await flushMicrotasks(); });

    const statusRegion = screen.getByRole('region', { name: '刷臉訂餐處理狀態' });
    expect(within(statusRegion).getByText('本分頁處理中')).toBeVisible();
    expect(within(statusRegion).getByText(/2026-12-06 12:00:20/)).toBeVisible();

    // Unmount stops timers, unsubscribes listener, and releases Web Lock
    view.unmount();
    await act(async () => { await flushMicrotasks(); });
    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(false);
    expect(mocks.pendingSubscribers[0]?.unsubscribed).toBe(true);

    mocks.serverNowMs += FACE_HEARTBEAT_INTERVAL_MS * 2;
    await act(async () => {
      vi.advanceTimersByTime(FACE_HEARTBEAT_INTERVAL_MS * 2);
      await flushMicrotasks();
    });
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(2);
  });

  it('elects only ONE of two same-account tabs and hands off Web Lock + heartbeat cleanly when the active tab unmounts', async () => {
    const tabA = render(<App />);
    await act(async () => { await flushMicrotasks(); });
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(1);
    expect(mocks.pendingSubscribers).toHaveLength(1);

    const tabB = render(<App />);
    await act(async () => { await flushMicrotasks(); });
    // Tab B must NOT send heartbeat or subscribe while Tab A holds the lock
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(1);
    expect(mocks.pendingSubscribers).toHaveLength(1);

    // Inspect Tab B's 刷臉平板 status -> 由其他分頁處理
    const navs = screen.getAllByRole('navigation', { name: '今日設定' });
    const tabBNav = navs[navs.length - 1]!;
    fireEvent.click(within(tabBNav).getByRole('button', { name: '刷臉平板' }));
    await act(async () => { await flushMicrotasks(); });
    expect(screen.getByText('由其他分頁處理')).toBeVisible();

    // Unmount Tab A -> Tab B takes over Web Lock automatically!
    mocks.serverNowMs += 5_000;
    tabA.unmount();
    await act(async () => { await flushMicrotasks(20); });

    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(true);
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(2);
    expect(mocks.pendingSubscribers).toHaveLength(2);
    expect(mocks.pendingSubscribers[0]?.unsubscribed).toBe(true);
    expect(mocks.pendingSubscribers[1]?.unsubscribed).toBe(false);
    expect(screen.getByText('本分頁處理中')).toBeVisible();

    tabB.unmount();
    await act(async () => { await flushMicrotasks(); });
    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(false);
  });

  it('fails closed when Web Locks API is unavailable (zero heartbeats, zero subscriptions, unavailable UI reason)', async () => {
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    render(<App />);
    await act(async () => { await flushMicrotasks(); });

    expect(mocks.writeHeartbeat).not.toHaveBeenCalled();
    expect(mocks.pendingSubscribers).toHaveLength(0);

    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '今日設定' })).getByRole('button', { name: '刷臉平板' }));
    await act(async () => { await flushMicrotasks(); });

    const statusRegion = screen.getByRole('region', { name: '刷臉訂餐處理狀態' });
    expect(within(statusRegion).getByText('未啟動')).toBeVisible();
    expect(statusRegion.textContent).toMatch(/不支援/);
  });

  it('stops cleanly on lease loss / scope change, ignores late callbacks, and warns when heartbeat exceeds 45s freshness window', async () => {
    const view = render(<App />);
    await act(async () => { await flushMicrotasks(); });
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(1);

    // Simulate offline heartbeat failures past the 45s freshness window (20s -> 40s -> 60s > 45s)
    mocks.writeHeartbeat.mockRejectedValue(new FaceBridgeRepositoryError('OFFLINE', '離線'));
    for (let i = 0; i < 3; i += 1) {
      mocks.serverNowMs += FACE_HEARTBEAT_INTERVAL_MS;
      await act(async () => {
        vi.advanceTimersByTime(FACE_HEARTBEAT_INTERVAL_MS);
        await flushMicrotasks();
      });
    }
    expect(FACE_HEARTBEAT_INTERVAL_MS * 3).toBeGreaterThan(FACE_STATION_FRESH_MS);

    // Switch to 刷臉平板 to observe stale heartbeat warning
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '今日設定' })).getByRole('button', { name: '刷臉平板' }));
    await act(async () => { await flushMicrotasks(); });
    expect(screen.getByRole('region', { name: '刷臉訂餐處理狀態' }).textContent).toMatch(/45 秒|心跳/);

    // Late snapshot arriving after scope epoch change must be ignored by old subscriber
    const oldSubscriber = mocks.pendingSubscribers[0]!;
    mocks.writeHeartbeat.mockImplementation(async (leaseEpoch: number) => ({
      schemaVersion: 1 as const,
      heartbeatAtIso: new Date(mocks.serverNowMs).toISOString(),
      heartbeatAtMs: mocks.serverNowMs,
      leaseEpoch,
    }));

    mocks.firebase.lease = { ...mocks.firebase.lease, epoch: 2 };
    view.rerender(<App />);
    await act(async () => { await flushMicrotasks(20); });

    expect(oldSubscriber.unsubscribed).toBe(true);
    expect(mocks.writeHeartbeat).toHaveBeenLastCalledWith(2);

    // Fire a late callback on the unsubscribed epoch-1 listener: must NOT trigger claim or createOrder!
    mocks.claimOrderEvent.mockClear();
    await act(async () => {
      oldSubscriber.onPage({
        events: [makePendingEvent(makeEventId(99), mocks.serverNowMs)],
        nextCursor: null,
        hasMore: false,
      });
      await flushMicrotasks();
    });
    expect(mocks.claimOrderEvent).not.toHaveBeenCalled();

    // Lose lease completely -> AuthGate unmounts CloudSections -> Web Lock released and no further heartbeats
    const heartbeatsBeforeLoss = mocks.writeHeartbeat.mock.calls.length;
    mocks.firebase.lease = { ...mocks.firebase.lease, isHolder: false };
    view.rerender(<App />);
    await act(async () => { await flushMicrotasks(20); });
    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(FACE_HEARTBEAT_INTERVAL_MS * 2);
      await flushMicrotasks();
    });
    expect(mocks.writeHeartbeat).toHaveBeenCalledTimes(heartbeatsBeforeLoss);
  });

  it('paginates pending events beyond 20 without starving event #21, serializes handling, and coalesces/backs off sweeps', async () => {
    render(<App />);
    await act(async () => { await flushMicrotasks(); });

    const baseMs = mocks.serverNowMs;
    const page1Events = Array.from({ length: FACE_LIVE_PENDING_LIMIT }, (_, idx) =>
      makePendingEvent(makeEventId(idx + 1), baseMs - FACE_EVENT_TTL_MS - 1_000),
    );
    const event21 = makePendingEvent(makeEventId(21), baseMs);
    const event21Ids = await faceCommandIds(event21.eventId);

    const processedOrder: string[] = [];
    let concurrentProcessing = 0;
    let maxConcurrent = 0;

    mocks.readCommand.mockImplementation(async (commandId: string): Promise<CommandReceipt | null> => {
      concurrentProcessing += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrentProcessing);
      await Promise.resolve();
      concurrentProcessing -= 1;
      if (commandId === event21Ids.commandId && mocks.createOrder.mock.calls.length > 0) {
        return {
          commandId: event21Ids.commandId,
          kind: 'CreateOrder',
          seq: 1,
          committedAt: new Date(baseMs).toISOString(),
          targets: { transactionId: event21Ids.transactionId, studentId: STUDENT_ID },
          result: { head: { datasetId: DATASET_ID } },
        };
      }
      return null;
    });
    mocks.writeEventResult.mockImplementation(async (input: { eventId: string }) => {
      processedOrder.push(input.eventId);
      return { status: 'written' };
    });

    mocks.listPendingEventsPage.mockResolvedValueOnce({
      events: [event21],
      nextCursor: { seconds: Math.floor(baseMs / 1000), nanoseconds: 0, eventId: event21.eventId },
      hasMore: false,
    });

    expect(mocks.pendingSubscribers).toHaveLength(1);
    await act(async () => {
      mocks.pendingSubscribers[0]!.onPage({
        events: page1Events,
        nextCursor: { seconds: Math.floor((baseMs - FACE_EVENT_TTL_MS - 1_000) / 1000), nanoseconds: 0, eventId: page1Events[19]!.eventId },
        hasMore: true,
      });
    });

    // Event #21 MUST have been fetched via cursor pagination and accepted without starvation!
    await waitUntil(() => {
      expect(mocks.listPendingEventsPage).toHaveBeenCalledTimes(1);
      expect(processedOrder).toContain(event21.eventId);
      expect(mocks.createOrder).toHaveBeenCalledTimes(1);
      expect(maxConcurrent).toBe(1);
    });

    // Sweep runs alternating pending / uncertain at 60s and backs off when both are empty
    mocks.listSweepEventsPage.mockClear();
    await act(async () => {
      mocks.serverNowMs += FACE_SWEEP_INTERVAL_MS;
      vi.advanceTimersByTime(FACE_SWEEP_INTERVAL_MS);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(1);
    expect(mocks.listSweepEventsPage).toHaveBeenLastCalledWith({ state: 'pending', cursor: null });

    await act(async () => {
      mocks.serverNowMs += FACE_SWEEP_INTERVAL_MS;
      vi.advanceTimersByTime(FACE_SWEEP_INTERVAL_MS);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(2);
    expect(mocks.listSweepEventsPage).toHaveBeenLastCalledWith({ state: 'uncertain', cursor: null });

    // After 2 consecutive empty sweeps, interval backs off to 120s (so 60s later does NOT sweep yet)
    await act(async () => {
      mocks.serverNowMs += FACE_SWEEP_INTERVAL_MS;
      vi.advanceTimersByTime(FACE_SWEEP_INTERVAL_MS);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(2);

    await act(async () => {
      mocks.serverNowMs += FACE_SWEEP_INTERVAL_MS;
      vi.advanceTimersByTime(FACE_SWEEP_INTERVAL_MS);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(3);
  });

  it('blocks new dispatches when hasUnresolvedPendingCommands is true while preserving receipt-only reconciliation', async () => {
    mocks.pendingRecords = [{
      commandId: 'e5555555-5555-4555-8555-555555555555',
      datasetId: DATASET_ID,
      uid: 'uid-a',
    }];
    mocks.confirmPendingPage.mockResolvedValue([{ status: 'not-found' }]);

    render(<App />);
    await act(async () => { await flushMicrotasks(20); });

    const newEvent = makePendingEvent(makeEventId(31), mocks.serverNowMs);
    const claimedEventId = makeEventId(32);
    const claimedIds = await faceCommandIds(claimedEventId);
    const claimedFp = await computeFaceStudentFingerprint(claimedEventId, STUDENT_ID);
    const claimedEvent = makePendingEvent(claimedEventId, mocks.serverNowMs - 5_000, {
      state: 'uncertain',
      claim: {
        commandId: claimedIds.commandId,
        transactionId: claimedIds.transactionId,
        studentFingerprint: claimedFp,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: 1,
        claimedAtIso: new Date(mocks.serverNowMs - 4_000).toISOString(),
        claimedAtMs: mocks.serverNowMs - 4_000,
      },
      result: {
        code: 'OUTCOME_UNKNOWN',
        commandId: null,
        transactionId: null,
        leaseEpoch: 1,
        handledAtIso: new Date(mocks.serverNowMs - 3_000).toISOString(),
        handledAtMs: mocks.serverNowMs - 3_000,
      },
    });

    mocks.readCommand.mockImplementation(async (id: string) => (
      id === claimedIds.commandId
        ? {
          commandId: claimedIds.commandId,
          kind: 'CreateOrder',
          seq: 2,
          committedAt: new Date(mocks.serverNowMs - 2_000).toISOString(),
          targets: { transactionId: claimedIds.transactionId, studentId: STUDENT_ID },
          result: { head: { datasetId: DATASET_ID } },
        }
        : null
    ));

    expect(mocks.pendingSubscribers).toHaveLength(1);
    await act(async () => {
      mocks.pendingSubscribers[0]!.onPage({
        events: [newEvent, claimedEvent],
        nextCursor: null,
        hasMore: false,
      });
    });

    // Already-claimed event with matching receipt MUST still be promoted to accepted!
    await waitUntil(() => {
      expect(mocks.writeEventResult).toHaveBeenCalledWith(expect.objectContaining({
        eventId: claimedEventId,
        state: 'accepted',
        code: 'ORDERED',
        commandId: claimedIds.commandId,
        transactionId: claimedIds.transactionId,
      }));
    });
    // Unclaimed new event MUST NOT be claimed or dispatched while recovery is unresolved
    expect(mocks.claimOrderEvent).not.toHaveBeenCalled();
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });

  it('halts consumer, releases Web Lock, and shows quota notice on QUOTA_EXCEEDED', async () => {
    render(<App />);
    await act(async () => { await flushMicrotasks(); });
    expect(mocks.pendingSubscribers).toHaveLength(1);

    mocks.writeHeartbeat.mockRejectedValueOnce(new FaceBridgeRepositoryError('QUOTA_EXCEEDED', '額度已滿'));
    mocks.serverNowMs += FACE_HEARTBEAT_INTERVAL_MS;
    await act(async () => {
      vi.advanceTimersByTime(FACE_HEARTBEAT_INTERVAL_MS);
      await flushMicrotasks(20);
    });

    expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(false);
    expect(mocks.pendingSubscribers[0]?.unsubscribed).toBe(true);

    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '今日設定' })).getByRole('button', { name: '刷臉平板' }));
    await act(async () => { await flushMicrotasks(); });
    const statusRegion = screen.getByRole('region', { name: '刷臉訂餐處理狀態' });
    expect(within(statusRegion).getByText('未啟動')).toBeVisible();
    expect(statusRegion.textContent).toMatch(/額度/);
  });

  it('preserves F1 active draft when face order advances dataHead and shows existing REVISION_CONFLICT guidance on stale submit', async () => {
    const faceTx = {
      transactionId: '97f7d09e-9445-5974-a946-c5250e4473e2',
      studentId: STUDENT_ID,
      businessDate: TODAY,
      type: 'order' as const,
      status: 'active' as const,
      mealKind: 'bento' as const,
      mealPrice: 100,
      otherItemName: null,
      paidAmount: 0,
      amount: -100,
      note: FACE_ORDER_NOTE,
      sourceDevice: 'pc' as const,
      operatorUid: 'uid-a',
      operatorEmail: 'a@talented.com.tw',
      studentNameSnapshot: '合成學生甲',
      menuNameSnapshot: '招牌便當',
      menuPriceSnapshot: 100,
      vendorIdSnapshot: 'v1',
      vendorNameSnapshot: '合成便當店',
      revision: 1,
      createdSeq: 1,
      lastCommandId: '1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8',
      createdAt: '2026-12-06T04:00:05.000Z',
      updatedAt: '2026-12-06T04:00:05.000Z',
    };
    const afterFaceSnapshot = makeOrderSnapshot(1, [faceTx]);

    const view = render(<App />);
    await act(async () => { await flushMicrotasks(); });

    // Switch to F1 counter
    fireEvent.keyDown(window, { key: 'F1' });
    await act(async () => { await flushMicrotasks(20); });
    expect(screen.getByTestId('cloud-orders-page')).toBeVisible();

    // Select student 001 and enter a draft paid amount
    fireEvent.change(screen.getByLabelText('搜尋編號、姓名或別名'), { target: { value: '001' } });
    fireEvent.click(screen.getByTestId('search-result-001'));
    const paidInput = screen.getByLabelText('實收金額（留空為 0 元）') as HTMLInputElement;
    fireEvent.change(paidInput, { target: { value: '50' } });
    expect(paidInput.value).toBe('50');

    // Face order event arrives through the mounted consumer and commits CreateOrder in background
    expect(mocks.pendingSubscribers).toHaveLength(1);
    const faceEvent = makePendingEvent('3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34', mocks.serverNowMs);
    const faceIds = await faceCommandIds(faceEvent.eventId);
    mocks.readCommand.mockImplementation(async (commandId: string): Promise<CommandReceipt | null> => (
      commandId === faceIds.commandId && mocks.createOrder.mock.calls.length > 0
        ? {
          commandId: faceIds.commandId,
          kind: 'CreateOrder',
          seq: 1,
          committedAt: new Date(mocks.serverNowMs).toISOString(),
          targets: { transactionId: faceIds.transactionId, studentId: STUDENT_ID },
          result: { head: { datasetId: DATASET_ID } },
        }
        : null
    ));
    await act(async () => {
      mocks.pendingSubscribers[0]!.onPage({
        events: [faceEvent],
        nextCursor: null,
        hasMore: false,
      });
    });
    await waitUntil(() => {
      expect(mocks.createOrder).toHaveBeenCalledTimes(1);
      expect(mocks.writeEventResult).toHaveBeenCalledWith(expect.objectContaining({
        eventId: faceEvent.eventId,
        state: 'accepted',
      }));
    });

    // Server dataHead advances seq 0 -> 1 after the face order commits
    mocks.loadOrderSnapshot.mockResolvedValue(afterFaceSnapshot);
    mocks.dataHead.current = { seq: 1, lastCommandId: faceTx.lastCommandId, datasetId: DATASET_ID, targets: {} };
    view.rerender(<App />);
    await act(async () => { await flushMicrotasks(20); });

    // Draft MUST NOT be interrupted or cleared while operator is filling the form!
    expect((screen.getByLabelText('實收金額（留空為 0 元）') as HTMLInputElement).value).toBe('50');

    // Operator submits stale draft -> REVISION_CONFLICT -> existing guidance shown, no double charge!
    mocks.createOrder.mockResolvedValueOnce({
      ok: false,
      error: { code: 'REVISION_CONFLICT', message: '版本衝突' },
    });
    fireEvent.click(screen.getByTestId('submit-order-button'));
    await act(async () => { await flushMicrotasks(30); });

    expect(screen.getByText(/已重新讀取最新資料，請確認金額後再登記/)).toBeVisible();
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('cloud-topbar-bento')[0]).toHaveTextContent('1');
  });

  it('enforces one monotonic 60s historical sweep budget across repeated recovery transitions and revisits blocked live events without extra historical sweeps', async () => {
    const recoveryRecord = {
      commandId: 'f6666666-6666-4666-8666-666666666666',
      datasetId: DATASET_ID,
      uid: 'uid-a',
    };
    mocks.pendingRecords = [{ ...recoveryRecord }];
    mocks.confirmPendingPage.mockImplementation(async (records: unknown[]) => records.map(() => ({ status: 'not-found' })));

    render(<App />);
    await act(async () => { await flushMicrotasks(20); });
    expect(mocks.pendingSubscribers).toHaveLength(1);
    mocks.listSweepEventsPage.mockClear();

    // Live event arrives while recovery is blocking -> must NOT claim/dispatch yet.
    const liveEvent = makePendingEvent(makeEventId(41), mocks.serverNowMs);
    const liveIds = await faceCommandIds(liveEvent.eventId);
    mocks.readCommand.mockImplementation(async (id: string): Promise<CommandReceipt | null> => (
      id === liveIds.commandId && mocks.createOrder.mock.calls.length > 0
        ? {
          commandId: liveIds.commandId,
          kind: 'CreateOrder',
          seq: 1,
          committedAt: new Date(mocks.serverNowMs).toISOString(),
          targets: { transactionId: liveIds.transactionId, studentId: STUDENT_ID },
          result: { head: { datasetId: DATASET_ID } },
        }
        : null
    ));
    await act(async () => {
      mocks.pendingSubscribers[0]!.onPage({
        events: [liveEvent],
        nextCursor: null,
        hasMore: false,
      });
      await flushMicrotasks(20);
    });
    expect(mocks.claimOrderEvent).not.toHaveBeenCalled();
    expect(mocks.createOrder).not.toHaveBeenCalled();

    // Trigger 10 recovery block/unblock transitions inside 30s (< 60s sweep interval):
    // First unblock must revisit the retained live event immediately, and ZERO historical sweeps may run before 60s.
    for (let i = 0; i < 10; i += 1) {
      // Unblock (records empty)
      mocks.pendingRecords = [];
      mocks.serverNowMs += 1_500;
      await act(async () => {
        vi.advanceTimersByTime(1_500);
        mocks.journalListeners[0]?.('same-tab');
        await flushMicrotasks(20);
      });
      // Re-block (records non-empty)
      mocks.pendingRecords = [{ ...recoveryRecord }];
      mocks.serverNowMs += 1_500;
      await act(async () => {
        vi.advanceTimersByTime(1_500);
        mocks.journalListeners[0]?.('same-tab');
        await flushMicrotasks(20);
      });
    }
    // Clear recovery at t = 30s
    mocks.pendingRecords = [];
    await act(async () => {
      mocks.journalListeners[0]?.('same-tab');
      await flushMicrotasks(20);
    });

    // Inside the first 60s monotonic window: ZERO historical sweeps allowed,
    // AND the retained blocked live event MUST have been revisited and accepted on unblock!
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(0);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    expect(mocks.writeEventResult).toHaveBeenCalledWith(expect.objectContaining({
      eventId: liveEvent.eventId,
      state: 'accepted',
    }));

    // Advance remaining 30s to reach t = 60s -> exactly 1 sweep allowed.
    mocks.serverNowMs += 30_000;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(1);
    expect(mocks.listSweepEventsPage).toHaveBeenLastCalledWith({ state: 'pending', cursor: null });

    // Recovery transition at t = 90s must NOT trigger an early second sweep.
    mocks.serverNowMs += 30_000;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      mocks.pendingRecords = [{ ...recoveryRecord }];
      mocks.journalListeners[0]?.('same-tab');
      await flushMicrotasks(20);
      mocks.pendingRecords = [];
      mocks.journalListeners[0]?.('same-tab');
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(1);

    // Reach t = 120s -> second empty sweep runs (alternating uncertain), backoff doubles to 120s.
    mocks.serverNowMs += 30_000;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(2);
    expect(mocks.listSweepEventsPage).toHaveBeenLastCalledWith({ state: 'uncertain', cursor: null });

    // Recovery unblock at t = 150s and advancing to t = 180s must preserve 120s idle backoff (still 2 sweeps).
    mocks.serverNowMs += 30_000;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      mocks.pendingRecords = [{ ...recoveryRecord }];
      mocks.journalListeners[0]?.('same-tab');
      await flushMicrotasks(20);
      mocks.pendingRecords = [];
      mocks.journalListeners[0]?.('same-tab');
      await flushMicrotasks(20);
    });
    mocks.serverNowMs += 30_000;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(2);

    // Reach t = 240s -> 3rd sweep runs on schedule.
    mocks.serverNowMs += 60_000;
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks(20);
    });
    expect(mocks.listSweepEventsPage).toHaveBeenCalledTimes(3);
  });

  it('blocks FaceOrder dispatch on previous-UID not-found record until active operator explicitly dismisses it', async () => {
    mocks.firebase.access = { ok: true, profile: { uid: 'uid-b', email: 'b@talented.com.tw' } };
    mocks.firebase.lease = { holderUid: 'uid-b', isKnown: true, isHolder: true, epoch: 2, updatedAt: new Date(), isExpired: false };
    mocks.pendingRecords = [{
      commandId: 'a7777777-7777-4777-8777-777777777777',
      datasetId: DATASET_ID,
      uid: 'uid-a',
    }];
    mocks.confirmPendingPage.mockResolvedValue([{ status: 'not-found' }]);

    render(<App />);
    await act(async () => { await flushMicrotasks(20); });
    expect(mocks.pendingSubscribers).toHaveLength(1);
    mocks.listSweepEventsPage.mockClear();

    const liveEvent = makePendingEvent(makeEventId(51), mocks.serverNowMs);
    const liveIds = await faceCommandIds(liveEvent.eventId);
    mocks.readCommand.mockImplementation(async (id: string): Promise<CommandReceipt | null> => (
      id === liveIds.commandId && mocks.createOrder.mock.calls.length > 0
        ? {
          commandId: liveIds.commandId,
          kind: 'CreateOrder',
          seq: 1,
          committedAt: new Date(mocks.serverNowMs).toISOString(),
          targets: { transactionId: liveIds.transactionId, studentId: STUDENT_ID },
          result: { head: { datasetId: DATASET_ID } },
        }
        : null
    ));

    await act(async () => {
      mocks.pendingSubscribers[0]!.onPage({
        events: [liveEvent],
        nextCursor: null,
        hasMore: false,
      });
      await flushMicrotasks(20);
    });
    // Blocked by operator-a's unresolved not-found record
    expect(mocks.claimOrderEvent).not.toHaveBeenCalled();
    expect(mocks.createOrder).not.toHaveBeenCalled();

    // Operator B explicitly clicks 清除此紀錄 after manual verification -> unblocks consumer!
    const dismissButton = screen.getByRole('button', { name: '清除此紀錄' });
    expect(dismissButton).toBeEnabled();
    fireEvent.click(dismissButton);

    await waitUntil(() => {
      expect(mocks.pendingRecords).toEqual([]);
      expect(mocks.createOrder).toHaveBeenCalledTimes(1);
      expect(mocks.writeEventResult).toHaveBeenCalledWith(expect.objectContaining({
        eventId: liveEvent.eventId,
        state: 'accepted',
      }));
    });
    // Unblocking must NOT burn historical sweep budget either.
    expect(mocks.listSweepEventsPage).not.toHaveBeenCalled();
  });

  it('does not write a durable claim or dispatch if stopped or scope changes while async student fingerprint is in flight', async () => {
    const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let releaseFingerprint: (() => void) | null = null;
    let fingerprintPaused = false;
    const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(
      (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        const algoName = typeof algorithm === 'string' ? algorithm : algorithm.name;
        if (algoName.toUpperCase() === 'SHA-256') {
          fingerprintPaused = true;
          return new Promise<ArrayBuffer>((resolve, reject) => {
            releaseFingerprint = () => {
              originalDigest(algorithm, data).then(resolve, reject);
            };
          });
        }
        return originalDigest(algorithm, data);
      },
    );

    try {
      const view = render(<App />);
      await act(async () => { await flushMicrotasks(20); });
      expect(mocks.pendingSubscribers).toHaveLength(1);

      const liveEvent = makePendingEvent(makeEventId(61), mocks.serverNowMs);
      await act(async () => {
        mocks.pendingSubscribers[0]!.onPage({
          events: [liveEvent],
          nextCursor: null,
          hasMore: false,
        });
      });

      await waitUntil(() => {
        expect(fingerprintPaused).toBe(true);
      });
      expect(mocks.claimOrderEvent).not.toHaveBeenCalled();

      // Unmount / stop runner and release Web Lock while computeFaceStudentFingerprint is still awaiting!
      view.unmount();
      await act(async () => { await flushMicrotasks(20); });
      expect(fakeLocks.isHeld('easyorder-face-consumer')).toBe(false);

      // Now resume the deferred SHA-256 fingerprint -> MUST NOT write claim or dispatch createOrder!
      await act(async () => {
        releaseFingerprint?.();
        await flushMicrotasks(30);
      });
      expect(mocks.claimOrderEvent).not.toHaveBeenCalled();
      expect(mocks.createOrder).not.toHaveBeenCalled();

      // Also verify lease-epoch scope change while SHA-256 fingerprint is in flight prevents stale claim!
      fingerprintPaused = false;
      releaseFingerprint = null;
      const view2 = render(<App />);
      await act(async () => { await flushMicrotasks(20); });
      const activeSub = mocks.pendingSubscribers.at(-1)!;
      const liveEvent2 = makePendingEvent(makeEventId(62), mocks.serverNowMs);
      await act(async () => {
        activeSub.onPage({
          events: [liveEvent2],
          nextCursor: null,
          hasMore: false,
        });
      });
      await waitUntil(() => {
        expect(fingerprintPaused).toBe(true);
      });

      // Change lease epoch 1 -> 2 while fingerprint is paused
      mocks.firebase.lease = { ...mocks.firebase.lease, epoch: 2 };
      view2.rerender(<App />);
      await act(async () => { await flushMicrotasks(20); });

      await act(async () => {
        releaseFingerprint?.();
        await flushMicrotasks(30);
      });
      expect(mocks.claimOrderEvent).not.toHaveBeenCalled();
      expect(mocks.createOrder).not.toHaveBeenCalled();
      view2.unmount();
    } finally {
      digestSpy.mockRestore();
    }
  });
});
