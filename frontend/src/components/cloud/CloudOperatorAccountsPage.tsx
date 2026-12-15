import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Firestore } from 'firebase/firestore';
import {
  cancelOperatorInvite,
  deleteOperator,
  inviteOperator,
  listOperatorInvites,
  listOperators,
  type OperatorAccountRecord,
  type OperatorInviteRecord,
} from '../../firebase/operatorAccountRepository';
import { Button } from '../ui/Button';
import { Callout } from '../ui/Callout';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { StatusBadge } from '../ui/StatusBadge';
import { TextField } from '../ui/TextField';
import './CloudOperatorAccountsPage.css';

/**
 * 今日設定 → 帳號：列出操作員、以 Google email 邀請新帳號、刪除他人帳號。
 * 沒有角色分級：每個帳號權限一樣；只有目前使用系統的人能管理，自己的帳號不能刪（Rules 是權威）。
 */
export function CloudOperatorAccountsPage({ db, operatorUid, operatorEmail }: {
  db: Firestore;
  operatorUid: string;
  operatorEmail: string;
}) {
  const [operators, setOperators] = useState<OperatorAccountRecord[]>([]);
  const [invites, setInvites] = useState<OperatorInviteRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState<'invite' | 'delete' | 'cancel' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<OperatorAccountRecord | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadLists = useCallback(
    () => Promise.all([listOperators(db), listOperatorInvites(db)]),
    [db],
  );

  const reload = async () => {
    try {
      const [nextOperators, nextInvites] = await loadLists();
      if (!mountedRef.current) return;
      setOperators(nextOperators);
      setInvites(nextInvites);
      setLoaded(true);
    } catch (loadError) {
      if (mountedRef.current) setError(`讀取帳號失敗：${messageOf(loadError)}`);
    }
  };

  // 打開頁面時讀一次；之後每次邀請、取消、刪除成功都由 reload 重讀。
  useEffect(() => {
    let cancelled = false;
    loadLists().then(
      ([nextOperators, nextInvites]) => {
        if (cancelled) return;
        setOperators(nextOperators);
        setInvites(nextInvites);
        setLoaded(true);
      },
      (loadError: unknown) => { if (!cancelled) setError(`讀取帳號失敗：${messageOf(loadError)}`); },
    );
    return () => { cancelled = true; };
  }, [loadLists]);

  const run = async (kind: 'invite' | 'delete' | 'cancel', action: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    setBusy(kind);
    setError('');
    try {
      await action();
      await reload();
      return true;
    } catch (actionError) {
      if (mountedRef.current) setError(messageOf(actionError));
      return false;
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const submitInvite = async (event: FormEvent) => {
    event.preventDefault();
    const existingEmails = operators.flatMap(item => (item.email ? [item.email] : []));
    const ok = await run('invite', async () => {
      await inviteOperator(db, { uid: operatorUid, email: operatorEmail }, email, existingEmails);
    });
    if (ok && mountedRef.current) setEmail('');
  };

  const confirmDelete = async () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    await run('delete', () => deleteOperator(db, operatorUid, { uid: target.uid, email: target.email }));
  };

  return (
    <div className="cloud-operator-accounts">
      <header className="cloud-operator-accounts__header">
        <h1>帳號</h1>
        <p className="cloud-operator-accounts__summary">
          每個帳號的權限都一樣。輸入對方的 Google email 邀請，對方用這個帳號登入後就會自動加入。
        </p>
      </header>

      {error && <Callout variant="warn" role="alert">{error}</Callout>}

      <section className="cloud-operator-accounts__section" aria-labelledby="operator-accounts-list">
        <h2 id="operator-accounts-list">目前帳號</h2>
        {loaded && (
          <ul className="cloud-operator-accounts__list">
            {operators.map(item => {
              const isSelf = item.uid === operatorUid;
              return (
                <li key={item.uid} className="cloud-operator-accounts__row">
                  <div className="cloud-operator-accounts__who">
                    <span className="cloud-operator-accounts__email">{item.email ?? item.uid}</span>
                    {item.displayName !== (item.email ?? item.uid) && (
                      <span className="cloud-operator-accounts__name">{item.displayName}</span>
                    )}
                  </div>
                  <div className="cloud-operator-accounts__meta">
                    <StatusBadge variant={item.active ? 'ok' : 'neutral'}>{item.active ? '啟用' : '停用'}</StatusBadge>
                    {isSelf ? (
                      <span className="cloud-operator-accounts__self">（目前登入）</span>
                    ) : item.email ? (
                      <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setDeleteTarget(item)}>
                        刪除
                      </Button>
                    ) : (
                      <span className="cloud-operator-accounts__note">請由維護者處理</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="cloud-operator-accounts__section" aria-labelledby="operator-accounts-invite">
        <h2 id="operator-accounts-invite">邀請新帳號</h2>
        <form className="cloud-operator-accounts__invite" onSubmit={event => void submitInvite(event)}>
          <TextField
            label="Google email"
            id="operator-invite-email"
            value={email}
            onChange={setEmail}
            placeholder="name@example.com"
            disabled={busy === 'invite'}
          />
          <Button type="submit" disabled={busy !== null || email.trim() === ''}>
            {busy === 'invite' ? '邀請中…' : '邀請'}
          </Button>
        </form>
        {loaded && invites.length > 0 && (
          <>
            <h3>等待登入的邀請</h3>
            <ul className="cloud-operator-accounts__list">
              {invites.map(invite => (
                <li key={invite.email} className="cloud-operator-accounts__row">
                  <div className="cloud-operator-accounts__who">
                    <span className="cloud-operator-accounts__email">{invite.email}</span>
                  </div>
                  <div className="cloud-operator-accounts__meta">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void run('cancel', () => cancelOperatorInvite(db, invite.email))}
                    >
                      取消邀請
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="刪除帳號"
        message={deleteTarget ? `刪除 ${deleteTarget.email ?? deleteTarget.uid} 後，這個帳號就不能再使用系統；要再加入需要重新邀請。` : ''}
        confirmLabel="刪除帳號"
        cancelLabel="取消"
        variant="danger"
        defaultAction="cancel"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
