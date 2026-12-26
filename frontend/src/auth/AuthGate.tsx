import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import type { Auth } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import { signInWithGoogle, signOutOperator, type OperatorAccess } from '../firebase/authService';
import { claimOperatorInvite } from '../firebase/operatorAccountRepository';
import { clearSensitivePosData } from '../store/clearSensitivePosData';
import {
  LEASE_RECHECK_THROTTLE_MS,
  readLeaseTakerEmail,
  type ActiveLeaseState,
  type LeaseResult,
} from '../firebase/activeAccountLease';
import { useFirebase, type AcquireLeaseOptions, type KickedNotice } from '../providers/FirebaseProvider';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { AUTO_SIGN_OUT_NOTICE } from './autoSignOut';
import { OperatorContext } from './OperatorContext';

export interface AuthGateProps {
  showOperatorStrip?: boolean;
  auth: Auth;
  db: Firestore;
  access: OperatorAccess;
  lease?: ActiveLeaseState;
  onAcquireLease?: ((options?: AcquireLeaseOptions) => Promise<LeaseResult>) | undefined;
  onReleaseLease?: () => Promise<boolean>;
  /** #691: this tab was taken over by another operator; shown until acknowledged. Defaults to the FirebaseProvider's. */
  kicked?: KickedNotice | null;
  onAcknowledgeKicked?: () => void;
  /** #691 P9: the last sign-out was the automatic one after eight hours; the login screen says why. Defaults to the provider's. */
  autoSignedOut?: boolean;
  children: ReactNode;
}

export function AuthGate({
  auth,
  db,
  access,
  lease: propLease,
  onAcquireLease: propAcquire,
  onReleaseLease: propRelease,
  kicked: propKicked,
  onAcknowledgeKicked: propAcknowledgeKicked,
  autoSignedOut: propAutoSignedOut,
  children,
  showOperatorStrip = true,
}: AuthGateProps) {
  // 嘗試從 FirebaseProvider 取得 context，若不在 Provider 內則使用 props
  let contextValue: ReturnType<typeof useFirebase> | null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    contextValue = useFirebase();
  } catch {
    contextValue = null;
  }

  const activeLease = propLease ?? contextValue?.lease;
  const doAcquire = propAcquire ?? contextValue?.acquireLease;
  const doRelease = propRelease ?? contextValue?.releaseLease;
  const kicked = propKicked !== undefined ? propKicked : (contextValue?.kicked ?? null);
  const acknowledgeKicked = propAcknowledgeKicked ?? contextValue?.acknowledgeKicked;
  const autoSignedOut = propAutoSignedOut ?? contextValue?.autoSignedOut ?? false;
  // Local sensitive data is cleared before the Firebase sign-out (#286).
  const signOut = () => signOutOperator(auth, clearSensitivePosData);

  const [lastCheckTime, setLastCheckTime] = useState<number>(0);
  const [throttleMessage, setThrottleMessage] = useState<string>('');
  const [busyError, setBusyError] = useState<string>('');
  const [isAcquiring, setIsAcquiring] = useState<boolean>(false);
  const [signInError, setSignInError] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [showSignInWait, setShowSignInWait] = useState(false);
  // #691: the confirmation is for the occupant (holder and epoch) that was on screen when it opened.
  const [confirmTarget, setConfirmTarget] = useState<{ holderUid: string; epoch: number } | null>(null);
  // #691: who is in, read from the access record of the lease epoch the screen is showing. null = unknown (其他人).
  const [occupant, setOccupant] = useState<{ epoch: number; holderUid: string; email: string | null } | null>(null);

  const observedHolderUid = access.ok && activeLease?.isKnown ? activeLease.holderUid : null;
  const observedEpoch = activeLease?.epoch ?? 0;
  const watchedOccupantUid = access.ok && observedHolderUid !== null && observedHolderUid !== access.profile.uid
    ? observedHolderUid : null;
  // The confirmation lapses as soon as the occupant (holder or epoch) differs from the one it was opened for. Epochs only
  // grow, so a lapsed target can never match again and a later occupant never inherits it.
  const targetStillOccupies = confirmTarget !== null && confirmTarget.holderUid === observedHolderUid && confirmTarget.epoch === observedEpoch
    && watchedOccupantUid !== null;

  // #691 P9 (review r2): one automatic entry per sign-in of this tab, and only when the FIRST lease the server shows after the
  // account is approved is vacant. Every later vacancy (the holder leaves, the eight hours end, a failed attempt, this tab was
  // logged out) offers the explicit button, so a forgotten tab or a second tab of the same account never takes the lease behind
  // someone's back. Another account's lease (whatever the local clock thinks of its age), this account's own lease in another
  // tab, an unconfirmed lease, an unapproved account and a pending "you were signed out" notice never start it.
  const signInUid = access.ok ? access.profile.uid : null;
  const [auto, setAuto] = useState<{ uid: string; phase: 'trying' | 'entered' | 'settled' | 'failed'; message: string; epoch: number } | null>(null);
  // The latch ends only with a real sign-out or a different account; a transient "checking" or a deny that the allowlist later
  // lifts is the same sign-in.
  const endsSignIn = access.ok ? false
    : access.reason === 'signed_out' || ('profile' in access && access.profile !== undefined && auto !== null && access.profile.uid !== auto.uid);
  if (signInUid === null) {
    if (auto !== null && endsSignIn) setAuto(null);
  } else if ((auto === null || auto.uid !== signInUid) && activeLease?.isKnown) {
    const firstIsVacant = activeLease.holderUid === null && !activeLease.isHolder && kicked === null && !!doAcquire;
    setAuto({ uid: signInUid, phase: firstIsVacant ? 'trying' : 'settled', message: '', epoch: 0 });
  }
  const autoStartedFor = useRef<string | null>(null);
  const runAutoEnter = useEffectEvent(async (uid: string) => {
    let next: { uid: string; phase: 'entered' | 'failed'; message: string; epoch: number } = { uid, phase: 'entered', message: '', epoch: 0 };
    try {
      const result = await doAcquire!();
      if (result.status === 'acquired') {
        next = { uid, phase: 'entered', message: '', epoch: result.epoch };
      } else {
        next = {
          uid,
          phase: 'failed',
          epoch: 0,
          message: result.status === 'busy' ? '對方仍在使用中，請稍後再試。'
            : result.status === 'stale_epoch' ? '畫面資訊已過期，請再試一次。' : result.message,
        };
      }
    } catch (error) {
      next = { uid, phase: 'failed', epoch: 0, message: error instanceof Error ? error.message : '目前無法連線，請稍後再試。' };
    }
    setAuto(current => (current !== null && current.uid === uid ? next : current));
  });
  const autoTryingUid = auto?.phase === 'trying' ? auto.uid : null;
  const autoLatched = auto !== null;
  useEffect(() => {
    if (!autoLatched) { autoStartedFor.current = null; return; }
    if (autoTryingUid === null || autoStartedFor.current === autoTryingUid) return;
    autoStartedFor.current = autoTryingUid;
    void runAutoEnter(autoTryingUid);
  }, [autoLatched, autoTryingUid]);
  // While the attempt runs, and until the screen has caught up with the lease it just took (an older vacant observation is
  // still showing), the gate says it is connecting instead of flashing the button. A vacancy newer than that is a later release.
  const autoChecking = activeLease?.isKnown === true && activeLease.holderUid === null && !activeLease.isHolder
    && (auto?.phase === 'trying' || (auto?.phase === 'entered' && activeLease.epoch < auto.epoch));
  const autoFailedMessage = auto?.phase === 'failed' ? auto.message : '';

  useEffect(() => {
    if (watchedOccupantUid === null) return;
    let cancelled = false;
    void readLeaseTakerEmail(db, observedEpoch, watchedOccupantUid).then(email => {
      if (!cancelled) setOccupant({ epoch: observedEpoch, holderUid: watchedOccupantUid, email });
    });
    return () => { cancelled = true; };
  }, [db, observedEpoch, watchedOccupantUid]);

  useEffect(() => {
    if (!signingIn) return;
    const timer = window.setTimeout(() => setShowSignInWait(true), 15000);
    return () => window.clearTimeout(timer);
  }, [signingIn]);

  const signIn = async () => {
    if (signingIn) return;
    setSignInError('');
    setShowSignInWait(false);
    setSigningIn(true);
    try {
      await signInWithGoogle(auth, db);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      setSignInError(code === 'auth/popup-blocked'
        ? '登入視窗被瀏覽器阻擋。請允許此網站的彈出視窗，再按「使用 Google 登入」。'
        : code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
          ? '登入尚未完成；準備好後可再按「使用 Google 登入」。'
          : 'Google 登入未完成，請確認網路與網站的登入設定後重試。');
    } finally { setSigningIn(false); setShowSignInWait(false); }
  };

  // 帳號頁的邀請：登入時已自動兌換一次；被邀請的人若在邀請建立前就登入了，按「重新檢查」再兌換一次。
  // 成功時登入監聽會收到新的帳號文件而放行，這裡不必處理成功畫面。
  // 結果記在登入者的 uid 上：換帳號登入時不沿用前一個帳號的「找不到邀請」。
  const [claim, setClaim] = useState<{ uid: string; state: 'checking' | 'not_found' } | null>(null);
  const pendingUid = !access.ok ? access.profile?.uid ?? null : null;
  const claimState = claim && claim.uid === pendingUid ? claim.state : 'idle';
  const recheckInvite = async () => {
    const user = auth.currentUser;
    if (!user || claimState === 'checking') return;
    setClaim({ uid: user.uid, state: 'checking' });
    const claimed = await claimOperatorInvite(db, user);
    setClaim(claimed ? null : { uid: user.uid, state: 'not_found' });
  };

  // 1. 白名單未通過處理
  if (!access.ok) {
    return (
      <main className="auth-gate" aria-label="登入 EasyOrder">
        <h1>Talented EasyOrder</h1>

        {access.reason === 'checking' && (
          <div className="auth-gate-checking" role="status">
            正在確認 Google 帳號與操作員權限…
          </div>
        )}

        {access.reason === 'signed_out' && (
          <>
            {autoSignedOut && <p role="status">{AUTO_SIGN_OUT_NOTICE}</p>}
            <p>請使用 Google 帳號登入系統。</p>
            <button type="button" className="auth-gate-primary" disabled={signingIn} onClick={() => void signIn()}>
              {signingIn ? '正在等待 Google 登入…' : '使用 Google 登入'}
            </button>
            {signingIn && showSignInWait && (
              <p role="status">Google 登入仍在進行。請檢查 Google 登入視窗並完成帳號選擇；若視窗已關閉，可重新載入頁面後再試。</p>
            )}
            {signInError && <p role="alert">{signInError}</p>}
          </>
        )}

        {access.reason === 'not_whitelisted' && (
          <div className="auth-gate-pending" aria-label="尚未獲准使用">
            <h2>尚未獲准使用</h2>
            <p>您的 Google 帳號尚未加入操作員白名單，無法存取系統業務資料。</p>
            <p>請已在使用系統的人到「今日設定 → 帳號」輸入您的 Google email 邀請您，再按「重新檢查」。</p>
            {access.profile && (
              <div
                className="auth-gate-profile-box"
                style={{
                  margin: '16px 0',
                  padding: '12px',
                  background: 'var(--surface-subtle, #f5f5f5)',
                  borderRadius: '6px',
                }}
              >
                <div><strong>登入帳號：</strong>{access.profile.email}</div>
                <div><strong>帳號 UID：</strong><code>{access.profile.uid}</code></div>
                <div style={{ fontSize: '12px', color: 'var(--text-dim, #666)', marginTop: '6px' }}>
                  也可以把上述 UID 提供給系統維護者。
                </div>
              </div>
            )}
            <button type="button" className="auth-gate-primary" disabled={claimState === 'checking'} onClick={() => void recheckInvite()}>
              {claimState === 'checking' ? '檢查中…' : '重新檢查'}
            </button>
            {claimState === 'not_found' && (
              <p role="status">還沒有找到給這個帳號的邀請。請確認對方輸入的是您目前登入的 email。</p>
            )}
            <button type="button" onClick={() => void signOut()}>
              登出 / 切換帳號
            </button>
          </div>
        )}

        {access.reason === 'inactive' && (
          <div className="auth-gate-inactive" aria-label="帳號已停用">
            <h2>帳號已停用</h2>
            <p>此帳號已被系統管理員停用，無法存取系統業務資料。</p>
            {access.profile && (
              <p style={{ fontSize: '13px', color: 'var(--text-dim, #666)' }}>
                帳號：{access.profile.email} (UID: {access.profile.uid})
              </p>
            )}
            <button type="button" onClick={() => void signOut()}>
              登出
            </button>
          </div>
        )}

        {access.reason === 'unverified_email' && (
          <div className="auth-gate-unverified" aria-label="Email 尚未驗證">
            <h2>Email 尚未驗證</h2>
            <p>您的 Google 帳號 Email 尚未完成驗證，請先驗證後再登入。</p>
            <button type="button" onClick={() => void signOut()}>
              登出
            </button>
          </div>
        )}

        {access.reason === 'non_google_provider' && (
          <div className="auth-gate-provider" aria-label="登入方式錯誤">
            <h2>登入方式錯誤</h2>
            <p>系統僅允許 Google 帳號登入，請使用 Google 登入。</p>
            <button type="button" onClick={() => void signOut()}>
              登出
            </button>
          </div>
        )}

        {access.reason === 'email_mismatch' && (
          <div className="auth-gate-mismatch" aria-label="帳號資料不符">
            <h2>帳號資料不符</h2>
            <p>登入的 Google Email 與白名單設定不一致，請聯絡系統維護者。</p>
            <button type="button" onClick={() => void signOut()}>
              登出
            </button>
          </div>
        )}
      </main>
    );
  }

  const attemptAcquire = async (options?: AcquireLeaseOptions) => {
    setIsAcquiring(true);
    setBusyError('');
    try {
      if (!doAcquire) throw new Error('尚未準備好，請重新連線後再試。');
      const result = await (options ? doAcquire(options) : doAcquire());
      if (result.status === 'busy') {
        setBusyError('對方仍在使用中，請稍後再試。');
      } else if (result.status === 'stale_epoch') {
        setBusyError('畫面資訊已過期，請再試一次。');
      } else if (result.status === 'lost') {
        setBusyError(result.message);
      }
    } catch (error) {
      setBusyError(error instanceof Error ? error.message : '目前無法連線，請稍後再試。');
    } finally {
      setIsAcquiring(false);
    }
  };

  const handleRecheck = async () => {
    const now = Date.now();
    const elapsed = now - lastCheckTime;
    if (elapsed < LEASE_RECHECK_THROTTLE_MS) {
      const remainingSeconds = Math.ceil((LEASE_RECHECK_THROTTLE_MS - elapsed) / 1000);
      setThrottleMessage(`檢查過於頻繁，請等待 ${remainingSeconds} 秒後再試`);
      return;
    }

    setLastCheckTime(now);
    setThrottleMessage('');
    await attemptAcquire();
  };

  // Unknown/cache-only lease data never opens the business UI or appears idle.
  if (!activeLease?.isKnown) {
    return (
      <main className="auth-gate" aria-label="EasyOrder 登入狀態">
        <h1>Talented EasyOrder</h1>
        <div className="auth-gate-checking" role="status">
          <h2>正在連線…</h2>
          <p>{activeLease?.error ?? '尚未確認登入狀態。'}</p>
        </div>
        {busyError && <div role="alert">{busyError}</div>}
        {throttleMessage && <div>{throttleMessage}</div>}
        <button type="button" onClick={() => void handleRecheck()} disabled={isAcquiring}>
          {isAcquiring ? '檢查中...' : '重新確認'}
        </button>
        <button type="button" onClick={() => void signOut()}>登出</button>
      </main>
    );
  }

  const hasCurrentLease = activeLease.isHolder && activeLease.holderUid === access.profile.uid;

  // #691: this tab was the holder and another operator took over. Tell who, then fall through to the occupied screen.
  if (!hasCurrentLease && kicked) {
    return (
      <main className="auth-gate" aria-label="已被登出">
        <h1>Talented EasyOrder</h1>
        <div className="auth-gate-kicked" role="alert">
          <h2>您已被登出</h2>
          <p>{kicked.takerEmail ? `${kicked.takerEmail} 已登入` : '其他人已登入'}，您已被登出。</p>
        </div>
        <button type="button" className="auth-gate-primary" onClick={() => acknowledgeKicked?.()}>
          我知道了
        </button>
      </main>
    );
  }

  // 2. Lease observations never auto-acquire. Only an explicit operator action writes, with one exception handled in
  // FirebaseProvider: a tab that was a confirmed holder re-acquires its own untouched expired lease once (#586 P2).
  if (!hasCurrentLease) {
    const isSameUidUnconfirmed = activeLease.holderUid === access.profile.uid;
    // Any other UID's lease needs the confirmation. `isExpired` is a local-clock estimate that only changes the wording.
    const isOccupied = activeLease.holderUid !== null && !isSameUidUnconfirmed;
    const knownOccupant = occupant && occupant.epoch === activeLease.epoch && occupant.holderUid === activeLease.holderUid
      ? occupant.email : null;
    const occupantName = knownOccupant ?? '其他人';

    return (
      <main className="auth-gate" aria-label="EasyOrder 登入狀態">
        <h1>Talented EasyOrder</h1>

        {isSameUidUnconfirmed ? (
          <div className="auth-gate-checking" aria-label="正在確認此帳號的登入">
            <h2>正在確認此分頁的登入</h2>
            <p>此帳號先前已登入；確認完成前不會顯示資料。</p>
            {busyError && <div role="alert">{busyError}</div>}
            {throttleMessage && <div>{throttleMessage}</div>}
            <button type="button" onClick={() => void handleRecheck()} disabled={isAcquiring}>
              {isAcquiring ? '檢查中...' : '重新確認'}
            </button>
            <button type="button" onClick={() => void signOut()}>登出</button>
          </div>
        ) : isOccupied ? (
          <div className="auth-gate-busy" aria-label="目前有人使用中">
            <h2>目前有人使用中</h2>
            <p>{activeLease.isExpired ? `目前由${occupantName}使用，可能已閒置。` : `目前由${occupantName}使用中。`}全公司同一時間僅限一位操作員使用。</p>
            <p>若繼續登入，對方會立即被登出。</p>

            {busyError && <div style={{ color: 'var(--color-danger, #d32f2f)', margin: '8px 0' }}>{busyError}</div>}

            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
              <button type="button" className="auth-gate-primary" onClick={() => setConfirmTarget({ holderUid: activeLease.holderUid!, epoch: activeLease.epoch })} disabled={isAcquiring}>
                {isAcquiring ? '登入中...' : '登入並讓對方登出'}
              </button>
              <button type="button" onClick={() => void signOut()}>
                登出
              </button>
            </div>
            <ConfirmDialog
              open={targetStillOccupies}
              title="讓對方登出？"
              message={`${occupantName} ${activeLease.isExpired ? '可能仍在使用' : '正在使用'}。繼續登入會讓對方立即登出，對方尚未送出的操作不會保存。`}
              confirmLabel="是，讓對方登出並繼續"
              cancelLabel="取消"
              variant="danger"
              defaultAction="cancel"
              onCancel={() => setConfirmTarget(null)}
              onConfirm={() => {
                const target = confirmTarget;
                setConfirmTarget(null);
                if (target && targetStillOccupies) void attemptAcquire({ confirmedTakeoverEpoch: target.epoch });
              }}
            />
          </div>
        ) : autoChecking ? (
          <div className="auth-gate-checking" role="status" aria-label="正在進入系統">
            <h2>正在連線…</h2>
            <p>正在進入系統。</p>
          </div>
        ) : (
          <div className="auth-gate-acquire" aria-label="開始使用">
            <h2>開始使用</h2>
            <p>{autoFailedMessage ? '無法自動進入，請按「開始使用」再試一次。' : '目前沒有人使用。按下按鈕即可開始使用。'}</p>
            {(busyError || autoFailedMessage) && (
              <div style={{ color: 'var(--color-danger, #d32f2f)', margin: '8px 0' }}>
                {busyError || autoFailedMessage}
              </div>
            )}
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
              <button type="button" className="auth-gate-primary" onClick={() => void attemptAcquire()} disabled={isAcquiring}>
                {isAcquiring ? '進入中...' : '開始使用'}
              </button>
              <button type="button" onClick={() => void signOut()}>
                登出
              </button>
            </div>
          </div>
        )}
      </main>
    );
  }

  // 3. 已持有租約，進入系統
  const handleSignOutWithRelease = async () => {
    if (doRelease) {
      await doRelease();
    }
    await signOut();
  };

  return (
    <OperatorContext.Provider value={{ name: access.profile.displayName, epoch: activeLease.epoch, signOut: () => void handleSignOutWithRelease() }}>
      {showOperatorStrip && <div className="operator-strip">
        <span>{access.profile.displayName}</span>
        <button type="button" onClick={() => void handleSignOutWithRelease()}>
          登出
        </button>
      </div>}
      {children}
    </OperatorContext.Provider>
  );
}
