import { Timestamp, type Firestore } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  doc: vi.fn((_db: unknown, path: string) => ({ path })),
  getDocFromServer: vi.fn(),
  runTransaction: vi.fn(),
  serverTimestamp: vi.fn(() => '__SERVER_TS__'),
}));

vi.mock('firebase/firestore', async importOriginal => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: mocks.doc,
    getDocFromServer: mocks.getDocFromServer,
    runTransaction: mocks.runTransaction,
    serverTimestamp: mocks.serverTimestamp,
  };
});

import {
  FaceBridgeRepositoryError,
  bindEnrollment,
  type FaceBridgeCurrentUser,
} from '../faceBridgeRepository';

const FAKE_DB = { name: 'unit-db' } as unknown as Firestore;
const ENROLLMENT_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';
const USER: FaceBridgeCurrentUser = {
  uid: 'staff-a',
  email: 'staff-a@example.test',
  emailVerified: true,
  providerData: [{ providerId: 'google.com' }] as FaceBridgeCurrentUser['providerData'],
};

function validPreflightSnapshot() {
  return {
    id: ENROLLMENT_ID,
    exists: () => true,
    metadata: { fromCache: false, hasPendingWrites: false },
    data: () => ({
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_ID,
      deviceUid: 'demo-face-device-01',
      label: '合成學員甲',
      codeHint: '001',
      requestedAt: Timestamp.fromDate(new Date('2026-12-03T01:00:00.000Z')),
      faceRevision: 1,
      bindingRevision: 1,
      state: 'pending',
      decisionLeaseEpoch: null,
      studentId: null,
      decidedAt: null,
    }),
  };
}

describe('faceBridgeRepository post-rejection diagnostic classification (r2 F2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const denied = Object.assign(new Error('permission denied'), { code: 'permission-denied' });
    mocks.runTransaction.mockRejectedValue(denied);
  });

  it.each([
    ['unavailable', 'OFFLINE'],
    ['deadline-exceeded', 'OFFLINE'],
    ['cancelled', 'OFFLINE'],
    ['resource-exhausted', 'QUOTA_EXCEEDED'],
    ['internal', 'UNKNOWN_RESULT'],
  ] as const)(
    'maps diagnostic probe error %s to %s instead of LEASE_LOST',
    async (probeCode, expectedCode) => {
      mocks.getDocFromServer
        .mockResolvedValueOnce(validPreflightSnapshot())
        .mockRejectedValueOnce(Object.assign(new Error(`probe ${probeCode}`), { code: probeCode }));

      await expect(
        bindEnrollment(
          FAKE_DB,
          { enrollmentId: ENROLLMENT_ID, studentId: STUDENT_ID, expectedBindingRevision: 1, leaseEpoch: 1 },
          { currentUser: () => USER },
        ),
      ).rejects.toSatisfy((error: unknown) => (
        error instanceof FaceBridgeRepositoryError && error.code === expectedCode
      ));

      expect(mocks.runTransaction).toHaveBeenCalledTimes(1);
      expect(mocks.runTransaction).toHaveBeenCalledWith(FAKE_DB, expect.any(Function), { maxAttempts: 1 });
      expect(mocks.getDocFromServer).toHaveBeenCalledTimes(2);
    },
  );
});
