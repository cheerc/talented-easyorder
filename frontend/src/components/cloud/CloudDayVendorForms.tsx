import { useEffect, useRef, useState, type FormEvent } from 'react';
import { effectiveCashOf, openingDifference, type PreviousClosedDay } from '../../domain/ledgerAnomalies';
import type { OpeningPostCloseOffer } from '../../domain/openingPostClose';
import type { CloudLastWeekMenuItem } from '../../firebase/cloudDayVendorRepository';
import { businessWeekday, formatBusinessDate } from '../../utils/businessDate';
import { Callout } from '../ui/Callout';
import { HelpTip } from '../ui/HelpTip';
import { Modal } from '../ui/Modal';
import './CloudDayVendorForms.css';

/** P2：便當清單的一列草稿；價格保留原始文字，由頁面送出前驗證並轉成整數。 */
export interface CloudDayVendorMenuItemDraft {
  name: string;
  priceText: string;
}

/** 一家供應商最多 10 道便當（與 Rules、命令 schema 相同）。 */
export const VENDOR_MENU_ITEM_DRAFT_LIMIT = 10;

/** P1：停用已拿掉，草稿不帶狀態；新增一律使用中，編輯保留原狀態（由頁面帶入）。 */
export interface CloudDayVendorDraft {
  vendorId: string;
  name: string;
  phone: string;
  note: string;
  menuItems: CloudDayVendorMenuItemDraft[];
}

export interface CloudDayMenuDraft {
  itemName: string;
  priceText: string;
  vendorId: string;
}

export interface CloudDayVendorChoice {
  vendorId: string;
  name: string;
}

interface CloudDayVendorFormProps {
  mode: 'create' | 'edit';
  value: CloudDayVendorDraft;
  onChange: (value: CloudDayVendorDraft) => void;
  onSubmit: (value: CloudDayVendorDraft) => void;
  disabled?: boolean;
}

export function CloudDayVendorForm({ mode, value, onChange, onSubmit, disabled = false }: CloudDayVendorFormProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(value);
  };

  const update = <K extends keyof CloudDayVendorDraft>(field: K, nextValue: CloudDayVendorDraft[K]) => {
    onChange({ ...value, [field]: nextValue });
  };

  const atLimit = value.menuItems.length >= VENDOR_MENU_ITEM_DRAFT_LIMIT;
  const updateItem = (index: number, patch: Partial<CloudDayVendorMenuItemDraft>) => {
    update('menuItems', value.menuItems.map((item, at) => (at === index ? { ...item, ...patch } : item)));
  };
  const addItem = () => {
    if (atLimit) return;
    update('menuItems', [...value.menuItems, { name: '', priceText: '' }]);
  };
  const removeItem = (index: number) => {
    update('menuItems', value.menuItems.filter((_item, at) => at !== index));
  };

  return (
    <form className="cloud-day-form" aria-label={mode === 'create' ? '新增供應商' : `編輯供應商 ${value.vendorId}`} onSubmit={handleSubmit}>
      <div className="cloud-day-form__title-row">
        <h3>{mode === 'create' ? '新增供應商' : '編輯供應商'}</h3>
        {mode === 'create' && <HelpTip label="新增供應商說明">新供應商會以「使用中」狀態建立。</HelpTip>}
      </div>
      <div className="cloud-day-form__grid">
        <label>
          供應商編號
          <input
            className="cloud-day-form__input cloud-day-form__mono"
            value={value.vendorId}
            onChange={event => update('vendorId', event.target.value)}
            readOnly={mode === 'edit'}
            disabled={disabled}
            required
            autoComplete="off"
          />
        </label>
        <label>
          供應商名稱
          <input
            className="cloud-day-form__input"
            value={value.name}
            onChange={event => update('name', event.target.value)}
            disabled={disabled}
            required
            autoComplete="organization"
          />
        </label>
        <label>
          聯絡電話
          <input
            className="cloud-day-form__input"
            type="text"
            inputMode="tel"
            value={value.phone}
            onChange={event => update('phone', event.target.value)}
            disabled={disabled}
            autoComplete="tel"
          />
        </label>
        <label>
          備註
          <textarea
            className="cloud-day-form__input"
            rows={3}
            value={value.note}
            onChange={event => update('note', event.target.value)}
            disabled={disabled}
          />
        </label>
      </div>
      <fieldset className="cloud-day-form__bentos">
        <legend>便當</legend>
        {value.menuItems.length === 0 ? (
          <p className="cloud-day-form__hint">還沒有便當，可以不填；開帳時仍可自己輸入菜單。</p>
        ) : (
          <ol className="cloud-day-form__bento-list">
            {value.menuItems.map((item, index) => (
              // 列沒有穩定編號；受控欄位以位置對應，刪除後後面的列往前遞補。
              <li key={index} className="cloud-day-form__bento-row">
                <label>
                  第 {index + 1} 道便當名稱
                  <input
                    className="cloud-day-form__input"
                    value={item.name}
                    onChange={event => updateItem(index, { name: event.target.value })}
                    disabled={disabled}
                    autoComplete="off"
                  />
                </label>
                <label>
                  第 {index + 1} 道便當價格
                  <input
                    className="cloud-day-form__input cloud-day-form__mono"
                    type="text"
                    inputMode="numeric"
                    value={item.priceText}
                    onChange={event => updateItem(index, { priceText: event.target.value })}
                    disabled={disabled}
                    autoComplete="off"
                  />
                </label>
                <button
                  type="button"
                  className="cloud-day-form__secondary cloud-day-form__bento-remove"
                  onClick={() => removeItem(index)}
                  disabled={disabled}
                  aria-label={`刪除第 ${index + 1} 道便當`}
                >
                  刪除
                </button>
              </li>
            ))}
          </ol>
        )}
        <div className="cloud-day-form__bento-add">
          <button type="button" className="cloud-day-form__secondary" onClick={addItem} disabled={disabled || atLimit}>
            新增便當
          </button>
          {atLimit && <p className="cloud-day-form__hint">最多 10 道便當，已達上限。</p>}
        </div>
      </fieldset>
      <div className="cloud-day-form__actions">
        <button type="submit" className="cloud-day-form__primary" disabled={disabled}>
          {mode === 'create' ? '建立供應商' : '儲存供應商'}
        </button>
      </div>
    </form>
  );
}

interface CloudDayMenuFormProps {
  businessDate: string;
  value: CloudDayMenuDraft;
  vendors: CloudDayVendorChoice[];
  onChange: (value: CloudDayMenuDraft) => void;
  onSubmit: (value: CloudDayMenuDraft) => void;
  disabled?: boolean;
  /** #686: reads last week's menus on demand. Without it the 「複製上週菜單」 button is not offered. */
  loadLastWeekMenus?: () => Promise<CloudLastWeekMenuItem[]>;
}

type LastWeekState =
  | { status: 'loading' }
  | { status: 'ready'; items: CloudLastWeekMenuItem[] }
  | { status: 'error'; message: string };

/** "11/03（二）" from a YYYY-MM-DD id; the weekday comes from the date string, not from the browser clock. */
function lastWeekDayLabel(dayId: string): string {
  return `${dayId.slice(5, 7)}/${dayId.slice(8, 10)}（${businessWeekday(dayId)}）`;
}

export function CloudDayMenuForm({
  businessDate,
  value,
  vendors,
  onChange,
  onSubmit,
  disabled = false,
  loadLastWeekMenus,
}: CloudDayMenuFormProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [lastWeek, setLastWeek] = useState<LastWeekState>({ status: 'loading' });
  const focusNameAfterCloseRef = useRef(false);
  // Only the newest read may answer; closing or retrying makes an older answer stale.
  const readRequestRef = useRef(0);

  // The dialog gives focus back to the copy button when it closes; after a pick the name field takes it instead.
  // This effect runs after the dialog's own cleanup in the same commit.
  useEffect(() => {
    if (copyOpen || !focusNameAfterCloseRef.current) return;
    focusNameAfterCloseRef.current = false;
    nameRef.current?.focus();
  }, [copyOpen]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(value);
  };

  const update = <K extends keyof CloudDayMenuDraft>(field: K, nextValue: CloudDayMenuDraft[K]) => {
    onChange({ ...value, [field]: nextValue });
  };

  const readLastWeek = () => {
    if (!loadLastWeekMenus) return;
    const request = ++readRequestRef.current;
    setLastWeek({ status: 'loading' });
    loadLastWeekMenus().then(
      items => { if (readRequestRef.current === request) setLastWeek({ status: 'ready', items }); },
      error => {
        if (readRequestRef.current !== request) return;
        setLastWeek({ status: 'error', message: error instanceof Error && error.message ? error.message : '讀取失敗，請稍後再試。' });
      },
    );
  };

  const openCopy = () => {
    setCopyOpen(true);
    readLastWeek();
  };

  const closeCopy = () => {
    readRequestRef.current += 1;
    setCopyOpen(false);
  };

  const pick = (item: CloudLastWeekMenuItem) => {
    onChange({ itemName: item.itemName, priceText: String(item.price), vendorId: item.vendorId });
    focusNameAfterCloseRef.current = true;
    closeCopy();
  };

  return (
    <>
      <form className="cloud-day-form" aria-label={`${businessDate} 菜單`} onSubmit={handleSubmit}>
        <div className="cloud-day-form__title-row">
          <h3>{formatBusinessDate(businessDate)} 菜單</h3>
          <HelpTip label="菜單說明">僅可選擇使用中的供應商。{'\n'}可用「複製上週菜單」帶入上週一～五的菜單，帶入後仍可修改。</HelpTip>
          {loadLastWeekMenus && (
            <button type="button" className="cloud-day-form__secondary" onClick={openCopy} disabled={disabled}>
              複製上週菜單
            </button>
          )}
        </div>
        <div className="cloud-day-form__grid">
          <label>
            菜單名稱
            <input
              ref={nameRef}
              className="cloud-day-form__input"
              value={value.itemName}
              onChange={event => update('itemName', event.target.value)}
              disabled={disabled}
              required
              autoComplete="off"
            />
          </label>
          <label>
            價格（新臺幣整數）
            <input
              className="cloud-day-form__input cloud-day-form__mono"
              type="text"
              inputMode="numeric"
              value={value.priceText}
              onChange={event => update('priceText', event.target.value)}
              disabled={disabled}
              required
            />
          </label>
          <label>
            供應商
            <select
              className="cloud-day-form__input"
              value={value.vendorId}
              onChange={event => update('vendorId', event.target.value)}
              disabled={disabled || vendors.length === 0}
              required
            >
              <option value="">請選擇供應商</option>
              {vendors.map(vendor => (
                <option key={vendor.vendorId} value={vendor.vendorId}>{vendor.name}</option>
              ))}
            </select>
          </label>
        </div>
        {vendors.length === 0 && <p className="cloud-day-form__empty">目前沒有可選供應商，請先新增或恢復供應商。</p>}
        <div className="cloud-day-form__actions">
          <button type="submit" className="cloud-day-form__primary" disabled={disabled || vendors.length === 0}>
            儲存菜單
          </button>
        </div>
      </form>
      <Modal open={copyOpen} title="複製上週菜單" onClose={closeCopy}>
        <div className="cloud-day-form__copy">
          {lastWeek.status === 'loading' && <p role="status">讀取中…</p>}
          {lastWeek.status === 'error' && (
            <>
              <p role="alert">{lastWeek.message}</p>
              <button type="button" className="cloud-day-form__secondary" onClick={readLastWeek}>重試</button>
            </>
          )}
          {lastWeek.status === 'ready' && lastWeek.items.length === 0 && <p>上週沒有菜單</p>}
          {lastWeek.status === 'ready' && lastWeek.items.length > 0 && (
            <ul className="cloud-day-form__copy-list">
              {lastWeek.items.map(item => (
                <li key={item.dayId}>
                  <button type="button" className="cloud-day-form__copy-item" onClick={() => pick(item)}>
                    {`${lastWeekDayLabel(item.dayId)}· ${item.itemName} · $${item.price} · ${item.vendorName}`}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>
    </>
  );
}

interface CloudDayOpeningCashFormProps {
  businessDate: string;
  currentOpeningCash: number | null;
  amountText: string;
  onAmountTextChange: (value: string) => void;
  onSubmit: (amountText: string) => void;
  disabled?: boolean;
  /**
   * 上一個已關帳日（日期早於 businessDate）與它的實點現金；null 表示沒有，undefined 表示呼叫端沒提供
   * 帳務異常資訊（不顯示差額與原因欄）。
   */
  previousClosed?: PreviousClosedDay | null;
  /** 帳務資料尚未讀到（載入中或失敗）時的說明；有值時不能送出，因為無法判斷是否需要差額原因。 */
  ledgerNotice?: string;
  reasonText?: string;
  onReasonTextChange?: (value: string) => void;
  /** 可把差額補記到上一個已關帳日時才有值（#734）；null 或省略就不顯示選項。 */
  postCloseOffer?: OpeningPostCloseOffer | null;
  postCloseChecked?: boolean;
  onPostCloseCheckedChange?: (checked: boolean) => void;
}

function formatMoney(value: number): string {
  return `NT$ ${new Intl.NumberFormat('zh-TW').format(value)}`;
}

export function CloudDayOpeningCashForm({
  businessDate,
  currentOpeningCash,
  amountText,
  onAmountTextChange,
  onSubmit,
  disabled = false,
  previousClosed,
  ledgerNotice = '',
  reasonText = '',
  onReasonTextChange,
  postCloseOffer = null,
  postCloseChecked = false,
  onPostCloseCheckedChange,
}: CloudDayOpeningCashFormProps) {
  const recordsPostClose = postCloseOffer !== null && postCloseChecked;
  const typedAmount = /^\d+$/.test(amountText) ? Number(amountText) : null;
  const difference = previousClosed && typedAmount !== null ? openingDifference(previousClosed, typedAmount) : null;
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(amountText);
  };

  return (
    <form className="cloud-day-form" aria-label={`${businessDate} 開帳現金`} onSubmit={handleSubmit}>
      <h3>{formatBusinessDate(businessDate)} 開帳現金</h3>
      {currentOpeningCash === null ? (
        <Callout variant="warn">尚未確認開帳。請輸入實際金額；輸入 0 才代表已確認為零元。</Callout>
      ) : (
        <Callout variant="info" role="status">
          伺服器已確認開帳現金 NT$ {new Intl.NumberFormat('zh-TW').format(currentOpeningCash)}。再次儲存只修改金額，首次開帳記錄由伺服器保留。
        </Callout>
      )}
      {previousClosed && (
        <Callout variant="info" role="status">
          上一個已關帳日 {previousClosed.dayId} 的實點現金為 {formatMoney(previousClosed.countedCash)}
          {(previousClosed.postCloseNet ?? 0) !== 0 && `，關帳後補記淨${(previousClosed.postCloseNet ?? 0) > 0 ? '收入' : '支出'} ${formatMoney(Math.abs(previousClosed.postCloseNet ?? 0))}，有效關帳現金 ${formatMoney(effectiveCashOf(previousClosed))}`}
          ，開帳現金通常應與有效關帳現金相同。
        </Callout>
      )}
      {ledgerNotice && <Callout variant="warn" role="status">{ledgerNotice}</Callout>}
      <label>
        開帳現金（新臺幣整數，0 至 20,000）
        <input
          className="cloud-day-form__input cloud-day-form__mono"
          type="text"
          inputMode="numeric"
          value={amountText}
          onChange={event => onAmountTextChange(event.target.value)}
          disabled={disabled}
          required
          autoComplete="off"
        />
      </label>
      {previousClosed && difference !== null && (
        <>
          <Callout variant="warn" role="alert">
            開帳現金比上次關帳實點{difference > 0 ? '多' : '少'}了 {formatMoney(Math.abs(difference))}。仍可照輸入的金額開帳，
            但會記成帳務異常，請填寫原因。
          </Callout>
          <label>
            差額原因（必填，1–500 字）
            <textarea
              className="cloud-day-form__input"
              value={reasonText}
              onChange={event => onReasonTextChange?.(event.target.value)}
              maxLength={500}
              disabled={disabled}
              rows={2}
            />
          </label>
        </>
      )}
      {postCloseOffer && (
        <>
          <div className="cloud-day-form__check-row">
            <label className="cloud-day-form__check">
              <input
                type="checkbox"
                checked={postCloseChecked}
                onChange={event => onPostCloseCheckedChange?.(event.target.checked)}
                disabled={disabled}
              />
              同時把差額補記到 {formatBusinessDate(postCloseOffer.targetDayId)}
            </label>
            <HelpTip label="補記差額說明">
              勾選後按一次按鈕，會依序送出兩個操作：先在上一個已關帳日補記這筆差額，再確認今天的開帳現金。{'\n'}差額原因只需要填一次，兩邊使用同一個原因。
            </HelpTip>
          </div>
          {recordsPostClose && (
            <Callout variant="warn">
              <span data-testid="post-close-preview">
                將在 {formatBusinessDate(postCloseOffer.targetDayId)} 補記一筆{postCloseOffer.direction === 'income' ? '收入' : '支出'} {formatMoney(postCloseOffer.amount)}。
                補記送出後不能修改或刪除。先補記，再開帳；兩筆使用上方同一個差額原因。
              </span>
            </Callout>
          )}
        </>
      )}
      <div className="cloud-day-form__actions">
        <button type="submit" className="cloud-day-form__primary" disabled={disabled || ledgerNotice !== ''}>
          {recordsPostClose ? '補記差額並開帳' : currentOpeningCash === null ? '確認開帳金額' : '更新開帳金額'}
        </button>
      </div>
    </form>
  );
}
