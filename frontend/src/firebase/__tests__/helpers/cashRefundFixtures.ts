import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, serverTimestamp } from 'firebase/firestore';
import {
  createCloudOrderRepository,
  type CreateCloudCashMovementInput,
  type CreateCloudOrderInput,
  type CreateCloudPaymentInput,
} from '../../cloudOrderRepository';
import { adminRunner, emptyTotals, fakeCurrentUser, googleDbFor, shiftDate, uuid } from './emulatorSetup';

/** Records and command inputs shared by the cash movement and refund suites. Each suite keeps its own seed. */
export const studentA = '11111111-1111-4111-8111-111111111111';
export const studentB = '22222222-2222-4222-8222-222222222222';
export const seedCommandId = '00000000-0000-4000-8000-000000000009';

type Operator = { uid: string; email: string };

export function cashRefundFixtures({ env, today, operatorA }: {
  env: () => RulesTestEnvironment;
  /** The suite sets its business date while seeding, so this is read at call time. */
  today: () => string;
  operatorA: Operator;
}) {
  const withAdmin = adminRunner(env);
  const authedDb = googleDbFor(env);

  function repository(operator: Operator = operatorA) {
    return createCloudOrderRepository(authedDb(operator), { currentUser: () => fakeCurrentUser(operator) });
  }

  function student(studentId: string, code: string, opening: number, displayName = `Synthetic ${code}`) {
    return {
      studentId, studentCode: code, displayName, aliases: [], status: 'active',
      openingBalance: { amount: opening, asOfDate: shiftDate(today(), -1), note: '', createdAt: serverTimestamp() },
      currentBalance: opening, createdAt: serverTimestamp(), revision: 1,
      lastCommandId: seedCommandId, updatedAt: serverTimestamp(),
    };
  }

  function dayDoc(options: { status?: 'open' | 'closed' | 'reopened' | undefined; openingCash?: number | null; date?: string } = {}) {
    const openingCash = options.openingCash === undefined ? 1000 : options.openingCash;
    return {
      status: options.status ?? 'open', revision: 1,
      menu: {
        businessDate: options.date ?? today(), itemName: 'Synthetic Meal', price: 90, vendorId: 'p09-vendor',
        vendorNameSnapshot: 'Synthetic Vendor', updatedAt: serverTimestamp(), revision: 1, inheritedFromDate: null,
      },
      openingCash,
      openedBy: openingCash === null ? null : operatorA.uid,
      openedAt: openingCash === null ? null : serverTimestamp(),
      totals: emptyTotals(),
      lastSettlementRevision: 0, lastCommandId: seedCommandId, updatedAt: serverTimestamp(),
    };
  }

  async function freshSnapshot() {
    return repository().loadSnapshot();
  }

  async function orderInput(studentId: string, overrides: Partial<CreateCloudOrderInput> = {}): Promise<CreateCloudOrderInput> {
    const snapshot = await freshSnapshot();
    const target = snapshot.students.find(item => item.studentId === studentId)!;
    return {
      commandId: uuid(), transactionId: uuid(), leaseEpoch: 1, studentId, dayId: snapshot.today,
      expectedStudentRevision: target.revision, expectedDayRevision: snapshot.day!.revision,
      mealKind: 'bento', mealPrice: snapshot.day!.menu!.price, paidAmount: 0,
      menuRevision: snapshot.day!.menu!.revision, otherItemName: null, note: '',
      ...overrides,
    };
  }

  async function paymentInput(studentId: string, paidAmount: number, overrides: Partial<CreateCloudPaymentInput> = {}): Promise<CreateCloudPaymentInput> {
    const snapshot = await freshSnapshot();
    const target = snapshot.students.find(item => item.studentId === studentId)!;
    return {
      commandId: uuid(), transactionId: uuid(), leaseEpoch: 1, studentId, dayId: snapshot.today,
      expectedStudentRevision: target.revision, expectedDayRevision: snapshot.day!.revision,
      paidAmount, note: '', ...overrides,
    };
  }

  async function cashInput(
    direction: 'income' | 'expense',
    amount: number,
    overrides: Partial<CreateCloudCashMovementInput> = {},
  ): Promise<CreateCloudCashMovementInput> {
    const snapshot = await freshSnapshot();
    return {
      commandId: uuid(), transactionId: uuid(), leaseEpoch: 1, dayId: snapshot.today,
      expectedDayRevision: snapshot.day!.revision, direction, amount,
      reason: direction === 'expense' ? '付餐費給廠商' : '零錢補充', ...overrides,
    };
  }

  async function state() {
    return withAdmin(async db => {
      const [head, day, a, b, transactions, commands] = await Promise.all([
        getDoc(doc(db, 'system/dataHead')),
        getDoc(doc(db, `days/${today()}`)),
        getDoc(doc(db, `students/${studentA}`)),
        getDoc(doc(db, `students/${studentB}`)),
        getDocs(collection(db, 'transactions')),
        getDocs(collection(db, 'commands')),
      ]);
      return {
        head: head.data(), day: day.data(), studentA: a.data(), studentB: b.data(),
        transactions: transactions.docs.map(item => item.data()).sort((x, y) => x.createdSeq - y.createdSeq),
        commandCount: commands.size,
      };
    });
  }

  return { repository, student, dayDoc, freshSnapshot, orderInput, paymentInput, cashInput, state };
}
