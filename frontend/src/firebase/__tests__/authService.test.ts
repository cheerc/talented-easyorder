import { describe, it, expect, vi, beforeEach } from 'vitest';

// Unmock global test setup mocks that override our per-test mocks
vi.unmock('../authService');
vi.unmock('../firebaseModules');

const mocks = vi.hoisted(() => {
  const mockSignOut = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const mockOnIdTokenChanged = vi.fn().mockReturnValue(vi.fn());
  const mockDoc = vi.fn(() => ({ path: 'operators/test-user' }));
  const mockOnSnapshot = vi.fn();
  const mockClearSensitiveData = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const mockEmitError = vi.fn();
  const mockClaimOperatorInvite = vi.fn<(db: unknown, user: unknown) => Promise<boolean>>().mockResolvedValue(false);
  return { mockSignOut, mockOnIdTokenChanged, mockDoc, mockOnSnapshot, mockClearSensitiveData, mockEmitError, mockClaimOperatorInvite };
});

vi.mock('../firebaseModules', () => ({
  getAuthMod: () => ({
    signOut: mocks.mockSignOut,
    onIdTokenChanged: mocks.mockOnIdTokenChanged,
    GoogleAuthProvider: vi.fn(),
    signInWithPopup: vi.fn(),
  }),
  getFirestoreMod: () => ({
    doc: mocks.mockDoc,
    onSnapshot: mocks.mockOnSnapshot,
  }),
}));

vi.mock('../../errors/errorBus', async importOriginal => ({
  ...await importOriginal<typeof import('../../errors/errorBus')>(),
  emitError: mocks.mockEmitError,
}));

vi.mock('../operatorAccountRepository', () => ({
  claimOperatorInvite: mocks.mockClaimOperatorInvite,
}));

import { signOutOperator, subscribeOperatorAccess, isValidOperatorDoc } from '../authService';

beforeEach(() => {
  mocks.mockSignOut.mockClear().mockResolvedValue(undefined);
  mocks.mockOnIdTokenChanged.mockClear().mockReturnValue(vi.fn());
  mocks.mockDoc.mockClear();
  mocks.mockOnSnapshot.mockClear();
  mocks.mockClearSensitiveData.mockClear().mockResolvedValue(undefined);
  mocks.mockEmitError.mockClear();
  mocks.mockClaimOperatorInvite.mockClear().mockResolvedValue(false);
});

describe('signOutOperator', () => {
  it('clears sensitive data then signs out', async () => {
    const auth = {} as Parameters<typeof signOutOperator>[0];
    await signOutOperator(auth, mocks.mockClearSensitiveData);

    expect(mocks.mockClearSensitiveData).toHaveBeenCalledOnce();
    expect(mocks.mockSignOut).toHaveBeenCalledWith(auth);
  });

  it('does not sign out until the cleanup handed in by the caller has completed', async () => {
    const auth = {} as Parameters<typeof signOutOperator>[0];
    let finishCleanup!: () => void;
    const cleanup = vi.fn(() => new Promise<void>(resolve => { finishCleanup = resolve; }));

    let signedOut = false;
    const pending = signOutOperator(auth, cleanup).then(() => { signedOut = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cleanup).toHaveBeenCalledOnce();
    expect(mocks.mockSignOut).not.toHaveBeenCalled();
    expect(signedOut).toBe(false);

    finishCleanup();
    await pending;
    expect(mocks.mockSignOut).toHaveBeenCalledWith(auth);
    expect(signedOut).toBe(true);
  });

  it('still signs out when the cleanup fails, and reports the failure', async () => {
    const auth = {} as Parameters<typeof signOutOperator>[0];
    await signOutOperator(auth, () => Promise.reject(new Error('清除失敗')));

    expect(mocks.mockSignOut).toHaveBeenCalledWith(auth);
    expect(mocks.mockEmitError).toHaveBeenCalledWith({ source: 'storage', message: '清除失敗' });
  });
});

describe('isValidOperatorDoc', () => {
  it('returns true for valid doc', () => {
    expect(isValidOperatorDoc({ active: true, role: 'counter' })).toBe(true);
    expect(isValidOperatorDoc({ active: false, role: 'admin' })).toBe(true);
    expect(isValidOperatorDoc({})).toBe(true);
  });

  it('returns false for invalid doc', () => {
    expect(isValidOperatorDoc(null)).toBe(false);
    expect(isValidOperatorDoc(undefined)).toBe(false);
    expect(isValidOperatorDoc('string')).toBe(false);
    expect(isValidOperatorDoc({ active: 'yes' })).toBe(false);
    expect(isValidOperatorDoc({ role: 'superadmin' })).toBe(false);
  });
});

describe('subscribeOperatorAccess — signOut race (#301)', () => {
  it('requires emailVerified to be exactly true before subscribing to the operator document', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback({
      uid: 'test-user',
      email: 'operator@example.com',
      emailVerified: undefined,
      providerData: [{ providerId: 'google.com' }],
    });

    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'unverified_email' }));
    expect(mocks.mockDoc).not.toHaveBeenCalled();
    expect(mocks.mockOnSnapshot).not.toHaveBeenCalled();
  });

  it('allows an explicitly approved Gmail Google identity', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);

    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback({
      uid: 'u1',
      email: 'operator@gmail.com',
      displayName: 'Approved Gmail Operator',
      emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    });

    expect(mocks.mockSignOut).not.toHaveBeenCalled();
    expect(mocks.mockOnSnapshot).toHaveBeenCalledOnce();
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    operatorSnapshot({ data: () => ({ uid: 'u1', email: 'operator@gmail.com', active: true }) });

    expect(onAccess).toHaveBeenLastCalledWith({
      ok: true,
      profile: { uid: 'u1', email: 'operator@gmail.com', displayName: 'Approved Gmail Operator' },
      role: 'counter',
    });
  });

  it('denies an unlisted company-domain Google identity', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback({
      uid: 'unlisted', email: 'staff@talented.com.tw', emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    });
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    operatorSnapshot({ data: () => undefined });

    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'not_whitelisted' }));
  });

  it('emits signed_out when no user', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);

    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(null);

    expect(onAccess).toHaveBeenCalledWith({ ok: false, reason: 'signed_out' });
  });

  it('rejects an exact UID whose operator email differs by case from the verified Auth email', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);

    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback({
      uid: 'u3',
      email: 'operator@gmail.com',
      emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    });
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    operatorSnapshot({ data: () => ({ email: 'OPERATOR@gmail.com', active: true }) });

    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'email_mismatch' }));
  });

  it('rejects an inactive allowlisted Google identity', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback({
      uid: 'u4', email: 'inactive@gmail.com', emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    });
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    operatorSnapshot({ data: () => ({ email: 'inactive@gmail.com', active: false }) });

    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'inactive' }));
  });

  it('masks a prior active operator snapshot after an Auth token update invalidates email verification', async () => {
    const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
    const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
    const onAccess = vi.fn();

    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    const verifiedUser = {
      uid: 'u5', email: 'operator@gmail.com', emailVerified: true,
      providerData: [{ providerId: 'google.com' }],
    };
    await callback(verifiedUser);
    const staleSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;

    await callback({ ...verifiedUser, emailVerified: false });
    staleSnapshot({ data: () => ({ email: 'operator@gmail.com', active: true }) });

    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'unverified_email' }));
  });
});

describe('subscribeOperatorAccess — token refresh is not a new sign-in (#691 P9 r3)', () => {
  const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
  const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
  const verified = (uid: string) => ({
    uid, email: `${uid}@gmail.com`, displayName: uid, emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
  });
  const reasons = (onAccess: ReturnType<typeof vi.fn>) => onAccess.mock.calls.map(call => (call[0] as { ok: boolean; reason?: string }).reason ?? 'ok');

  it('a token refresh of the same account emits no “checking”, keeps the one operator subscription, and a revocation still denies', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(verified('u1'));
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    operatorSnapshot({ data: () => ({ uid: 'u1', email: 'u1@gmail.com', active: true }) });
    expect(reasons(onAccess)).toEqual(['checking', 'ok']);
    const unsubscribeOperator = mocks.mockOnSnapshot.mock.results[0]?.value as (() => void) | undefined;

    await callback(verified('u1'));
    await callback(verified('u1'));

    expect(reasons(onAccess)).toEqual(['checking', 'ok']);
    expect(mocks.mockOnSnapshot).toHaveBeenCalledTimes(1);
    if (typeof unsubscribeOperator === 'function') expect(unsubscribeOperator).not.toHaveBeenCalled();

    // The kept subscription still delivers a later revocation.
    operatorSnapshot({ data: () => ({ uid: 'u1', email: 'u1@gmail.com', active: false }) });
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'inactive' }));
  });

  it('after an operator listener error the tab is denied, and the next same-account token refresh re-subscribes and can recover (#701)', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(verified('u1'));
    const firstSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as (snapshot: { data: () => unknown }) => void;
    const firstError = mocks.mockOnSnapshot.mock.calls[0][2] as (err: Error) => void;
    firstSnapshot({ data: () => ({ uid: 'u1', email: 'u1@gmail.com', active: true }) });
    expect(reasons(onAccess)).toEqual(['checking', 'ok']);

    firstError(new Error('listener closed'));
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'not_whitelisted' }));

    await callback(verified('u1'));
    expect(mocks.mockOnSnapshot).toHaveBeenCalledTimes(2);
    expect(reasons(onAccess).slice(3)).toEqual(['checking']);
    const secondSnapshot = mocks.mockOnSnapshot.mock.calls[1][1] as (snapshot: { data: () => unknown }) => void;
    secondSnapshot({ data: () => ({ uid: 'u1', email: 'u1@gmail.com', active: true }) });
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
  });

  it('a different account and the first sign-in still start with “checking”; signing out is unchanged', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(null);
    expect(reasons(onAccess)).toEqual(['checking', 'signed_out']);

    await callback(verified('u1'));
    expect(reasons(onAccess).slice(2)).toEqual(['checking']);
    expect(mocks.mockOnSnapshot).toHaveBeenCalledTimes(1);

    await callback(verified('u2'));
    expect(reasons(onAccess).slice(3)).toEqual(['checking']);
    expect(mocks.mockOnSnapshot).toHaveBeenCalledTimes(2);

    await callback(null);
    expect(reasons(onAccess).slice(4)).toEqual(['checking', 'signed_out']);
    await callback(verified('u2'));
    expect(reasons(onAccess).slice(6)).toEqual(['checking']);
  });
});

describe('subscribeOperatorAccess — invite claim on first sign-in (account page)', () => {
  const auth = {} as Parameters<typeof subscribeOperatorAccess>[0];
  const db = {} as Parameters<typeof subscribeOperatorAccess>[1];
  const invitee = {
    uid: 'invitee', email: 'invitee@gmail.com', displayName: 'Invitee', emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
  };
  type Snapshot = (snapshot: { data: () => unknown }) => void;

  it('tries to claim an invite once when the operator document does not exist, and passes when the document then arrives', async () => {
    mocks.mockClaimOperatorInvite.mockResolvedValue(true);
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(invitee);
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as Snapshot;

    operatorSnapshot({ data: () => undefined });
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'not_whitelisted' }));
    expect(mocks.mockClaimOperatorInvite).toHaveBeenCalledTimes(1);
    expect(mocks.mockClaimOperatorInvite).toHaveBeenCalledWith(db, invitee);

    // A second empty snapshot of the same sign-in does not claim again.
    operatorSnapshot({ data: () => undefined });
    expect(mocks.mockClaimOperatorInvite).toHaveBeenCalledTimes(1);

    operatorSnapshot({ data: () => ({ uid: 'invitee', email: 'invitee@gmail.com', displayName: 'Invitee', active: true }) });
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
  });

  it('stays not_whitelisted when there is no invite', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(invitee);
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as Snapshot;
    operatorSnapshot({ data: () => undefined });
    await Promise.resolve();
    expect(mocks.mockClaimOperatorInvite).toHaveBeenCalledTimes(1);
    expect(onAccess).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, reason: 'not_whitelisted' }));
  });

  it('does not claim for a malformed document, an inactive one, or a listener error', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(invitee);
    const operatorSnapshot = mocks.mockOnSnapshot.mock.calls[0][1] as Snapshot;
    operatorSnapshot({ data: () => ({ active: 'yes' }) });
    operatorSnapshot({ data: () => ({ uid: 'invitee', email: 'invitee@gmail.com', active: false }) });
    const operatorError = mocks.mockOnSnapshot.mock.calls[0][2] as (error: Error) => void;
    operatorError(new Error('listener ended'));
    expect(mocks.mockClaimOperatorInvite).not.toHaveBeenCalled();
  });

  it('a new sign-in of another account may claim again', async () => {
    const onAccess = vi.fn();
    subscribeOperatorAccess(auth, db, onAccess);
    const callback = mocks.mockOnIdTokenChanged.mock.calls[0][1] as (user: unknown) => Promise<void>;
    await callback(invitee);
    (mocks.mockOnSnapshot.mock.calls[0][1] as Snapshot)({ data: () => undefined });
    await callback({ ...invitee, uid: 'second', email: 'second@gmail.com' });
    (mocks.mockOnSnapshot.mock.calls[1][1] as Snapshot)({ data: () => undefined });
    expect(mocks.mockClaimOperatorInvite).toHaveBeenCalledTimes(2);
  });
});
