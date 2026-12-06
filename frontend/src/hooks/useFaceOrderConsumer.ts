import { useEffect, useRef, useState } from 'react';
import type { Firestore } from 'firebase/firestore';
import {
  createFaceOrderConsumerRunner,
  createUnavailableFaceConsumerStatus,
  makeFaceConsumerScopeKey,
  type FaceOrderConsumerRunner,
  type FaceOrderConsumerStatus,
} from '../firebase/faceOrderConsumer';

export interface UseFaceOrderConsumerInput {
  db: Firestore;
  uid: string;
  leaseEpoch: number;
  datasetId: string | null;
  scopeConfirmed: boolean;
  hasBlockingRecovery: boolean;
}

/**
 * Mounts the single-tab FaceOrder event consumer inside `CloudSections` for the confirmed
 * `(db, uid, leaseEpoch, datasetId)` scope. Automatically stops and releases Web Locks,
 * timers, and Firestore subscriptions on unmount, lease loss, or scope change, with zero
 * state leakage across scopes.
 */
export function useFaceOrderConsumer({
  db,
  uid,
  leaseEpoch,
  datasetId,
  scopeConfirmed,
  hasBlockingRecovery,
}: UseFaceOrderConsumerInput): FaceOrderConsumerStatus {
  const activeScopeKey = datasetId && scopeConfirmed
    ? makeFaceConsumerScopeKey({ uid, leaseEpoch, datasetId })
    : `${uid}:${leaseEpoch}:unconfirmed`;

  const blockingRecoveryRef = useRef(hasBlockingRecovery);
  const runnerRef = useRef<{ scopeKey: string; runner: FaceOrderConsumerRunner } | null>(null);

  const [status, setStatus] = useState<FaceOrderConsumerStatus>(() =>
    createUnavailableFaceConsumerStatus(activeScopeKey, '正在確認操作階段與資料集狀態…'),
  );

  useEffect(() => {
    blockingRecoveryRef.current = hasBlockingRecovery;
    const current = runnerRef.current;
    if (current && current.scopeKey === activeScopeKey) {
      current.runner.notifyRecoveryStateChanged();
    }
  }, [activeScopeKey, hasBlockingRecovery]);

  useEffect(() => {
    if (!scopeConfirmed || !datasetId) {
      runnerRef.current?.runner.stop();
      runnerRef.current = null;
      return;
    }

    const scopeKey = makeFaceConsumerScopeKey({ uid, leaseEpoch, datasetId });
    const runner = createFaceOrderConsumerRunner(db, {
      scope: { uid, leaseEpoch, datasetId },
      hasBlockingRecovery: () => blockingRecoveryRef.current,
    });
    runnerRef.current = { scopeKey, runner };

    let disposed = false;
    const unsubscribe = runner.subscribe(nextStatus => {
      if (disposed || nextStatus.scopeKey !== scopeKey) return;
      setStatus(nextStatus);
    });
    runner.start();

    return () => {
      disposed = true;
      unsubscribe();
      runner.stop();
      if (runnerRef.current?.runner === runner) {
        runnerRef.current = null;
      }
    };
  }, [db, uid, leaseEpoch, datasetId, scopeConfirmed]);

  if (!scopeConfirmed || !datasetId) {
    return createUnavailableFaceConsumerStatus(activeScopeKey, '尚未確認資料集與待核對狀態，刷臉訂餐處理未啟動。');
  }
  if (status.scopeKey !== activeScopeKey) {
    return createUnavailableFaceConsumerStatus(activeScopeKey, '正在啟動刷臉訂餐處理…');
  }
  return status;
}
