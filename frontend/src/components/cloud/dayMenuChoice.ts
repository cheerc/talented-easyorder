/** P3：供應商便當清單中的一道（名稱＋價格），開帳選菜時只用來幫忙填表。 */
export interface DayMenuBento {
  name: string;
  price: number;
}

/** 名稱與價格剛好等於清單中某道便當時回傳它的位置，否則 'other'（日期菜單表單的「其他」）。 */
export function matchMenuChoice(items: readonly DayMenuBento[], itemName: string, priceText: string): number | 'other' {
  const index = items.findIndex(item => item.name === itemName && String(item.price) === priceText);
  return index >= 0 ? index : 'other';
}
