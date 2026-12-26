import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Firestore } from 'firebase/firestore';
import type { CloudLedgerDateRange, CloudReportTransaction } from '../../domain/cloudLedgerReport';
import { createCloudLedgerDateRange, validateCloudLedgerRange } from '../../domain/cloudLedgerReport';
import { createCloudReadRepository, type CloudReadRepositoryError } from '../../firebase/cloudReadRepository';
import { createCloudStudentRepository, type CloudStudentRecord } from '../../firebase/cloudStudentRepository';
import { Callout } from '../ui/Callout';
import { EmptyState } from '../ui/EmptyState';
import { HelpTip } from '../ui/HelpTip';
import { StatusBadge } from '../ui/StatusBadge';
import { CloudAccountBalance } from './CloudAccountBalance';
import { isCurrentCloudActionOwner, useCloudActionOwner, type CloudActionOwnerToken } from './useCloudActionOwner';
import { DataUpdatedNotice } from './DataUpdatedNotice';
import './CloudAccountHistoryPage.css';
import { operatorDisplayLabel, type OperatorSelf } from '../../domain/operatorDisplay';
import { formatBusinessDate } from '../../utils/businessDate';

export interface CloudAccountHistoryPageProps {
  db: Firestore;
  leaseEpoch: number;
  identityKey: string;
  initialStudentId?: string | null;
  initialRange?: CloudLedgerDateRange | null;
  /** 目前操作員；沒有 email 的紀錄用它判斷「是不是自己」（#668），不新增任何讀取。 */
  operatorSelf?: OperatorSelf | null;
  onNavigationStateChange?: (identityKey: string, state: 'revoked' | 'resolved') => void;
}

interface HistorySnapshot {
  account: Awaited<ReturnType<ReturnType<typeof createCloudReadRepository>['readAccountHistory']>>;
  audit: Awaited<ReturnType<ReturnType<typeof createCloudReadRepository>['readAuditRange']>>;
}

/** P2 (R4): a deleted account's transactions are final; Rules refuse any correction because it writes the student. */
const DELETED_ACCOUNT_FROZEN = '此帳戶已刪除，交易不能更正';

function errorCode(error: unknown): string | null {
  return error && typeof error === 'object' && 'code' in error ? String((error as CloudReadRepositoryError).code) : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '無法完整讀取帳戶歷史';
}

function formatMoney(value: number): string {
  const sign = value < 0 ? '−' : '';
  return `${sign}$${new Intl.NumberFormat('zh-TW').format(Math.abs(value))}`;
}

function dayStatusLabel(status: 'open' | 'closed' | 'reopened' | null | undefined): string {
  return status === 'closed' ? '已關帳' : status === 'reopened' ? '已重開' : status === 'open' ? '開帳中' : '無日文件';
}

function dayStatusVariant(status: 'open' | 'closed' | 'reopened' | null | undefined): 'warn' | 'ok' | 'neutral' {
  return status === 'closed' ? 'ok' : status === 'open' || status === 'reopened' ? 'warn' : 'neutral';
}

function formatTaipeiTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '時間不正確';
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'medium', hour12: false,
  }).format(date);
}

function matchingEnvelope(snapshot: HistorySnapshot, studentId: string, range: CloudLedgerDateRange, leaseEpoch: number): boolean {
  return snapshot.account.complete === true && snapshot.audit.complete === true
    && snapshot.account.datasetId === snapshot.audit.datasetId
    && snapshot.account.sourceSeq === snapshot.audit.sourceSeq
    && snapshot.account.leaseEpoch === snapshot.audit.leaseEpoch
    && snapshot.account.leaseEpoch === leaseEpoch
    && snapshot.account.leaseToday === snapshot.audit.leaseToday
    && snapshot.account.range.startDate === range.startDate && snapshot.account.range.endDate === range.endDate
    && snapshot.audit.range.startDate === range.startDate && snapshot.audit.range.endDate === range.endDate
    && snapshot.account.scope.studentId === studentId && snapshot.audit.scope.studentId === studentId;
}

export function CloudAccountHistoryPage({
  db, leaseEpoch, identityKey, initialStudentId = null, initialRange = null, operatorSelf = null, onNavigationStateChange,
}: CloudAccountHistoryPageProps) {
  const reads = useMemo(() => createCloudReadRepository(db), [db]);
  const studentsRepository = useMemo(() => createCloudStudentRepository(db), [db]);
  const scopeKey = JSON.stringify([identityKey, leaseEpoch]);
  const actionOwnerRef = useCloudActionOwner(identityKey, leaseEpoch);
  const [leaseToday, setLeaseToday] = useState('');
  const [students, setStudents] = useState<CloudStudentRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialStudentId);
  const [search, setSearch] = useState('');
  const [rangeKind, setRangeKind] = useState<CloudLedgerDateRange['kind']>(initialRange?.kind ?? 'today');
  const [anchorDate, setAnchorDate] = useState(initialRange?.startDate ?? '');
  const [startDate, setStartDate] = useState(initialRange?.startDate ?? '');
  const [endDate, setEndDate] = useState(initialRange?.endDate ?? '');
  const [range, setRange] = useState<CloudLedgerDateRange | null>(null);
  const [snapshot, setSnapshot] = useState<HistorySnapshot | null>(null);
  const [readyScopeKey, setReadyScopeKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [formError, setFormError] = useState('');
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const generationRef = useRef(0);

  const revokeSensitiveUI = useCallback((owner: CloudActionOwnerToken, error: unknown) => {
    if (!isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
    owner.revoked = true;
    generationRef.current += 1;
    setSnapshot(null);
    setStudents([]);
    setSelectedId(null);
    setSearch('');
    setLeaseToday('');
    setRange(null);
    setRangeKind('today');
    setAnchorDate('');
    setStartDate('');
    setEndDate('');
    setLoading(false);
    setLoadError(errorText(error));
    setFormError('');
    setReadyScopeKey(null);
    onNavigationStateChange?.(owner.identityKey, 'revoked');
  }, [actionOwnerRef, onNavigationStateChange]);

  const previousScopeKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = previousScopeKey.current;
    previousScopeKey.current = scopeKey;
    if (previous === null || previous === scopeKey) return;
    generationRef.current += 1;
    setSnapshot(null);
    setReadyScopeKey(null);
    setStudents([]);
    setSelectedId(null);
    setSearch('');
    setLeaseToday('');
    setRange(null);
    setRangeKind('today');
    setAnchorDate('');
    setStartDate('');
    setEndDate('');
    setLoading(true);
    setLoadError('');
    setFormError('');
  }, [scopeKey]);

  useEffect(() => {
    let active = true;
    const generation = ++generationRef.current;
    const owner = actionOwnerRef.current;
    if (!owner || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
    onNavigationStateChange?.(identityKey, 'resolved');
    const probe: CloudLedgerDateRange = { kind: 'today', startDate: '2000-01-01', endDate: '2000-01-01' };
    void Promise.all([
      reads.readSummary({ range: probe, leaseEpoch }),
      studentsRepository.list(),
    ]).then(([summary, list]) => {
      if (!active || generationRef.current !== generation || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
      setSnapshot(null);
      setLoading(true);
      setLoadError('');
      setLeaseToday(summary.leaseToday);
      setStudents(list.students);
      const nextRange = initialRange
        ? validateCloudLedgerRange(initialRange)
        : createCloudLedgerDateRange('today', summary.leaseToday);
      setRangeKind(nextRange.kind);
      setAnchorDate(nextRange.startDate);
      setStartDate(nextRange.startDate);
      setEndDate(nextRange.endDate);
      setRange(nextRange);
      setReadyScopeKey(scopeKey);
      const nextStudentId = initialStudentId && list.students.some(student => student.studentId === initialStudentId)
        ? initialStudentId : null;
      setSelectedId(nextStudentId);
      setLoading(nextStudentId !== null);
      onNavigationStateChange?.(identityKey, 'resolved');
    }).catch(error => {
      if (!active || generationRef.current !== generation || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
      if (['LEASE_LOST', 'UNAUTHORIZED'].includes(errorCode(error) ?? '')) revokeSensitiveUI(owner, error);
      else {
        setLoadError(errorText(error));
        setLoading(false);
      }
    });
    return () => { active = false; };
  }, [actionOwnerRef, bootstrapAttempt, identityKey, initialRange, initialStudentId, leaseEpoch,
    onNavigationStateChange, reads, revokeSensitiveUI, scopeKey, studentsRepository]);

  useEffect(() => {
    if (!range || !selectedId || !leaseToday || readyScopeKey !== scopeKey) return;
    let active = true;
    const generation = ++generationRef.current;
    const owner = actionOwnerRef.current;
    if (!owner || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
    const queryInput = { range, studentId: selectedId, leaseEpoch };
    void Promise.all([
      reads.readAccountHistory(queryInput),
      reads.readAuditRange(queryInput),
    ]).then(([account, audit]) => {
      if (!active || generationRef.current !== generation || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
      const complete = { account, audit };
      if (!matchingEnvelope(complete, selectedId, range, leaseEpoch)) {
        throw new Error('查帳、日結與稽核資料對不上；未顯示部分資料，請重新讀取。');
      }
      setSnapshot(complete);
      setLoading(false);
      onNavigationStateChange?.(identityKey, 'resolved');
    }).catch(error => {
      if (!active || generationRef.current !== generation || !isCurrentCloudActionOwner(actionOwnerRef, owner)) return;
      if (['LEASE_LOST', 'UNAUTHORIZED'].includes(errorCode(error) ?? '')) {
        revokeSensitiveUI(owner, error);
        return;
      }
      setSnapshot(null);
      setLoadError(errorText(error));
      setLoading(false);
    });
    return () => { active = false; };
  }, [actionOwnerRef, identityKey, leaseEpoch, leaseToday, onNavigationStateChange, range, reads, readyScopeKey,
    refresh, revokeSensitiveUI, scopeKey, selectedId]);

  const candidateStudents = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    if (!needle) return [];
    // A deleted account is never offered: its code may already belong to a new account (P2). The report still finds it.
    return students.filter(student => student.status !== 'deleted' && [student.studentCode, student.displayName, ...student.aliases]
      .some(value => value.toLocaleLowerCase().includes(needle)));
  }, [search, students]);
  const currentStudent = snapshot ? {
    ...snapshot.account.student, status: snapshot.account.studentStatus,
  } : null;
  const rangeDayByDate = useMemo(() => new Map(snapshot?.account.days.map(day => [day.businessDate, day]) ?? []), [snapshot]);

  const loadAgain = useCallback(() => {
    if (!range || !selectedId || !leaseToday) {
      setLoading(true);
      setLoadError('');
      setBootstrapAttempt(value => value + 1);
      return;
    }
    setLoading(true);
    setSnapshot(null);
    setLoadError('');
    setRefresh(value => value + 1);
  }, [leaseToday, range, selectedId]);

  const submitRange = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!leaseToday) return;
    try {
      const next = rangeKind === 'custom' ? validateCloudLedgerRange({ kind: 'custom', startDate, endDate })
        : createCloudLedgerDateRange(rangeKind, anchorDate || leaseToday);
      setFormError('');
      // Without a selected account nothing reads this range yet, so there is nothing to wait for (#799).
      setLoading(selectedId !== null);
      setSnapshot(null);
      setLoadError('');
      setRange(next);
    } catch (error) { setFormError(errorText(error)); }
  }, [anchorDate, endDate, leaseToday, rangeKind, selectedId, startDate]);

  const accountDeleted = snapshot?.account.studentStatus === 'deleted';
  /** A past, never-closed row can still be corrected, but only from the day-close backfill view. */
  const correctableByBackfill = (transaction: CloudReportTransaction) => {
    const day = rangeDayByDate.get(transaction.businessDate);
    return !accountDeleted && transaction.businessDate < (snapshot?.account.leaseToday ?? '')
      && transaction.status === 'active' && day?.status === 'open'
      && day.lastSettlementRevision === 0 && day.revision !== null;
  };

  return (
    <section className="cloud-account-history" aria-label="雲端查帳">
      <header className="cloud-account-history__header"><div className="cloud-account-history__title">
        <h2>查帳</h2>
        <HelpTip label="資料來源與餘額說明">使用目前學生名單映射帳戶 ID；餘額依目前更正後資料重算，不代表當時現金快照。</HelpTip></div>
      </header>
      <DataUpdatedNotice pageSeq={snapshot?.account.sourceSeq ?? null} hidden={loading} onReload={loadAgain} />

      <div className="cloud-account-history__controls">
        <label>搜尋目前帳戶<input aria-label="搜尋目前學生帳戶" value={search} disabled={loading}
          onChange={event => setSearch(event.target.value)} placeholder="目前編號、姓名或別名" /></label>
        {search.trim() && candidateStudents.length === 0 && (
          <div className="cloud-account-history__empty-state" role="status">
            <EmptyState className="cloud-account-history__empty" title={`沒有符合「${search.trim()}」的目前帳戶。`} />
          </div>
        )}
        {search.trim() && candidateStudents.length > 0 && <div aria-label="目前帳戶候選">{candidateStudents.map(student => <button type="button" key={student.studentId}
          disabled={loading} onClick={() => {
            setSelectedId(student.studentId); setSnapshot(null); setLoading(true); setLoadError('');
            // Reselecting the current account changes no other input of the read effect (#799).
            setRefresh(value => value + 1);
          }}>
          {student.displayName}（{student.studentCode}）
        </button>)}</div>}
        <form className="cloud-account-history__date-form" onSubmit={submitRange}>
          <label>日期範圍<select aria-label="查帳日期範圍" value={rangeKind} disabled={loading}
            onChange={event => setRangeKind(event.target.value as CloudLedgerDateRange['kind'])}>
            <option value="today">今天</option><option value="week">本週</option><option value="month">本月</option><option value="custom">自訂</option>
          </select></label>
          {rangeKind === 'custom' ? <><label>開始日期<input aria-label="查帳開始日期" type="date" value={startDate} disabled={loading} onChange={event => setStartDate(event.target.value)} /></label>
            <label>結束日期<input aria-label="查帳結束日期" type="date" value={endDate} disabled={loading} onChange={event => setEndDate(event.target.value)} /></label></>
            : <label>範圍日期<input aria-label="查帳範圍日期" type="date" value={anchorDate} disabled={loading} onChange={event => setAnchorDate(event.target.value)} /></label>}
          <button type="submit" disabled={loading}>查詢完整歷史</button>
        </form>
      </div>
      {formError && <p role="alert">{formError}</p>}
      {loadError && <div role="alert"><p>{loadError}</p><button type="button" disabled={loading} onClick={loadAgain}>重新讀取</button></div>}
      {loading && <p role="status">正在由伺服器讀取帳戶完整歷史、日結與稽核資料；讀取完成前不顯示逐筆餘額。</p>}
      {!loading && !selectedId && !loadError && (
        <div className="cloud-account-history__empty-state" role="status">
          <EmptyState className="cloud-account-history__empty" title="請搜尋並選取目前學生名單中的帳戶。" />
        </div>
      )}
      {!loading && snapshot && currentStudent && range && <>
        <p className="cloud-account-history__snapshot" data-testid="account-history-ready" data-source-seq={snapshot.account.sourceSeq} data-dataset-id={snapshot.account.datasetId}>{range.startDate}–{range.endDate} · {currentStudent.displayName}（目前編號 {currentStudent.studentCode}）</p>
        <dl className="cloud-account-history__balance">
          <div><dt>期初餘額</dt><dd><CloudAccountBalance amount={snapshot.account.openingBalance} /></dd></div>
          <div><dt>目前帳戶餘額</dt><dd><CloudAccountBalance amount={snapshot.account.currentBalance} /></dd></div>
          <div><dt>帳戶狀態</dt><dd><StatusBadge variant={currentStudent.status === 'active' ? 'ok' : 'neutral'} className="cloud-account-history__status">{currentStudent.status === 'active' ? '使用中' : currentStudent.status === 'deleted' ? '已刪除' : '已停用'}</StatusBadge></dd></div>
        </dl>
        <Callout variant="info" className="cloud-account-history__callout"><span><strong>依目前更正後資料重算</strong>，不是交易當時餘額。</span>
          <HelpTip label="餘額驗證說明">各筆餘額已由完整歷史驗證；日結版本另列，不視為交易當時餘額。</HelpTip></Callout>

        <section aria-labelledby="account-transactions-heading"><h3 id="account-transactions-heading">區間交易</h3>
          <div className="cloud-account-history__table-wrap"><table className="dt"><thead><tr><th>營業日／時間</th><th>交易</th><th>當時姓名</th><th className="dt-num">金額</th><th className="dt-num">重算後餘額</th><th>狀態／補登</th><th>日狀態</th><th>操作</th></tr></thead><tbody>
            {snapshot.account.transactions.map(transaction => {
              const day = rangeDayByDate.get(transaction.businessDate);
              return <tr key={transaction.transactionId}>
                <td>{formatBusinessDate(transaction.businessDate)}<small>{formatTaipeiTime(transaction.createdAt)}</small></td>
                <td>{transaction.type} · {transaction.transactionId}<details><summary>交易與稽核詳情</summary>
                  <dl><dt>最後修改命令</dt><dd>{transaction.lastCommandId}</dd><dt>建立者</dt><dd>{transaction.operatorUid} · {transaction.operatorEmail}</dd>
                    <dt>當時菜單</dt><dd>{transaction.menuNameSnapshot} · {transaction.vendorNameSnapshot}</dd><dt>補登</dt><dd>{transaction.backfilled ? '是' : '否'}</dd>
                    <dt>交易備註</dt><dd>{transaction.note || '—'}</dd></dl>
                  {snapshot.audit.rows.filter(row => row.studentId === selectedId && (row.commandId === transaction.lastCommandId
                    || JSON.stringify(row.before).includes(transaction.transactionId) || JSON.stringify(row.after).includes(transaction.transactionId)))
                    .map(row => <article key={row.commandId}><strong data-seq={row.seq}>{row.kind} · {row.commandId} · {row.dateBasis === 'committed-at' ? '按記錄日期歸屬' : '按營業日歸屬'}</strong>
                      <p>{row.reason || '無理由'} · {row.actorUid} · {row.actorEmail} · {formatTaipeiTime(row.committedAt)}</p>
                      <pre>before: {JSON.stringify(row.before, null, 2)}{'\n'}after: {JSON.stringify(row.after, null, 2)}</pre></article>)}
                </details></td>
                <td>{transaction.studentNameSnapshot}</td><td className="dt-num">{formatMoney(transaction.amount)} · 餐費 {formatMoney(transaction.mealPrice)} · 收款 {formatMoney(transaction.paidAmount)}</td>
                <td className="dt-num">{transaction.afterBalance === undefined || transaction.balanceApplicability !== 'verified' ? '未驗證' : <CloudAccountBalance amount={transaction.afterBalance} />}</td>
                <td><StatusBadge variant={transaction.status === 'active' ? 'ok' : 'neutral'} className="cloud-account-history__status">{transaction.status === 'voided' ? '已作廢（保留原列）' : '有效'}</StatusBadge>{transaction.backfilled && <> · <StatusBadge variant="warn" className="cloud-account-history__status">補登</StatusBadge></>}</td>
                <td><StatusBadge variant={dayStatusVariant(day?.status)} className="cloud-account-history__status">{dayStatusLabel(day?.status)}</StatusBadge>{day?.lastSettlementRevision ? ` · 曾關帳第 ${day.lastSettlementRevision} 版` : ''}</td>
                <td><span>{accountDeleted ? DELETED_ACCOUNT_FROZEN : day?.status === 'closed' || day?.lastSettlementRevision ? '唯讀；現金差額請到日結補記'
                  : correctableByBackfill(transaction) ? '要更正請到日結頁補登這一天' : '唯讀'}</span></td>
              </tr>;
            })}
          </tbody></table></div>
          {snapshot.account.transactions.length === 0 && (
            <div className="cloud-account-history__empty-state" role="status">
              <EmptyState className="cloud-account-history__empty" title="此範圍沒有帳戶交易；歷史餘額已驗證。" />
            </div>
          )}
        </section>

        <section aria-labelledby="account-settlements-heading"><h3 id="account-settlements-heading">日結版本（全日現金，不代表此帳戶餘額）</h3>
          {snapshot.account.settlements.map(settlement => <article key={`${settlement.businessDate}:${settlement.revision}`}>
            <strong>{formatBusinessDate(settlement.businessDate)} · 第 {settlement.revision} 版 · <StatusBadge variant={settlement.status === 'closed' ? 'ok' : 'warn'} className="cloud-account-history__status">{settlement.status === 'closed' ? '已關帳' : '已重開'}</StatusBadge></strong>
            <p>應有現金 {formatMoney(settlement.expectedCash)} · 實點 {settlement.countedCash === null ? '—' : formatMoney(settlement.countedCash)} · {settlement.actorEmail} · {formatTaipeiTime(settlement.committedAt)}</p>
            <p>{settlement.note || '無備註'}</p>
          </article>)}
          {snapshot.account.settlements.length === 0 && (
            <div className="cloud-account-history__empty-state" role="status">
              <EmptyState className="cloud-account-history__empty" title="此範圍沒有日結版本。" />
            </div>
          )}
          {snapshot.account.postCloseEntries.map(entry => <article key={entry.entryId}>
            <strong>{formatBusinessDate(entry.businessDate)} · 日結第 {entry.settlementRevision} 版後補記 · {entry.direction === 'income' ? '收入' : '支出'} {formatMoney(entry.amount)}</strong>
            <p>{entry.reason} · {operatorDisplayLabel(entry.createdBy, operatorSelf)} · {formatTaipeiTime(entry.createdAt)} · {entry.countedInEffectiveCash ? '計入有效現金' : '未計入有效現金'}</p>
          </article>)}
        </section>

        <section aria-labelledby="account-audit-heading"><h3 id="account-audit-heading">帳戶範圍稽核</h3>
          <Callout variant="info" className="cloud-account-history__callout">本次稽核只涵蓋此帳戶與選定區間。
            <HelpTip label="稽核日期歸屬說明">沒有營業日的操作依台北記錄日期列入。</HelpTip></Callout>
          <div className="cloud-account-history__table-wrap"><table className="dt"><thead><tr><th>命令</th><th>有效日期與依據</th><th>操作人／時間</th><th>理由</th><th>更正前後</th></tr></thead><tbody>
            {snapshot.audit.rows.map(row => <tr key={row.commandId} data-seq={row.seq}><td>{row.kind}<small>{row.commandId}</small></td>
              <td>{formatBusinessDate(row.attributedDate)} · {row.dateBasis === 'business-date' ? '營業日' : '記錄日（台北）'}<small>原營業日：{row.businessDate ? formatBusinessDate(row.businessDate) : '無'}</small></td>
              <td>{row.actorEmail}<small>{formatTaipeiTime(row.committedAt)}</small></td><td>{row.reason ?? '—'}</td>
              <td><details><summary>查看</summary><pre>before: {JSON.stringify(row.before, null, 2)}{'\n'}after: {JSON.stringify(row.after, null, 2)}</pre></details></td></tr>)}
          </tbody></table></div>
          {snapshot.audit.rows.length === 0 && (
            <div className="cloud-account-history__empty-state" role="status">
              <EmptyState className="cloud-account-history__empty" title="此範圍沒有帳戶稽核紀錄。" />
            </div>
          )}
        </section>
      </>}
    </section>
  );
}
