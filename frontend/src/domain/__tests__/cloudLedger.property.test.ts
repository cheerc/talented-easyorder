// 性質測試：任意順序的訂餐、儲值、櫃台收支、退款、更正、作廢、取消與撤回之後，
// 「逐筆累加」和「拿整天交易重算」的日合計、應有現金、學生餘額要一致。失敗時 fast-check 會印出種子與最小反例。
import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { reconcileDayTotals } from '../../firebase/cloudOrderRepository';
import { CASHIER_STUDENT_ID, cashMovementEffect, refundCashEffect, settlementExpectedCash } from '../cloudCommandSchema';
import { deriveStudentBalance, expectedCashFromTotals, type CloudTransactionInput, type DayTotalsContribution } from '../cloudLedgerProjection';
import {
  applyTransactionMutation, cashContribution, mutationCashEffect, studentContribution, totalsContribution,
  TRANSACTION_MUTATION_KINDS, TransactionMutationRejected,
  type MutableTransaction, type TransactionMutationKind, type TransactionMutationPayload,
} from '../cloudTransactionMutation';

type Row = MutableTransaction & { transactionId: string; studentId: string; businessDate: string; createdAt: string };

const STUDENTS = ['s1', 's2', 's3'] as const;
const money = fc.integer({ min: 0, max: 500 });
const positive = fc.integer({ min: 1, max: 500 });
const studentId = fc.constantFrom(...STUDENTS);
const create = fc.oneof(
  fc.record({ type: fc.constant('order' as const), studentId, mealKind: fc.constantFrom('bento' as const, 'other' as const), mealPrice: money, paidAmount: money }),
  fc.record({ type: fc.constant('payment' as const), studentId, mealKind: fc.constant(null), mealPrice: fc.constant(0), paidAmount: positive }),
  fc.record({ type: fc.constant('refund' as const), studentId, mealKind: fc.constant(null), mealPrice: fc.constant(0), paidAmount: fc.constant(0), amount: positive }),
  fc.tuple(fc.boolean(), positive).map(([income, value]) => ({
    type: 'expense' as const, studentId: CASHIER_STUDENT_ID, mealKind: null, mealPrice: income ? 0 : value, paidAmount: income ? value : 0,
  })),
);
const mutate = fc.record({
  type: fc.constant('mutate' as const), kind: fc.constantFrom(...TRANSACTION_MUTATION_KINDS), target: fc.nat(), meal: money, paid: money,
});
const operations = fc.array(fc.oneof(create, { arbitrary: mutate, weight: 2 }), { maxLength: 30, size: 'max' });

/** 依列的種類組出合法的更正內容（和原值相同時仍會被拒絕）。 */
function mutationFor(row: Row, kind: TransactionMutationKind, meal: number, paid: number): TransactionMutationPayload {
  if (kind === 'Undo') return { kind, payload: { targetCommandId: 'c', reason: '撤回' } };
  if (kind !== 'CorrectTransaction') return { kind, payload: { reason: '取消' } };
  const [mealPrice, paidAmount] = row.type === 'order' ? [meal, paid]
    : row.type === 'payment' ? [0, paid + 1]
      : row.type === 'refund' ? [0, 0]
        : row.paidAmount > 0 ? [0, paid + 1] : [meal + 1, 0];
  const amount = row.type === 'refund' ? paid + 1 : paidAmount - mealPrice;
  return { kind, payload: { mealPrice, paidAmount, amount, note: row.note, reason: '記錯' } };
}

it('逐筆累加與整天重算一致，已作廢的交易沒有任何貢獻', async () => {
  let corrections = 0;
  const balance = fc.integer({ min: -500, max: 500 });
  await fc.assert(fc.property(operations, fc.tuple(balance, balance, balance), fc.integer({ min: 0, max: 20_000 }), (ops, openings, openingCash) => {
    const rows: Row[] = [];
    const balances = new Map<string, number>(STUDENTS.map((id, index) => [id, openings[index]!]));
    const totals: DayTotalsContribution = {
      activeTransactionCount: 0, bentoCount: 0, otherMealCount: 0, mealTotal: 0,
      retainedReceipts: 0, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
    };
    let cash = 0;
    /** 把一列由 before 換成 after 時，對逐筆累加的合計與餘額的影響。 */
    const apply = (before: Row | null, after: Row) => {
      for (const key of Object.keys(totals) as Array<keyof DayTotalsContribution>) {
        totals[key] += totalsContribution(after)[key] - (before ? totalsContribution(before)[key] : 0);
      }
      const current = balances.get(after.studentId);
      if (current !== undefined) {
        balances.set(after.studentId, current + studentContribution(after) - (before ? studentContribution(before) : 0));
      }
    };
    for (const op of ops) {
      if (op.type === 'mutate') {
        const active = rows.filter(row => row.status === 'active');
        const before = active[op.target % active.length];
        if (!before) continue;
        const mutation = mutationFor(before, op.kind, op.meal, op.paid);
        let after: Row;
        try {
          after = applyTransactionMutation(before, mutation);
        } catch (error) {
          if (error instanceof TransactionMutationRejected) continue;
          throw error;
        }
        if (op.kind === 'CorrectTransaction') corrections += 1;
        cash += mutationCashEffect(op.kind, before, after).delta;
        rows[rows.indexOf(before)] = after;
        apply(before, after);
      } else {
        const row: Row = {
          amount: op.paidAmount - op.mealPrice, ...op, status: 'active', note: '原因', transactionId: `t${rows.length}`,
          businessDate: '2026-12-26', createdAt: '', menuNameSnapshot: '', menuPriceSnapshot: 0,
          vendorIdSnapshot: '', vendorNameSnapshot: '', otherItemName: null,
        };
        cash += row.type === 'expense' ? cashMovementEffect(row).delta
          : row.type === 'refund' ? refundCashEffect(row.amount).delta : row.paidAmount;
        rows.push(row);
        apply(null, row);
      }
    }

    const [day, records] = [{ totals }, rows] as unknown as Parameters<typeof reconcileDayTotals>;
    reconcileDayTotals(day, records);
    expect(expectedCashFromTotals(openingCash, totals).expectedCash).toBe(openingCash + cash);
    expect(settlementExpectedCash({ openingCash, totals })).toBe(openingCash + cash);
    STUDENTS.forEach((id, index) => {
      // 櫃台收支一起傳入：它們不可以改到任何學生的餘額。
      const history = rows.filter(row => row.studentId === id || row.studentId === CASHIER_STUDENT_ID);
      const derived = deriveStudentBalance(openings[index]!, history as unknown as CloudTransactionInput[]);
      expect(derived.currentBalance).toBe(balances.get(id));
    });
    for (const row of rows.filter(item => item.status === 'voided')) {
      expect(Object.values(totalsContribution(row)).filter(value => value !== 0)).toEqual([]);
      expect([cashContribution(row), studentContribution(row)]).toEqual([0, 0]);
    }
  }), { seed: 20_261_226, numRuns: 2_000 });
  expect(corrections).toBeGreaterThan(1_000);
});
