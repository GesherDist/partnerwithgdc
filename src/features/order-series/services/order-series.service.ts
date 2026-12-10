/**
 * Order series list (Settings > Order Series, Dec 10 2026)
 *
 * Stored in order_series (migration 181). Records keep the code as text, so
 * nothing here changes existing C-SOs, POs or cycle costs:
 *   - a code is fixed once any C-SO, PO or cycle cost uses it
 *   - a used series cannot be deleted, only set inactive
 *
 * Reading never fails: when the table is missing (migration 181 not run yet)
 * or empty, DEFAULT_ORDER_SERIES (the old fixed list) is used.
 */

import { db } from '@/shared/lib/supabase/database';
import {
  DEFAULT_ORDER_SERIES,
  ORDER_SERIES_CODE_PATTERN,
  ORDER_SERIES_CODE_RULE,
  isOrderSeriesUsed,
  normalizeOrderSeriesCode,
  type OrderSeriesInput,
  type OrderSeriesItem,
  type OrderSeriesSettingsItem,
  type OrderSeriesUsage,
} from '../types';

type Result<T> = { success: true; data: T } | { success: false; error: string };

interface DbRow {
  code: string;
  description: string | null;
  sort_order: number;
  is_active: boolean;
  is_supplier_cycle: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

const COLUMNS = 'code, description, sort_order, is_active, is_supplier_cycle, updated_at, updated_by';

function isMissingTable(error: { code?: string } | null): boolean {
  return !!error && (error.code === '42P01' || error.code === 'PGRST205');
}

function toItem(row: DbRow): OrderSeriesItem {
  return {
    code: row.code,
    description: row.description ?? '',
    sortOrder: Number(row.sort_order) || 0,
    isActive: row.is_active !== false,
    isSupplierCycle: row.is_supplier_cycle === true,
  };
}

async function readRows(): Promise<{ rows: DbRow[]; tableReady: boolean; readError: string | null }> {
  try {
    const { data, error } = await db.from('order_series').select(COLUMNS).order('sort_order').order('code');
    if (error) {
      console.error('[OrderSeries] Read failed, using default list:', error.code, error.message);
      const readError = isMissingTable(error)
        ? `Table order_series not found (${error.code}): ${error.message}`
        : `${error.code ?? ''} ${error.message}`.trim();
      return { rows: [], tableReady: false, readError };
    }
    return { rows: (data ?? []) as DbRow[], tableReady: true, readError: null };
  } catch (error) {
    console.error('[OrderSeries] Read failed, using default list:', error);
    return { rows: [], tableReady: false, readError: error instanceof Error ? error.message : String(error) };
  }
}

/** All order series in display order (active and inactive). Never throws. */
export async function getOrderSeriesList(): Promise<OrderSeriesItem[]> {
  const { rows } = await readRows();
  return rows.length > 0 ? rows.map(toItem) : DEFAULT_ORDER_SERIES.map((s) => ({ ...s }));
}

/** True when the code is a known series (active or inactive) */
export async function isKnownOrderSeries(code: string): Promise<boolean> {
  return (await getOrderSeriesList()).some((s) => s.code === code);
}

async function countUsage(code: string): Promise<OrderSeriesUsage> {
  const count = async (table: string) => {
    const { count: n, error } = await db.from(table).select('id', { count: 'exact', head: true }).eq('order_series', code);
    if (error) {
      // Unknown usage counts as used, so the code stays locked
      console.error(`[OrderSeries] Usage count failed (${table}):`, error.message);
      return 1;
    }
    return n ?? 0;
  };
  const [salesOrders, purchaseOrders, cycleCosts] = await Promise.all([
    count('sales_orders'),
    count('purchase_orders'),
    count('product_cycle_costs'),
  ]);
  return { salesOrders, purchaseOrders, cycleCosts };
}

/** List with usage counts and last change, for Settings */
export async function getOrderSeriesSettings(): Promise<{
  items: OrderSeriesSettingsItem[];
  tableReady: boolean;
  readError: string | null;
}> {
  const { rows, tableReady, readError } = await readRows();
  const base: Array<OrderSeriesItem & { updatedAt: string | null; updatedBy: string | null }> =
    rows.length > 0
      ? rows.map((r) => ({ ...toItem(r), updatedAt: r.updated_at, updatedBy: r.updated_by }))
      : DEFAULT_ORDER_SERIES.map((s) => ({ ...s, updatedAt: null, updatedBy: null }));

  const userIds = [...new Set(base.map((b) => b.updatedBy).filter((id): id is string => !!id))];
  const names = new Map<string, string>();
  if (userIds.length > 0) {
    const { data: users } = await db.from('users').select('id, first_name, last_name, email').in('id', userIds);
    for (const u of users ?? []) {
      names.set(u.id, `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || '');
    }
  }

  const items = await Promise.all(
    base.map(async ({ updatedBy, ...item }) => ({
      ...item,
      usage: await countUsage(item.code),
      updatedAt: item.updatedAt,
      updatedByName: updatedBy ? names.get(updatedBy) || null : null,
    }))
  );
  return { items, tableReady, readError };
}

function validate(input: OrderSeriesInput, others: OrderSeriesItem[]): Result<OrderSeriesInput> {
  const code = normalizeOrderSeriesCode(input.code ?? '');
  if (!ORDER_SERIES_CODE_PATTERN.test(code)) {
    return { success: false, error: `Code: ${ORDER_SERIES_CODE_RULE}` };
  }
  if (others.some((s) => s.code.toLowerCase() === code.toLowerCase())) {
    return { success: false, error: `Order series "${code}" already exists` };
  }
  const description = (input.description ?? '').trim();
  if (description.length > 200) {
    return { success: false, error: 'Description: max 200 characters' };
  }
  return {
    success: true,
    data: { code, description, isActive: input.isActive !== false, isSupplierCycle: input.isSupplierCycle === true },
  };
}

const MIGRATION_MISSING = 'Order series list could not be read (run migration 181_order_series.sql if not done yet)';

/** Add a series at the end of the list */
export async function createOrderSeries(input: OrderSeriesInput, userId: string): Promise<Result<OrderSeriesItem>> {
  const { rows, tableReady } = await readRows();
  if (!tableReady) {
    return { success: false, error: MIGRATION_MISSING };
  }
  const checked = validate(input, rows.map(toItem));
  if (!checked.success) {
    return checked;
  }
  const sortOrder = rows.reduce((max, r) => Math.max(max, Number(r.sort_order) || 0), -1) + 1;
  const now = new Date().toISOString();

  const { data, error } = await db
    .from('order_series')
    .insert({
      code: checked.data.code,
      description: checked.data.description || null,
      sort_order: sortOrder,
      is_active: checked.data.isActive,
      is_supplier_cycle: checked.data.isSupplierCycle,
      created_by: userId,
      created_at: now,
      updated_by: userId,
      updated_at: now,
    })
    .select(COLUMNS)
    .single();
  if (error || !data) {
    console.error('[OrderSeries] Create failed:', error);
    return {
      success: false,
      error: error?.code === '23505' ? `Order series "${checked.data.code}" already exists` : 'Failed to add order series',
    };
  }
  return { success: true, data: toItem(data as DbRow) };
}

/** Change a series. The code can change only while nothing uses it. */
export async function updateOrderSeries(
  code: string,
  input: OrderSeriesInput,
  userId: string
): Promise<Result<{ before: OrderSeriesItem; after: OrderSeriesItem }>> {
  const { rows, tableReady } = await readRows();
  if (!tableReady) {
    return { success: false, error: MIGRATION_MISSING };
  }
  const current = rows.find((r) => r.code === code);
  if (!current) {
    return { success: false, error: `Order series "${code}" not found` };
  }
  const checked = validate(input, rows.filter((r) => r.code !== code).map(toItem));
  if (!checked.success) {
    return checked;
  }

  if (checked.data.code !== code) {
    const usage = await countUsage(code);
    if (isOrderSeriesUsed(usage)) {
      return {
        success: false,
        error: `"${code}" is used by ${usage.salesOrders} C-SO, ${usage.purchaseOrders} PO and ${usage.cycleCosts} cycle cost(s); its code cannot change`,
      };
    }
  }

  const { data, error } = await db
    .from('order_series')
    .update({
      code: checked.data.code,
      description: checked.data.description || null,
      is_active: checked.data.isActive,
      is_supplier_cycle: checked.data.isSupplierCycle,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    })
    .eq('code', code)
    .select(COLUMNS)
    .single();
  if (error || !data) {
    console.error('[OrderSeries] Update failed:', error);
    return {
      success: false,
      error: error?.code === '23505' ? `Order series "${checked.data.code}" already exists` : 'Failed to save order series',
    };
  }
  return { success: true, data: { before: toItem(current), after: toItem(data as DbRow) } };
}

/** New display order: codes top to bottom */
export async function reorderOrderSeries(codes: string[], userId: string): Promise<Result<void>> {
  const { rows, tableReady } = await readRows();
  if (!tableReady) {
    return { success: false, error: MIGRATION_MISSING };
  }
  const known = new Set(rows.map((r) => r.code));
  if (codes.length !== known.size || codes.some((c) => !known.has(c))) {
    return { success: false, error: 'The list changed meanwhile; reload and try again' };
  }
  const now = new Date().toISOString();
  for (const [index, code] of codes.entries()) {
    const { error } = await db
      .from('order_series')
      .update({ sort_order: index, updated_by: userId, updated_at: now })
      .eq('code', code);
    if (error) {
      console.error('[OrderSeries] Reorder failed:', error);
      return { success: false, error: 'Failed to save the order' };
    }
  }
  return { success: true, data: undefined };
}

/** Delete a series nothing uses (e.g. added by mistake). Used series: set inactive instead. */
export async function deleteOrderSeries(code: string): Promise<Result<OrderSeriesItem>> {
  const { rows, tableReady } = await readRows();
  if (!tableReady) {
    return { success: false, error: MIGRATION_MISSING };
  }
  const current = rows.find((r) => r.code === code);
  if (!current) {
    return { success: false, error: `Order series "${code}" not found` };
  }
  const usage = await countUsage(code);
  if (isOrderSeriesUsed(usage)) {
    return {
      success: false,
      error: `"${code}" is used by ${usage.salesOrders} C-SO, ${usage.purchaseOrders} PO and ${usage.cycleCosts} cycle cost(s); set it inactive instead`,
    };
  }
  if (rows.length <= 1) {
    return { success: false, error: 'At least one order series is needed' };
  }
  const { error } = await db.from('order_series').delete().eq('code', code);
  if (error) {
    console.error('[OrderSeries] Delete failed:', error);
    return { success: false, error: 'Failed to delete order series' };
  }
  return { success: true, data: toItem(current) };
}
