import type { Firestore } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  doc: vi.fn((_db: unknown, path: string) => ({ path })),
  getDocFromServer: vi.fn(),
  runTransaction: vi.fn(),
  updateDoc: vi.fn(),
  serverTimestamp: vi.fn(() => '__SERVER_TS__'),
}));

vi.mock('firebase/firestore', async importOriginal => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: mocks.doc,
    getDocFromServer: mocks.getDocFromServer,
    runTransaction: mocks.runTransaction,
    updateDoc: mocks.updateDoc,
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

describe('faceBridgeRepository post-rejection diagnostic classification (r2 F2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const denied = Object.assign(new Error('permission denied'), { code: 'permission-denied' });
    mocks.runTransaction.mockRejectedValue(denied);
    mocks.updateDoc.mockRejectedValue(denied);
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
      mocks.getDocFromServer.mockRejectedValueOnce(Object.assign(new Error(`probe ${probeCode}`), { code: probeCode }));

      await expect(
        bindEnrollment(
          FAKE_DB,
          { enrollmentId: ENROLLMENT_ID, studentId: STUDENT_ID, expectedBindingRevision: 1, leaseEpoch: 1 },
          { currentUser: () => USER },
        ),
      ).rejects.toSatisfy((error: unknown) => (
        error instanceof FaceBridgeRepositoryError && error.code === expectedCode
      ));
    },
  );
});
