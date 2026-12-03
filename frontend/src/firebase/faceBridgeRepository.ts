// P2 RED stub: real FaceOrder bridge repository is implemented in the GREEN commit.
import type { User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import type { FaceBindingRecord, FaceBindingState } from '../domain/faceBridge';

export type FaceBridgeCurrentUser = Pick<User, 'uid' | 'email' | 'emailVerified' | 'providerData'>;

export interface FaceBridgeRepositoryOptions {
  currentUser?: () => FaceBridgeCurrentUser | null;
}

export type FaceBridgeErrorCode =
  | 'UNAUTHORIZED'
  | 'LEASE_LOST'
  | 'REVISION_CONFLICT'
  | 'NOT_FOUND'
  | 'STUDENT_NOT_FOUND'
  | 'LIMIT_EXCEEDED'
  | 'INCOMPLETE_SNAPSHOT'
  | 'UNSUPPORTED_SCHEMA'
  | 'INVALID_INPUT'
  | 'OFFLINE'
  | 'QUOTA_EXCEEDED'
  | 'UNKNOWN_RESULT';

export class FaceBridgeRepositoryError extends Error {
  readonly code: FaceBridgeErrorCode;

  constructor(code: FaceBridgeErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'FaceBridgeRepositoryError';
  }
}

export interface BindEnrollmentInput {
  enrollmentId: string;
  studentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface RevokeBindingInput {
  enrollmentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface RemoveBindingInput {
  enrollmentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface FaceBindingMutationResult {
  enrollmentId: string;
  state: Exclude<FaceBindingState, 'pending'>;
  studentId: string | null;
  bindingRevision: number;
}

export async function listBindings(
  _db: Firestore,
  _options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingRecord[]> {
  throw new Error('NOT_IMPLEMENTED');
}

export async function readBinding(
  _db: Firestore,
  _enrollmentId: string,
  _options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingRecord | null> {
  throw new Error('NOT_IMPLEMENTED');
}

export async function bindEnrollment(
  _db: Firestore,
  _input: BindEnrollmentInput,
  _options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  throw new Error('NOT_IMPLEMENTED');
}

export async function revokeBinding(
  _db: Firestore,
  _input: RevokeBindingInput,
  _options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  throw new Error('NOT_IMPLEMENTED');
}

export async function removeBinding(
  _db: Firestore,
  _input: RemoveBindingInput,
  _options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  throw new Error('NOT_IMPLEMENTED');
}

export function createFaceBridgeRepository(
  db: Firestore,
  options: FaceBridgeRepositoryOptions = {},
) {
  return {
    listBindings: () => listBindings(db, options),
    readBinding: (enrollmentId: string) => readBinding(db, enrollmentId, options),
    bindEnrollment: (input: BindEnrollmentInput) => bindEnrollment(db, input, options),
    revokeBinding: (input: RevokeBindingInput) => revokeBinding(db, input, options),
    removeBinding: (input: RemoveBindingInput) => removeBinding(db, input, options),
  };
}
