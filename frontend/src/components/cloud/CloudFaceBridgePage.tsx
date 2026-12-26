import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Firestore } from 'firebase/firestore';
import {
  FACE_RECENT_EVENTS_LIMIT,
  FACE_STATION_FRESH_MS,
  formatTaipeiDate,
  type FaceBindingRecord,
  type FaceOrderEventRecord,
} from '../../domain/faceBridge';
import {
  CloudStudentRepositoryError,
  listCloudStudents,
  type CloudStudentRecord,
} from '../../firebase/cloudStudentRepository';
import {
  FaceBridgeRepositoryError,
  createFaceBridgeRepository,
} from '../../firebase/faceBridgeRepository';
import type { FaceOrderConsumerStatus } from '../../firebase/faceOrderConsumer';
import { formatTaipeiDateTime, formatTaipeiTime, getTaiwanDate } from '../../utils/dateTime';
import { Button } from '../ui/Button';
import { Callout } from '../ui/Callout';
import { CommandProgress } from '../ui/CommandProgress';
import { EmptyState } from '../ui/EmptyState';
import { HelpTip } from '../ui/HelpTip';
import { Modal } from '../ui/Modal';
import { StatusBadge } from '../ui/StatusBadge';
import { StudentSearchBox } from '../ui/StudentSearchBox';
import { Toast } from '../ui/Toast';
import './CloudFaceBridgePage.css';

export interface CloudFaceBridgePageProps {
  db: Firestore;
  leaseEpoch: number;
  identityKey: string;
  onNavigationStateChange?: (identityKey: string, state: 'recovering' | 'revoked' | 'resolved') => void;
  consumerStatus?: FaceOrderConsumerStatus;
}

type EventResultDisplay = {
  label: string;
  variant: 'ok' | 'warn' | 'neutral';
};

function describeEventResult(event: FaceOrderEventRecord): EventResultDisplay {
  if (event.state === 'pending') {
    return { label: '處理中', variant: 'neutral' };
  }
  if (event.state === 'accepted') {
    return { label: '訂餐成功', variant: 'ok' };
  }
  if (event.state === 'uncertain') {
    return { label: '結果未明，請核對', variant: 'warn' };
  }
  switch (event.result?.code) {
    case 'ALREADY_ORDERED':
      return { label: '今天已訂', variant: 'neutral' };
    case 'BINDING_NOT_BOUND':
      return { label: '尚未綁定或版本不符', variant: 'warn' };
    case 'ACCOUNT_INACTIVE':
      return { label: '帳戶已停用', variant: 'warn' };
    case 'DAY_NOT_READY':
      return { label: '今日尚未開帳或無菜單', variant: 'warn' };
    case 'DAY_CLOSED':
      return { label: '今日已關帳', variant: 'neutral' };
    case 'EXPIRED':
      return { label: '逾時未處理', variant: 'warn' };
    case 'DEVICE_INACTIVE':
      return { label: '裝置已停用', variant: 'warn' };
    case 'REJECTED_OTHER':
      return { label: '無法訂餐', variant: 'warn' };
    // 照理不會出現在已拒絕的事件上；仍列出，讓新增的結果碼會被 lint 擋下。
    case 'ORDERED':
    case 'OUTCOME_UNKNOWN':
    case undefined:
    default:
      return { label: '結果未明，請核對', variant: 'warn' };
  }
}

function describeConsumerMode(status: FaceOrderConsumerStatus | undefined): {
  label: string;
  variant: 'ok' | 'warn' | 'neutral';
  reason: string | null;
} {
  if (!status) {
    return {
      label: '未啟動',
      variant: 'warn',
      reason: '尚未確認資料集與處理權，刷臉訂餐自動處理未啟動。',
    };
  }
  if (status.mode === 'active') {
    return {
      label: '本分頁處理中',
      variant: 'ok',
      reason: status.reason,
    };
  }
  if (status.mode === 'other-tab') {
    return {
      label: '由其他分頁處理',
      variant: 'neutral',
      reason: status.reason ?? '目前由另一個已開啟的櫃台分頁處理刷臉訂餐。',
    };
  }
  return {
    label: '未啟動',
    variant: 'warn',
    reason: status.reason ?? '刷臉訂餐自動處理尚未啟動。',
  };
}

type PendingAction =
  | { kind: 'bind' | 'rebind'; binding: FaceBindingRecord; student: CloudStudentRecord }
  | { kind: 'unbind' | 'remove'; binding: FaceBindingRecord };

function isAuthOrLeaseError(error: unknown): boolean {
  if (error instanceof FaceBridgeRepositoryError) {
    return error.code === 'LEASE_LOST' || error.code === 'UNAUTHORIZED';
  }
  if (error instanceof CloudStudentRepositoryError) {
    return error.code === 'LEASE_LOST' || error.code === 'UNAUTHORIZED';
  }
  return false;
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

function resolveTodayEventsDate(
  stationHeartbeatAtMs: number | null,
  consumerHeartbeatAtMs: number | null,
  nowMs: number = Date.now(),
): string {
  const latestHeartbeatMs = stationHeartbeatAtMs !== null && consumerHeartbeatAtMs !== null
    ? Math.max(stationHeartbeatAtMs, consumerHeartbeatAtMs)
    : (stationHeartbeatAtMs ?? consumerHeartbeatAtMs);
  if (latestHeartbeatMs !== null && Math.abs(nowMs - latestHeartbeatMs) <= FACE_STATION_FRESH_MS) {
    return formatTaipeiDate(latestHeartbeatMs);
  }
  return getTaiwanDate();
}

export function CloudFaceBridgePage({
  db,
  leaseEpoch,
  identityKey,
  onNavigationStateChange,
  consumerStatus,
}: CloudFaceBridgePageProps) {
  const repo = useMemo(() => createFaceBridgeRepository(db), [db]);

  const [bindings, setBindings] = useState<FaceBindingRecord[]>([]);
  const [students, setStudents] = useState<CloudStudentRecord[]>([]);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [queries, setQueries] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authorizationRevoked, setAuthorizationRevoked] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [toast, setToast] = useState('');
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [recentEvents, setRecentEvents] = useState<FaceOrderEventRecord[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsLoadedOnce, setEventsLoadedOnce] = useState(false);
  const [eventsError, setEventsError] = useState('');
  const [stationHeartbeatIso, setStationHeartbeatIso] = useState<string | null>(null);

  const activeIdentityRef = useRef(identityKey);
  const loadSeqRef = useRef(0);
  const eventsLoadSeqRef = useRef(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    activeIdentityRef.current = identityKey;
  }, [identityKey]);

  const sortedStudents = useMemo(
    () => [...students].sort((a, b) => a.studentCode.localeCompare(b.studentCode, 'zh-Hant', { numeric: true })),
    [students],
  );

  const studentById = useMemo(
    () => new Map(students.map(student => [student.studentId, student])),
    [students],
  );

  const bindingLabelById = useMemo(
    () => new Map(bindings.map(binding => [binding.enrollmentId, binding.label])),
    [bindings],
  );

  const consumerHeartbeatAtMs = consumerStatus?.lastHeartbeatAtMs ?? null;

  const loadTodayEvents = useCallback(async () => {
    const scope = identityKey;
    const seq = ++eventsLoadSeqRef.current;
    setEventsLoading(true);
    setEventsError('');
    try {
      const station = await repo.readStation();
      if (activeIdentityRef.current !== scope || eventsLoadSeqRef.current !== seq) return;
      if (station) {
        setStationHeartbeatIso(station.heartbeatAtIso);
      }
      const taipeiDate = resolveTodayEventsDate(station?.heartbeatAtMs ?? null, consumerHeartbeatAtMs);
      const events = await repo.listTodayRecentEvents(taipeiDate, FACE_RECENT_EVENTS_LIMIT);
      if (activeIdentityRef.current !== scope || eventsLoadSeqRef.current !== seq) return;
      setRecentEvents(events);
      setEventsLoadedOnce(true);
      setEventsLoading(false);
    } catch (error) {
      if (activeIdentityRef.current !== scope || eventsLoadSeqRef.current !== seq) return;
      const message = errorMessageOf(error, '無法從伺服器讀取今日刷臉事件，請稍後再試。');
      setRecentEvents([]);
      setEventsLoading(false);
      if (isAuthOrLeaseError(error)) {
        setAuthorizationRevoked(true);
        setBindings([]);
        setStudents([]);
        setSelections({});
        setQueries({});
        setLoadedOnce(false);
        setEventsLoadedOnce(false);
        setEventsError(message);
        onNavigationStateChange?.(scope, 'revoked');
      } else {
        setEventsError(message);
      }
    }
  }, [consumerHeartbeatAtMs, identityKey, onNavigationStateChange, repo]);

  const fetchData = useCallback(async (scope: string, seq: number) => {
    try {
      const [bindingList, studentList] = await Promise.all([
        repo.listBindings(),
        listCloudStudents(db),
      ]);
      if (activeIdentityRef.current !== scope || loadSeqRef.current !== seq) return;

      setBindings(bindingList);
      setStudents(studentList.students);
      setSelections(() => {
        const next: Record<string, string> = {};
        for (const item of bindingList) {
          next[item.enrollmentId] = item.state === 'bound' && item.studentId ? item.studentId : '';
        }
        return next;
      });
      setQueries({});
      setLoadedOnce(true);
      setLoading(false);
    } catch (error) {
      if (activeIdentityRef.current !== scope || loadSeqRef.current !== seq) return;
      const message = errorMessageOf(error, '無法從伺服器讀取刷臉平板資料，請稍後再試。');
      setBindings([]);
      setStudents([]);
      setSelections({});
      setQueries({});
      setLoadedOnce(false);
      setLoading(false);
      if (isAuthOrLeaseError(error)) {
        setAuthorizationRevoked(true);
        setLoadError(message);
        onNavigationStateChange?.(scope, 'revoked');
      } else {
        setLoadError(message);
      }
    }
  }, [db, onNavigationStateChange, repo]);

  const loadData = useCallback(async (opts: { keepError?: boolean } = {}) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError('');
    if (!opts.keepError) setActionError('');
    await fetchData(identityKey, seq);
  }, [fetchData, identityKey]);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    void fetchData(identityKey, seq);
    return () => {
      loadSeqRef.current += 1;
      eventsLoadSeqRef.current += 1;
    };
  }, [fetchData, identityKey]);

  // Contract v2 has no 已停用 state: a legacy v1 `revoked` row is read-only history and is listed as 待綁定.
  const pendingBindings = useMemo(() => bindings.filter(b => b.state === 'pending' || b.state === 'revoked'), [bindings]);
  const boundBindings = useMemo(() => bindings.filter(b => b.state === 'bound'), [bindings]);

  const openBindDialog = (binding: FaceBindingRecord, kind: 'bind' | 'rebind') => {
    const selectedId = selections[binding.enrollmentId] ?? '';
    const student = studentById.get(selectedId);
    if (!student) return;
    setActionError('');
    setPendingAction({ kind, binding, student });
  };

  const openStatusDialog = (binding: FaceBindingRecord, kind: 'unbind' | 'remove') => {
    setActionError('');
    setPendingAction({ kind, binding });
  };

  const closeDialog = () => {
    if (submittingRef.current) return;
    setPendingAction(null);
  };

  const handleConfirmAction = async () => {
    const action = pendingAction;
    if (!action || submittingRef.current) return;
    const scope = identityKey;
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    onNavigationStateChange?.(scope, 'recovering');

    try {
      if (action.kind === 'bind' || action.kind === 'rebind') {
        await repo.bindEnrollment({
          enrollmentId: action.binding.enrollmentId,
          studentId: action.student.studentId,
          expectedBindingRevision: action.binding.bindingRevision,
          leaseEpoch,
        });
      } else if (action.kind === 'unbind') {
        await repo.unbindBinding({
          enrollmentId: action.binding.enrollmentId,
          expectedBindingRevision: action.binding.bindingRevision,
          leaseEpoch,
        });
      } else {
        await repo.removeBinding({
          enrollmentId: action.binding.enrollmentId,
          expectedBindingRevision: action.binding.bindingRevision,
          leaseEpoch,
        });
      }

      if (activeIdentityRef.current !== scope) return;

      setPendingAction(null);
      submittingRef.current = false;
      setSubmitting(false);
      onNavigationStateChange?.(scope, 'resolved');

      if (action.kind === 'bind') {
        setToast(`已完成綁定：${action.binding.label} → ${action.student.studentCode} ${action.student.displayName}`);
      } else if (action.kind === 'rebind') {
        setToast(`已改綁帳戶：${action.binding.label} → ${action.student.studentCode} ${action.student.displayName}`);
      } else if (action.kind === 'unbind') {
        setToast(`已取消「${action.binding.label}」的刷臉綁定，已回到待綁定清單`);
      } else {
        setToast(`已移除「${action.binding.label}」的刷臉註冊`);
      }

      await loadData({ keepError: false });
    } catch (error) {
      if (activeIdentityRef.current !== scope) return;

      const message = errorMessageOf(error, '儲存刷臉綁定變更失敗，請重新確認後再試。');
      setPendingAction(null);
      submittingRef.current = false;
      setSubmitting(false);
      setActionError(message);

      if (isAuthOrLeaseError(error)) {
        setAuthorizationRevoked(true);
        setBindings([]);
        setStudents([]);
        setSelections({});
        setQueries({});
        setLoadedOnce(false);
        onNavigationStateChange?.(scope, 'revoked');
      } else {
        onNavigationStateChange?.(scope, 'resolved');
        await loadData({ keepError: true });
      }
    }
  };

  const renderSection = (title: string, items: FaceBindingRecord[], sectionKey: 'pending' | 'bound') => {
    if (items.length === 0) return null;
    return (
      <section className="cloud-face-bridge__section" aria-label={title}>
        <div className="cloud-face-bridge__section-head">
          <h2>{title}</h2>
          <span className="cloud-face-bridge__section-count">{items.length} 筆</span>
        </div>
        <ul className="cloud-face-bridge__list">
          {items.map(binding => {
            const boundStudent = binding.studentId ? studentById.get(binding.studentId) : undefined;
            const selectedStudentId = selections[binding.enrollmentId] ?? '';
            // A bound row starts with its current account selected; only a different pick shows as a new choice.
            const chosenStudent = selectedStudentId && !(binding.state === 'bound' && selectedStudentId === binding.studentId)
              ? studentById.get(selectedStudentId)
              : undefined;
            const canBind = !submitting && selectedStudentId.length > 0 && studentById.has(selectedStudentId);
            const canRebind = canBind && (selectedStudentId !== binding.studentId
              || (boundStudent !== undefined && binding.studentCode !== boundStudent.studentCode));
            return (
              <li key={binding.enrollmentId} className="cloud-face-bridge__item">
                <div className="cloud-face-bridge__info">
                  <div className="cloud-face-bridge__title-row">
                    <span className="cloud-face-bridge__label">{binding.label}</span>
                    {binding.codeHint !== '' && (
                      <span className="cloud-face-bridge__hint">編號提示：{binding.codeHint}</span>
                    )}
                    <StatusBadge variant={sectionKey === 'bound' ? 'ok' : 'warn'}>
                      {sectionKey === 'bound' ? '已綁定' : '待綁定'}
                    </StatusBadge>
                  </div>
                  {binding.state === 'bound' && (
                    <div className="cloud-face-bridge__account-row">
                      {boundStudent ? (
                        <>
                          <span className="cloud-face-bridge__account">
                            目前帳戶：<span className="cloud-face-bridge__code">{boundStudent.studentCode}</span> {boundStudent.displayName}
                          </span>
                          {boundStudent.status === 'inactive' && (
                            <StatusBadge variant="warn">帳戶已停用</StatusBadge>
                          )}
                        </>
                      ) : (
                        <StatusBadge variant="warn">找不到對應帳戶</StatusBadge>
                      )}
                    </div>
                  )}
                </div>
                <div className="cloud-face-bridge__controls">
                  {chosenStudent ? (
                    <span className="cloud-face-bridge__chosen">
                      <span className="cloud-face-bridge__chosen-text">
                        已選擇：<span className="cloud-face-bridge__code">{chosenStudent.studentCode}</span> {chosenStudent.displayName}
                        {chosenStudent.status === 'inactive' && <StatusBadge variant="warn">已停用</StatusBadge>}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={submitting}
                        aria-label={`重新選擇帳戶（${binding.label}）`}
                        onClick={() => setSelections(prev => ({
                          ...prev,
                          [binding.enrollmentId]: binding.state === 'bound' && binding.studentId ? binding.studentId : '',
                        }))}
                      >
                        重新選擇
                      </Button>
                    </span>
                  ) : (
                    <div className="cloud-face-bridge__search">
                      <StudentSearchBox
                        students={sortedStudents}
                        query={queries[binding.enrollmentId] ?? ''}
                        onQueryChange={query => setQueries(prev => ({ ...prev, [binding.enrollmentId]: query }))}
                        onSelect={student => {
                          setSelections(prev => ({ ...prev, [binding.enrollmentId]: student.studentId }));
                          setQueries(prev => ({ ...prev, [binding.enrollmentId]: '' }));
                        }}
                        idPrefix={`face-search-${binding.enrollmentId}`}
                        ariaLabel={`為 ${binding.label} 搜尋帳戶（編號、姓名或別名）`}
                        placeholder="輸入編號、姓名或別名..."
                        disabled={submitting}
                      />
                    </div>
                  )}
                  {binding.state === 'bound' ? (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!canRebind}
                      onClick={() => openBindDialog(binding, 'rebind')}
                    >
                      改綁帳戶
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!canBind}
                      onClick={() => openBindDialog(binding, 'bind')}
                    >
                      綁定帳戶
                    </Button>
                  )}
                  {binding.state === 'bound' && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      onClick={() => openStatusDialog(binding, 'unbind')}
                    >
                      取消綁定
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={submitting}
                    onClick={() => openStatusDialog(binding, 'remove')}
                  >
                    移除綁定
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  const modalTitle = pendingAction
    ? pendingAction.kind === 'bind'
      ? '確認刷臉綁定'
      : pendingAction.kind === 'rebind'
        ? '確認改綁帳戶'
        : pendingAction.kind === 'unbind'
          ? '確認取消綁定'
          : '確認移除刷臉註冊'
    : '';

  const modalConfirmLabel = pendingAction
    ? pendingAction.kind === 'bind'
      ? '確認綁定'
      : pendingAction.kind === 'rebind'
        ? '確認改綁'
        : pendingAction.kind === 'unbind'
          ? '確認取消綁定'
          : '確認移除'
    : '';

  const consumerSummary = describeConsumerMode(consumerStatus);
  const effectiveHeartbeatIso = consumerStatus?.lastHeartbeatAtIso ?? stationHeartbeatIso;
  const formattedHeartbeat = formatTaipeiDateTime(effectiveHeartbeatIso);

  return (
    <section className="cloud-face-bridge" aria-label="刷臉平板" aria-busy={loading || submitting}>
      <CommandProgress active={submitting} />
      <header className="cloud-face-bridge__header">
        <div className="cloud-face-bridge__title-group">
          <h1>
            刷臉平板{' '}
            <HelpTip label="刷臉平板說明">
              {'平板上新增註冊或修改名稱、編號、照片後，會出現在待綁定清單，需由櫃台選取帳戶並確認綁定。\n多張人臉可綁定同一個帳戶。'}
            </HelpTip>
          </h1>
          {loadedOnce && !authorizationRevoked && !loadError && (
            <p className="cloud-face-bridge__summary">
              待綁定 {pendingBindings.length} · 已綁定 {boundBindings.length}
            </p>
          )}
        </div>
        <div className="cloud-face-bridge__header-actions">
          <Button
            variant="ghost"
            size="sm"
            disabled={loading || submitting || authorizationRevoked}
            onClick={() => void loadData()}
          >
            重新載入
          </Button>
        </div>
      </header>

      <section className="cloud-face-bridge__status" aria-label="刷臉訂餐處理狀態">
        <div className="cloud-face-bridge__status-row">
          <div className="cloud-face-bridge__status-main">
            <span className="cloud-face-bridge__status-title">訂餐接收狀態</span>
            <StatusBadge variant={consumerSummary.variant}>{consumerSummary.label}</StatusBadge>
          </div>
          <p className="cloud-face-bridge__heartbeat">
            最後心跳時間：
            <span className="cloud-face-bridge__heartbeat-time">
              {formattedHeartbeat || '尚無紀錄'}
            </span>
          </p>
        </div>
        {consumerSummary.reason && (
          consumerSummary.variant === 'neutral' ? (
            <p className="cloud-face-bridge__status-note">{consumerSummary.reason}</p>
          ) : (
            <Callout variant="warn" className="cloud-face-bridge__callout">
              {consumerSummary.reason}
            </Callout>
          )
        )}
      </section>

      {actionError && (
        <Callout variant="warn" role="alert" className="cloud-face-bridge__callout">
          {actionError}
        </Callout>
      )}

      {loadError && (
        <Callout variant="warn" role="alert" className="cloud-face-bridge__callout">
          {loadError}
        </Callout>
      )}

      {!authorizationRevoked && !loadError && loading && !loadedOnce && (
        <p className="cloud-face-bridge__loading" role="status">正在讀取刷臉平板資料…</p>
      )}

      {!authorizationRevoked && !loadError && loadedOnce && bindings.length === 0 && (
        <EmptyState
          title="目前沒有刷臉註冊資料"
          description="請先在平板註冊人臉，再按「重新載入」查看待綁定清單。"
        />
      )}

      {!authorizationRevoked && !loadError && loadedOnce && bindings.length > 0 && (
        <div className="cloud-face-bridge__sections">
          {renderSection('待綁定', pendingBindings, 'pending')}
          {renderSection('已綁定', boundBindings, 'bound')}
        </div>
      )}

      {!authorizationRevoked && (
        <section className="cloud-face-bridge__section cloud-face-bridge__events" aria-label="今天的刷臉事件">
          <div className="cloud-face-bridge__events-head">
            <div className="cloud-face-bridge__section-head">
              <h2>
                今天的刷臉事件{' '}
                <HelpTip label="今日刷臉事件說明">
                  {'僅於按下「重新載入今日事件」時向伺服器讀取台北時間今日最近 20 筆刷臉訂餐紀錄，不常駐監聽。'}
                </HelpTip>
              </h2>
              {eventsLoadedOnce && !eventsError && (
                <span className="cloud-face-bridge__section-count">
                  顯示 {recentEvents.length} 筆（上限 {FACE_RECENT_EVENTS_LIMIT} 筆）
                </span>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={eventsLoading || submitting || authorizationRevoked}
              onClick={() => void loadTodayEvents()}
            >
              {eventsLoading ? '讀取中…' : '重新載入今日事件'}
            </Button>
          </div>

          {eventsError && (
            <Callout variant="warn" role="alert" className="cloud-face-bridge__callout">
              {eventsError}
            </Callout>
          )}

          {!eventsError && !eventsLoadedOnce && !eventsLoading && (
            <p className="cloud-face-bridge__events-hint">
              尚未載入今日刷臉事件；按「重新載入今日事件」查看最近 {FACE_RECENT_EVENTS_LIMIT} 筆。
            </p>
          )}

          {!eventsError && eventsLoadedOnce && recentEvents.length === 0 && (
            <p className="cloud-face-bridge__events-hint">今天尚無刷臉訂餐事件。</p>
          )}

          {!eventsError && eventsLoadedOnce && recentEvents.length > 0 && (
            <div className="cloud-face-bridge__events-table-wrap">
              <table className="dt cloud-face-bridge__events-table">
                <thead>
                  <tr>
                    <th scope="col">時間</th>
                    <th scope="col">平板名稱</th>
                    <th scope="col">結果</th>
                  </tr>
                </thead>
                <tbody>
                  {recentEvents.map(event => {
                    const result = describeEventResult(event);
                    const tabletLabel = bindingLabelById.get(event.enrollmentId) || '未知名稱';
                    return (
                      <tr key={event.eventId}>
                        <td className="cloud-face-bridge__event-time">{formatTaipeiTime(event.createdAtIso) || '—'}</td>
                        <td>{tabletLabel}</td>
                        <td>
                          <StatusBadge variant={result.variant}>{result.label}</StatusBadge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <Modal open={pendingAction !== null} title={modalTitle} onClose={closeDialog}>
        {pendingAction && (
          <div className="cloud-face-bridge__modal-body">
            {(pendingAction.kind === 'bind' || pendingAction.kind === 'rebind') && (
              <>
                <p className="cloud-face-bridge__mapping">
                  {pendingAction.binding.label} → {pendingAction.student.studentCode} {pendingAction.student.displayName}
                </p>
                {pendingAction.binding.codeHint !== '' && (
                  <p className="cloud-face-bridge__modal-hint">
                    平板編號提示：{pendingAction.binding.codeHint}
                  </p>
                )}
                {pendingAction.student.status === 'inactive' && (
                  <Callout variant="warn" className="cloud-face-bridge__callout">
                    此帳戶目前已停用，綁定後刷臉訂餐仍會被拒絕，需先啟用帳戶才能訂餐。
                  </Callout>
                )}
              </>
            )}
            {pendingAction.kind === 'unbind' && (
              <p className="cloud-face-bridge__modal-text">
                確定要取消「{pendingAction.binding.label}」的刷臉綁定嗎？取消後會回到待綁定清單，需重新選取帳戶綁定後才能刷臉訂餐。
              </p>
            )}
            {pendingAction.kind === 'remove' && (
              <>
                <p className="cloud-face-bridge__modal-text">
                  確定要移除「{pendingAction.binding.label}」的刷臉註冊嗎？
                </p>
                <Callout variant="warn" className="cloud-face-bridge__callout">
                  平板下次同步時會一併刪除這個人的照片與註冊資料，無法復原；要再刷臉須在平板重新註冊。
                </Callout>
              </>
            )}
            <div className="cloud-face-bridge__modal-actions">
              <Button variant="ghost" disabled={submitting} onClick={closeDialog}>
                取消
              </Button>
              <Button
                variant={pendingAction.kind === 'remove' ? 'danger' : 'primary'}
                disabled={submitting}
                onClick={() => void handleConfirmAction()}
              >
                {modalConfirmLabel}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Toast message={toast} />
    </section>
  );
}
