import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Firestore } from 'firebase/firestore';
import type { FaceBindingRecord } from '../../domain/faceBridge';
import {
  CloudStudentRepositoryError,
  listCloudStudents,
  type CloudStudentRecord,
} from '../../firebase/cloudStudentRepository';
import {
  FaceBridgeRepositoryError,
  createFaceBridgeRepository,
} from '../../firebase/faceBridgeRepository';
import { Button } from '../ui/Button';
import { Callout } from '../ui/Callout';
import { CommandProgress } from '../ui/CommandProgress';
import { EmptyState } from '../ui/EmptyState';
import { HelpTip } from '../ui/HelpTip';
import { Modal } from '../ui/Modal';
import { StatusBadge } from '../ui/StatusBadge';
import { Toast } from '../ui/Toast';
import './CloudFaceBridgePage.css';

export interface CloudFaceBridgePageProps {
  db: Firestore;
  leaseEpoch: number;
  identityKey: string;
  onNavigationStateChange?: (identityKey: string, state: 'recovering' | 'revoked' | 'resolved') => void;
}

type PendingAction =
  | { kind: 'bind' | 'rebind'; binding: FaceBindingRecord; student: CloudStudentRecord }
  | { kind: 'revoke' | 'remove'; binding: FaceBindingRecord };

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

function formatStudentOption(student: CloudStudentRecord): string {
  return student.status === 'inactive'
    ? `${student.studentCode} ${student.displayName}（已停用）`
    : `${student.studentCode} ${student.displayName}`;
}

export function CloudFaceBridgePage({
  db,
  leaseEpoch,
  identityKey,
  onNavigationStateChange,
}: CloudFaceBridgePageProps) {
  const repo = useMemo(() => createFaceBridgeRepository(db), [db]);

  const [bindings, setBindings] = useState<FaceBindingRecord[]>([]);
  const [students, setStudents] = useState<CloudStudentRecord[]>([]);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authorizationRevoked, setAuthorizationRevoked] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [toast, setToast] = useState('');
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const activeIdentityRef = useRef(identityKey);
  const loadSeqRef = useRef(0);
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
      setLoadedOnce(true);
      setLoading(false);
    } catch (error) {
      if (activeIdentityRef.current !== scope || loadSeqRef.current !== seq) return;
      const message = errorMessageOf(error, '無法從伺服器讀取刷臉平板資料，請稍後再試。');
      setBindings([]);
      setStudents([]);
      setSelections({});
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
    };
  }, [fetchData, identityKey]);

  const pendingBindings = useMemo(() => bindings.filter(b => b.state === 'pending'), [bindings]);
  const boundBindings = useMemo(() => bindings.filter(b => b.state === 'bound'), [bindings]);
  const revokedBindings = useMemo(() => bindings.filter(b => b.state === 'revoked'), [bindings]);

  const openBindDialog = (binding: FaceBindingRecord, kind: 'bind' | 'rebind') => {
    const selectedId = selections[binding.enrollmentId] ?? '';
    const student = studentById.get(selectedId);
    if (!student) return;
    setActionError('');
    setPendingAction({ kind, binding, student });
  };

  const openStatusDialog = (binding: FaceBindingRecord, kind: 'revoke' | 'remove') => {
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
      } else if (action.kind === 'revoke') {
        await repo.revokeBinding({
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
      } else if (action.kind === 'revoke') {
        setToast(`已停用「${action.binding.label}」的刷臉綁定`);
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
        setLoadedOnce(false);
        onNavigationStateChange?.(scope, 'revoked');
      } else {
        onNavigationStateChange?.(scope, 'resolved');
        await loadData({ keepError: true });
      }
    }
  };

  const renderSection = (title: string, items: FaceBindingRecord[], sectionKey: 'pending' | 'bound' | 'revoked') => {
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
            const canBind = !submitting && selectedStudentId.length > 0 && studentById.has(selectedStudentId);
            const canRebind = canBind && selectedStudentId !== binding.studentId;
            return (
              <li key={binding.enrollmentId} className="cloud-face-bridge__item">
                <div className="cloud-face-bridge__info">
                  <div className="cloud-face-bridge__title-row">
                    <span className="cloud-face-bridge__label">{binding.label}</span>
                    {binding.codeHint !== '' && (
                      <span className="cloud-face-bridge__hint">編號提示：{binding.codeHint}</span>
                    )}
                    <StatusBadge variant={sectionKey === 'bound' ? 'ok' : sectionKey === 'pending' ? 'warn' : 'neutral'}>
                      {sectionKey === 'bound' ? '已綁定' : sectionKey === 'pending' ? '待綁定' : '已停用'}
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
                  <select
                    className="cloud-face-bridge__select"
                    aria-label={`為 ${binding.label} 選擇帳戶`}
                    value={selectedStudentId}
                    disabled={submitting}
                    onChange={event => {
                      const nextId = event.target.value;
                      setSelections(prev => ({ ...prev, [binding.enrollmentId]: nextId }));
                    }}
                  >
                    <option value="">請選擇帳戶</option>
                    {sortedStudents.map(student => (
                      <option key={student.studentId} value={student.studentId}>
                        {formatStudentOption(student)}
                      </option>
                    ))}
                  </select>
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
                  {binding.state !== 'revoked' && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      onClick={() => openStatusDialog(binding, 'revoke')}
                    >
                      停用綁定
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
        : pendingAction.kind === 'revoke'
          ? '確認停用綁定'
          : '確認移除刷臉註冊'
    : '';

  const modalConfirmLabel = pendingAction
    ? pendingAction.kind === 'bind'
      ? '確認綁定'
      : pendingAction.kind === 'rebind'
        ? '確認改綁'
        : pendingAction.kind === 'revoke'
          ? '確認停用'
          : '確認移除'
    : '';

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
              待綁定 {pendingBindings.length} · 已綁定 {boundBindings.length} · 已停用 {revokedBindings.length}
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
          {renderSection('已停用', revokedBindings, 'revoked')}
        </div>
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
            {pendingAction.kind === 'revoke' && (
              <p className="cloud-face-bridge__modal-text">
                確定要停用「{pendingAction.binding.label}」的刷臉綁定嗎？停用後將無法使用刷臉訂餐，日後仍可重新綁定。
              </p>
            )}
            {pendingAction.kind === 'remove' && (
              <>
                <p className="cloud-face-bridge__modal-text">
                  確定要移除「{pendingAction.binding.label}」的刷臉註冊嗎？
                </p>
                <Callout variant="warn" className="cloud-face-bridge__callout">
                  移除後無法復原；若平板仍需使用，必須在平板重新註冊。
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

export default CloudFaceBridgePage;
