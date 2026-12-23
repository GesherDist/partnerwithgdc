'use server';

/**
 * Order series actions (Settings > Order Series, Dec 10 2026)
 *
 * List: any signed-in user (dropdowns, dashboard tabs).
 * Settings view: settings.view_module. Add / edit / reorder / delete:
 * settings.edit_order_series, audit logged.
 */

import { revalidatePath } from 'next/cache';
import { getCurrentUser, hasPermission } from '@/shared/lib/auth';
import {
  createOrderSeries,
  deleteOrderSeries,
  getOrderSeriesList,
  getOrderSeriesSettings,
  reorderOrderSeries,
  updateOrderSeries,
} from '../services/order-series.service';
import type { OrderSeriesInput, OrderSeriesItem, OrderSeriesSettingsItem } from '../types';

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export interface OrderSeriesSettingsData {
  items: OrderSeriesSettingsItem[];
  canEdit: boolean;
  tableReady: boolean;
  /** Why the table could not be read (shown in Settings) */
  readError: string | null;
}

/** Pages that show order series lists */
function revalidateSeriesPages() {
  for (const path of ['/settings', '/operations', '/dashboard', '/sales-orders', '/purchase-orders', '/products']) {
    revalidatePath(path);
  }
}

async function requireEditor() {
  const user = await getCurrentUser();
  if (!user) {
    return { ok: false as const, result: { success: false as const, error: 'Authentication required' } };
  }
  if (!hasPermission(user, 'settings.edit_order_series')) {
    return { ok: false as const, result: { success: false as const, error: 'Permission denied: settings.edit_order_series' } };
  }
  return { ok: true as const, user };
}

async function audit(action: 'create' | 'update' | 'delete', userId: string, description: string, metadata: Record<string, unknown>) {
  const { auditService } = await import('@/shared/lib/audit');
  auditService.log({ action, module: 'settings', entityType: 'OrderSeries', userId, description, metadata });
}

/** All order series (active and inactive), in display order */
export async function listOrderSeries(): Promise<ActionResult<OrderSeriesItem[]>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: 'Authentication required' };
  }
  return { success: true, data: await getOrderSeriesList() };
}

export async function getOrderSeriesSettingsData(): Promise<ActionResult<OrderSeriesSettingsData>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: 'Authentication required' };
  }
  if (!hasPermission(user, 'settings.view_module')) {
    return { success: false, error: 'Permission denied: settings.view_module' };
  }
  const { items, tableReady, readError } = await getOrderSeriesSettings();
  return { success: true, data: { items, tableReady, readError, canEdit: hasPermission(user, 'settings.edit_order_series') } };
}

export async function addOrderSeries(input: OrderSeriesInput): Promise<ActionResult<OrderSeriesItem>> {
  const auth = await requireEditor();
  if (!auth.ok) {
    return auth.result;
  }
  const saved = await createOrderSeries(input, auth.user.id);
  if (!saved.success) {
    return saved;
  }
  await audit('create', auth.user.id, `Order series ${saved.data.code} added`, { after: saved.data });
  revalidateSeriesPages();
  return saved;
}

export async function editOrderSeries(code: string, input: OrderSeriesInput): Promise<ActionResult<OrderSeriesItem>> {
  const auth = await requireEditor();
  if (!auth.ok) {
    return auth.result;
  }
  const saved = await updateOrderSeries(code, input, auth.user.id);
  if (!saved.success) {
    return saved;
  }
  const { before, after } = saved.data;
  const changes: string[] = [];
  if (before.code !== after.code) {changes.push(`code ${before.code} → ${after.code}`);}
  if (before.description !== after.description) {changes.push('description');}
  if (before.isActive !== after.isActive) {changes.push(after.isActive ? 'set active' : 'set inactive');}
  if (before.isSupplierCycle !== after.isSupplierCycle) {
    changes.push(after.isSupplierCycle ? 'supplier cycle on' : 'supplier cycle off');
  }
  await audit('update', auth.user.id, `Order series ${before.code} changed: ${changes.join(', ') || 'no change'}`, {
    before,
    after,
  });
  revalidateSeriesPages();
  return { success: true, data: after };
}

export async function saveOrderSeriesOrder(codes: string[]): Promise<ActionResult<void>> {
  const auth = await requireEditor();
  if (!auth.ok) {
    return auth.result;
  }
  const saved = await reorderOrderSeries(codes, auth.user.id);
  if (!saved.success) {
    return saved;
  }
  await audit('update', auth.user.id, `Order series order changed: ${codes.join(', ')}`, { order: codes });
  revalidateSeriesPages();
  return saved;
}

export async function removeOrderSeries(code: string): Promise<ActionResult<void>> {
  const auth = await requireEditor();
  if (!auth.ok) {
    return auth.result;
  }
  const deleted = await deleteOrderSeries(code);
  if (!deleted.success) {
    return deleted;
  }
  await audit('delete', auth.user.id, `Order series ${code} deleted (was not used)`, { before: deleted.data });
  revalidateSeriesPages();
  return { success: true, data: undefined };
}
