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

import { FirebaseProvider, useDataHead, useFirebase } from '../FirebaseProvider';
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

describe('#331 — FirebaseProvider lifecycle tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: Firebase is configured
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue({
      holderUid: null, epoch: 0, updatedAt: null, isKnown: false, isHolder: false, isExpired: false,
    });
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
  });

  it('provides initial state: fb=null, fbError=null, access=signed_out', () => {
    // Never resolve ensureFirebaseInitialized
    mockEnsure.mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useFirebase(), { wrapper });

    expect(result.current.fb).toBeNull();
    expect(result.current.fbError).toBeNull();
    expect(result.current.access).toEqual({ ok: false, reason: 'signed_out' });
  });

  it('sets fb when ensureFirebaseInitialized resolves', async () => {
    const mockServices = {
      app: {} as Record<string, unknown>,
      auth: { currentUser: null } as Record<string, unknown>,
      db: {} as Record<string, unknown>,
    };
    mockEnsure.mockResolvedValue(mockServices as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    mockSubscribe.mockReturnValue(() => {});

    const { result } = renderHook(() => useFirebase(), { wrapper });

    await waitFor(() => {
      expect(result.current.fb).not.toBeNull();
    });

    expect(result.current.fb).toBe(mockServices);
    expect(result.current.fbError).toBeNull();
  });

  it('sets fbError when ensureFirebaseInitialized rejects', async () => {
    mockEnsure.mockRejectedValue(new Error('Missing Firebase env var: VITE_FIREBASE_API_KEY'));

    const { result } = renderHook(() => useFirebase(), { wrapper });

    await waitFor(() => {
      expect(result.current.fbError).not.toBeNull();
    });

    expect(result.current.fbError).toBe('Missing Firebase env var: VITE_FIREBASE_API_KEY');
    expect(result.current.fb).toBeNull();
  });

  it('#684: the blocked old-cache notice names no engineering term and still says what to do', async () => {
    let notifyBlocked: (() => void) | undefined;
    mockEnsure.mockImplementation(((_env: unknown, options?: { onFirestoreCleanupBlocked?: () => void }) => {
      notifyBlocked = options?.onFirestoreCleanupBlocked;
      return new Promise(() => {});
    }) as unknown as typeof ensureFirebaseInitialized);

    const { result } = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(notifyBlocked).toBeDefined());
    act(() => notifyBlocked?.());

    expect(result.current.fbError).not.toMatch(/Firestore/i);
    expect(result.current.fbError).toContain('請關閉其他 EasyOrder 分頁後再重新載入');
  });

  it('subscribes to operator access after init', async () => {
    const mockServices = {
      app: {} as Record<string, unknown>,
      auth: { currentUser: null } as Record<string, unknown>,
      db: {} as Record<string, unknown>,
    };
    mockEnsure.mockResolvedValue(mockServices as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);

    let capturedCallback: ((access: OperatorAccess) => void) | null = null;
    const mockUnsub = vi.fn();
    mockSubscribe.mockImplementation((_auth, _db, cb) => {
      capturedCallback = cb;
      return mockUnsub;
    });

    const { result } = renderHook(() => useFirebase(), { wrapper });

    await waitFor(() => {
      expect(mockSubscribe).toHaveBeenCalled();
    });

    // Simulate access granted
    const access: OperatorAccess = {
      ok: true,
      profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' },
    };
    await act(async () => {
      capturedCallback!(access);
    });

    expect(result.current.access).toEqual(access);
  });

  it('does not publish an acquire result after the authenticated UID changes', async () => {
    const mockServices = {
      app: {} as Record<string, unknown>,
      auth: { currentUser: null } as Record<string, unknown>,
      db: {} as Record<string, unknown>,
    };
    mockEnsure.mockResolvedValue(mockServices as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);

    let capturedCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, cb) => {
      capturedCallback = cb;
      return () => {};
    });

    let resolveServerRead!: (value: {
      holderUid: string | null;
      epoch: number;
      updatedAt: Date | null;
      isKnown: boolean;
      isHolder: boolean;
      isExpired: boolean;
    }) => void;
    leaseMocks.getLeaseStatus.mockReturnValueOnce(new Promise(resolve => { resolveServerRead = resolve; }));

    const { result } = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(capturedCallback).not.toBeNull());

    const firstAccess: OperatorAccess = {
      ok: true,
      profile: { uid: 'uid-first', email: 'first@example.com', displayName: 'First' },
    };
    const nextAccess: OperatorAccess = {
      ok: true,
      profile: { uid: 'uid-next', email: 'next@example.com', displayName: 'Next' },
    };
    await act(async () => { capturedCallback!(firstAccess); });

    const pendingAcquire = result.current.acquireLease();
    await act(async () => { capturedCallback!(nextAccess); });
    resolveServerRead({
      holderUid: null, epoch: 0, updatedAt: null, isKnown: true, isHolder: false, isExpired: true,
    });

    await expect(pendingAcquire).resolves.toEqual({
      status: 'lost', message: '帳號或登入狀態已變更，請重新確認',
    });
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(result.current.access).toEqual(nextAccess);
    expect(result.current.lease.isHolder).toBe(false);
  });

  it('retains confirmed holder state across ignored pending snapshots and clears only on server-confirmed loss', async () => {
    const mockServices = {
      app: {} as Record<string, unknown>,
      auth: { currentUser: null } as Record<string, unknown>,
      db: {} as Record<string, unknown>,
    };
    mockEnsure.mockResolvedValue(mockServices as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);

    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => {
      accessCallback = callback;
      return vi.fn();
    });

    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => {
      leaseCallback = callback;
      return vi.fn();
    });
    const stopHeartbeat = vi.fn();
    leaseMocks.startLeaseHeartbeat.mockReturnValueOnce(stopHeartbeat);
    leaseMocks.renewLease.mockResolvedValue({
      status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date(),
    });

    const { result } = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({
        ok: true,
        profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' },
      });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());

    await act(async () => {
      leaseCallback!({
        holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
      });
    });
    await waitFor(() => expect(result.current.lease.isHolder).toBe(true));
    expect(leaseMocks.startLeaseHeartbeat).toHaveBeenCalledOnce();
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();

    // activeAccountLease suppresses cache/pending metadata callbacks. With no
    // authoritative observation, the confirmed holder and cloud memory remain live.
    await act(async () => {});
    expect(result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isKnown: true, isHolder: true });
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();
    expect(stopHeartbeat).not.toHaveBeenCalled();

    await act(async () => {
      leaseCallback!({
        holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
      });
    });
    await waitFor(() => expect(result.current.lease).toMatchObject({ holderUid: 'op-2', epoch: 2, isHolder: false }));
    expect(stopHeartbeat).toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledOnce();
  });

  it('throws when useFirebase is used outside FirebaseProvider', () => {
    // Suppress console.error from React
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => {
      renderHook(() => useFirebase());
    }).toThrow('useFirebase must be used within FirebaseProvider');
    spy.mockRestore();
  });
});

describe('#362 — FirebaseProvider skips init when not configured', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps fb=null and fbError=null without calling ensureFirebaseInitialized', async () => {
    mockIsConfigured.mockReturnValue(false);

    const { result } = renderHook(() => useFirebase(), { wrapper });

    // Wait a tick to ensure useEffect has run
    await act(async () => {});

    expect(result.current.fb).toBeNull();
    expect(result.current.fbError).toBeNull();
    expect(result.current.access).toEqual({ ok: false, reason: 'signed_out' });
    expect(mockEnsure).not.toHaveBeenCalled();
  });
});

describe('#586 — tab return keeps a confirmed holder mounted', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  let nowMs = 0;

  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }

  /** Signs in as op-1, observes a same-UID lease at epoch 1 and lets the first renew confirm it. */
  async function confirmedHolder() {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    const stopHeartbeat = vi.fn();
    const heartbeatLostCallbacks: Array<(reason: string) => void> = [];
    leaseMocks.startLeaseHeartbeat.mockImplementation((_db, _uid, _getEpoch, onLost) => {
      heartbeatLostCallbacks.push(onLost);
      return stopHeartbeat;
    });
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });

    const history: ActiveLeaseState[] = [];
    const hook = renderHook(() => {
      const value = useFirebase();
      history.push(value.lease);
      return value;
    }, { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    await act(async () => {
      leaseCallback!({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));
    history.length = 0;
    mockClearSensitivePosData.mockClear();
    return {
      hook,
      history,
      stopHeartbeat,
      leaseCallback: () => leaseCallback!,
      heartbeatLost: (reason: string) => heartbeatLostCallbacks[heartbeatLostCallbacks.length - 1]!(reason),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue({
      holderUid: null, epoch: 0, updatedAt: null, isKnown: false, isHolder: false, isExpired: false,
    });
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
    leaseMocks.acquireLease.mockReset();
    nowMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('V1: returning after under a minute does nothing: no renew, no status read, no clear, no unmount', async () => {
    const { hook, history, stopHeartbeat } = await confirmedHolder();
    setVisibility('hidden');
    nowMs = 5_000;
    setVisibility('visible');
    await act(async () => {});

    expect(leaseMocks.renewLease).toHaveBeenCalledTimes(1);
    expect(leaseMocks.getLeaseStatus).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(history.some(state => !state.isHolder || !state.isKnown)).toBe(false);
    expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isKnown: true, isHolder: true });
  });

  it('V2: returning after a minute renews once in the background without masking or clearing', async () => {
    const { hook, history, stopHeartbeat } = await confirmedHolder();
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await act(async () => {});

    expect(leaseMocks.renewLease).toHaveBeenCalledTimes(2);
    expect(leaseMocks.renewLease).toHaveBeenLastCalledWith(services.db, 'op-1', 1);
    expect(leaseMocks.getLeaseStatus).not.toHaveBeenCalled();
    expect(history.some(state => !state.isHolder || !state.isKnown)).toBe(false);
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();
    expect(stopHeartbeat).not.toHaveBeenCalled();
    expect(leaseMocks.startLeaseHeartbeat).toHaveBeenCalledTimes(1);
    expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isKnown: true, isHolder: true });
  });

  it('V3: a background renew the server does not confirm masks and clears (fail closed)', async () => {
    const { hook, stopHeartbeat } = await confirmedHolder();
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '無法確認登入仍有效，這個頁面已停止操作。請重新登入。' });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).toHaveBeenCalled();
  });

  it('V4: a background renew that finds another holder shows that holder and clears', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'stale_epoch', message: 'epoch changed' });
    leaseMocks.getLeaseStatus.mockResolvedValueOnce({
      holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
    });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-2', epoch: 2, isHolder: false }));

    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('V5: a tab that is not a confirmed holder still re-reads the lease when it returns', async () => {
    const { hook, leaseCallback } = await confirmedHolder();
    // Server-confirmed loss leaves the tab masked and unconfirmed.
    await act(async () => {
      leaseCallback()({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));
    leaseMocks.getLeaseStatus.mockClear();

    setVisibility('hidden');
    nowMs = 5_000;
    setVisibility('visible');
    await waitFor(() => expect(leaseMocks.getLeaseStatus).toHaveBeenCalled());
  });
});

describe('#586 P2 — an own, untouched, expired lease is re-acquired without masking', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  let nowMs = 0;
  const expiredOwn = (epoch: number) => ({
    holderUid: 'op-1', epoch, updatedAt: new Date(0), isKnown: true, isHolder: false, isExpired: true,
  });
  const unknownState = {
    holderUid: null, epoch: 0, updatedAt: null, isKnown: false, isHolder: false, isExpired: false, error: '無法從伺服器讀取登入狀態',
  };

  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }

  async function confirmedHolder() {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    const stopHeartbeat = vi.fn();
    const heartbeatLostCallbacks: Array<(reason: string) => void> = [];
    leaseMocks.startLeaseHeartbeat.mockImplementation((_db, _uid, _getEpoch, onLost) => {
      heartbeatLostCallbacks.push(onLost);
      return stopHeartbeat;
    });
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });

    const history: ActiveLeaseState[] = [];
    const hook = renderHook(() => {
      const value = useFirebase();
      history.push(value.lease);
      return value;
    }, { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    await act(async () => {
      leaseCallback!({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));
    history.length = 0;
    mockClearSensitivePosData.mockClear();
    return {
      hook,
      history,
      stopHeartbeat,
      leaseCallback: () => leaseCallback!,
      heartbeatLost: (reason: string) => heartbeatLostCallbacks[heartbeatLostCallbacks.length - 1]!(reason),
    };
  }

  /** Background return after a minute whose renew Rules refuse (the lease expired while the tab slept). */
  function returnAfterLongAbsence() {
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '無法確認登入仍有效，這個頁面已停止操作。請重新登入。' });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue(unknownState);
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
    nowMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('W1: background renew refused, server shows our own untouched lease → one acquire, never masked, data kept', async () => {
    const { hook, history, leaseCallback } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(expiredOwn(1));
    leaseMocks.acquireLease.mockImplementationOnce(async () => {
      // The listener reports the committed lease before the acquire promise resolves.
      leaseCallback()({ holderUid: 'op-1', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
      return { status: 'acquired', holderUid: 'op-1', epoch: 2, updatedAt: new Date() };
    });
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true }));

    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(leaseMocks.acquireLease).toHaveBeenCalledWith(services.db, 'op-1', 1, 'op-1@example.com');
    expect(history.some(state => !state.isHolder || !state.isKnown)).toBe(false);
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();
    expect(leaseMocks.startLeaseHeartbeat).toHaveBeenCalledTimes(2);
  });

  it('W2: server shows another holder → no acquire; shows that holder, masks and clears', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce({
      holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
    });
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-2', epoch: 2, isHolder: false }));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('W3: lease released (no holder) → no acquire; masks and clears', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce({
      holderUid: null, epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
    });
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('W4: lease epoch moved on (touched since) → no acquire; masks and clears', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(expiredOwn(2));
    // The follow-up proof for the new epoch is refused too, so the tab stays masked.
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '無法確認登入仍有效，這個頁面已停止操作。請重新登入。' });
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('W5: acquire refused (busy) → exactly one attempt, then masks and clears', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(expiredOwn(1));
    leaseMocks.acquireLease.mockResolvedValueOnce({
      status: 'busy', currentHolderUid: 'op-1', epoch: 1, updatedAt: new Date(), message: '對方仍在使用',
    });
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
    expect(leaseMocks.startLeaseHeartbeat).toHaveBeenCalledTimes(1);
  });

  it('W6: server cannot be read (offline) → no acquire; masks and clears', async () => {
    const { hook } = await confirmedHolder();
    returnAfterLongAbsence();
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('W7: heartbeat loses an own untouched expired lease → one acquire, stays mounted', async () => {
    const { hook, history, heartbeatLost } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(expiredOwn(1));
    leaseMocks.acquireLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 2, updatedAt: new Date() });
    await act(async () => { heartbeatLost('租約續約失敗：無法確認登入仍有效，這個頁面已停止操作。請重新登入。'); });
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true }));

    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(history.some(state => !state.isHolder || !state.isKnown)).toBe(false);
    expect(mockClearSensitivePosData).not.toHaveBeenCalled();
    expect(leaseMocks.startLeaseHeartbeat).toHaveBeenCalledTimes(2);
  });

  it('W7b: heartbeat loss with another holder or an unreadable server masks and clears', async () => {
    const { hook, heartbeatLost } = await confirmedHolder();
    await act(async () => { heartbeatLost('租約續約失敗：無法確認登入仍有效，這個頁面已停止操作。請重新登入。'); });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(hook.result.current.lease.isKnown).toBe(false);
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('O1: a probe result flagged offline masks and clears at once, without asking the server again to re-acquire', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '目前無法確認登入仍有效', offline: true });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.getLeaseStatus).not.toHaveBeenCalled();
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('O2: the decision follows the flag, not the wording: a denial whose text mentions a connection problem still goes through the re-acquire check', async () => {
    const { hook } = await confirmedHolder();
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(expiredOwn(1));
    leaseMocks.acquireLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 2, updatedAt: new Date() });
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '目前無法連線確認登入仍有效；回讀失敗；無法從伺服器確認' });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true }));
  });

  it('V6a: a confirmed holder whose background probe goes offline masks and clears', async () => {
    const { hook, stopHeartbeat } = await confirmedHolder();
    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'lost', message: '無法連線到伺服器，請稍後再試', offline: true });
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).toHaveBeenCalled();
  });

  it('V6b: a confirmed holder whose background probe throws masks and clears', async () => {
    const { hook, stopHeartbeat } = await confirmedHolder();
    leaseMocks.renewLease.mockRejectedValueOnce(new Error('network down'));
    setVisibility('hidden');
    nowMs = 61_000;
    setVisibility('visible');
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));

    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).toHaveBeenCalled();
  });
});

describe('#587 — dataHead is watched only while this tab is a confirmed holder', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };

  async function signedInTab(tabWrapper: typeof wrapper = wrapper) {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    leaseMocks.renewLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    const hook = renderHook(() => ({ ...useFirebase(), dataHead: useDataHead() }), { wrapper: tabWrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    return { hook, leaseCallback: () => leaseCallback!, accessCallback: () => accessCallback! };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue({
      holderUid: null, epoch: 0, updatedAt: null, isKnown: false, isHolder: false, isExpired: false,
    });
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
    headMocks.subscribeDataHead.mockReset().mockReturnValue(vi.fn());
  });

  it('H1: no watch before the lease is confirmed; dataHead is null', async () => {
    const { hook, leaseCallback } = await signedInTab();
    leaseMocks.renewLease.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    expect(hook.result.current.lease.isHolder).toBe(false);
    expect(headMocks.subscribeDataHead).not.toHaveBeenCalled();
    expect(hook.result.current.dataHead).toBeNull();
  });

  it('H2: once confirmed it watches system/dataHead exactly once and exposes the latest server-confirmed value', async () => {
    const { hook, leaseCallback } = await signedInTab();
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));
    await waitFor(() => expect(headMocks.subscribeDataHead).toHaveBeenCalledTimes(1));
    expect(headMocks.subscribeDataHead.mock.calls[0]![0]).toBe(services.db);

    const onUpdate = headMocks.subscribeDataHead.mock.calls[0]![1];
    await act(async () => { onUpdate({ seq: 12, lastCommandId: 'cmd-12', datasetId: 'ds-1', targets: {} }); });
    expect(hook.result.current.dataHead).toEqual({ seq: 12, lastCommandId: 'cmd-12', datasetId: 'ds-1', targets: {} });
    await act(async () => { onUpdate(null); });
    expect(hook.result.current.dataHead).toBeNull();
  });

  it('H3: losing the confirmed lease stops the watch at once and clears the value', async () => {
    const unsubscribeHead = vi.fn();
    headMocks.subscribeDataHead.mockReturnValue(unsubscribeHead);
    const { hook, leaseCallback } = await signedInTab();
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(headMocks.subscribeDataHead).toHaveBeenCalledTimes(1));
    await act(async () => { headMocks.subscribeDataHead.mock.calls[0]![1]({ seq: 3, lastCommandId: 'c', datasetId: 'ds-1', targets: {} }); });
    expect(hook.result.current.dataHead).not.toBeNull();

    await act(async () => {
      leaseCallback()({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));
    expect(unsubscribeHead).toHaveBeenCalled();
    expect(hook.result.current.dataHead).toBeNull();
  });

  it('H4: a head change re-renders only the pages that follow it, not the other consumers of the Firebase context', async () => {
    let contextRenders = 0;
    function ContextConsumer() {
      useFirebase();
      contextRenders += 1;
      return null;
    }
    const withConsumer = ({ children }: { children: ReactNode }) => React.createElement(FirebaseProvider, null, React.createElement(ContextConsumer), children);
    const { hook, leaseCallback } = await signedInTab(withConsumer);
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(headMocks.subscribeDataHead).toHaveBeenCalledTimes(1));
    await act(async () => {});
    const before = contextRenders;
    await act(async () => { headMocks.subscribeDataHead.mock.calls[0]![1]({ seq: 5, lastCommandId: 'cmd-5', datasetId: 'ds-1', targets: {} }); });
    await act(async () => { headMocks.subscribeDataHead.mock.calls[0]![1]({ seq: 6, lastCommandId: 'cmd-6', datasetId: 'ds-1', targets: {} }); });
    expect(hook.result.current.dataHead).toEqual({ seq: 6, lastCommandId: 'cmd-6', datasetId: 'ds-1', targets: {} });
    expect(contextRenders).toBe(before);
  });
});

describe('#691 P7 — a holder who is taken over sees who took the lease; takeover needs a confirmation bound to what was shown', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  const liveOther = (epoch: number) => ({
    holderUid: 'op-2', epoch, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false,
  });

  async function signedInTab({ confirmed }: { confirmed: boolean }) {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    leaseMocks.startLeaseHeartbeat.mockReturnValue(vi.fn());
    leaseMocks.renewLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    const hook = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    if (confirmed) {
      await act(async () => {
        leaseCallback!({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
      });
      await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));
    } else {
      await act(async () => { leaseCallback!(liveOther(1)); });
    }
    mockClearSensitivePosData.mockClear();
    return { hook, leaseCallback: () => leaseCallback! };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.readLeaseTakerEmail.mockReset().mockResolvedValue(null);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset();
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
  });

  it('K1: the confirmed holder is taken over → masks, clears, and exposes the taker email read from the new epoch', async () => {
    leaseMocks.readLeaseTakerEmail.mockResolvedValue('op-2@example.com');
    const { hook, leaseCallback } = await signedInTab({ confirmed: true });
    await act(async () => { leaseCallback()(liveOther(2)); });

    await waitFor(() => expect(hook.result.current.kicked).toEqual({ takerEmail: 'op-2@example.com' }));
    expect(leaseMocks.readLeaseTakerEmail).toHaveBeenCalledWith(services.db, 2, 'op-2');
    expect(hook.result.current.lease.isHolder).toBe(false);
    expect(mockClearSensitivePosData).toHaveBeenCalledTimes(1);
  });

  it('K2: when the taker email cannot be read the notice still appears, without a name', async () => {
    leaseMocks.readLeaseTakerEmail.mockRejectedValue(new Error('offline'));
    const { hook, leaseCallback } = await signedInTab({ confirmed: true });
    await act(async () => { leaseCallback()(liveOther(2)); });

    await waitFor(() => expect(hook.result.current.kicked).toEqual({ takerEmail: null }));
  });

  it('K3: acknowledging the notice clears it and leaves the tab masked', async () => {
    leaseMocks.readLeaseTakerEmail.mockResolvedValue('op-2@example.com');
    const { hook, leaseCallback } = await signedInTab({ confirmed: true });
    await act(async () => { leaseCallback()(liveOther(2)); });
    await waitFor(() => expect(hook.result.current.kicked).not.toBeNull());

    act(() => hook.result.current.acknowledgeKicked());
    expect(hook.result.current.kicked).toBeNull();
    expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-2', isHolder: false });
  });

  it('K4: releasing our own lease, or never having held it, is not a takeover notice', async () => {
    const { hook, leaseCallback } = await signedInTab({ confirmed: true });
    await act(async () => {
      leaseCallback()({ holderUid: null, epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));
    expect(hook.result.current.kicked).toBeNull();

    const other = await signedInTab({ confirmed: false });
    await act(async () => { other.leaseCallback()(liveOther(3)); });
    expect(other.hook.result.current.kicked).toBeNull();
    expect(leaseMocks.readLeaseTakerEmail).not.toHaveBeenCalled();
  });

  it('K5: without a confirmation naming the epoch the user was shown, a live other holder is never taken over', async () => {
    const { hook } = await signedInTab({ confirmed: false });
    leaseMocks.getLeaseStatus.mockResolvedValue(liveOther(1));

    let result: Awaited<ReturnType<typeof hook.result.current.acquireLease>> | undefined;
    await act(async () => { result = await hook.result.current.acquireLease(); });
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'busy', currentHolderUid: 'op-2', epoch: 1 });

    // The occupant changed after the user looked (a different epoch than the one confirmed): still no write.
    leaseMocks.getLeaseStatus.mockResolvedValue(liveOther(2));
    await act(async () => { result = await hook.result.current.acquireLease({ confirmedTakeoverEpoch: 1 }); });
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'busy', epoch: 2 });
  });

  it('K6: a confirmation naming the observed epoch takes the lease over, and the notice is cleared', async () => {
    const { hook } = await signedInTab({ confirmed: false });
    leaseMocks.getLeaseStatus.mockResolvedValue(liveOther(1));
    leaseMocks.acquireLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 2, updatedAt: new Date() });

    await act(async () => { await hook.result.current.acquireLease({ confirmedTakeoverEpoch: 1 }); });
    expect(leaseMocks.acquireLease).toHaveBeenCalledWith(services.db, 'op-1', 1, 'op-1@example.com');
    expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true });
    expect(hook.result.current.kicked).toBeNull();
  });

  it('K7: another UID\'s lease is never taken over without a confirmation, even when the local clock says it expired', async () => {
    const { hook } = await signedInTab({ confirmed: false });
    // isExpired is a client-clock estimate: a fast clock reports a live lease as expired. It must not skip the confirmation.
    const looksExpired = (epoch: number) => ({ ...liveOther(epoch), isExpired: true });
    leaseMocks.getLeaseStatus.mockResolvedValue(looksExpired(1));

    let result: Awaited<ReturnType<typeof hook.result.current.acquireLease>> | undefined;
    await act(async () => { result = await hook.result.current.acquireLease(); });
    expect(leaseMocks.acquireLease).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'busy', currentHolderUid: 'op-2', epoch: 1 });

    leaseMocks.acquireLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 2, updatedAt: new Date() });
    await act(async () => { await hook.result.current.acquireLease({ confirmedTakeoverEpoch: 1 }); });
    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 2, isHolder: true });
  });
});

describe('#691 P9 — fixed eight hours after login, local timer only takes access away', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  const FIXED_MS = 600;
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  async function signedInTab({ confirmed }: { confirmed: boolean }) {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    leaseMocks.startLeaseHeartbeat.mockReturnValue(vi.fn());
    leaseMocks.renewLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    const hook = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    await act(async () => {
      leaseCallback!({ holderUid: confirmed ? 'op-1' : 'op-2', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    if (confirmed) await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));
    return { hook, startedAt: Date.now(), leaseCallback: () => leaseCallback!, accessCallback: () => accessCallback! };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.readLeaseTakerEmail.mockReset().mockResolvedValue(null);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset();
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset();
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('X1: a confirmed holder becomes due once the fixed time after it started has passed, not before', async () => {
    const { hook, startedAt } = await signedInTab({ confirmed: true });
    expect(hook.result.current.autoSignOutDue).toBe(false);
    await sleep(FIXED_MS / 3);
    expect(hook.result.current.autoSignOutDue).toBe(false);

    await waitFor(() => expect(hook.result.current.autoSignOutDue).toBe(true), { timeout: 3000 });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(FIXED_MS - 100);
  });

  it('X2: activity does not extend it: lease updates and re-confirmations leave the deadline where it was', async () => {
    const { hook, startedAt, leaseCallback } = await signedInTab({ confirmed: true });
    for (let step = 0; step < 4; step += 1) {
      await sleep(FIXED_MS / 6);
      await act(async () => {
        leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
      });
    }
    await waitFor(() => expect(hook.result.current.autoSignOutDue).toBe(true), { timeout: 3000 });
    expect(Date.now() - startedAt).toBeLessThan(FIXED_MS + 800);
  });

  it('X3: a clock that jumps (the computer slept) is noticed at the next check', async () => {
    const { hook, startedAt } = await signedInTab({ confirmed: true });
    vi.spyOn(Date, 'now').mockReturnValue(startedAt + 24 * 60 * 60 * 1000);
    await waitFor(() => expect(hook.result.current.autoSignOutDue).toBe(true), { timeout: 1000 });
  });

  it('X4: only a confirmed holder counts: a tab that is not the holder never becomes due, and losing the lease stops the count', async () => {
    const other = await signedInTab({ confirmed: false });
    const holder = await signedInTab({ confirmed: true });
    await sleep(FIXED_MS / 3);
    await act(async () => {
      holder.leaseCallback()({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(holder.hook.result.current.lease.isHolder).toBe(false));
    await sleep(FIXED_MS + 300);
    expect(other.hook.result.current.autoSignOutDue).toBe(false);
    expect(holder.hook.result.current.autoSignOutDue).toBe(false);
  });

  it('X6 (r3): a same-account blip in the middle (a token refresh masks and re-confirms) does not restart the fixed time', async () => {
    const { hook, startedAt, accessCallback, leaseCallback } = await signedInTab({ confirmed: true });
    await sleep(FIXED_MS / 4);
    await act(async () => { accessCallback()({ ok: false, reason: 'checking' }); });
    await sleep(FIXED_MS / 6);
    await act(async () => {
      accessCallback()({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).toBeDefined());
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));

    await waitFor(() => expect(hook.result.current.autoSignOutDue).toBe(true), { timeout: 3000 });
    expect(Date.now() - startedAt).toBeLessThan(FIXED_MS + 100);
  });

  it('X7 (r3): a real loss of the lease (someone else in) restarts the count from the next time it is held', async () => {
    const { hook, startedAt, leaseCallback } = await signedInTab({ confirmed: true });
    await sleep(FIXED_MS / 4);
    await act(async () => {
      leaseCallback()({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(false));
    await sleep(FIXED_MS / 4);
    const regainedAt = Date.now();
    leaseMocks.getLeaseStatus.mockResolvedValue({ holderUid: 'op-2', epoch: 2, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    leaseMocks.acquireLease.mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 3, updatedAt: new Date() });
    await act(async () => { await hook.result.current.acquireLease({ confirmedTakeoverEpoch: 2 }); });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));

    await waitFor(() => expect(hook.result.current.autoSignOutDue).toBe(true), { timeout: 3000 });
    expect(Date.now() - regainedAt).toBeGreaterThanOrEqual(FIXED_MS - 100);
    expect(Date.now() - startedAt).toBeGreaterThan(FIXED_MS + 100);
  });

  it('X5: the reason survives the sign-out and is cleared by the next login', async () => {
    const { hook, accessCallback } = await signedInTab({ confirmed: true });
    expect(hook.result.current.autoSignedOut).toBe(false);

    act(() => hook.result.current.noteAutoSignOut());
    expect(hook.result.current.autoSignedOut).toBe(true);

    await act(async () => { accessCallback()({ ok: false, reason: 'signed_out' }); });
    expect(hook.result.current.autoSignedOut).toBe(true);
    expect(hook.result.current.autoSignOutDue).toBe(false);

    await act(async () => {
      accessCallback()({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    expect(hook.result.current.autoSignedOut).toBe(false);
  });
});

describe('#780 — entering writes the lease once: no second, redundant renew', () => {
  const services = {
    app: {} as Record<string, unknown>,
    auth: { currentUser: null } as Record<string, unknown>,
    db: {} as Record<string, unknown>,
  };
  const vacant = { holderUid: null, epoch: 0, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false };

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsConfigured.mockReturnValue(true);
    leaseMocks.acquireLease.mockReset();
    leaseMocks.getLeaseStatus.mockReset().mockResolvedValue(vacant);
    leaseMocks.releaseLease.mockReset().mockResolvedValue(false);
    leaseMocks.renewLease.mockReset().mockResolvedValue({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    leaseMocks.subscribeLease.mockReset().mockReturnValue(vi.fn());
    leaseMocks.startLeaseHeartbeat.mockReset().mockReturnValue(vi.fn());
  });

  async function signedInOnVacantLease() {
    mockEnsure.mockResolvedValue(services as unknown as ReturnType<typeof ensureFirebaseInitialized> extends Promise<infer T> ? T : never);
    let accessCallback: ((access: OperatorAccess) => void) | null = null;
    mockSubscribe.mockImplementation((_auth, _db, callback) => { accessCallback = callback; return vi.fn(); });
    let leaseCallback: ((state: ActiveLeaseState) => void) | null = null;
    leaseMocks.subscribeLease.mockImplementation((_db, _uid, callback) => { leaseCallback = callback; return vi.fn(); });
    const hook = renderHook(() => useFirebase(), { wrapper });
    await waitFor(() => expect(accessCallback).not.toBeNull());
    await act(async () => {
      accessCallback!({ ok: true, profile: { uid: 'op-1', email: 'op-1@example.com', displayName: 'Operator 1' } });
    });
    await waitFor(() => expect(leaseCallback).not.toBeNull());
    await act(async () => { leaseCallback!(vacant); });
    return { hook, leaseCallback: () => leaseCallback! };
  }

  it('E1: the listener reports the committed lease before the acquire returns → confirmed holder, and no renew is written', async () => {
    const { hook, leaseCallback } = await signedInOnVacantLease();
    leaseMocks.acquireLease.mockImplementationOnce(async () => {
      // The SDK raises the listener for the new epoch before the acquire's post-commit read resolves.
      leaseCallback()({ holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
      return { status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() };
    });

    await act(async () => { await hook.result.current.acquireLease(); });

    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isHolder: true }));
    expect(leaseMocks.acquireLease).toHaveBeenCalledTimes(1);
    expect(leaseMocks.renewLease).not.toHaveBeenCalled();
  });

  it('E2: only our own next epoch is skipped while acquiring: another operator who wins that epoch is still shown', async () => {
    const { hook, leaseCallback } = await signedInOnVacantLease();
    leaseMocks.acquireLease.mockImplementationOnce(async () => {
      leaseCallback()({ holderUid: 'op-2', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
      return { status: 'stale_epoch', expectedEpoch: 0, actualEpoch: 1 };
    });
    leaseMocks.getLeaseStatus
      .mockResolvedValueOnce(vacant)
      .mockResolvedValueOnce({ holderUid: 'op-2', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });

    await act(async () => { await hook.result.current.acquireLease(); });

    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-2', epoch: 1, isHolder: false }));
    expect(leaseMocks.renewLease).not.toHaveBeenCalled();
  });

  it('E4: another tab of the same account wins the epoch first (both auto-enter) → this tab still proves that lease by itself', async () => {
    const { hook, leaseCallback } = await signedInOnVacantLease();
    const ownAtOne = { holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false };
    leaseMocks.acquireLease.mockImplementationOnce(async () => {
      // The other tab's commit reaches this tab's listener while this tab's own acquire is still in flight.
      leaseCallback()(ownAtOne);
      return { status: 'stale_epoch', expectedEpoch: 0, actualEpoch: 1 };
    });
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(vacant).mockResolvedValueOnce(ownAtOne);

    await act(async () => { await hook.result.current.acquireLease(); });

    await waitFor(() => expect(leaseMocks.renewLease).toHaveBeenCalledWith(services.db, 'op-1', 1));
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isHolder: true }));
  });

  it('E5: the acquire committed but its read-back never showed it (lost) → masked and cleared first, then the own lease is proved by the server', async () => {
    const { hook, leaseCallback } = await signedInOnVacantLease();
    const ownAtOne = { holderUid: 'op-1', epoch: 1, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false };
    leaseMocks.acquireLease.mockImplementationOnce(async () => {
      leaseCallback()(ownAtOne);
      return { status: 'lost', message: '登入已送出，但回讀失敗，暫不顯示資料。請重新整理頁面確認。', offline: true };
    });
    leaseMocks.getLeaseStatus.mockResolvedValueOnce(vacant).mockResolvedValueOnce(ownAtOne);

    await act(async () => { await hook.result.current.acquireLease(); });

    expect(mockClearSensitivePosData).toHaveBeenCalled();
    await waitFor(() => expect(leaseMocks.renewLease).toHaveBeenCalledWith(services.db, 'op-1', 1));
    await waitFor(() => expect(hook.result.current.lease).toMatchObject({ holderUid: 'op-1', epoch: 1, isHolder: true }));
    expect(mockClearSensitivePosData.mock.invocationCallOrder[0]!).toBeLessThan(leaseMocks.renewLease.mock.invocationCallOrder[0]!);
  });

  it('E3: after the acquire, a later snapshot of our own lease at a new epoch is still proved by the server', async () => {
    const { hook, leaseCallback } = await signedInOnVacantLease();
    leaseMocks.acquireLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 1, updatedAt: new Date() });
    await act(async () => { await hook.result.current.acquireLease(); });
    await waitFor(() => expect(hook.result.current.lease.isHolder).toBe(true));

    leaseMocks.renewLease.mockResolvedValueOnce({ status: 'acquired', holderUid: 'op-1', epoch: 3, updatedAt: new Date() });
    await act(async () => {
      leaseCallback()({ holderUid: 'op-1', epoch: 3, updatedAt: new Date(), isKnown: true, isHolder: false, isExpired: false });
    });

    await waitFor(() => expect(leaseMocks.renewLease).toHaveBeenCalledWith(services.db, 'op-1', 3));
  });
});
