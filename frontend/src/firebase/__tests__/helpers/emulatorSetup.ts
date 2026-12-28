import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import type { CommandResult } from '../../../domain/cloudCommands';

/** Setup shared by the Emulator suites. A spec assigns its `env` in `beforeAll`, so the factories take a getter. */
type EnvSource = () => RulesTestEnvironment;

/** Returns a runner that reads or seeds documents with the Rules disabled. */
export function adminRunner(env: EnvSource) {
  return async function asAdmin<T>(run: (db: Firestore) => Promise<T>): Promise<T> {
    let result!: T;
    await env().withSecurityRulesDisabled(async context => {
      result = await run(context.firestore() as unknown as Firestore);
    });
    return result;
  };
}

/** Returns the Firestore of a verified Google sign-in. Suites that vary the claims keep their own version. */
export function googleDbFor(env: EnvSource) {
  return function googleDb(identity: { uid: string; email: string }): Firestore {
    return env().authenticatedContext(identity.uid, {
      email: identity.email,
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    }).firestore() as unknown as Firestore;
  };
}

export function fakeCurrentUser(operator: { uid: string; email: string }): User {
  return {
    uid: operator.uid,
    email: operator.email,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
  } as unknown as User;
}

export function taipeiDate(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(value);
}

export function shiftDate(date: string, offset: number): string {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + offset);
  return shifted.toISOString().slice(0, 10);
}

let idCounter = 0;
export function uuid(): string {
  idCounter += 1;
  return `${crypto.randomUUID().slice(0, 24)}${idCounter.toString(16).padStart(12, '0')}`;
}

export function emptyTotals() {
  return {
    activeTransactionCount: 0, bentoCount: 0, otherMealCount: 0, mealTotal: 0,
    retainedReceipts: 0, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
  };
}

/** The receipt of a command that must have succeeded. */
export function ok(result: CommandResult): { commandId: string; seq: number } {
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  return result.receipt;
}
