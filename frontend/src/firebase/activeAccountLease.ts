/**
 * 零費用正式後端：全公司單一活躍 Google 身分使用權租約
 * 規格來源：docs/superpowers/specs/2026-10-13-free-production-backend-spec.md §4.2
 * 計畫來源（歷史）：https://github.com/cheerc/talented-easyorder/blob/d663ee71e1249737bc306738a53dadae34ed6d36/docs/superpowers/plans/2026-10-13-free-production-backend-plan.md §P04
 */

import {
  Timestamp,
  doc,
  getDocFromServer,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  type Firestore,
} from 'firebase/firestore';

type CloudAccessEventKind = 'acquire' | 'takeover' | 'release';

export const LEASE_DOC_PATH = 'system/accessLease';

/** P13c1: one immutable record per epoch change; the document id is the new epoch. */
export const ACCESS_EVENTS_COLLECTION = 'accessEvents';

/** 租約有效時長：5 分鐘 */
export const LEASE_DURATION_MS = 5 * 60 * 1000;

/** 租約心跳續約頻率：120 秒（租約 5 分鐘，容許錯過一次心跳；P16f2 S7） */
export const LEASE_HEARTBEAT_INTERVAL_MS = 120 * 1000;

/**
 * 續約連不到伺服器時，隔多久再試一次：30 秒。只在「伺服器讀不到」時重試；伺服器明確拒絕仍立刻回報。
 * 租約最後一次續約後 5 分鐘才到期，連續 {@link LEASE_RENEW_MAX_OFFLINE_FAILURES} 次失敗時仍在有效期內回報。
 */
export const LEASE_RENEW_RETRY_MS = 30 * 1000;

/** 連續幾次續約連不到伺服器才回報失效：3 次（第 120、150、180 秒），仍早於 5 分鐘到期。 */
export const LEASE_RENEW_MAX_OFFLINE_FAILURES = 3;

/** 重新檢查限流門檻：15 秒 */
export const LEASE_RECHECK_THROTTLE_MS = 15 * 1000;

/** 已確認持有的分頁隱藏超過此時間，恢復可見時在背景續約證明一次（#586）。本機時間只決定是否詢問伺服器。 */
export const TAB_RETURN_RECHECK_AFTER_MS = 60 * 1000;

/**
 * 取得或釋放（epoch 前進）提交後，回讀尚未看到新 epoch 時，再等多久各讀一次（#780）：共 4 次、最多約 3.75 秒。
 * `getDocFromServer` 與租約監聽共用同一個 watch target（spec §8，#587 段），監聽還沒收到提交、或 listen stream
 * 正在重連時，回讀會拿到提交前的租約或讀不到。epoch 只會增加，較低的 epoch 只代表「還沒看到」；較新的 epoch 或他人
 * 持有立即判定，不再等。只等讀取，不重送任何寫入。
 */
export const LEASE_COMMIT_READBACK_RETRY_MS = [250, 500, 1000, 2000] as const;

const LEASE_HEARTBEAT_LOCK_NAME = 'easyorder:system-access-lease-heartbeat';

export interface AccessLeaseDoc {
  holderUid: string | null;
  epoch: number;
  updatedAt: Timestamp;
}

export type LeaseResult =
  | {
      status: 'acquired';
      holderUid: string;
      epoch: number;
      updatedAt: Date;
    }
  | {
      status: 'busy';
      currentHolderUid: string;
      epoch: number;
      updatedAt: Date;
    }
  | {
      status: 'stale_epoch';
      expectedEpoch: number;
      actualEpoch: number;
    }
  | {
      status: 'lost';
      message: string;
      /**
       * True when the server could not be reached (or its answer could not be read back), so the result says nothing about who
       * holds the lease. FirebaseProvider decides offline-versus-denied from this flag, never from the wording of `message`.
       */
      offline?: boolean;
    };

export interface ActiveLeaseState {
  holderUid: string | null;
  epoch: number;
  updatedAt: Date | null;
  /** Only a server snapshot with valid fields sets this true. */
  isKnown: boolean;
  /** Set only after a successful Rules-authorized renew transaction and server readback. */
  isHolder: boolean;
  /** Client-clock estimate for display only. It never authorizes access or blocks an acquire attempt. */
  isExpired: boolean;
  error?: string;
}

export const defaultLeaseState: ActiveLeaseState = {
  holderUid: null,
  epoch: 0,
  updatedAt: null,
  isKnown: false,
  isHolder: false,
  isExpired: false,
  error: '尚未確認登入狀態',
};

function validEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readLeaseData(raw: unknown): { data: AccessLeaseDoc; updatedAt: Date } | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const holderUid = value.holderUid;
  if (holderUid !== null && (typeof holderUid !== 'string' || holderUid.length === 0)) return null;
  if (!validEpoch(value.epoch) || !(value.updatedAt instanceof Timestamp)) return null;

  const updatedAt = value.updatedAt.toDate();
  if (!(updatedAt instanceof Date) || !Number.isFinite(updatedAt.getTime())) return null;

  return {
    data: { holderUid: holderUid as string | null, epoch: value.epoch, updatedAt: value.updatedAt },
    updatedAt,
  };
}

/** Convert a Firestore Timestamp to Date; malformed and local values stay unknown. */
export function toLeaseDate(value: unknown): Date | null {
  if (!(value instanceof Timestamp)) return null;
  const date = value.toDate();
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Client time is only a display hint. Firestore Rules `request.time` decide whether a
 * lease can be acquired or renewed.
 */
export function isLeaseExpired(updatedAt: unknown, now = Date.now()): boolean {
  const date = toLeaseDate(updatedAt);
  return date === null || date.getTime() + LEASE_DURATION_MS <= now;
}

function unknownLeaseState(error: string): ActiveLeaseState {
  return { ...defaultLeaseState, error };
}

function stateFromServerLease(
  data: AccessLeaseDoc,
  updatedAt: Date,
): ActiveLeaseState {
  return {
    holderUid: data.holderUid,
    epoch: data.epoch,
    updatedAt,
    isKnown: true,
    // A UID match is an observation, not proof that Rules currently consider the lease valid.
    isHolder: false,
    isExpired: isLeaseExpired(data.updatedAt),
  };
}

function validateEpochArgument(epoch: number): void {
  if (!validEpoch(epoch)) throw new Error('登入狀態資訊不正確，請重新整理頁面。');
}

async function readServerLease(db: Firestore): Promise<{ data: AccessLeaseDoc; updatedAt: Date } | null> {
  const snapshot = await getDocFromServer(doc(db, LEASE_DOC_PATH));
  if (!snapshot.exists()) return null;
  return readLeaseData(snapshot.data());
}

function waitMs(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

/**
 * #780: read the lease back after a commit that moved it to `epoch`. Returns the first read that shows `epoch` or later.
 * A lower epoch, a missing document or a read that fails is asked again after {@link LEASE_COMMIT_READBACK_RETRY_MS};
 * after the last delay the last result is returned (or its error thrown), so callers decide exactly as before.
 */
async function readLeaseBackAfterEpochChange(
  db: Firestore,
  epoch: number,
): Promise<{ data: AccessLeaseDoc; updatedAt: Date } | null> {
  for (let attempt = 0; ; attempt += 1) {
    const isLastAttempt = attempt >= LEASE_COMMIT_READBACK_RETRY_MS.length;
    let lease: { data: AccessLeaseDoc; updatedAt: Date } | null;
    try {
      lease = await readServerLease(db);
    } catch (error) {
      if (isLastAttempt) throw error;
      await waitMs(LEASE_COMMIT_READBACK_RETRY_MS[attempt]!);
      continue;
    }
    if (isLastAttempt || (lease !== null && lease.data.epoch >= epoch)) return lease;
    await waitMs(LEASE_COMMIT_READBACK_RETRY_MS[attempt]!);
  }
}

function lost(message: string, offline = false): LeaseResult {
  return offline ? { status: 'lost', message, offline: true } : { status: 'lost', message };
}

async function classifyAcquireFailure(
  db: Firestore,
  expectedEpoch: number,
): Promise<LeaseResult> {
  try {
    const serverLease = await readServerLease(db);
    if (!serverLease) return lost('無法確認登入狀態，請重新整理頁面；若持續發生，請聯絡維護者。');

    const { data, updatedAt } = serverLease;
    if (data.epoch !== expectedEpoch) {
      return { status: 'stale_epoch', expectedEpoch, actualEpoch: data.epoch };
    }
    if (data.holderUid !== null) {
      return {
        status: 'busy',
        currentHolderUid: data.holderUid,
        epoch: data.epoch,
        updatedAt,
      };
    }
    return lost('無法開始使用，請確認網路與帳號狀態後再試一次。');
  } catch {
    return lost('目前無法連線確認登入狀態，請確認網路後再試。', true);
  }
}

async function confirmCommittedLease(
  db: Firestore,
  uid: string,
  epoch: number,
  options: { epochAdvanced?: boolean } = {},
): Promise<LeaseResult> {
  try {
    const serverLease = options.epochAdvanced
      ? await readLeaseBackAfterEpochChange(db, epoch)
      : await readServerLease(db);
    if (!serverLease) return lost('無法從伺服器確認登入結果，請重新整理頁面確認。', true);
    const { data, updatedAt } = serverLease;
    if (data.holderUid !== uid || data.epoch !== epoch) {
      return lost('登入狀態在確認前已改變（可能有其他人登入），請重新整理頁面。');
    }
    return { status: 'acquired', holderUid: uid, epoch, updatedAt };
  } catch {
    return lost('登入已送出，但回讀失敗，暫不顯示資料。請重新整理頁面確認。', true);
  }
}

/**
 * The access record of one epoch change, written in the same transaction as the lease update. Rules bind the two
 * (`existsAfter` on the lease, `get`/`getAfter` on the event), so neither can commit without the other.
 */
function accessEventFor(
  kind: CloudAccessEventKind,
  holderUid: string | null,
  previousHolderUid: string | null,
  actorUid: string,
  actorEmail: string,
) {
  return { kind, holderUid, previousHolderUid, actorUid, actorEmail, at: serverTimestamp() };
}

/**
 * #691 P7: who is in. The access record of the lease's current epoch names the operator who acquired or took over
 * (`actorEmail`); every approved operator may read it, so no extra Rules permission is needed. The record is trusted only
 * when it names the holder the caller is asking about. Anything else (missing, unreadable, mismatched, offline) is
 * `null`: screens then say 其他人 instead of a name. This is display only and never grants or proves access.
 */
export async function readLeaseTakerEmail(
  db: Firestore,
  epoch: number,
  holderUid: string,
): Promise<string | null> {
  try {
    const snapshot = await getDocFromServer(doc(db, ACCESS_EVENTS_COLLECTION, String(epoch)));
    if (!snapshot.exists()) return null;
    const data = snapshot.data();
    if (data.holderUid !== holderUid) return null;
    return typeof data.actorEmail === 'string' && data.actorEmail.trim() ? data.actorEmail : null;
  } catch {
    return null;
  }
}

/**
 * Acquire always reaches Firestore Rules. Local time is never used to decide whether
 * another holder has expired; Rules compare the old timestamp with request.time.
 */
export async function acquireLease(
  db: Firestore,
  uid: string,
  expectedEpoch: number,
  actorEmail: string,
): Promise<LeaseResult> {
  if (!uid || !uid.trim()) throw new Error('acquireLease 要求有效 uid');
  if (!actorEmail || !actorEmail.trim()) throw new Error('acquireLease 要求有效 actorEmail');
  validateEpochArgument(expectedEpoch);

  try {
    const leaseRef = doc(db, LEASE_DOC_PATH);
    const result = await runTransaction(db, async tx => {
      const snapshot = await tx.get(leaseRef);
      if (!snapshot.exists()) return { status: 'lost' as const, message: '系統尚未完成初始設定，請聯絡維護者。' };

      const parsed = readLeaseData(snapshot.data());
      if (!parsed) return { status: 'lost' as const, message: '無法確認登入狀態，請重新整理頁面；若持續發生，請聯絡維護者。' };
      const { data } = parsed;

      if (data.epoch !== expectedEpoch) {
        return { status: 'stale_epoch' as const, expectedEpoch, actualEpoch: data.epoch };
      }
      if (data.epoch === Number.MAX_SAFE_INTEGER) {
        return { status: 'lost' as const, message: '登入狀態已達上限，請聯絡維護者。' };
      }

      // The Rules decide whether this holder is null/expired using request.time. The document the transaction read
      // only tells the record which kind it is; Rules re-derive the kind from the lease before and after.
      const newEpoch = data.epoch + 1;
      tx.update(leaseRef, {
        holderUid: uid,
        epoch: newEpoch,
        updatedAt: serverTimestamp(),
      });
      tx.set(
        doc(db, ACCESS_EVENTS_COLLECTION, String(newEpoch)),
        accessEventFor(data.holderUid === null ? 'acquire' : 'takeover', uid, data.holderUid, uid, actorEmail),
      );
      return { status: 'pending' as const, epoch: newEpoch };
    });

    if (result.status !== 'pending') return result;
    return confirmCommittedLease(db, uid, result.epoch, { epochAdvanced: true });
  } catch {
    return classifyAcquireFailure(db, expectedEpoch);
  }
}

/** Renew is also the server-authorized proof used before rendering a holder's data. */
export async function renewLease(
  db: Firestore,
  uid: string,
  expectedEpoch: number,
): Promise<LeaseResult> {
  if (!uid || !uid.trim()) throw new Error('renewLease 要求有效 uid');
  validateEpochArgument(expectedEpoch);

  try {
    const leaseRef = doc(db, LEASE_DOC_PATH);
    const result = await runTransaction(db, async tx => {
      const snapshot = await tx.get(leaseRef);
      if (!snapshot.exists()) return { status: 'lost' as const, message: '找不到登入狀態，請重新整理頁面。' };

      const parsed = readLeaseData(snapshot.data());
      if (!parsed) return { status: 'lost' as const, message: '無法確認登入狀態，請重新整理頁面；若持續發生，請聯絡維護者。' };
      const { data } = parsed;
      if (data.epoch !== expectedEpoch) {
        return { status: 'stale_epoch' as const, expectedEpoch, actualEpoch: data.epoch };
      }
      if (data.holderUid !== uid) {
        return { status: 'lost' as const, message: '其他人已登入或登入已失效，這個頁面已停止操作。請重新登入。' };
      }

      tx.update(leaseRef, {
        holderUid: uid,
        epoch: data.epoch,
        updatedAt: serverTimestamp(),
      });
      return { status: 'pending' as const };
    });

    if (result.status !== 'pending') return result;
    return confirmCommittedLease(db, uid, expectedEpoch);
  } catch {
    try {
      const serverLease = await readServerLease(db);
      if (serverLease && serverLease.data.epoch !== expectedEpoch) {
        return { status: 'stale_epoch', expectedEpoch, actualEpoch: serverLease.data.epoch };
      }
      return lost('無法確認登入仍有效，這個頁面已停止操作。請重新登入。');
    } catch {
      return lost('目前無法連線確認登入仍有效，這個頁面已停止操作。請確認網路後重新登入。', true);
    }
  }
}

/** Release succeeds only when its post-commit server read confirms the exact new state. */
export async function releaseLease(
  db: Firestore,
  uid: string,
  expectedEpoch: number,
  actorEmail: string,
): Promise<boolean> {
  if (!uid || !uid.trim() || !actorEmail || !actorEmail.trim()) return false;
  try {
    validateEpochArgument(expectedEpoch);
    const leaseRef = doc(db, LEASE_DOC_PATH);
    const result = await runTransaction(db, async tx => {
      const snapshot = await tx.get(leaseRef);
      if (!snapshot.exists()) return { status: 'not_released' as const };
      const parsed = readLeaseData(snapshot.data());
      if (!parsed) return { status: 'not_released' as const };
      const { data } = parsed;
      if (data.epoch !== expectedEpoch || data.holderUid !== uid || data.epoch === Number.MAX_SAFE_INTEGER) {
        return { status: 'not_released' as const };
      }

      const newEpoch = data.epoch + 1;
      tx.update(leaseRef, {
        holderUid: null,
        epoch: newEpoch,
        updatedAt: serverTimestamp(),
      });
      tx.set(
        doc(db, ACCESS_EVENTS_COLLECTION, String(newEpoch)),
        accessEventFor('release', null, uid, uid, actorEmail),
      );
      return { status: 'pending' as const, epoch: newEpoch };
    });
    if (result.status !== 'pending') return false;

    const serverLease = await readLeaseBackAfterEpochChange(db, result.epoch);
    return Boolean(
      serverLease &&
      serverLease.data.holderUid === null &&
      serverLease.data.epoch === result.epoch,
    );
  } catch {
    return false;
  }
}

/** Server-only lease read. A UID match here is not itself an authorization proof. */
export async function getLeaseStatus(db: Firestore, currentUid?: string): Promise<ActiveLeaseState> {
  void currentUid;
  try {
    const serverLease = await readServerLease(db);
    if (!serverLease) return unknownLeaseState('無法確認登入狀態，請重新整理頁面。');
    return stateFromServerLease(serverLease.data, serverLease.updatedAt);
  } catch {
    return unknownLeaseState('目前無法從伺服器讀取登入狀態，請確認網路後再試。');
  }
}

/**
 * Observe server lease changes. Cache-only and pending-write observations are not
 * emitted: they cannot grant access or revoke a previously server-confirmed lease.
 * The initial provider state remains unknown until a server-confirmed snapshot or
 * server-authorized renew probe arrives. Missing/malformed/server-error states are
 * emitted as unknown so the provider fails closed.
 */
export function subscribeLease(
  db: Firestore,
  currentUid: string | null,
  onUpdate: (state: ActiveLeaseState) => void,
): () => void {
  void currentUid;
  try {
    const leaseRef = doc(db, LEASE_DOC_PATH);
    return onSnapshot(
      leaseRef,
      { includeMetadataChanges: true },
      snapshot => {
        if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
          return;
        }
        if (!snapshot.exists()) {
          onUpdate(unknownLeaseState('找不到登入狀態，請重新整理頁面。'));
          return;
        }
        const parsed = readLeaseData(snapshot.data());
        if (!parsed) {
          onUpdate(unknownLeaseState('無法確認登入狀態，請重新整理頁面。'));
          return;
        }
        onUpdate(stateFromServerLease(parsed.data, parsed.updatedAt));
      },
      () => onUpdate(unknownLeaseState('無法即時確認登入狀態，請重新整理頁面。')),
    );
  } catch {
    onUpdate(unknownLeaseState('無法即時確認登入狀態，請重新整理頁面。'));
    return () => {};
  }
}

/**
 * Elect one same-origin tab to perform scheduled renewals. Web Locks are available
 * on the supported HTTPS/modern Chromium clients; browsers without Web Locks fail
 * closed rather than allowing multiple tabs to write renewals.
 */
export function startLeaseHeartbeat(
  db: Firestore,
  uid: string,
  getEpoch: () => number,
  onLost: (reason: string) => void,
): () => void {
  let stopped = false;
  let failureReported = false;
  let inFlight = false;
  // Consecutive renewals that could not reach the server (offline-flagged). Reset by any renewal the server confirms.
  let offlineFailures = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseLeadership: (() => void) | null = null;
  const abortController = new AbortController();

  const clearRetry = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    abortController.abort();
    if (timer !== null) clearInterval(timer);
    timer = null;
    clearRetry();
    releaseLeadership?.();
    releaseLeadership = null;
  };

  const reportLost = (reason: string) => {
    if (stopped || failureReported) return;
    failureReported = true;
    stop();
    void onLost(reason);
  };

  const renew = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const result = await renewLease(db, uid, getEpoch());
      if (stopped) return;
      if (result.status === 'acquired') {
        offlineFailures = 0;
        clearRetry();
        return;
      }
      // 平板閒置斷線: a renewal that only could not reach the server is retried while the lease is still valid; local
      // state never extends anything (Rules decide every write). A refusal the server shows is reported at once, as before.
      if (result.status === 'lost' && result.offline === true) {
        offlineFailures += 1;
        if (offlineFailures < LEASE_RENEW_MAX_OFFLINE_FAILURES) {
          clearRetry();
          retryTimer = setTimeout(() => { retryTimer = null; void renew(); }, LEASE_RENEW_RETRY_MS);
          return;
        }
      }
      reportLost(`登入狀態更新失敗：${result.status === 'lost' ? result.message : '登入狀態已改變'}`);
    } catch (error) {
      if (!stopped) reportLost(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight = false;
    }
  };

  const lockManager = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!lockManager) {
    reportLost('此瀏覽器不支援安全的跨分頁續約，已停止授權資料存取');
    return stop;
  }

  const isAbortError = (error: unknown) =>
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';

  void Promise.resolve().then(() => lockManager.request(
    LEASE_HEARTBEAT_LOCK_NAME,
    { mode: 'exclusive', signal: abortController.signal },
    async lock => {
      if (!lock || stopped) return;
      timer = setInterval(() => { void renew(); }, LEASE_HEARTBEAT_INTERVAL_MS);
      await new Promise<void>(resolve => {
        releaseLeadership = resolve;
        if (stopped) resolve();
      });
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  )).catch(error => {
    if (stopped || isAbortError(error)) return;
    reportLost(error instanceof Error ? error.message : String(error));
  });

  return stop;
}
