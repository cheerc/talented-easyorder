// FirebaseProvider — extracts Firebase init + Auth subscription from App.tsx
// into a reusable context provider. Ref: #265
// P04: 整合全公司單一活躍 Google 身分使用權租約

import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from 'react';
import { ensureFirebaseInitialized, isFirebaseConfigured, type FirebaseServices, type FirebaseEnv } from '../firebase/firebaseApp';
import { subscribeOperatorAccess, type OperatorAccess } from '../firebase/authService';
import {
  readLeaseTakerEmail,
  acquireLease as apiAcquireLease,
  getLeaseStatus as apiGetLeaseStatus,
  releaseLease as apiReleaseLease,
  renewLease as apiRenewLease,
  subscribeLease,
  startLeaseHeartbeat,
  defaultLeaseState,
  TAB_RETURN_RECHECK_AFTER_MS,
  type ActiveLeaseState,
  type LeaseResult,
} from '../firebase/activeAccountLease';
import { subscribeDataHead, type DataHeadSignal } from '../firebase/dataHeadWatch';
import { clearSensitivePosData } from '../store/clearSensitivePosData';
import { AUTO_SIGN_OUT_CHECK_MS, AUTO_SIGN_OUT_MS } from '../auth/autoSignOut';
import { emitError } from '../errors/errorBus';

/** #691: this tab was the holder and another operator took the lease over. `takerEmail` is null when it cannot be read. */
export interface KickedNotice {
  takerEmail: string | null;
}

/**
 * `confirmedTakeoverEpoch`: the epoch of the occupied lease the operator was shown and explicitly agreed to take over.
 * Without it, a lease held by another UID is never taken over by this call (only observed). `isExpired` is a local-clock
 * estimate and never lifts this: a fast clock would turn a live lease into a silent takeover. Rules stay the authority.
 */
export interface AcquireLeaseOptions {
  confirmedTakeoverEpoch?: number;
}

export interface FirebaseContextValue {
  fb: FirebaseServices | null;
  fbError: string | null;
  storageCleanupError: string | null;
  access: OperatorAccess;
  lease: ActiveLeaseState;
  acquireLease: (options?: AcquireLeaseOptions) => Promise<LeaseResult>;
  releaseLease: () => Promise<boolean>;
  kicked: KickedNotice | null;
  acknowledgeKicked: () => void;
  /**
   * #691 P9: the fixed eight hours since this tab became the confirmed holder have passed (never extended by activity). The
   * local clock only takes access away here: the shell signs out through the normal flow and never uses this to grant anything.
   */
  autoSignOutDue: boolean;
  /** The last sign-out was the automatic one; the login screen says why until the next login. */
  autoSignedOut: boolean;
  noteAutoSignOut: () => void;
}

const FirebaseContext = createContext<FirebaseContextValue | null>(null);

/**
 * 平板閒置斷線: after a tab that held the lease masks itself because the server could not be reached, it asks the server
 * again after these delays (the last one repeats), and at once when the browser reports it is back online. Each check is
 * one server read; only when that read shows this tab's own lease at the same epoch does it renew or re-acquire, through
 * the same path as a tab return. The local clock only decides when to ask; the server and Rules decide everything else.
 */
const LEASE_RECOVERY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

/**
 * At most this many renew/re-acquire attempts per loss that the server actually answered and refused; refusing our own lease
 * again and again is not a blip. Attempts that lose the network after a good read do not count (they only follow the delays).
 */
const LEASE_RECOVERY_MAX_WRITE_ATTEMPTS = 3;

function stateFromResult(result: Extract<LeaseResult, { status: 'acquired' | 'busy' }>, currentUid: string): ActiveLeaseState {
  return {
    holderUid: result.status === 'acquired' ? result.holderUid : result.currentHolderUid,
    epoch: result.epoch,
    updatedAt: result.updatedAt,
    isKnown: true,
    isHolder: result.status === 'acquired' && result.holderUid === currentUid,
    isExpired: false,
  };
}

export function FirebaseProvider({ children }: { children: ReactNode }) {
  const [fb, setFb] = useState<FirebaseServices | null>(null);
  const [fbError, setFbError] = useState<string | null>(null);
  const [storageCleanupError, setStorageCleanupError] = useState<string | null>(null);
  const [access, setAccess] = useState<OperatorAccess>({ ok: false, reason: 'signed_out' });
  const accessRef = useRef<OperatorAccess>({ ok: false, reason: 'signed_out' });
  const [lease, setLease] = useState<ActiveLeaseState>(defaultLeaseState);
  const [kicked, setKicked] = useState<KickedNotice | null>(null);
  const [autoSignOutDue, setAutoSignOutDue] = useState(false);
  const [autoSignedOut, setAutoSignedOut] = useState(false);
  const leaseRef = useRef<ActiveLeaseState>(defaultLeaseState);
  const confirmedEpochRef = useRef<number | null>(null);
  const probedEpochRef = useRef<number | null>(null);
  const leaseGenerationRef = useRef(0);
  const stopHeartbeatRef = useRef<(() => void) | null>(null);
  // Set by the lease effect; the heartbeat effect's onLost uses it (#586 P2).
  const reacquireOwnExpiredLeaseRef = useRef<((lostEpoch: number) => Promise<boolean>) | null>(null);
  // #780: while this tab's explicit acquire is in flight, the epoch it started from. The listener reports the committed
  // epoch+1 before the acquire returns; that snapshot is not an unconfirmed lease to prove with a second (renew) write.
  const acquiringFromEpochRef = useRef<{ uid: string; fromEpoch: number; generation: number } | null>(null);
  // Set by the lease effect: hands a server read to the same path as a listener snapshot, so an own lease this tab did not
  // confirm (for example one another tab of the same account just took) is still proved by the server (#780).
  const observeLeaseRef = useRef<((observed: ActiveLeaseState) => void) | null>(null);
  const startLeaseRecoveryRef = useRef<((lostEpoch: number) => void) | null>(null);
  const cleanupPromiseRef = useRef<Promise<void> | null>(null);

  const clearSensitiveDataSafely = (): Promise<void> => {
    if (cleanupPromiseRef.current) return cleanupPromiseRef.current;
    const cleanup = clearSensitivePosData().then(
      () => setStorageCleanupError(null),
      error => {
        const detail = error instanceof Error ? error.message : String(error);
        setStorageCleanupError(`雲端本機資料尚未確認清除。${detail} 請關閉其他 EasyOrder 分頁後重新載入。`);
      },
    ).finally(() => {
      if (cleanupPromiseRef.current === cleanup) cleanupPromiseRef.current = null;
    });
    cleanupPromiseRef.current = cleanup;
    return cleanup;
  };

  const publishLease = (next: ActiveLeaseState) => {
    leaseRef.current = next;
    setLease(next);
  };

  const stopHeartbeat = () => {
    stopHeartbeatRef.current?.();
    stopHeartbeatRef.current = null;
  };

  useEffect(() => {
    // Ref: #362 — Skip Firebase init when env vars are absent.
    // fb=null + fbError=null = "not configured" (local-only mode).
    if (!isFirebaseConfigured(import.meta.env as FirebaseEnv)) return;

    let cancelled = false;
    const initializationSignal = new AbortController();
    ensureFirebaseInitialized(undefined, {
      signal: initializationSignal.signal,
      onFirestoreCleanupBlocked: () => {
        if (!cancelled) setFbError('舊版瀏覽器快取仍被其他分頁使用。請關閉其他 EasyOrder 分頁後再重新載入。');
      },
    }).then(
      services => {
        if (!cancelled) {
          setFbError(null);
          setFb(services);
        }
      },
      err => { if (!cancelled) setFbError(err instanceof Error ? err.message : String(err)); },
    );
    return () => {
      cancelled = true;
      initializationSignal.abort();
    };
  }, []);

  useEffect(() => {
    if (!fb?.auth || !fb?.db) return;
    let cancelled = false;
    const guardedSetAccess = (nextAccess: OperatorAccess) => {
      if (cancelled) return;
      // A new login (not a token refresh of the same session) clears the reason of the last automatic sign-out.
      if (nextAccess.ok && !accessRef.current.ok) setAutoSignedOut(false);
      accessRef.current = nextAccess;
      if (!nextAccess.ok) {
        confirmedEpochRef.current = null;
        probedEpochRef.current = null;
        stopHeartbeat();
        publishLease(defaultLeaseState);
        setKicked(null);
        // `checking`, inactive and signed-out all mask first and clear only Cloud state.
        void clearSensitiveDataSafely();
      }
      setAccess(nextAccess);
    };
    const unsubscribe = subscribeOperatorAccess(fb.auth, fb.db, guardedSetAccess);
    return () => { cancelled = true; unsubscribe(); };
  }, [fb?.auth, fb?.db]);

  const currentUid = access.ok ? access.profile.uid : null;

  useEffect(() => {
    if (!fb?.db || !currentUid) return;

    let cancelled = false;
    const generation = ++leaseGenerationRef.current;
    confirmedEpochRef.current = null;
    probedEpochRef.current = null;
    const isCurrentGeneration = () => !cancelled && leaseGenerationRef.current === generation;
    let visibilityProbeInFlight = false;
    // While an own-lease re-acquire is in flight, its own committed epoch+1 snapshot is not a loss (#586 P2).
    let reacquiringFromEpoch: number | null = null;
    // Set by each re-acquire attempt: true when it gave up only because the server could not be reached.
    let lastReacquireUnreachable = false;
    // Monotonic clock: only decides whether to ask the server again, never grants or extends access (#586).
    let hiddenAt: number | null = document.visibilityState === 'hidden' ? performance.now() : null;

    const setObservedLease = (observed: ActiveLeaseState) => {
      if (!isCurrentGeneration()) return;
      // An own acquire in flight (re-acquire #586 P2, or an explicit acquire #780) owns its committed epoch+1 snapshot.
      const explicitAcquire = acquiringFromEpochRef.current;
      const ownAcquireFromEpoch = reacquiringFromEpoch
        ?? (explicitAcquire !== null && explicitAcquire.uid === currentUid && explicitAcquire.generation === generation
          ? explicitAcquire.fromEpoch : null);
      if (ownAcquireFromEpoch !== null && observed.isKnown && observed.holderUid === currentUid
        && observed.epoch === ownAcquireFromEpoch + 1) return;
      const previous = leaseRef.current;
      const stillOurEpoch = observed.isKnown && observed.holderUid === currentUid;
      if (!stillOurEpoch || confirmedEpochRef.current !== observed.epoch) {
        if (!stillOurEpoch || confirmedEpochRef.current !== observed.epoch) confirmedEpochRef.current = null;
      }
      const confirmed = stillOurEpoch && confirmedEpochRef.current === observed.epoch;
      const next = { ...observed, isHolder: confirmed };
      publishLease(next);

      if (previous.isHolder && !confirmed) {
        stopHeartbeat();
        void clearSensitiveDataSafely();
        // #691: a confirmed holder whose lease now belongs to another UID was taken over (a release leaves no holder; an
        // expiry of our own lease keeps our UID). Name the taker from the access record of that epoch.
        if (observed.isKnown && observed.holderUid !== null && observed.holderUid !== currentUid) {
          const takerUid = observed.holderUid;
          const takenEpoch = observed.epoch;
          void (async () => {
            let takerEmail: string | null = null;
            try { takerEmail = (await readLeaseTakerEmail(fb.db!, takenEpoch, takerUid)) ?? null; } catch { /* shown as 其他人 */ }
            if (isCurrentGeneration() && !leaseRef.current.isHolder) setKicked({ takerEmail });
          })();
        }
      }

      if (!visibilityProbeInFlight && stillOurEpoch && !confirmed && probedEpochRef.current !== observed.epoch) {
        probedEpochRef.current = observed.epoch;
        void probeHolder(observed.epoch);
      }
    };

    const markUnknownAfterProbeFailure = (epoch: number, message: string) => {
      if (!isCurrentGeneration()) return;
      const current = leaseRef.current;
      // Only a tab that was the confirmed holder of this epoch keeps asking the server afterwards (平板閒置斷線).
      const wasConfirmedHolder = confirmedEpochRef.current === epoch;
      confirmedEpochRef.current = null;
      if (current.isKnown && current.holderUid === currentUid && current.epoch === epoch) {
        publishLease({ ...current, isHolder: false, error: message });
      } else if (!current.isKnown) {
        publishLease({ ...current, isHolder: false, error: message });
      }
      stopHeartbeat();
      void clearSensitiveDataSafely();
      if (wasConfirmedHolder) startRecovery(epoch);
    };

    /**
     * #586 P2: a confirmed holder lost its lease. Only when the server shows the same lease it held (own uid, same epoch, so
     * nobody touched it) is that expiry, and re-acquiring is what the operator would click anyway. One attempt per loss.
     * Returns true when it handled the loss (re-acquired, or published what the server shows); false means the caller masks.
     */
    const reacquireOwnExpiredLease = async (lostEpoch: number): Promise<boolean> => {
      const startingAccess = accessRef.current;
      lastReacquireUnreachable = false;
      if (!startingAccess.ok) return false;
      if (reacquiringFromEpoch !== null) return true; // the attempt already in flight owns this loss
      reacquiringFromEpoch = lostEpoch;
      try {
        const observed = await apiGetLeaseStatus(fb.db!, currentUid);
        if (!isCurrentGeneration()) return true;
        if (!observed.isKnown) {
          lastReacquireUnreachable = true;
          return false;
        }
        if (observed.holderUid !== currentUid || observed.epoch !== lostEpoch) {
          reacquiringFromEpoch = null;
          confirmedEpochRef.current = null;
          setObservedLease(observed);
          return true;
        }
        const result = await apiAcquireLease(fb.db!, currentUid, lostEpoch, startingAccess.profile.email);
        if (!isCurrentGeneration()) return true;
        if (result.status === 'acquired' && result.holderUid === currentUid) {
          confirmedEpochRef.current = result.epoch;
          probedEpochRef.current = result.epoch;
          publishLease(stateFromResult(result, currentUid));
          return true;
        }
        if (result.status === 'stale_epoch') {
          const latest = await apiGetLeaseStatus(fb.db!, currentUid);
          if (!isCurrentGeneration()) return true;
          if (!latest.isKnown) {
            lastReacquireUnreachable = true;
            return false;
          }
          reacquiringFromEpoch = null;
          confirmedEpochRef.current = null;
          setObservedLease(latest);
          return true;
        }
        lastReacquireUnreachable = result.status === 'lost' && result.offline === true;
        return false;
      } catch {
        lastReacquireUnreachable = true;
        return false;
      } finally {
        reacquiringFromEpoch = null;
      }
    };
    reacquireOwnExpiredLeaseRef.current = reacquireOwnExpiredLease;

    /**
     * Resolves true only when the attempt ended because the server could not be reached (renew or re-acquire offline), so
     * the background recovery can tell a network drop from a refusal; other callers ignore it.
     */
    const probeHolder = async (epoch: number, options: { reacquire?: boolean } = {}): Promise<boolean> => {
      const result = await apiRenewLease(fb.db!, currentUid, epoch);
      if (!isCurrentGeneration()) return false;

      if (result.status === 'acquired' && result.holderUid === currentUid && result.epoch === epoch) {
        const current = leaseRef.current;
        if (current.isKnown && (current.holderUid !== currentUid || current.epoch !== epoch)) return false;
        confirmedEpochRef.current = epoch;
        publishLease(stateFromResult(result, currentUid));
        return false;
      }

      if (result.status === 'stale_epoch') {
        const latest = await apiGetLeaseStatus(fb.db!, currentUid);
        if (isCurrentGeneration()) setObservedLease(latest);
        return false;
      }

      const offline = result.status === 'lost' && result.offline === true;
      if (offline) {
        markUnknownAfterProbeFailure(epoch, result.message);
        return true;
      }
      if (options.reacquire && await reacquireOwnExpiredLease(epoch)) return false;
      const reacquireUnreachable = options.reacquire === true && lastReacquireUnreachable;
      if (!isCurrentGeneration()) return false;
      const current = leaseRef.current;
      if (current.isKnown && current.holderUid === currentUid && current.epoch === epoch) {
        confirmedEpochRef.current = null;
        publishLease({ ...current, isHolder: false, error: result.status === 'lost' ? result.message : '尚未確認登入狀態' });
        stopHeartbeat();
        void clearSensitiveDataSafely();
      }
      return reacquireUnreachable;
    };

    // 平板閒置斷線: a confirmed holder that masked itself because the server could not be read asks the server again by
    // itself, so a counter page left alone all evening comes back without a tab switch or reload. See LEASE_RECOVERY_DELAYS_MS.
    let recovery: { epoch: number; attempt: number; writes: number } | null = null;
    let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let recoveryInFlight = false;

    const isConfirmedHolderNow = () => {
      const current = leaseRef.current;
      return current.isKnown && current.isHolder && current.holderUid === currentUid
        && confirmedEpochRef.current === current.epoch;
    };
    const clearRecoveryTimer = () => {
      if (recoveryTimer !== null) clearTimeout(recoveryTimer);
      recoveryTimer = null;
    };
    const stopRecovery = () => {
      recovery = null;
      clearRecoveryTimer();
    };
    const scheduleRecovery = () => {
      if (!recovery || !isCurrentGeneration()) return;
      clearRecoveryTimer();
      const delay = LEASE_RECOVERY_DELAYS_MS[Math.min(recovery.attempt, LEASE_RECOVERY_DELAYS_MS.length - 1)];
      recovery.attempt += 1;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        void runRecovery();
      }, delay);
    };
    const startRecovery = (lostEpoch: number) => {
      if (!isCurrentGeneration()) return;
      if (recovery?.epoch === lostEpoch) {
        if (recoveryTimer === null && !recoveryInFlight) scheduleRecovery();
        return;
      }
      recovery = { epoch: lostEpoch, attempt: 0, writes: 0 };
      scheduleRecovery();
    };
    const runRecovery = async () => {
      const pending = recovery;
      if (!pending || recoveryInFlight || !isCurrentGeneration()) return;
      if (!accessRef.current.ok || isConfirmedHolderNow()) {
        stopRecovery();
        return;
      }
      // A tab return or an own re-acquire already in flight owns this moment; ask again later.
      if (visibilityProbeInFlight || reacquiringFromEpoch !== null) {
        scheduleRecovery();
        return;
      }
      recoveryInFlight = true;
      try {
        const observed = await apiGetLeaseStatus(fb.db!, currentUid);
        if (!isCurrentGeneration() || recovery !== pending) return;
        if (isConfirmedHolderNow()) {
          stopRecovery();
          return;
        }
        if (!observed.isKnown) {
          scheduleRecovery(); // still cannot read the server: only reads, at a slowing pace
          return;
        }
        if (observed.holderUid !== currentUid || observed.epoch !== pending.epoch) {
          // Someone else, nobody, or another epoch: not ours to take back. Show what the server shows and stop asking.
          stopRecovery();
          setObservedLease(observed);
          return;
        }
        probedEpochRef.current = pending.epoch;
        const unreachable = await probeHolder(pending.epoch, { reacquire: true });
        if (!isCurrentGeneration() || recovery !== pending) return;
        // A network drop after a good read is not a refusal; only attempts the server answered count toward the limit.
        if (!unreachable) pending.writes += 1;
        const current = leaseRef.current;
        if (isConfirmedHolderNow()
          || (current.isKnown && (current.holderUid !== currentUid || current.epoch !== pending.epoch))
          || pending.writes >= LEASE_RECOVERY_MAX_WRITE_ATTEMPTS) {
          stopRecovery();
          return;
        }
        scheduleRecovery();
      } catch {
        if (isCurrentGeneration() && recovery === pending) scheduleRecovery();
      } finally {
        recoveryInFlight = false;
      }
    };
    startLeaseRecoveryRef.current = startRecovery;
    observeLeaseRef.current = setObservedLease;
    const onOnline = () => {
      if (!recovery || recoveryInFlight) return;
      clearRecoveryTimer();
      void runRecovery();
    };
    window.addEventListener('online', onOnline);

    const unsubscribeLease = subscribeLease(fb.db, currentUid, setObservedLease);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt ??= performance.now();
        return;
      }
      if (document.visibilityState !== 'visible') return;
      // No hidden event seen before this visible one counts as an unknown (long) absence.
      const hiddenFor = hiddenAt === null ? Number.POSITIVE_INFINITY : performance.now() - hiddenAt;
      hiddenAt = null;
      if (visibilityProbeInFlight) return;

      const current = leaseRef.current;
      const confirmedHolder = current.isKnown && current.isHolder
        && current.holderUid === currentUid && confirmedEpochRef.current === current.epoch;
      if (confirmedHolder) {
        // #586: a confirmed holder stays mounted; Rules still check every read and write. A short absence does nothing, a
        // long one re-proves the lease once in the background. A refusal goes through probeHolder's fail-closed branches.
        if (hiddenFor < TAB_RETURN_RECHECK_AFTER_MS) return;
        visibilityProbeInFlight = true;
        const epoch = current.epoch;
        probedEpochRef.current = epoch;
        void probeHolder(epoch, { reacquire: true })
          .catch(() => markUnknownAfterProbeFailure(epoch, '無法確認登入狀態'))
          .finally(() => { visibilityProbeInFlight = false; });
        return;
      }

      visibilityProbeInFlight = true;

      confirmedEpochRef.current = null;
      probedEpochRef.current = null;
      stopHeartbeat();
      publishLease({ ...defaultLeaseState, error: '正在確認登入狀態…' });
      void clearSensitiveDataSafely();
      void (async () => {
        try {
          const observed = await apiGetLeaseStatus(fb.db!, currentUid);
          if (!isCurrentGeneration()) return;
          if (!observed.isKnown) {
            publishLease(observed);
            return;
          }

          probedEpochRef.current = observed.holderUid === currentUid ? observed.epoch : null;
          publishLease({ ...observed, isHolder: false });
          if (observed.holderUid === currentUid) await probeHolder(observed.epoch);
        } catch (error) {
          if (!isCurrentGeneration()) return;
          publishLease({
            ...defaultLeaseState,
            error: error instanceof Error ? error.message : '無法確認登入狀態',
          });
        } finally {
          visibilityProbeInFlight = false;
        }
      })();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      leaseGenerationRef.current += 1;
      confirmedEpochRef.current = null;
      probedEpochRef.current = null;
      unsubscribeLease();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      stopRecovery();
      stopHeartbeat();
      if (reacquireOwnExpiredLeaseRef.current === reacquireOwnExpiredLease) reacquireOwnExpiredLeaseRef.current = null;
      if (startLeaseRecoveryRef.current === startRecovery) startLeaseRecoveryRef.current = null;
      if (observeLeaseRef.current === setObservedLease) observeLeaseRef.current = null;
    };
  }, [fb?.db, currentUid]);

  useEffect(() => {
    if (!fb?.db || !currentUid || !lease.isKnown || !lease.isHolder) return;
    const generation = leaseGenerationRef.current;
    const epoch = lease.epoch;
    const stop = startLeaseHeartbeat(
      fb.db,
      currentUid,
      () => leaseRef.current.epoch,
      reason => {
        if (leaseGenerationRef.current !== generation || leaseRef.current.epoch !== epoch) return;
        const maskLostLease = () => {
          if (leaseGenerationRef.current !== generation || leaseRef.current.epoch !== epoch) return;
          confirmedEpochRef.current = null;
          stopHeartbeatRef.current?.();
          publishLease({
            ...leaseRef.current,
            isKnown: false,
            isHolder: false,
            error: reason,
          });
          void clearSensitiveDataSafely();
          emitError({ source: 'auth', message: `登入已失效，這個頁面已停止操作：${reason}` });
          // 平板閒置斷線: keep asking the server in the background; it comes back by itself once the server confirms.
          startLeaseRecoveryRef.current?.(epoch);
        };
        // #586 P2: an own, untouched, expired lease is re-acquired once without masking; anything else masks as before.
        const reacquire = reacquireOwnExpiredLeaseRef.current;
        if (!reacquire) {
          maskLostLease();
          return;
        }
        void reacquire(epoch).then(handled => { if (!handled) maskLostLease(); }, maskLostLease);
      },
    );
    stopHeartbeatRef.current = stop;
    return () => {
      stop();
      if (stopHeartbeatRef.current === stop) stopHeartbeatRef.current = null;
    };
  }, [fb?.db, currentUid, lease.isKnown, lease.isHolder, lease.epoch]);

  const isConfirmedHolder = lease.isKnown && lease.isHolder;

  // #691 P9: fixed eight hours from the moment this tab became the confirmed holder of this account. Lease updates,
  // re-confirmations, own re-acquisitions and transient states of the same account (a masked "checking" while the ID token is
  // renewed, a lease not yet re-read) do not restart it; only a real loss does (the server shows someone else or nobody, or the
  // account signed out). Date.now() is compared at each check, so a computer that slept is noticed at the next one. This can only
  // take access away: it sets a flag that the shell turns into the normal sign-out, and nothing here grants, extends or proves access.
  const holderStartRef = useRef<{ uid: string; at: number } | null>(null);
  const signedOut = !access.ok && access.reason === 'signed_out';
  const holderLost = currentUid !== null && lease.isKnown && !lease.isHolder;
  useEffect(() => {
    if (signedOut || holderLost) { holderStartRef.current = null; return; }
    if (!currentUid || !isConfirmedHolder) return;
    if (holderStartRef.current?.uid !== currentUid) holderStartRef.current = { uid: currentUid, at: Date.now() };
    const startedAt = holderStartRef.current.at;
    const check = () => {
      if (Date.now() - startedAt >= AUTO_SIGN_OUT_MS) {
        window.clearInterval(timer);
        setAutoSignOutDue(true);
      }
    };
    const timer = window.setInterval(check, AUTO_SIGN_OUT_CHECK_MS);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      setAutoSignOutDue(false);
    };
  }, [currentUid, isConfirmedHolder, signedOut, holderLost]);

  const acquireLease = async (options: AcquireLeaseOptions = {}): Promise<LeaseResult> => {
    const startingAccess = accessRef.current;
    if (!fb?.db || !startingAccess.ok) {
      return { status: 'lost', message: '尚未登入或未通過白名單' };
    }
    const uid = startingAccess.profile.uid;
    const generation = leaseGenerationRef.current;
    const isCurrentAccess = () => {
      const current = accessRef.current;
      return leaseGenerationRef.current === generation && current.ok && current.profile.uid === uid;
    };
    const observed = await apiGetLeaseStatus(fb.db, uid);
    if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
    if (!observed.isKnown) {
      confirmedEpochRef.current = null;
      publishLease(observed);
      await clearSensitiveDataSafely();
      return { status: 'lost', message: observed.error ?? '無法確認登入狀態' };
    }

    const currentConfirmed = observed.holderUid === uid && confirmedEpochRef.current === observed.epoch;
    publishLease({ ...observed, isHolder: currentConfirmed });

    // #691: another UID's lease is taken over only with an explicit confirmation that names this very epoch, whatever the
    // local clock says about expiry. Otherwise (never confirmed, or the occupant changed after it was shown) only report it.
    if (observed.holderUid !== null && observed.holderUid !== uid
      && options.confirmedTakeoverEpoch !== observed.epoch) {
      confirmedEpochRef.current = null;
      return { status: 'busy', currentHolderUid: observed.holderUid, epoch: observed.epoch, updatedAt: observed.updatedAt ?? new Date(0) };
    }

    // If this UID is already observed, first ask Rules to prove it is still valid.
    // If expired, an explicit acquire below may advance the epoch under Rules.
    if (observed.holderUid === uid && !currentConfirmed) {
      const proof = await apiRenewLease(fb.db, uid, observed.epoch);
      if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
      if (proof.status === 'acquired') {
        confirmedEpochRef.current = proof.epoch;
        const next = stateFromResult(proof, uid);
        publishLease(next);
        return proof;
      }
      if (proof.status === 'stale_epoch') {
        const latest = await apiGetLeaseStatus(fb.db, uid);
        if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
        publishLease(latest);
        return proof;
      }
    }

    const inFlight = { uid, fromEpoch: observed.epoch, generation };
    acquiringFromEpochRef.current = inFlight;
    let result: LeaseResult;
    try {
      result = await apiAcquireLease(fb.db, uid, observed.epoch, startingAccess.profile.email);
    } finally {
      if (acquiringFromEpochRef.current === inFlight) acquiringFromEpochRef.current = null;
    }
    if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
    if (result.status === 'acquired') {
      confirmedEpochRef.current = result.epoch;
      probedEpochRef.current = result.epoch;
      publishLease(stateFromResult(result, uid));
      setKicked(null);
    } else if (result.status === 'busy') {
      confirmedEpochRef.current = null;
      publishLease({
        holderUid: result.currentHolderUid,
        epoch: result.epoch,
        updatedAt: result.updatedAt,
        isKnown: true,
        isHolder: false,
        isExpired: false,
      });
    } else if (result.status === 'stale_epoch') {
      confirmedEpochRef.current = null;
      const latest = await apiGetLeaseStatus(fb.db, uid);
      if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
      // #780: the listener snapshot of that newer epoch may have been skipped while this acquire was in flight; the same
      // observation path proves an own lease (another tab of this account won the epoch) instead of leaving it unconfirmed.
      const observeLease = observeLeaseRef.current;
      if (latest.isKnown && observeLease) observeLease(latest);
      else publishLease(latest);
    } else {
      confirmedEpochRef.current = null;
      const latest = await apiGetLeaseStatus(fb.db, uid);
      if (!isCurrentAccess()) return { status: 'lost', message: '帳號或登入狀態已變更，請重新確認' };
      publishLease(latest.isKnown ? latest : { ...latest, error: result.message });
      await clearSensitiveDataSafely();
      // #780: masked and cleared first. If the server shows this account's own lease (the commit went through but its
      // read-back did not show it), the listener snapshot of it may have been skipped while the acquire was in flight, so
      // hand it to the observation path, which proves it with the server exactly as a snapshot would.
      const observeLease = observeLeaseRef.current;
      if (isCurrentAccess() && latest.isKnown && latest.holderUid === uid && observeLease) observeLease(latest);
    }
    return result;
  };

  const releaseLease = async (): Promise<boolean> => {
    const startingAccess = accessRef.current;
    const startingLease = leaseRef.current;
    if (!fb?.db || !startingAccess.ok || !startingLease.isKnown || !startingLease.isHolder || startingLease.holderUid !== startingAccess.profile.uid) return false;
    const uid = startingAccess.profile.uid;
    const epoch = startingLease.epoch;
    const generation = leaseGenerationRef.current;
    const isCurrentAccess = () => {
      const current = accessRef.current;
      return leaseGenerationRef.current === generation && current.ok && current.profile.uid === uid;
    };
    const released = await apiReleaseLease(fb.db, uid, epoch, startingAccess.profile.email);
    if (!isCurrentAccess()) return released;
    if (released) {
      confirmedEpochRef.current = null;
      stopHeartbeat();
      const observed = await apiGetLeaseStatus(fb.db, uid);
      if (!isCurrentAccess()) return released;
      publishLease(observed);
      await clearSensitiveDataSafely();
    }
    return released;
  };

  return (
    <FirebaseContext.Provider value={{ fb, fbError, storageCleanupError, access, lease, acquireLease, releaseLease, kicked, acknowledgeKicked: () => setKicked(null), autoSignOutDue, autoSignedOut, noteAutoSignOut: () => setAutoSignedOut(true) }}>
      <DataHeadProvider db={fb?.db ?? null} uid={currentUid} confirmedHolder={isConfirmedHolder} epoch={lease.epoch}>
        {children}
      </DataHeadProvider>
    </FirebaseContext.Provider>
  );
}

const DataHeadContext = createContext<DataHeadSignal | null>(null);

/**
 * #587: the newest server-confirmed command receipt (`seq`, command id, dataset, `targets`; see `subscribeDataHead`, which listens on the
 * `commands` collection, not on `system/dataHead`), watched only while this tab is a confirmed holder (otherwise null; the
 * watch stops the moment the lease is lost). It lives in its own context and component on purpose: every command of anyone adds a receipt,
 * and that must re-render only the pages that follow it, not every consumer of the Firebase context.
 */
function DataHeadProvider({ db, uid, confirmedHolder, epoch, children }: {
  db: FirebaseServices['db'] | null;
  uid: string | null;
  confirmedHolder: boolean;
  epoch: number;
  children: ReactNode;
}) {
  const [watchedHead, setWatchedHead] = useState<DataHeadSignal | null>(null);
  useEffect(() => {
    if (!db || !uid || !confirmedHolder) return;
    const unsubscribe = subscribeDataHead(db, setWatchedHead);
    return () => {
      unsubscribe();
      setWatchedHead(null);
    };
  }, [db, uid, confirmedHolder, epoch]);
  // Only a confirmed holder exposes the value; whatever an earlier watch left is dropped by its cleanup.
  return <DataHeadContext.Provider value={confirmedHolder ? watchedHead : null}>{children}</DataHeadContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDataHead(): DataHeadSignal | null {
  return useContext(DataHeadContext);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useFirebase(): FirebaseContextValue {
  const ctx = useContext(FirebaseContext);
  if (!ctx) throw new Error('useFirebase must be used within FirebaseProvider');
  return ctx;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useFirebaseOptional(): FirebaseContextValue | null {
  return useContext(FirebaseContext);
}
