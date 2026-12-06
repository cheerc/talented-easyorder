import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Firestore } from 'firebase/firestore';
import type { CommandErrorCode } from '../../domain/cloudCommands';
import {
  CLOUD_PENDING_JOURNAL_PAGE_SIZE,
  CLOUD_PENDING_JOURNAL_CAPACITY,
  cloudPendingJournalForRepository,
  PendingJournalUnavailableError,
  type PendingCommandIdentity,
  type PendingJournalChangeSource,
} from '../../firebase/cloudPendingJournal';
import { createCloudCommandRepository, type PendingReceiptCheck } from '../../firebase/cloudCommandRepository';
import { HelpTip } from '../ui/HelpTip';
import './CloudPendingRecoveryBoundary.css';

/** A same-tab command in flight stays quiet this long before its row is shown (matches the 10 s result-check prompt, #585). */
const QUIET_IN_FLIGHT_MS = 10_000;

type RowStatus = 'in-flight' | 'not-found' | 'read-error' | 'different-dataset' | 'confirmed';

interface PendingRow {
  record: PendingCommandIdentity;
  status: RowStatus;
  seq?: number;
  cleanupPending?: boolean;
}

interface RecoveryState {
  scope: { db: Firestore; uid: string; leaseEpoch: number; datasetId: string | null } | null;
  initialReady: boolean;
  shellMounted: boolean;
  online: boolean;
  busy: boolean;
  error: 'journal' | 'query' | null;
  errorCode: CommandErrorCode | null;
  rows: PendingRow[];
  total: number;
  gateRequired: boolean;
  continued: boolean;
  pageIndex: number;
}

const initialState: RecoveryState = {
  scope: null,
  initialReady: false,
  shellMounted: false,
  online: true,
  busy: true,
  error: null,
  errorCode: null,
  rows: [],
  total: 0,
  gateRequired: true,
  continued: false,
  pageIndex: 0,
};

function sameIdentityList(left: readonly PendingCommandIdentity[], right: readonly PendingCommandIdentity[]): boolean {
  return left.length === right.length && left.every((record, index) => (
    record.commandId === right[index]?.commandId
      && record.datasetId === right[index]?.datasetId
      && record.uid === right[index]?.uid
  ));
}

function codeOf(error: unknown): CommandErrorCode | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null;
  const value = (error as { code?: unknown }).code;
  return typeof value === 'string' ? value as CommandErrorCode : null;
}

function statusText(row: PendingRow): string {
  switch (row.status) {
    case 'in-flight': return '同分頁的提交仍在執行；保留編號，勿另送。';
    case 'not-found': return '前次有一筆送出未收到確認（伺服器查無資料）。若非剛才的操作，請確認無誤後清除。';
    case 'read-error': return '目前無法安全確認伺服器結果；保留編號。';
    case 'different-dataset': return '原資料集與目前不同；已保留編號，需由維護者核對。';
    case 'confirmed': return row.cleanupPending
      ? '已確認原命令入帳；本機追蹤編號尚未清除，之後會再核對。'
      : '已確認原命令入帳。';
  }
}

function blocksIndependentWork(row: PendingRow): boolean {
  return row.status !== 'confirmed';
}

function locksShellGate(row: PendingRow): boolean {
  return row.status !== 'confirmed' && row.status !== 'not-found';
}

export interface CloudPendingRecoveryScopeInfo {
  scopeConfirmed: boolean;
  datasetId: string | null;
  gateLocked: boolean;
  online: boolean;
}

export interface CloudPendingRecoveryBoundaryProps {
  db: Firestore;
  uid: string;
  leaseEpoch: number;
  children: (
    hasUnresolvedPendingCommands: boolean,
    recoveryScope?: CloudPendingRecoveryScopeInfo,
  ) => ReactNode;
}

export function CloudPendingRecoveryBoundary({ db, uid, leaseEpoch, children }: CloudPendingRecoveryBoundaryProps) {
  const journal = useMemo(() => cloudPendingJournalForRepository(db), [db]);
  const repository = useMemo(() => createCloudCommandRepository(db), [db]);
  const generationRef = useRef(0);
  const renderedScopeRef = useRef({ db, uid, leaseEpoch });
  const confirmedScopeRef = useRef<RecoveryState['scope']>(null);
  if (renderedScopeRef.current.db !== db || renderedScopeRef.current.uid !== uid
    || renderedScopeRef.current.leaseEpoch !== leaseEpoch) {
    renderedScopeRef.current = { db, uid, leaseEpoch };
    generationRef.current += 1;
    confirmedScopeRef.current = null;
  }
  const [state, setState] = useState<RecoveryState>(initialState);
  const initialReadyRef = useRef(false);
  const mountedShellRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const mountedRef = useRef(false);
  const onlineRef = useRef(true);
  const reconnectQueuedRef = useRef(false);
  const ownerScopeRef = useRef({ db, uid, leaseEpoch });

  const isCurrentPropsScope = useCallback(() => (
    renderedScopeRef.current.db === db
      && renderedScopeRef.current.uid === uid
      && renderedScopeRef.current.leaseEpoch === leaseEpoch
  ), [db, leaseEpoch, uid]);

  const isCurrentGeneration = useCallback((generation: number) => (
    mountedRef.current && onlineRef.current && generation === generationRef.current && isCurrentPropsScope()
  ), [isCurrentPropsScope]);

  const recover = useCallback(async (
    source: 'initial' | 'same-tab' | 'other-tab' | 'retry' | 'reconnect' | 'owner-change',
  ) => {
    if (!isCurrentPropsScope()) return;
    const generation = ++generationRef.current;
    const initial = source === 'initial';
    const external = source === 'other-tab' || source === 'reconnect' || source === 'owner-change';
    let scannedRecords: PendingCommandIdentity[] | null = null;
    let confirmedDatasetId: string | null = null;
    const rows: PendingRow[] = [];
    setState(previous => ({
      ...previous,
      scope: initial || source === 'owner-change' ? null : previous.scope,
      online: onlineRef.current,
      busy: true,
      error: null,
      errorCode: null,
      ...(initial ? { initialReady: false, shellMounted: false, gateRequired: true, continued: false } : {}),
      ...(external ? {
        gateRequired: true,
        continued: false,
        ...(source === 'owner-change' ? { rows: [], total: 0 } : {}),
      } : {}),
    }));
    try {
      if (!onlineRef.current) {
        setState(previous => ({
          ...previous,
          online: false,
          busy: false,
          gateRequired: true,
          continued: false,
        }));
        return;
      }
      await journal.migrateLegacyOrderSlot();
      if (!isCurrentGeneration(generation)) return;
      const snapshot = await journal.readAll();
      if (!isCurrentGeneration(generation)) return;
      if (!snapshot.complete || snapshot.total !== snapshot.records.length || snapshot.total > CLOUD_PENDING_JOURNAL_CAPACITY) {
        throw new PendingJournalUnavailableError();
      }
      scannedRecords = snapshot.records;
      const before = await repository.getPendingRecoveryContext(leaseEpoch);
      if (!isCurrentGeneration(generation)) return;
      if (before.uid !== uid || before.leaseEpoch !== leaseEpoch) {
        const error = new Error('holder changed') as Error & { code: CommandErrorCode };
        error.code = 'LEASE_LOST';
        throw error;
      }
      confirmedDatasetId = before.datasetId;

      const removed = new Set<string>();
      for (let offset = 0; offset < snapshot.records.length; offset += CLOUD_PENDING_JOURNAL_PAGE_SIZE) {
        if (!isCurrentGeneration(generation)) return;
        const page = snapshot.records.slice(offset, offset + CLOUD_PENDING_JOURNAL_PAGE_SIZE);
        const checks = page.map(record => journal.isInFlight(record, leaseEpoch)
          ? null
          : before.datasetId === record.datasetId ? record : null);
        const queryRecords = page.filter((record, index) => checks[index] === record);
        let queryResults: PendingReceiptCheck[] = [];
        let pageError: unknown = null;
        if (queryRecords.length > 0) {
          try {
            queryResults = await repository.confirmPendingPage(queryRecords, leaseEpoch);
          } catch (error) {
            pageError = error;
          }
        }
        if (!isCurrentGeneration(generation)) return;
        let queryIndex = 0;
        for (let index = 0; index < page.length; index += 1) {
          const record = page[index];
          if (journal.isInFlight(record, leaseEpoch)) {
            rows.push({ record, status: 'in-flight' });
            continue;
          }
          if (record.datasetId !== before.datasetId) {
            rows.push({ record, status: 'different-dataset' });
            continue;
          }
          if (pageError) {
            rows.push({ record, status: 'read-error' });
            continue;
          }
          const result = queryResults[queryIndex++];
          if (!result) throw new PendingJournalUnavailableError();
          if (result.status === 'different-dataset') {
            rows.push({ record, status: 'different-dataset' });
          } else if (result.status === 'not-found') {
            rows.push({ record, status: 'not-found' });
          } else if (record.uid !== uid) {
            rows.push({ record, status: 'confirmed', seq: result.receipt.seq, cleanupPending: true });
          } else {
            try {
              const didRemove = await journal.removeIf(record, () => (
                isCurrentGeneration(generation)
                  && before.uid === uid
                  && record.uid === uid
                  && before.leaseEpoch === leaseEpoch
                  && before.datasetId === record.datasetId
              ));
              if (!isCurrentGeneration(generation)) return;
              if (didRemove) removed.add(record.commandId);
              else rows.push({ record, status: 'confirmed', seq: result.receipt.seq, cleanupPending: true });
            } catch {
              if (!isCurrentGeneration(generation)) return;
              rows.push({ record, status: 'confirmed', seq: result.receipt.seq, cleanupPending: true });
            }
          }
        }
        if (pageError) {
          const code = codeOf(pageError);
          if (code === 'LEASE_LOST' || code === 'UNAUTHORIZED' || code === 'MAINTENANCE') throw pageError;
        }
      }

      const after = await repository.getPendingRecoveryContext(leaseEpoch);
      if (!isCurrentGeneration(generation)) return;
      if (before.uid !== after.uid || before.datasetId !== after.datasetId || before.leaseEpoch !== after.leaseEpoch) {
        const error = new Error('recovery context changed') as Error & { code: CommandErrorCode };
        error.code = 'LEASE_LOST';
        throw error;
      }
      const finalSnapshot = await journal.readAll();
      if (!isCurrentGeneration(generation)) return;
      if (!finalSnapshot.complete || finalSnapshot.total !== finalSnapshot.records.length) throw new PendingJournalUnavailableError();
      if (initial) {
        const expectedRemaining = snapshot.records.filter(record => !removed.has(record.commandId));
        if (!sameIdentityList(expectedRemaining, finalSnapshot.records)) throw new PendingJournalUnavailableError();
      }
      const rowsById = new Map(rows.map(row => [row.record.commandId, row]));
      const finalRows = finalSnapshot.records.map(record => rowsById.get(record.commandId) ?? {
        record,
        status: journal.isInFlight(record, leaseEpoch) ? 'in-flight' as const : 'read-error' as const,
      });
      const unresolved = finalRows.some(blocksIndependentWork);
      const hardBlocked = finalRows.some(locksShellGate);
      if (!isCurrentGeneration(generation)) return;
      const nextScope = { db, uid, leaseEpoch, datasetId: before.datasetId };
      const previousConfirmedScope = confirmedScopeRef.current;
      const sameConfirmedScope = previousConfirmedScope?.db === db
        && previousConfirmedScope.uid === uid
        && previousConfirmedScope.leaseEpoch === leaseEpoch
        && previousConfirmedScope.datasetId === before.datasetId;
      confirmedScopeRef.current = nextScope;
      initialReadyRef.current = true;
      pendingRefreshRef.current = false;
      const shellMounted = mountedShellRef.current || !hardBlocked;
      mountedShellRef.current = shellMounted;
      setState(previous => ({
        ...previous,
        scope: nextScope,
        online: true,
        initialReady: true,
        shellMounted,
        busy: false,
        error: null,
        errorCode: null,
        rows: finalRows,
        total: finalSnapshot.total,
        gateRequired: unresolved && (initial || external || !sameConfirmedScope || previous.gateRequired),
        continued: initial || external || !sameConfirmedScope ? false : previous.continued,
        pageIndex: 0,
      }));
    } catch (error) {
      if (!isCurrentGeneration(generation)) return;
      const journalFailure = error instanceof PendingJournalUnavailableError;
      initialReadyRef.current = !initial;
      const rowsById = new Map(rows.map(row => [row.record.commandId, row]));
      const visibleRows = scannedRecords
        ? scannedRecords.map(record => rowsById.get(record.commandId) ?? {
          record,
          status: journal.isInFlight(record, leaseEpoch) ? 'in-flight' as const : 'read-error' as const,
        })
        : null;
      const failedScope = { db, uid, leaseEpoch, datasetId: confirmedDatasetId };
      confirmedScopeRef.current = confirmedDatasetId === null ? null : failedScope;
      setState(previous => ({
        ...previous,
        scope: failedScope,
        online: true,
        initialReady: !initial || previous.initialReady,
        shellMounted: previous.shellMounted,
        busy: false,
        error: journalFailure ? 'journal' : 'query',
        errorCode: codeOf(error),
        ...(visibleRows ? { rows: visibleRows, total: visibleRows.length } : {}),
        gateRequired: true,
        continued: false,
        pageIndex: 0,
      }));
    }
  }, [db, isCurrentGeneration, isCurrentPropsScope, journal, leaseEpoch, repository, uid]);

  const recoverRef = useRef(recover);

  useLayoutEffect(() => {
    recoverRef.current = recover;
  }, [recover]);

  useEffect(() => {
    mountedRef.current = true;
    onlineRef.current = typeof navigator === 'undefined' || navigator.onLine;
    reconnectQueuedRef.current = false;
    if (!onlineRef.current) {
      setState(previous => ({ ...previous, online: false, busy: false, gateRequired: true, continued: false }));
    }

    const handleOffline = () => {
      onlineRef.current = false;
      generationRef.current += 1;
      setState(previous => ({
        ...previous,
        online: false,
        busy: false,
        error: null,
        errorCode: null,
        gateRequired: true,
        continued: false,
      }));
    };

    const handleOnline = () => {
      onlineRef.current = true;
      generationRef.current += 1;
      setState(previous => ({
        ...previous,
        online: true,
        busy: true,
        error: null,
        errorCode: null,
        gateRequired: true,
        continued: false,
      }));
      if (reconnectQueuedRef.current) return;
      reconnectQueuedRef.current = true;
      queueMicrotask(() => {
        reconnectQueuedRef.current = false;
        if (!mountedRef.current || !onlineRef.current) return;
        void recoverRef.current('reconnect');
      });
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    void recoverRef.current('initial');
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const previous = ownerScopeRef.current;
    if (previous.db === db && previous.uid === uid && previous.leaseEpoch === leaseEpoch) return;
    ownerScopeRef.current = { db, uid, leaseEpoch };
    void recover('owner-change');
  }, [db, leaseEpoch, recover, uid]);

  useEffect(() => journal.subscribe((source: PendingJournalChangeSource) => {
    if (!initialReadyRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    if (source === 'storage-cleared') {
      setState(previous => ({ ...previous, error: 'journal', gateRequired: true, continued: false, busy: false }));
      return;
    }
    void recover(source === 'other-tab' ? 'other-tab' : 'same-tab');
  }), [journal, recover]);

  useEffect(() => {
    if (state.initialReady && pendingRefreshRef.current) {
      pendingRefreshRef.current = false;
      void recover('same-tab');
    }
  }, [recover, state.initialReady]);

  const scope = state.scope;
  const scopeMatchesOwner = scope !== null && scope.db === db
    && scope.uid === uid && scope.leaseEpoch === leaseEpoch;
  const scopeConfirmed = scope !== null && scopeMatchesOwner && scope.datasetId !== null;
  const scopedRows = scopeMatchesOwner ? state.rows : [];
  const hasUnresolved = scopedRows.some(row => row.status !== 'confirmed');
  const blockers = scopedRows.filter(blocksIndependentWork);
  const canStartRecoveryCheck = mountedRef.current
    && scopeMatchesOwner
    && isCurrentPropsScope()
    && state.error !== null
    && state.online
    && onlineRef.current
    && !state.busy;
  const canManualContinue = scopeConfirmed
    && blockers.length > 0 && blockers.every(row => row.status === 'not-found') && !state.busy;
  const hasHardBlocker = scopedRows.some(locksShellGate);
  const hardGateRequired = state.gateRequired && hasHardBlocker;
  const gateLocked = !scopeConfirmed || !state.online || !state.initialReady
    || state.busy && (hardGateRequired || !state.shellMounted)
    || scopeMatchesOwner && state.error !== null || hardGateRequired && !state.continued;
  // Display only (#585 R9): while every row is a same-tab command in flight (or confirmed with nothing left to clean up) and the
  // system is healthy, the section would only repeat what the page already shows and push the page down. It comes back after
  // QUIET_IN_FLIGHT_MS, and any other state (check, offline, owner change, error, not-found, read-error, other dataset, cleanup
  // pending, locked gate) shows it exactly as before. The gate itself (`gateLocked`, `gateRequired`, `hasUnresolved`) is untouched.
  const hasInFlight = scopedRows.some(row => row.status === 'in-flight');
  const [inFlightOverdue, setInFlightOverdue] = useState(false);
  useEffect(() => {
    if (!hasInFlight) {
      setInFlightOverdue(false);
      return;
    }
    const timer = window.setTimeout(() => setInFlightOverdue(true), QUIET_IN_FLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [hasInFlight]);
  const onlyQuietRows = scopedRows.every(row => row.status === 'in-flight'
    || (row.status === 'confirmed' && !row.cleanupPending));
  const quietSameTab = scopeConfirmed && state.initialReady && state.online && state.error === null
    && state.shellMounted && !gateLocked && onlyQuietRows && !inFlightOverdue;
  const pageStart = state.pageIndex * CLOUD_PENDING_JOURNAL_PAGE_SIZE;
  const visibleRows = scopedRows.slice(pageStart, pageStart + CLOUD_PENDING_JOURNAL_PAGE_SIZE);
  const pageCount = Math.max(1, Math.ceil(scopedRows.length / CLOUD_PENDING_JOURNAL_PAGE_SIZE));

  const retryOne = async (record: PendingCommandIdentity) => {
    const generation = generationRef.current;
    if (!scopeConfirmed || !isCurrentGeneration(generation)) return;
    try {
      const [result] = await repository.confirmPendingPage([record], leaseEpoch);
      if (!isCurrentGeneration(generation)) return;
      if (result.status === 'matched') {
        if (record.uid !== uid) {
          setState(previous => {
            const nextRows = previous.rows.map(row => row.record.commandId === record.commandId
              ? { record, status: 'confirmed' as const, seq: result.receipt.seq, cleanupPending: true }
              : row);
            const stillUnresolved = nextRows.some(blocksIndependentWork);
            return {
              ...previous,
              rows: nextRows,
              gateRequired: stillUnresolved ? previous.gateRequired : false,
              continued: stillUnresolved ? previous.continued : false,
            };
          });
          return;
        }
        try {
          const removed = await journal.removeIf(record, () => (
            isCurrentGeneration(generation)
              && record.uid === uid
              && record.datasetId === state.scope?.datasetId
          ));
          if (!isCurrentGeneration(generation)) return;
          setState(previous => ({
            ...previous,
            rows: removed
              ? previous.rows.filter(row => row.record.commandId !== record.commandId)
              : previous.rows.map(row => row.record.commandId === record.commandId
                ? { record, status: 'confirmed', seq: result.receipt.seq, cleanupPending: true }
                : row),
            total: removed ? Math.max(0, previous.total - 1) : previous.total,
            gateRequired: removed ? previous.rows.some(row => row.record.commandId !== record.commandId && blocksIndependentWork(row)) : previous.gateRequired,
            continued: false,
          }));
        } catch {
          if (!isCurrentGeneration(generation)) return;
          setState(previous => ({
            ...previous,
            rows: previous.rows.map(row => row.record.commandId === record.commandId
              ? { record, status: 'confirmed', seq: result.receipt.seq, cleanupPending: true }
              : row),
          }));
        }
      } else {
        setState(previous => ({
          ...previous,
          rows: previous.rows.map(row => row.record.commandId === record.commandId
            ? { record, status: result.status === 'different-dataset' ? 'different-dataset' : 'not-found' }
            : row),
          gateRequired: true,
          continued: false,
        }));
      }
    } catch (error) {
      if (!isCurrentGeneration(generation)) return;
      setState(previous => ({
        ...previous,
        rows: previous.rows.map(row => row.record.commandId === record.commandId
          ? { record, status: 'read-error' }
          : row),
        gateRequired: true,
        continued: false,
        error: codeOf(error) === 'LOCAL_STORAGE_UNAVAILABLE' ? 'journal' : null,
        errorCode: codeOf(error),
      }));
    }
  };

  const manualContinue = () => {
    if (!scopeConfirmed || !canManualContinue || !onlineRef.current) return;
    mountedShellRef.current = true;
    setState(previous => ({ ...previous, shellMounted: true, continued: true, gateRequired: false }));
  };

  const handleDismiss = async (record: PendingCommandIdentity) => {
    const generation = generationRef.current;
    const confirmedScope = confirmedScopeRef.current;
    if (!scopeConfirmed || state.busy || !onlineRef.current || !isCurrentGeneration(generation)) return;
    if (!confirmedScope
      || confirmedScope.db !== db
      || confirmedScope.uid !== uid
      || confirmedScope.leaseEpoch !== leaseEpoch
      || confirmedScope.datasetId === null
      || confirmedScope.datasetId !== state.scope?.datasetId) return;
    const visibleRow = visibleRows.find(row => (
      row.status === 'not-found'
        && row.record.commandId === record.commandId
        && row.record.datasetId === record.datasetId
        && row.record.uid === record.uid
    ));
    if (!visibleRow) return;
    if (record.datasetId !== confirmedScope.datasetId) return;
    if (journal.isInFlight(record, leaseEpoch)) return;
    try {
      const removeRecord = journal.dismiss ?? journal.removeIf;
      const removed = await removeRecord(record, () => {
        const liveScope = confirmedScopeRef.current;
        return isCurrentGeneration(generation)
          && liveScope !== null
          && liveScope.db === db
          && liveScope.uid === uid
          && liveScope.leaseEpoch === leaseEpoch
          && liveScope.datasetId === record.datasetId
          && !journal.isInFlight(record, leaseEpoch);
      });
      if (!isCurrentGeneration(generation) || !removed) return;
      setState(previous => {
        const nextRows = previous.rows.filter(row => !(
          row.record.commandId === record.commandId
            && row.record.datasetId === record.datasetId
            && row.record.uid === record.uid
        ));
        const nextTotal = Math.max(0, previous.total - 1);
        const maxPageIndex = Math.max(0, Math.ceil(nextRows.length / CLOUD_PENDING_JOURNAL_PAGE_SIZE) - 1);
        const stillUnresolved = nextRows.some(blocksIndependentWork);
        return {
          ...previous,
          rows: nextRows,
          total: nextTotal,
          gateRequired: stillUnresolved ? previous.gateRequired : false,
          continued: stillUnresolved ? previous.continued : false,
          pageIndex: Math.min(previous.pageIndex, maxPageIndex),
        };
      });
    } catch {
      if (!isCurrentGeneration(generation)) return;
      setState(previous => ({
        ...previous,
        error: 'journal',
        errorCode: 'LOCAL_STORAGE_UNAVAILABLE',
        gateRequired: true,
        continued: false,
      }));
    }
  };

  return (
    <>
      {!quietSameTab && !(scopeConfirmed && state.initialReady && state.online && !state.busy && state.error === null && scopedRows.length === 0) && <section className={`cloud-pending-recovery${gateLocked ? ' cloud-pending-recovery--blocked' : ''}`} aria-label="待核對命令">
        <h2>待核對命令</h2>
        {!state.online && <p role="status">目前離線；追蹤編號仍保留，恢復連線後會重新核對。</p>}
        {!scopeMatchesOwner && <p role="status">目前登入身分已變更，正在重新核對；完成前不開放操作。</p>}
        {!state.initialReady && state.busy && <p role="status">正在檢查本機追蹤編號及伺服器回執；完成前不開放新操作。</p>}
        {scopeMatchesOwner && state.error === 'journal' && (
          <div role="alert">
            <p>本機待核對日誌無法安全讀取或保存。資料未確認，已停止開放新操作；請聯絡系統維護者。</p>
          </div>
        )}
        {scopeMatchesOwner && state.error === 'query' && (
          <div role="alert">
            <p>{state.errorCode === 'LEASE_LOST' || state.errorCode === 'UNAUTHORIZED'
              ? '登入身分已變更，待核對結果仍保留。請重新登入後再查。'
              : '目前無法從伺服器安全核對待決命令；結果未確認，請確認連線後重試。'}</p>
          </div>
        )}
        {scopeMatchesOwner && state.error && (
          <button type="button" onClick={() => void recover('retry')} disabled={!canStartRecoveryCheck}>重新檢查</button>
        )}
        {scopedRows.length > 0 && (
          <>
            <p className="cloud-pending-recovery__summary">共有 {state.total} 筆待核對紀錄，請先確認帳務結果後再處理。
              <HelpTip label="待核對容量說明">{`每頁最多 ${CLOUD_PENDING_JOURNAL_PAGE_SIZE} 筆，最多保留 ${CLOUD_PENDING_JOURNAL_CAPACITY} 筆。`}</HelpTip></p>
            <ul className="cloud-pending-recovery__list">
              {visibleRows.map(row => (
                <li key={row.record.commandId}>
                  <div className="cloud-pending-recovery__row-main">
                    <span>{statusText(row)}</span>
                    <details className="cloud-pending-recovery__tech-details">
                      <summary>技術資訊</summary>
                      <code>{row.record.commandId}</code>
                    </details>
                  </div>
                  {(row.status === 'not-found' || row.status === 'read-error') && (
                    <div className="cloud-pending-recovery__actions">
                      <button type="button" onClick={() => void retryOne(row.record)} disabled={state.busy || !state.online || !scopeConfirmed}>再查這筆</button>
                      {row.status === 'not-found' && (
                        <button
                          type="button"
                          onClick={() => void handleDismiss(row.record)}
                          disabled={state.busy || !state.online || !scopeConfirmed || row.record.datasetId !== state.scope?.datasetId || journal.isInFlight(row.record, leaseEpoch)}
                        >
                          清除此紀錄
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {pageCount > 1 && (
              <div className="cloud-pending-recovery__pages">
                <button type="button" onClick={() => setState(previous => ({ ...previous, pageIndex: Math.max(0, previous.pageIndex - 1) }))} disabled={state.pageIndex === 0}>上一頁</button>
                <span>第 {state.pageIndex + 1} / {pageCount} 頁</span>
                <button type="button" onClick={() => setState(previous => ({ ...previous, pageIndex: Math.min(pageCount - 1, previous.pageIndex + 1) }))} disabled={state.pageIndex + 1 >= pageCount}>下一頁</button>
              </div>
            )}
            {canManualContinue && state.gateRequired && (
              <div className="cloud-pending-recovery__manual">
                <p>若需先查閱帳務再決定，可暫時略過提醒；確認前請勿重複入帳。</p>
                <button type="button" onClick={manualContinue} disabled={!state.online}>暫時略過</button>
              </div>
            )}
            {state.gateRequired && blockers.some(row => row.status === 'different-dataset') && (
              <p role="alert">存在其他資料集的待核對編號，需先由系統維護者核對；不會使用目前資料集查詢或清除。</p>
            )}
            {state.gateRequired && blockers.some(row => row.status === 'read-error' || row.status === 'in-flight') && (
              <p role="alert">部分編號仍無法確認或原提交仍在執行；請先重新查詢，不可把它當成未入帳。</p>
            )}
          </>
        )}
      </section>}
      {state.shellMounted && (
        <div inert={gateLocked} aria-hidden={gateLocked || undefined}>
          {children(hasUnresolved, {
            scopeConfirmed,
            datasetId: scopeConfirmed ? scope.datasetId : null,
            gateLocked,
            online: state.online,
          })}
        </div>
      )}
    </>
  );
}
