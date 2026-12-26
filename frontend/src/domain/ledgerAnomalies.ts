/**
 * P11c1 帳務異常（契約 §11）：由營業日清單與各已關帳日最新日結版本的實點現金，純函式算出兩種異常。
 * 不改任何資料；修補工具是 P11c2–c4。
 */

export type LedgerDayStatus = 'open' | 'closed' | 'reopened';

export interface LedgerAnomalyDay {
  dayId: string;
  status: LedgerDayStatus;
  openingCash: number | null;
  activeTransactionCount: number;
  /** 已關帳日最新日結版本的實點現金；其他狀態為 null。 */
  countedCash: number | null;
  /** 已關帳日目前日結版本的關帳後補記淨額（income − expense，契約 §15.3）；沒有補記或其他狀態為 0。 */
  postCloseNet?: number;
}

export interface OpeningMismatchAnomaly {
  kind: 'opening-mismatch';
  /** 開帳現金與上次關帳不符的那一天（D）。 */
  dayId: string;
  openingCash: number;
  /** 日期早於 D 的最近一個已關帳日（P）與它最新日結版本的實點。 */
  previousClosedDayId: string;
  previousCountedCash: number;
  /** P 目前日結版本的關帳後補記淨額（income − expense），契約 §15.3。 */
  previousPostCloseNet: number;
  /** P 的有效關帳現金 = 實點 + 補記淨額；開帳要和它比對。 */
  previousEffectiveCash: number;
  /** openingCash − previousEffectiveCash，不為 0。 */
  difference: number;
  /** D 與 P 相差幾個日曆天（連續兩天為 1）。 */
  daysApart: number;
  /**
   * P 與 D 之間完全沒有營業日文件的日子（契約 §13），最舊的在前，最多 `MAX_LISTED_GAP_DAYS` 個；
   * 這些日子可以從異常頁進入回填。
   */
  gapDays: string[];
  /** P 與 D 之間沒有營業日文件的日子總數（可能大於 `gapDays.length`）。 */
  gapDayCount: number;
}

export interface UnclosedPastDayAnomaly {
  kind: 'unclosed-past-day';
  dayId: string;
  status: 'open' | 'reopened';
  openingCash: number | null;
  activeTransactionCount: number;
}

export type LedgerAnomaly = OpeningMismatchAnomaly | UnclosedPastDayAnomaly;

function dayNumber(dayId: string): number {
  return Date.parse(`${dayId}T00:00:00.000Z`) / 86_400_000;
}

export function calendarDaysBetween(earlier: string, later: string): number {
  return Math.round(dayNumber(later) - dayNumber(earlier));
}

/** 每筆「開帳不符」最多列出幾個空日；其餘處理完再重新讀取就會輪到。 */
export const MAX_LISTED_GAP_DAYS = 31;

function dayIdFromNumber(value: number): string {
  return new Date(value * 86_400_000).toISOString().slice(0, 10);
}

/** 日期嚴格介於 `earlier` 與 `later` 之間、而且不在 `existing` 裡的日曆日（最舊的在前）。 */
export function missingDaysBetween(earlier: string, later: string, existing: ReadonlySet<string>): { listed: string[]; count: number } {
  const listed: string[] = [];
  let count = 0;
  for (let value = dayNumber(earlier) + 1; value < dayNumber(later); value += 1) {
    const dayId = dayIdFromNumber(value);
    if (existing.has(dayId)) continue;
    count += 1;
    if (listed.length < MAX_LISTED_GAP_DAYS) listed.push(dayId);
  }
  return { listed, count };
}

export interface PreviousClosedDay {
  dayId: string;
  countedCash: number;
  /** 目前日結版本的關帳後補記淨額（契約 §15.3）；省略視為 0。 */
  postCloseNet?: number | undefined;
}

/** 有效關帳現金：實點加上目前日結版本的關帳後補記淨額。 */
export function effectiveCashOf(day: PreviousClosedDay): number {
  return day.countedCash + (day.postCloseNet ?? 0);
}

/** 日期早於 dayId 的最近一個已關帳日；`days` 須依日期升冪。 */
export function previousClosedDay(closedDays: readonly PreviousClosedDay[], dayId: string): PreviousClosedDay | null {
  let found: PreviousClosedDay | null = null;
  for (const closed of closedDays) {
    if (closed.dayId >= dayId) break;
    found = closed;
  }
  return found;
}

/**
 * @param days 營業日（任意順序），今天以前的才會被檢查
 * @param today 伺服器租約的台北日期
 * 輸出依日期排序；同一天先列 unclosed-past-day 再列 opening-mismatch。
 */
export function computeLedgerAnomalies(days: readonly LedgerAnomalyDay[], today: string): LedgerAnomaly[] {
  const sorted = [...days].filter(day => day.dayId <= today).sort((a, b) => a.dayId.localeCompare(b.dayId));
  const existingDayIds = new Set(sorted.map(day => day.dayId));
  const closedDays: PreviousClosedDay[] = [];
  const anomalies: LedgerAnomaly[] = [];
  for (const day of sorted) {
    if (day.status !== 'closed' && day.dayId < today
      && (day.openingCash !== null || day.activeTransactionCount > 0)) {
      anomalies.push({
        kind: 'unclosed-past-day',
        dayId: day.dayId,
        status: day.status,
        openingCash: day.openingCash,
        activeTransactionCount: day.activeTransactionCount,
      });
    }
    if (day.openingCash !== null) {
      const previous = previousClosedDay(closedDays, day.dayId);
      if (previous && effectiveCashOf(previous) !== day.openingCash) {
        const gap = missingDaysBetween(previous.dayId, day.dayId, existingDayIds);
        anomalies.push({
          kind: 'opening-mismatch',
          dayId: day.dayId,
          openingCash: day.openingCash,
          previousClosedDayId: previous.dayId,
          previousCountedCash: previous.countedCash,
          previousPostCloseNet: previous.postCloseNet ?? 0,
          previousEffectiveCash: effectiveCashOf(previous),
          difference: day.openingCash - effectiveCashOf(previous),
          daysApart: calendarDaysBetween(previous.dayId, day.dayId),
          gapDays: gap.listed,
          gapDayCount: gap.count,
        });
      }
    }
    if (day.status === 'closed') {
      if (day.countedCash === null) throw new Error(`已關帳日 ${day.dayId} 缺少實點現金`);
      closedDays.push({ dayId: day.dayId, countedCash: day.countedCash, postCloseNet: day.postCloseNet ?? 0 });
    }
  }
  return anomalies;
}

/** 開帳表單用：輸入金額與上一個已關帳日的實點不同時回傳差額，否則 null。 */
export function openingDifference(previous: PreviousClosedDay | null, openingCash: number): number | null {
  if (!previous || effectiveCashOf(previous) === openingCash) return null;
  return openingCash - effectiveCashOf(previous);
}
