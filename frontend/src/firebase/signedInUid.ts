import type { FirebaseApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';

/** The uid signed in to this app's Auth, or null when nobody is or Auth cannot be read; callers then fail closed. */
export function signedInUid(app: FirebaseApp): string | null {
  try {
    return getAuth(app).currentUser?.uid ?? null;
  } catch {
    return null;
  }
}
