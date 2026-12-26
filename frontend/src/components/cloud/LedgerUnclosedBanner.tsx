import { unclosedPastDayIds, type CloudLedgerView } from '../../hooks/useCloudLedger';
import { Button } from '../ui/Button';
import { Callout } from '../ui/Callout';
import './LedgerUnclosedBanner.css';

/** 開帳區與日結頁共用：過去有未關帳的日子時，每次開帳、關帳都看得到的警示（契約 §11）。 */
export function LedgerUnclosedBanner({ ledger, onOpenAnomalies }: {
  ledger: CloudLedgerView | undefined;
  onOpenAnomalies?: (() => void) | undefined;
}) {
  const days = unclosedPastDayIds(ledger);
  if (days.length === 0) return null;
  return (
    <Callout variant="warn" role="alert" className="cloud-ledger-banner">
      <div role="group" aria-label="過去未關帳警示" className="cloud-ledger-banner__body">
        <span>
          過去有 {days.length} 天尚未關帳（{days.join('、')}），請儘速處理，避免帳務核對越來越困難。
        </span>
        {onOpenAnomalies && (
          <Button type="button" variant="secondary" size="sm" onClick={onOpenAnomalies}>查看帳務異常</Button>
        )}
      </div>
    </Callout>
  );
}
