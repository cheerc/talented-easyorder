import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  CloudDayMenuForm,
  CloudDayOpeningCashForm,
  CloudDayVendorForm,
  type CloudDayMenuDraft,
  type CloudDayVendorChoice,
  type CloudDayVendorDraft,
} from './CloudDayVendorForms';
import type { PreviousClosedDay } from '../../domain/ledgerAnomalies';
import type { CloudLastWeekMenuItem } from '../../firebase/cloudDayVendorRepository';

function VendorFormHarness({
  mode,
  initial,
  onSubmit,
}: {
  mode: 'create' | 'edit';
  initial: CloudDayVendorDraft;
  onSubmit: (value: CloudDayVendorDraft) => void;
}) {
  const [value, setValue] = useState(initial);
  return <CloudDayVendorForm mode={mode} value={value} onChange={setValue} onSubmit={onSubmit} />;
}

const emptyMenuDraft: CloudDayMenuDraft = { vendorId: '', choice: null, itemName: '', priceText: '' };

function MenuFormHarness({ onSubmit }: { onSubmit: (value: CloudDayMenuDraft) => void }) {
  const [value, setValue] = useState<CloudDayMenuDraft>(emptyMenuDraft);
  return (
    <CloudDayMenuForm
      businessDate="2026-10-15"
      value={value}
      vendors={[{ vendorId: 'vendor-a', name: '甲供應商', menuItems: [] }]}
      onChange={setValue}
      onSubmit={onSubmit}
    />
  );
}

/** P3：兩家合成供應商，一家有兩道便當、一家沒有便當清單。 */
const bentoVendors: CloudDayVendorChoice[] = [
  { vendorId: 'vendor-a', name: '甲供應商', menuItems: [{ name: '雞腿便當', price: 90 }, { name: '排骨便當', price: 85 }] },
  { vendorId: 'vendor-b', name: '乙供應商', menuItems: [] },
];

function BentoMenuHarness({
  onSubmit = vi.fn(),
  initial = emptyMenuDraft,
  unavailableVendorName,
  load,
  disabled = false,
}: {
  onSubmit?: (value: CloudDayMenuDraft) => void;
  initial?: CloudDayMenuDraft;
  unavailableVendorName?: string | null;
  load?: () => Promise<CloudLastWeekMenuItem[]>;
  disabled?: boolean;
}) {
  const [value, setValue] = useState<CloudDayMenuDraft>(initial);
  return (
    <CloudDayMenuForm
      businessDate="2026-11-12"
      value={value}
      vendors={bentoVendors}
      onChange={setValue}
      onSubmit={onSubmit}
      unavailableVendorName={unavailableVendorName}
      loadLastWeekMenus={load}
      disabled={disabled}
    />
  );
}

describe('CloudDayVendorForms', () => {
  it('emits raw vendor form values and only makes the identifier editable during creation', () => {
    const onSubmit = vi.fn();
    const initial: CloudDayVendorDraft = {
      vendorId: '',
      name: '',
      phone: '',
      note: '',
      menuItems: [],
    };
    const { unmount } = render(<VendorFormHarness mode="create" initial={initial} onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText('供應商編號'), { target: { value: ' vendor-01 ' } });
    fireEvent.change(screen.getByLabelText('供應商名稱'), { target: { value: ' 甲店 ' } });
    fireEvent.change(screen.getByLabelText('聯絡電話'), { target: { value: ' 02-1234 ' } });
    fireEvent.change(screen.getByLabelText('備註'), { target: { value: ' 只傳草稿 ' } });
    fireEvent.click(screen.getByRole('button', { name: '建立供應商' }));

    expect(onSubmit).toHaveBeenCalledWith({
      vendorId: ' vendor-01 ',
      name: ' 甲店 ',
      phone: ' 02-1234 ',
      note: ' 只傳草稿 ',
      menuItems: [],
    });
    expect(screen.queryByLabelText('狀態')).not.toBeInTheDocument();

    unmount();
    const editSubmit = vi.fn();
    render(
      <VendorFormHarness
        mode="edit"
        initial={{ ...initial, vendorId: 'vendor-fixed', name: '原名稱' }}
        onSubmit={editSubmit}
      />,
    );
    expect(screen.getByLabelText('供應商編號')).toHaveAttribute('readonly');
    // P1：停用已拿掉，編輯表單不再有狀態選項，草稿也不帶狀態。
    expect(screen.queryByLabelText('狀態')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '儲存供應商' }));
    expect(editSubmit).toHaveBeenCalledWith({ vendorId: 'vendor-fixed', name: '原名稱', phone: '', note: '', menuItems: [] });
  });

  describe('P2 便當清單', () => {
    const blank: CloudDayVendorDraft = { vendorId: 'vendor-a', name: '甲店', phone: '', note: '', menuItems: [] };

    it('adds, edits and deletes bento rows, and emits the raw row text without converting prices', () => {
      const onSubmit = vi.fn();
      render(<VendorFormHarness mode="create" initial={blank} onSubmit={onSubmit} />);
      const section = screen.getByRole('group', { name: '便當' });
      expect(within(section).getByText('還沒有便當，可以不填；開帳時仍可自己輸入菜單。')).toBeInTheDocument();

      fireEvent.click(within(section).getByRole('button', { name: '新增便當' }));
      fireEvent.click(within(section).getByRole('button', { name: '新增便當' }));
      fireEvent.click(within(section).getByRole('button', { name: '新增便當' }));
      fireEvent.change(within(section).getByLabelText('第 1 道便當名稱'), { target: { value: ' 雞腿便當 ' } });
      fireEvent.change(within(section).getByLabelText('第 1 道便當價格'), { target: { value: '90' } });
      fireEvent.change(within(section).getByLabelText('第 2 道便當名稱'), { target: { value: '要刪掉的' } });
      fireEvent.change(within(section).getByLabelText('第 3 道便當名稱'), { target: { value: '排骨便當' } });
      fireEvent.change(within(section).getByLabelText('第 3 道便當價格'), { target: { value: '8.5' } });
      fireEvent.click(within(section).getByRole('button', { name: '刪除第 2 道便當' }));

      expect(within(section).getByLabelText('第 2 道便當名稱')).toHaveValue('排骨便當');
      expect(within(section).queryByLabelText('第 3 道便當名稱')).not.toBeInTheDocument();
      expect(within(section).getByLabelText('第 1 道便當價格')).toHaveAttribute('inputmode', 'numeric');
      fireEvent.click(screen.getByRole('button', { name: '建立供應商' }));
      expect(onSubmit).toHaveBeenCalledWith({
        ...blank,
        menuItems: [{ name: ' 雞腿便當 ', priceText: '90' }, { name: '排骨便當', priceText: '8.5' }],
      });
    });

    it('shows the current list when editing and disables adding at the limit of 10 with a hint', () => {
      const ten = Array.from({ length: 10 }, (_, index) => ({ name: `便當 ${index + 1}`, priceText: String(80 + index) }));
      render(<VendorFormHarness mode="edit" initial={{ ...blank, menuItems: ten.slice(0, 9) }} onSubmit={vi.fn()} />);
      const section = screen.getByRole('group', { name: '便當' });
      expect(within(section).getByLabelText('第 9 道便當名稱')).toHaveValue('便當 9');
      expect(within(section).getByLabelText('第 9 道便當價格')).toHaveValue('88');
      expect(within(section).queryByText('最多 10 道便當，已達上限。')).not.toBeInTheDocument();

      fireEvent.click(within(section).getByRole('button', { name: '新增便當' }));
      expect(within(section).getByLabelText('第 10 道便當名稱')).toHaveValue('');
      expect(within(section).getByRole('button', { name: '新增便當' })).toBeDisabled();
      expect(within(section).getByText('最多 10 道便當，已達上限。')).toBeInTheDocument();

      fireEvent.click(within(section).getByRole('button', { name: '刪除第 10 道便當' }));
      expect(within(section).getByRole('button', { name: '新增便當' })).toBeEnabled();
    });

    it('follows the form disabled state for every bento control', () => {
      render(
        <CloudDayVendorForm
          mode="edit"
          value={{ ...blank, menuItems: [{ name: '雞腿便當', priceText: '90' }] }}
          onChange={vi.fn()}
          onSubmit={vi.fn()}
          disabled
        />,
      );
      const section = screen.getByRole('group', { name: '便當' });
      expect(within(section).getByLabelText('第 1 道便當名稱')).toBeDisabled();
      expect(within(section).getByLabelText('第 1 道便當價格')).toBeDisabled();
      expect(within(section).getByRole('button', { name: '刪除第 1 道便當' })).toBeDisabled();
      expect(within(section).getByRole('button', { name: '新增便當' })).toBeDisabled();
    });
  });

  it('emits the selected vendor and raw menu price text without converting the draft', () => {
    const onSubmit = vi.fn();
    render(<MenuFormHarness onSubmit={onSubmit} />);

    // P3：先選供應商；這家沒有便當，「其他」已預選，名稱與價格自己輸入。
    fireEvent.change(screen.getByLabelText('供應商'), { target: { value: 'vendor-a' } });
    fireEvent.change(screen.getByLabelText('菜單名稱'), { target: { value: ' 週四餐 ' } });
    fireEvent.change(screen.getByLabelText('價格（新臺幣整數）'), { target: { value: '0088' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存菜單' }));

    expect(onSubmit).toHaveBeenCalledWith({
      vendorId: 'vendor-a',
      choice: 'other',
      itemName: ' 週四餐 ',
      priceText: '0088',
    });
  });

  it('keeps an unconfirmed opening blank and reports an explicit zero as a distinct value', () => {
    const onSubmit = vi.fn();
    const onAmountTextChange = vi.fn();
    const { rerender } = render(
      <CloudDayOpeningCashForm
        businessDate="2026-10-15"
        currentOpeningCash={null}
        amountText=""
        onAmountTextChange={onAmountTextChange}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByRole('textbox', { name: /^開帳現金/ })).toHaveValue('');
    expect(screen.getByText(/尚未確認開帳/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '確認開帳金額' }));
    expect(onSubmit).not.toHaveBeenCalled();

    rerender(
      <CloudDayOpeningCashForm
        businessDate="2026-10-15"
        currentOpeningCash={null}
        amountText="0"
        onAmountTextChange={onAmountTextChange}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '確認開帳金額' }));
    expect(onSubmit).toHaveBeenCalledWith('0');

    rerender(
      <CloudDayOpeningCashForm
        businessDate="2026-10-15"
        currentOpeningCash={0}
        amountText="0"
        onAmountTextChange={onAmountTextChange}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.getByText(/伺服器已確認開帳現金 NT\$ 0/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更新開帳金額' })).toBeInTheDocument();
  });

  it('requires a supplied vendor option before saving a menu', () => {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    render(
      <CloudDayMenuForm
        businessDate="2026-10-15"
        value={{ vendorId: '', choice: null, itemName: '今日餐', priceText: '90' }}
        vendors={[]}
        onChange={onChange}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByRole('button', { name: '儲存菜單' })).toBeDisabled();
    expect(screen.getByText(/目前沒有可選供應商/)).toBeInTheDocument();
  });

  describe('P3 先選供應商，再選便當或「其他」', () => {
    const group = () => screen.getByRole('group', { name: '今日便當' });

    it('puts the vendor first and keeps the name and price locked until a vendor is chosen', () => {
      render(<BentoMenuHarness />);
      // Document (and Tab) order: vendor, then the bento options, then name and price.
      expect(screen.getByRole('combobox', { name: '供應商' }).compareDocumentPosition(screen.getByRole('textbox', { name: '菜單名稱' })))
        .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.queryByRole('group', { name: '今日便當' })).not.toBeInTheDocument();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toBeDisabled();
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toBeDisabled();
      expect(screen.getByText('先選供應商，就會列出這家的便當。')).toBeInTheDocument();
    });

    it('lists only the chosen vendor\'s bentos and then 「其他」, with nothing picked yet', () => {
      render(<BentoMenuHarness />);
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });

      const radios = within(group()).getAllByRole('radio');
      expect(radios.map(radio => radio.closest('label')?.textContent)).toEqual(['雞腿便當 · $90', '排骨便當 · $85', '其他']);
      expect(radios.every(radio => !(radio as HTMLInputElement).checked)).toBe(true);
      // One radio group: every option shares one name so arrow keys move inside the group.
      expect(new Set(radios.map(radio => radio.getAttribute('name'))).size).toBe(1);
      expect(screen.getByRole('combobox', { name: '供應商' }).compareDocumentPosition(radios[0])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(radios[2].compareDocumentPosition(screen.getByRole('textbox', { name: '菜單名稱' }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toBeEnabled();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('');
      expect(screen.queryByText('先選供應商，就會列出這家的便當。')).not.toBeInTheDocument();
    });

    it('fills the name and price from a picked bento, still editable, and submits the picked bento', () => {
      const onSubmit = vi.fn();
      render(<BentoMenuHarness onSubmit={onSubmit} />);
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });
      fireEvent.click(within(group()).getByRole('radio', { name: '排骨便當 · $85' }));

      expect(within(group()).getByRole('radio', { name: '排骨便當 · $85' })).toBeChecked();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('排骨便當');
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toHaveValue('85');
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: '儲存菜單' }));
      expect(onSubmit).toHaveBeenCalledWith({ vendorId: 'vendor-a', choice: 1, itemName: '排骨便當', priceText: '85' });
    });

    it('treats an edited bento as 「其他」 and keeps the edited values', () => {
      const onSubmit = vi.fn();
      render(<BentoMenuHarness onSubmit={onSubmit} />);
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });
      fireEvent.click(within(group()).getByRole('radio', { name: '雞腿便當 · $90' }));
      fireEvent.change(screen.getByRole('textbox', { name: '價格（新臺幣整數）' }), { target: { value: '95' } });

      expect(within(group()).getByRole('radio', { name: '其他' })).toBeChecked();
      expect(within(group()).getByRole('radio', { name: '雞腿便當 · $90' })).not.toBeChecked();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('雞腿便當');
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toHaveValue('95');
      fireEvent.click(screen.getByRole('button', { name: '儲存菜單' }));
      expect(onSubmit).toHaveBeenCalledWith({ vendorId: 'vendor-a', choice: 'other', itemName: '雞腿便當', priceText: '95' });
    });

    it('clears the name and price when 「其他」 is picked so a temporary menu can be typed', () => {
      const onSubmit = vi.fn();
      render(<BentoMenuHarness onSubmit={onSubmit} />);
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });
      fireEvent.click(within(group()).getByRole('radio', { name: '雞腿便當 · $90' }));
      fireEvent.click(within(group()).getByRole('radio', { name: '其他' }));

      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toHaveValue('');
      fireEvent.change(screen.getByRole('textbox', { name: '菜單名稱' }), { target: { value: '臨時咖哩飯' } });
      fireEvent.change(screen.getByRole('textbox', { name: '價格（新臺幣整數）' }), { target: { value: '80' } });
      expect(within(group()).getByRole('radio', { name: '其他' })).toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: '儲存菜單' }));
      expect(onSubmit).toHaveBeenCalledWith({ vendorId: 'vendor-a', choice: 'other', itemName: '臨時咖哩飯', priceText: '80' });
    });

    it('typing straight into the name without a pick counts as 「其他」', () => {
      render(<BentoMenuHarness />);
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });
      fireEvent.change(screen.getByRole('textbox', { name: '菜單名稱' }), { target: { value: '手打菜名' } });
      expect(within(group()).getByRole('radio', { name: '其他' })).toBeChecked();
    });

    it('clears the previous vendor\'s pick, name and price when the vendor changes; a vendor without bentos only has 「其他」, picked', () => {
      render(<BentoMenuHarness />);
      const select = screen.getByRole('combobox', { name: '供應商' });
      fireEvent.change(select, { target: { value: 'vendor-a' } });
      fireEvent.click(within(group()).getByRole('radio', { name: '雞腿便當 · $90' }));

      fireEvent.change(select, { target: { value: 'vendor-b' } });
      const radios = within(group()).getAllByRole('radio');
      expect(radios.map(radio => radio.closest('label')?.textContent)).toEqual(['其他']);
      expect(radios[0]).toBeChecked();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toHaveValue('');

      // Typed values are cleared as well when going back to a vendor with bentos.
      fireEvent.change(screen.getByRole('textbox', { name: '菜單名稱' }), { target: { value: '乙家的菜' } });
      fireEvent.change(select, { target: { value: 'vendor-a' } });
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('');
      expect(within(group()).getAllByRole('radio').every(radio => !(radio as HTMLInputElement).checked)).toBe(true);
    });

    it('shows a loaded bento or 「其他」 as picked', () => {
      const { unmount } = render(<BentoMenuHarness initial={{ vendorId: 'vendor-a', choice: 0, itemName: '雞腿便當', priceText: '90' }} />);
      expect(within(group()).getByRole('radio', { name: '雞腿便當 · $90' })).toBeChecked();
      unmount();
      render(<BentoMenuHarness initial={{ vendorId: 'vendor-a', choice: 'other', itemName: '自訂餐', priceText: '70' }} />);
      expect(within(group()).getByRole('radio', { name: '其他' })).toBeChecked();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('自訂餐');
    });

    it('asks to pick again when the saved vendor can no longer be chosen, until another vendor is picked', () => {
      render(<BentoMenuHarness unavailableVendorName="已刪除供應商丙" />);
      expect(screen.getByText('原供應商「已刪除供應商丙」已無法選用，請改選').closest('.callout-warn')).not.toBeNull();
      expect(screen.getByRole('combobox', { name: '供應商' })).toHaveValue('');
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-b' } });
      expect(screen.queryByText(/已無法選用/)).not.toBeInTheDocument();
    });

    it('follows the form disabled state for every option', () => {
      render(<BentoMenuHarness disabled initial={{ vendorId: 'vendor-a', choice: 0, itemName: '雞腿便當', priceText: '90' }} />);
      for (const radio of within(group()).getAllByRole('radio')) expect(radio).toBeDisabled();
    });

    it('R7：複製上週菜單 picks the matching bento, otherwise 「其他」 with the copied name and price', async () => {
      const load = vi.fn().mockResolvedValue([
        { dayId: '2026-11-02', itemName: '排骨便當', price: 85, vendorId: 'vendor-a', vendorName: '甲供應商' },
        { dayId: '2026-11-03', itemName: '排骨便當', price: 80, vendorId: 'vendor-a', vendorName: '甲供應商' },
      ] satisfies CloudLastWeekMenuItem[]);
      render(<BentoMenuHarness load={load} />);

      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      fireEvent.click(await screen.findByRole('button', { name: '11/02（一）· 排骨便當 · $85 · 甲供應商' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByRole('combobox', { name: '供應商' })).toHaveValue('vendor-a');
      expect(within(group()).getByRole('radio', { name: '排骨便當 · $85' })).toBeChecked();

      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      fireEvent.click(await screen.findByRole('button', { name: '11/03（二）· 排骨便當 · $80 · 甲供應商' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(within(group()).getByRole('radio', { name: '其他' })).toBeChecked();
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('排骨便當');
      expect(screen.getByRole('textbox', { name: '價格（新臺幣整數）' })).toHaveValue('80');
    });
  });

  describe('CloudDayOpeningCashForm: difference from the last close (contract §11)', () => {
    const previousClosed: PreviousClosedDay = { dayId: '2026-10-14', countedCash: 870 };

    function renderForm(props: { amountText: string; previousClosed?: typeof previousClosed | null; ledgerNotice?: string }) {
      const onSubmit = vi.fn();
      const onReasonTextChange = vi.fn();
      render(
        <CloudDayOpeningCashForm
          businessDate="2026-10-16"
          currentOpeningCash={null}
          amountText={props.amountText}
          onAmountTextChange={vi.fn()}
          onSubmit={onSubmit}
          reasonText=""
          onReasonTextChange={onReasonTextChange}
          {...('previousClosed' in props ? { previousClosed: props.previousClosed } : {})}
          {...(props.ledgerNotice ? { ledgerNotice: props.ledgerNotice } : {})}
        />,
      );
      return { onSubmit, onReasonTextChange };
    }

    it('shows the last closed day and its counted cash', () => {
      renderForm({ amountText: '870', previousClosed });
      expect(screen.getByText(/上一個已關帳日 2026-10-14 的實點現金為 NT\$ 870/)).toBeInTheDocument();
    });

    it('shows the post-close net and the effective closing cash when there are entries (contract §15)', () => {
      renderForm({ amountText: '820', previousClosed: { ...previousClosed, postCloseNet: -50 } });
      expect(screen.getByText(/關帳後補記淨支出 NT\$ 50，有效關帳現金 NT\$ 820/)).toBeInTheDocument();
    });

    it('shows a difference warning and a required reason field when the amount differs, and still allows submitting', () => {
      const { onSubmit, onReasonTextChange } = renderForm({ amountText: '800', previousClosed });
      expect(screen.getByRole('alert')).toHaveTextContent('比上次有效關帳現金少了 NT$ 70');
      fireEvent.change(screen.getByLabelText(/差額原因/), { target: { value: '漏記' } });
      expect(onReasonTextChange).toHaveBeenCalledWith('漏記');
      fireEvent.click(screen.getByRole('button', { name: '確認開帳金額' }));
      expect(onSubmit).toHaveBeenCalledWith('800');
    });

    it('says more when the amount is higher', () => {
      renderForm({ amountText: '900', previousClosed });
      expect(screen.getByRole('alert')).toHaveTextContent('多了 NT$ 30');
    });

    it('shows no reason field when the amount equals the last close, is not a number yet, or there is no closed day', () => {
      for (const props of [
        { amountText: '870', previousClosed },
        { amountText: '', previousClosed },
        { amountText: 'abc', previousClosed },
        { amountText: '800', previousClosed: null },
        { amountText: '800' },
      ]) {
        const view = render(
          <CloudDayOpeningCashForm
            businessDate="2026-10-16" currentOpeningCash={null} amountText={props.amountText}
            onAmountTextChange={vi.fn()} onSubmit={vi.fn()}
            {...('previousClosed' in props ? { previousClosed: props.previousClosed } : {})}
          />,
        );
        expect(screen.queryByLabelText(/差額原因/)).not.toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        view.unmount();
      }
    });

    it('blocks submitting while the last close is still unknown', () => {
      const { onSubmit } = renderForm({ amountText: '800', ledgerNotice: '正在確認上一個已關帳日的實點現金…' });
      expect(screen.getByText('正在確認上一個已關帳日的實點現金…')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '確認開帳金額' })).toBeDisabled();
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });
  describe('CloudDayOpeningCashForm: also record the difference on the previous closed day (#734)', () => {
    const previousClosed: PreviousClosedDay = { dayId: '2026-10-14', countedCash: 1000 };
    const offer = { targetDayId: '2026-10-14', direction: 'expense' as const, amount: 50, previousEffectiveCash: 1000 };

    function renderForm(props: { postCloseOffer?: typeof offer | null; checked?: boolean; disabled?: boolean }) {
      const onChecked = vi.fn();
      const onSubmit = vi.fn();
      render(
        <CloudDayOpeningCashForm
          businessDate="2026-10-16" currentOpeningCash={null} amountText="950"
          onAmountTextChange={vi.fn()} onSubmit={onSubmit} previousClosed={previousClosed}
          reasonText="少記一筆" onReasonTextChange={vi.fn()}
          {...(props.postCloseOffer === undefined ? {} : { postCloseOffer: props.postCloseOffer })}
          postCloseChecked={props.checked ?? false} onPostCloseCheckedChange={onChecked}
          {...(props.disabled ? { disabled: true } : {})}
        />,
      );
      return { onChecked, onSubmit };
    }

    it('offers an unchecked option naming the target day only when there is an offer', () => {
      renderForm({ postCloseOffer: offer });
      const box = screen.getByRole('checkbox', { name: /同時把差額補記到 2026-10-14/ });
      expect(box).not.toBeChecked();
      expect(screen.queryByTestId('post-close-preview')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '確認開帳金額' })).toBeInTheDocument();
    });

    it('shows no option when there is no offer or the caller passes none', () => {
      const view = render(
        <CloudDayOpeningCashForm
          businessDate="2026-10-16" currentOpeningCash={null} amountText="950"
          onAmountTextChange={vi.fn()} onSubmit={vi.fn()} previousClosed={previousClosed}
          reasonText="" onReasonTextChange={vi.fn()} postCloseOffer={null}
        />,
      );
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      view.unmount();
      renderForm({});
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });

    it('previews the day, direction, amount and irreversibility in a warn callout once checked', () => {
      const { onSubmit } = renderForm({ postCloseOffer: offer, checked: true });
      const preview = screen.getByTestId('post-close-preview');
      expect(preview.closest('.callout-ui.callout-warn')).not.toBeNull();
      expect(preview).toHaveTextContent('2026-10-14');
      expect(preview).toHaveTextContent('支出');
      expect(preview).toHaveTextContent('NT$ 50');
      expect(preview).toHaveTextContent('不能修改或刪除');
      expect(preview).toHaveTextContent('先補記，再開帳');
      fireEvent.click(screen.getByRole('button', { name: '補記差額並開帳' }));
      expect(onSubmit).toHaveBeenCalledWith('950');
    });

    it('reports the checkbox change and disables it with the form', () => {
      const { onChecked } = renderForm({ postCloseOffer: offer });
      fireEvent.click(screen.getByRole('checkbox', { name: /同時把差額補記到/ }));
      expect(onChecked).toHaveBeenCalledWith(true);
      renderForm({ postCloseOffer: offer, disabled: true });
      expect(screen.getAllByRole('checkbox', { name: /同時把差額補記到/ }).at(-1)).toBeDisabled();
    });
  });

  describe('說明與警示分類（#650）', () => {
    it('puts form usage notes into HelpTip instead of inline paragraphs', () => {
      const { unmount } = render(<VendorFormHarness mode="create" initial={{ vendorId: '', name: '', phone: '', note: '', menuItems: [] }} onSubmit={vi.fn()} />);
      expect(screen.queryByText('新供應商會以「使用中」狀態建立。')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '新增供應商說明' }));
      expect(screen.getByRole('tooltip')).toHaveTextContent('新供應商會以「使用中」狀態建立。');
      unmount();

      render(<MenuFormHarness onSubmit={vi.fn()} />);
      const usage = '先選供應商，再選今天的便當；清單裡沒有的就選『其他』自己輸入。今天的菜單只有一道，大家吃一樣的。';
      expect(screen.queryByText(usage)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '菜單說明' }));
      expect(screen.getByRole('tooltip')).toHaveTextContent(usage);
      expect(screen.getByRole('tooltip')).toHaveTextContent('可用「複製上週菜單」帶入上週一～五的菜單，帶入後仍可修改。');
    });

    it('shows the opening-cash warnings as always-visible Callout', () => {
      const onChange = vi.fn();
      const previousClosed = {
        dayId: '2026-10-14', countedCash: 870, postCloseNet: 0,
      } as unknown as PreviousClosedDay;
      render(
        <CloudDayOpeningCashForm
          businessDate="2026-10-15"
          currentOpeningCash={null}
          amountText="800"
          onAmountTextChange={onChange}
          onSubmit={vi.fn()}
          previousClosed={previousClosed}
          ledgerNotice="無法確認上一個已關帳日的實點現金（離線），暫時不能開帳。"
        />,
      );
      for (const pattern of [
        /尚未確認開帳。請輸入實際金額；輸入 0 才代表已確認為零元。/,
        /上一個已關帳日 2026-10-14 的實點現金為 NT\$ 870/,
        /無法確認上一個已關帳日的實點現金（離線），暫時不能開帳。/,
        /開帳現金比上次有效關帳現金少了 NT\$ 70/,
      ]) {
        expect(screen.getByText(pattern).closest('.callout-ui')).not.toBeNull();
      }
      expect(screen.getByText(/比上次有效關帳現金少了/).closest('.callout-warn')).not.toBeNull();
      expect(screen.queryByRole('button', { name: /說明/ })).not.toBeInTheDocument();
    });

    it('shows the confirmed opening-cash amount as Callout', () => {
      render(
        <CloudDayOpeningCashForm businessDate="2026-10-15" currentOpeningCash={0} amountText="0" onAmountTextChange={vi.fn()} onSubmit={vi.fn()} />,
      );
      expect(screen.getByText(/伺服器已確認開帳現金 NT\$ 0/).closest('.callout-ui')).not.toBeNull();
    });
  });

  describe('「複製上週菜單」(#686)', () => {
    const item = (dayId: string, itemName: string, price: number, vendorName = '甲供應商'): CloudLastWeekMenuItem => ({
      dayId, itemName, price, vendorId: 'vendor-a', vendorName,
    });

    function Harness({ load, disabled = false, initial }: {
      load: () => Promise<CloudLastWeekMenuItem[]>;
      disabled?: boolean;
      initial?: CloudDayMenuDraft;
    }) {
      const [value, setValue] = useState<CloudDayMenuDraft>(initial ?? emptyMenuDraft);
      return (
        <CloudDayMenuForm
          businessDate="2026-11-12"
          value={value}
          vendors={[{ vendorId: 'vendor-a', name: '甲供應商', menuItems: [] }]}
          onChange={setValue}
          onSubmit={vi.fn()}
          loadLastWeekMenus={load}
          disabled={disabled}
        />
      );
    }

    it('is always offered, also when the day already has a menu, and follows the form disabled state', () => {
      const load = vi.fn().mockResolvedValue([]);
      const { rerender } = render(<Harness load={load} initial={{ vendorId: 'vendor-a', choice: 'other', itemName: '已有菜單', priceText: '80' }} />);
      expect(screen.getByRole('button', { name: '複製上週菜單' })).toBeEnabled();
      expect(load).not.toHaveBeenCalled();
      rerender(<Harness load={load} disabled initial={{ vendorId: 'vendor-a', choice: 'other', itemName: '已有菜單', priceText: '80' }} />);
      expect(screen.getByRole('button', { name: '複製上週菜單' })).toBeDisabled();
    });

    it('opens a dialog that reads on demand and lists every day with its date, without merging identical menus', async () => {
      const load = vi.fn().mockResolvedValue([
        item('2026-11-02', '雞腿便當', 90, '供應商A'),
        item('2026-11-03', '雞腿便當', 90, '供應商A'),
      ]);
      render(<Harness load={load} />);
      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));

      const dialog = await screen.findByRole('dialog');
      expect(load).toHaveBeenCalledTimes(1);
      expect(await within(dialog).findByRole('button', { name: '11/02（一）· 雞腿便當 · $90 · 供應商A' })).toBeEnabled();
      expect(within(dialog).getByRole('button', { name: '11/03（二）· 雞腿便當 · $90 · 供應商A' })).toBeEnabled();
    });

    it('shows reading, an empty state, and a retryable error with text', async () => {
      let resolve!: (rows: CloudLastWeekMenuItem[]) => void;
      const load = vi.fn()
        .mockImplementationOnce(() => new Promise<CloudLastWeekMenuItem[]>(r => { resolve = r; }))
        .mockRejectedValueOnce(new Error('讀取失敗，請稍後再試。'))
        .mockResolvedValueOnce([]);
      render(<Harness load={load} />);
      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      expect(await screen.findByText('讀取中…')).toBeInTheDocument();
      resolve([]);
      expect(await screen.findByText('上週沒有菜單')).toBeInTheDocument();

      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗，請稍後再試。');
      fireEvent.click(screen.getByRole('button', { name: '重試' }));
      expect(await screen.findByText('上週沒有菜單')).toBeInTheDocument();
      expect(load).toHaveBeenCalledTimes(3);
    });

    it('fills the editable fields from the picked day, closes, and returns focus to the name field', async () => {
      const load = vi.fn().mockResolvedValue([item('2026-11-04', '排骨便當', 95)]);
      render(<Harness load={load} initial={{ vendorId: '', choice: null, itemName: '舊草稿', priceText: '1' }} />);
      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      fireEvent.click(await screen.findByRole('button', { name: '11/04（三）· 排骨便當 · $95 · 甲供應商' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      const name = screen.getByRole('textbox', { name: '菜單名稱' });
      expect(name).toHaveValue('排骨便當');
      expect(name).toBeEnabled();
      expect(screen.getByLabelText('價格（新臺幣整數）')).toHaveValue('95');
      expect(screen.getByRole('combobox', { name: '供應商' })).toHaveValue('vendor-a');
      await waitFor(() => expect(name).toHaveFocus());

      // The copied values stay editable like any typed values.
      fireEvent.change(screen.getByLabelText('價格（新臺幣整數）'), { target: { value: '100' } });
      expect(screen.getByLabelText('價格（新臺幣整數）')).toHaveValue('100');
    });

    it('closes on Escape without touching the form draft', async () => {
      const load = vi.fn().mockResolvedValue([item('2026-11-04', '排骨便當', 95)]);
      render(<Harness load={load} initial={{ vendorId: 'vendor-a', choice: 'other', itemName: '我的草稿', priceText: '70' }} />);
      fireEvent.click(screen.getByRole('button', { name: '複製上週菜單' }));
      await screen.findByRole('button', { name: /排骨便當/ });
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toHaveValue('我的草稿');
    });

    it('has no copy button when the page supplies no loader, and no read-only mode for the fields', () => {
      render(<MenuFormHarness onSubmit={vi.fn()} />);
      expect(screen.queryByRole('button', { name: '複製上週菜單' })).toBeNull();
      // P3：名稱欄在選了供應商後就能輸入，沒有唯讀模式。
      fireEvent.change(screen.getByRole('combobox', { name: '供應商' }), { target: { value: 'vendor-a' } });
      expect(screen.getByRole('textbox', { name: '菜單名稱' })).toBeEnabled();
    });
  });
});
