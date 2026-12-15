import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import React from 'react';
import type { OperatorAccess } from '../../firebase/authService';
import type { ActiveLeaseState } from '../../firebase/activeAccountLease';

const leaseMocks = vi.hoisted(() => ({
  readLeaseTakerEmail: vi.fn(),
  acquireLease: vi.fn(),
  getLeaseStatus: vi.fn(),
  releaseLease: vi.fn(),
  renewLease: vi.fn(),
  subscribeLease: vi.fn((...args: [unknown, string | null, (state: ActiveLeaseState) => void]) => {
    void args;
    return vi.fn();
  }),
  startLeaseHeartbeat: vi.fn((...args: [unknown, string, () => number, (reason: string) => void]) => {
    void args;
    return vi.fn();
  }),
}));

// Mock Firebase modules before importing
vi.mock('../../firebase/firebaseApp', () => ({
  ensureFirebaseInitialized: vi.fn(),
  isFirebaseConfigured: vi.fn(),
}));
vi.mock('../../firebase/authService', () => ({
  subscribeOperatorAccess: vi.fn(),
}));
vi.mock('../../firebase/activeAccountLease', () => ({
  readLeaseTakerEmail: leaseMocks.readLeaseTakerEmail,
  acquireLease: leaseMocks.acquireLease,
  getLeaseStatus: leaseMocks.getLeaseStatus,
  releaseLease: leaseMocks.releaseLease,
  renewLease: leaseMocks.renewLease,
  subscribeLease: leaseMocks.subscribeLease,
  startLeaseHeartbeat: leaseMocks.startLeaseHeartbeat,
  TAB_RETURN_RECHECK_AFTER_MS: 60_000,
  defaultLeaseState: {
    holderUid: null,
    epoch: 0,
    updatedAt: null,
    isKnown: false,
    isHolder: false,
    isExpired: false,
  },
}));
const headMocks = vi.hoisted(() => ({
  subscribeDataHead: vi.fn((...args: [unknown, (head: unknown) => void]) => {
    void args;
    return vi.fn();
  }),
}));
vi.mock('../../firebase/dataHeadWatch', () => ({ subscribeDataHead: headMocks.subscribeDataHead }));
// #691 P9: the real values are eight hours and 30 seconds (checked in useAutoSignOut.test.tsx); these tests run on real timers.
vi.mock('../../auth/autoSignOut', async importOriginal => ({
  ...await importOriginal<typeof import('../../auth/autoSignOut')>(),
  AUTO_SIGN_OUT_MS: 600,
  AUTO_SIGN_OUT_CHECK_MS: 20,
}));
vi.mock('../../store/clearSensitivePosData', () => ({ clearSensitivePosData: vi.fn().mockResolvedValue(undefined) }));

import { FirebaseProvider, useFirebase } from '../FirebaseProvider';
import { ensureFirebaseInitialized, isFirebaseConfigured } from '../../firebase/firebaseApp';
import { subscribeOperatorAccess } from '../../firebase/authService';
import { clearSensitivePosData } from '../../store/clearSensitivePosData';

const mockEnsure = vi.mocked(ensureFirebaseInitialized);
const mockIsConfigured = vi.mocked(isFirebaseConfigured);
const mockSubscribe = vi.mocked(subscribeOperatorAccess);
const mockClearSensitivePosData = vi.mocked(clearSensitivePosData);

function wrapper({ children }: { children: ReactNode }) {
  return React.createElement(FirebaseProvider, null, children);
}

/**
 * 平板閒置斷線: the counter PC stays open all evening with nobody touching it. When one lease renewal cannot reach the
 * server, the page masks itself (fail closed). It must then find its way back by itself once the server answers again,
 * without anyone switching tabs or reloading — the server and Rules stay the only authority on who holds the lease.
 */
describe('lease recovery after a connection loss, without a tab switch or reload', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  const ownLease = (epoch: number, isExpired = false) => ({
    holderUid: 'op-1', epoch, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired,
  });
  const unknownState = {
    holderUid: null, epoch: 0, updatedAt: null, isKnown: false, isHolder: false, isExpired: false, error: '無法從伺服器讀取登入狀態',
  };
  const acquired = (epoch: number) => ({ status: 'acquired', holderUid: 'op-1', epoch, updatedAt: new Date() });
  const offlineLost = { status: 'lost', message: '目前無法連線確認登入仍有效', offline: true };
  const refused = { status: 'lost', message: '無法確認登入仍有效，這個頁面已停止操作。請重新登入。' };
  let nowMs = 0;

  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  async function renderProvider() {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    const heartbeatLostCallbacks: Array<(reason: string) => void> = [];
    leaseMocks.startLeaseHeartbeat.mockImplementation((_db, _uid, _getEpoch, onLost) => {
      heartbeatLostCallbacks.push(onLost);
      return vi.fn();
    });
    const hook = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    return {
      hook,
      leaseCallback: () => leaseCallback!,
      heartbeatLost: (reason: string) => heartbeatLostCallbacks[heartbeatLostCallbacks.length - 1]!(reason),
    };
  }

  async function confirmedHolder() {
    leaseMocks.renewLease.mockResolvedValueOnce(acquired(1));
    const rendered = await renderProvider();
    await act(async () => { rendered.leaseCallback()(ownLease(1)); });
    await waitFor(() => expect(rendered.hook.result.current.lease.isHolder).toBe(true));
    return rendered;
  }

  /** The heartbeat reports a loss while the server cannot be read: the page masks itself, as before this change. */
  async function maskedAfterConnectionLoss() {
    const rendered = await confirmedHolder();
    await act(async () => { rendered.heartbeatLost('目前無法連線確認登入仍有效'); });
    await waitFor(() => expect(rendered.hook.result.current.lease).toMatchObject({ isKnown: false, isHolder: false }));
    leaseMocks.renewLease.mockClear();
    leaseMocks.acquireLease.mockClear();
    leaseMocks.getLeaseStatus.mockClear();
    mockClearSensitivePosData.mockClear();
    return rendered;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue(unknownState);
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset().mockResolvedValue(offlineLost);
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
    nowMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('R1: the server answers again with our own lease still valid → renews the same lease and is the holder again, no new login', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1));
    leaseMocks.renewLease.mockResolvedValue(acquired(1));

    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isKnown: true, isHolder: true }));
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(leaseMocks.renewLease).toHaveBeenCalledWith(services.db, 'op-1', 1);
  });

  it('R2: the server answers again with our own lease expired and untouched → one re-acquire of the next epoch', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1, true));
    leaseMocks.renewLease.mockResolvedValue(refused);
    leaseMocks.acquireLease.mockResolvedValue(acquired(2));

    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true }));
    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(leaseMocks.acquireLease).toHaveBeenCalledWith(services.db, 'op-1', 1, 'op-1@example.com');
  });

  it('R3: the browser saying it is back online re-checks at once, without waiting for the next scheduled check', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1));
    leaseMocks.renewLease.mockResolvedValue(acquired(1));

    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ epoch: 1, isHolder: true }));
  });

  it('R4: the server shows someone else holds the lease → no renew or acquire; shows that holder and stops checking', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue({
      holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
    });

    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-2', epoch: 2, isHolder: false }));
    const reads = leaseMocks.getLeaseStatus.mock.calls.length;
    await advance(30 * 60_000);
    expect(leaseMocks.getLeaseStatus).toHaveBeenCalledTimes(reads);
    expect(leaseMocks.renewLease).not.toHaveBeenCalled();
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
  });

  it('R5: while the server stays unreadable it only reads, at a slowing pace, and never writes', async () => {
    const { hook } = await maskedAfterConnectionLoss();

    await advance(30 * 60_000);
    const reads = leaseMocks.getLeaseStatus.mock.calls.length;
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(reads).toBeLessThanOrEqual(15);
    expect(leaseMocks.renewLease).not.toHaveBeenCalled();
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(hook.result.current.lease.isHolder).toBe(false);
  });

  it('R6: a background re-check after a long absence that cannot reach the server also recovers later by itself', async () => {
    const { hook } = await confirmedHolder();
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1));
    leaseMocks.renewLease.mockResolvedValue(acquired(1));
    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ epoch: 1, isHolder: true }));
  });

  it('R7: when the server keeps refusing our own lease, it stops after a few tries instead of writing forever', async () => {
    await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1, true));
    leaseMocks.renewLease.mockResolvedValue(refused);
    leaseMocks.acquireLease.mockResolvedValue({ status: 'lost', message: '登入失敗' });

    await advance(3 * 60 * 60_000);
    const writes = leaseMocks.renewLease.mock.calls.length + leaseMocks.acquireLease.mock.calls.length;
    expect(writes).toBeGreaterThan(0);
    expect(writes).toBeLessThanOrEqual(10);
  });

  it('R9: a network drop after a successful read (renew cannot reach the server) is not a refusal: it keeps trying and recovers', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1));
    leaseMocks.renewLease.mockResolvedValue(offlineLost);

    await advance(10 * 60_000);
    expect(leaseMocks.renewLease.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(hook.result.current.lease.isHolder).toBe(false);

    leaseMocks.renewLease.mockResolvedValue(acquired(1));
    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ epoch: 1, isHolder: true }));
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
  });

  it('R10: an expired own lease whose re-acquire keeps losing the network is retried too, and recovers once it goes through', async () => {
    const { hook } = await maskedAfterConnectionLoss();
    leaseMocks.getLeaseStatus.mockResolvedValue(ownLease(1, true));
    leaseMocks.renewLease.mockResolvedValue(refused);
    leaseMocks.acquireLease.mockResolvedValue({ status: 'lost', message: '目前無法連線', offline: true });

    await advance(10 * 60_000);
    expect(leaseMocks.acquireLease.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(hook.result.current.lease.isHolder).toBe(false);

    leaseMocks.acquireLease.mockResolvedValue(acquired(2));
    await advance(5 * 60_000);
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ epoch: 2, isHolder: true }));
  });

  it('R8: a tab that never held the lease does not start checking or taking it by itself', async () => {
    const { hook, leaseCallback } = await renderProvider();
    await act(async () => {
      leaseCallback()({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await advance(30 * 60_000);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(leaseMocks.getLeaseStatus).not.toHaveBeenCalled();
    expect(leaseMocks.renewLease).not.toHaveBeenCalled();
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(hook.result.current.lease.isHolder).toBe(false);
  });
});
