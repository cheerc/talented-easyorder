import type { ReactNode } from 'react';
import type { CloudStudentRecord } from '../../firebase/cloudStudentRepository';
import { Callout } from '../ui/Callout';
import { Modal } from '../ui/Modal';
import { CloudAccountBalance } from './CloudAccountBalance';
import { formatAccountBalanceText } from './accountBalance';
import { DELETE_REASON_MAX_LENGTH, isValidDeleteReason } from './studentDeleteReason';

/** What the last server read of the account's face bindings found; `null` while it is being read. */
export interface StudentDeleteBindings {
  count: number;
  overflow: boolean;
}

export interface StudentDeleteDialogProps {
  student: CloudStudentRecord;
  /** False until the server read made when the dialog opened is in: the balance is not shown and nothing can be confirmed. */
  accountReady: boolean;
  /** The refund already confirmed in this dialog (cash handed over), or null. */
  refunded: number | null;
  bindings: StudentDeleteBindings | null;
  bindingsError: string;
  reason: string;
  running: boolean;
  step: string;
  error: string;
  /** Another command, its recovery or a read is in progress on the page: nothing can be sent or closed. */
  locked: boolean;
  /** The page's own error lines and its command recovery panel, shown inside the dialog while it is open. */
  pageAlerts?: ReactNode;
  onReasonChange: (value: string) => void;
  /** Called with the balance the dialog showed when confirm was pressed; the page stops if the server now has another one. */
  onConfirm: (shownBalance: number) => void;
  onClose: () => void;
}

/**
 * P2 刪除帳號：shows what the delete will do (balance, full refund, face bindings) and the final warning (R4). The page runs
 * the steps (refund → remove bindings → re-read bindings → DeleteStudent, R5); this dialog only shows them.
 */
export function StudentDeleteDialog({
  student, accountReady, refunded, bindings, bindingsError, reason, running, step, error, locked, pageAlerts,
  onReasonChange, onConfirm, onClose,
}: StudentDeleteDialogProps) {
  const balance = student.currentBalance;
  const inDebt = accountReady && balance < 0;
  const overflow = bindings?.overflow === true;
  const confirmDisabled = running || locked || !accountReady || inDebt || overflow
    || (bindings === null && !bindingsError) || !isValidDeleteReason(reason);
  const title = `刪除帳號 ${student.studentCode}`;

  return (
    <Modal open title={title} className="cloud-students__delete-modal" onClose={() => { if (!running && !locked) onClose(); }}>
      {pageAlerts}
      <form
        className="cloud-students__form cloud-students__form--dialog cloud-students__delete-form"
        aria-label={title}
        onSubmit={event => { event.preventDefault(); if (!confirmDisabled) onConfirm(balance); }}
      >
        <p><strong>{student.displayName}</strong>（{student.studentCode}）</p>
        <ul className="cloud-students__delete-summary" aria-label="刪除前的處理">
          {refunded !== null && <li>{`已退款 ${formatAccountBalanceText(refunded)}`}（已記入今天的帳戶退款，請交付現金）</li>}
          <li>目前結餘 {accountReady ? <CloudAccountBalance amount={balance} /> : '讀取中…'}</li>
          {accountReady && balance > 0 && <li>{`將退款 ${formatAccountBalanceText(balance)}`}（記入今天的帳戶退款，應有現金同步減少）</li>}
          <li>
            {bindings === null
              ? (bindingsError ? '刷臉綁定：讀取未完成' : '刷臉綁定：讀取中…')
              : overflow ? '刷臉綁定數超過上限' : `將移除刷臉綁定 ${bindings.count} 個`}
          </li>
        </ul>
        <Callout variant="warn" className="cloud-students__callout">
          <p>刪除後此帳戶的交易不能再更正，要更正請先處理</p>
        </Callout>
        {inDebt && (
          <Callout variant="warn" role="alert" className="cloud-students__callout">
            <p>{`尚有欠款 ${Math.abs(balance)} 元，請先收款再刪除`}</p>
          </Callout>
        )}
        {overflow && (
          <Callout variant="warn" role="alert" className="cloud-students__callout">
            <p>此帳戶的刷臉綁定超過 100 個，請先到刷臉頁處理後再刪除。</p>
          </Callout>
        )}
        {bindingsError && <div className="cloud-students__alert" role="alert">{bindingsError}</div>}
        <label>
          刪除理由（必填）
          <textarea
            className="cloud-students__input"
            rows={2}
            maxLength={DELETE_REASON_MAX_LENGTH}
            value={reason}
            autoFocus
            onChange={event => onReasonChange(event.target.value)}
            disabled={running}
          />
        </label>
        {step && <p className="cloud-students__delete-step" role="status">{step}</p>}
        {error && <div className="cloud-students__alert" role="alert">{error}</div>}
        <div className="cloud-students__actions">
          <button type="submit" className="cloud-students__primary" disabled={confirmDisabled}>確認刪除</button>
          <button type="button" className="cloud-students__secondary" onClick={onClose} disabled={running || locked}>取消</button>
        </div>
      </form>
    </Modal>
  );
}
