/**
 * Order series (GDC 0, GDC 1, ...) – Settings > Order Series (Dec 10 2026)
 *
 * Records (sales_orders / purchase_orders / product_cycle_costs) store the
 * series CODE as text, as before. The list lives in the order_series table
 * (migration 181); until that runs, DEFAULT_ORDER_SERIES (the old fixed list)
 * is used.
 */

export interface OrderSeriesItem {
  /** Saved on records, e.g. "GDC 1" */
  code: string;
  description: string;
  sortOrder: number;
  /** Inactive: hidden for new entries, still shown on records and dashboard tabs */
  isActive: boolean;
  /** Operations Dashboard edits rows of this series with supplier (Galileo) statuses */
  isSupplierCycle: boolean;
}

export interface OrderSeriesUsage {
  salesOrders: number;
  purchaseOrders: number;
  cycleCosts: number;
}

export interface OrderSeriesSettingsItem extends OrderSeriesItem {
  usage: OrderSeriesUsage;
  updatedAt: string | null;
  updatedByName: string | null;
}

export interface OrderSeriesInput {
  code: string;
  description: string;
  isActive: boolean;
  isSupplierCycle: boolean;
}

/** The fixed list the code had before migration 181 (src/shared/lib/global-data.ts) */
export const DEFAULT_ORDER_SERIES: OrderSeriesItem[] = [
  { code: 'GDC 0', description: 'Historical order series', sortOrder: 0, isActive: true, isSupplierCycle: true },
  { code: 'GDC 1', description: 'Order series for Q2 → Q3', sortOrder: 1, isActive: true, isSupplierCycle: false },
  { code: 'GDC 2', description: 'Order series for Q3 → Q4 → Q1', sortOrder: 2, isActive: true, isSupplierCycle: false },
  { code: 'GDC 3', description: 'Future order series', sortOrder: 3, isActive: true, isSupplierCycle: false },
];

/** Letter or digit first, then letters, digits, space . _ - (max 20) */
export const ORDER_SERIES_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/;
export const ORDER_SERIES_CODE_RULE = 'Starts with a letter or digit; then letters, digits, space . _ - (max 20)';

/** Trim and collapse spaces ("GDC  4 " → "GDC 4") */
export const normalizeOrderSeriesCode = (code: string) => code.trim().replace(/\s+/g, ' ');

export const isOrderSeriesUsed = (usage: OrderSeriesUsage) =>
  usage.salesOrders + usage.purchaseOrders + usage.cycleCosts > 0;

/**
 * Options for an order series dropdown: active series, plus the record's
 * current value when it is inactive or not in the list, so editing an older
 * record never blanks its series.
 */
export function orderSeriesOptions(
  list: OrderSeriesItem[],
  currentValue?: string | null
): Array<{ value: string; label: string }> {
  const options = list.filter((s) => s.isActive).map((s) => ({ value: s.code, label: s.code }));
  if (currentValue && !options.some((o) => o.value === currentValue)) {
    const known = list.some((s) => s.code === currentValue);
    options.push({ value: currentValue, label: known ? `${currentValue} (inactive)` : currentValue });
  }
  return options;
}

/** Tab key for an order series on the Operations Dashboard (unique per code: "GDC 1" → "gdc-GDC%201") */
export const orderSeriesTabValue = (code: string) => `gdc-${encodeURIComponent(code)}`;
