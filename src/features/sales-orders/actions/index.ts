/**
 * Sales Orders Server Actions
 *
 * Server actions for the Sales Orders module.
 * Can be called directly from Server Components or via useFormState.
 *
 * Every action authenticates the caller and checks the matching
 * `orders.*` permission before touching the service layer.
 */

'use server';

import { revalidatePath } from 'next/cache';
import { salesOrderService } from '../services/sales-order.service';
import {
  salesOrderFormSchema,
  updateSalesOrderSchema,
} from '../lib/schemas';
import type {
  SalesOrderListParams,
  SalesOrder,
  SalesOrderWithItems,
  SalesOrderListItem,
  OrderStatus,
  CreateSalesOrderItemDTO,
  UpdateSalesOrderCommissionDTO,
} from '../types';
import { ORDER_STATUS_TRANSITIONS } from '../types';
import { db } from '@/shared/lib/supabase/database';
import { auditService } from '@/shared/lib/audit';
import { getCurrentUser, hasPermission } from '@/shared/lib/auth';
import { deriveDocumentNumber } from '@/features/document-numbers/services/document-number.service';
import type { AppUser } from '@/shared/stores/auth.store';
// Audit log: who changed an allocation (Nov 12 2026)
import '../lib/audit-actor.server';

// ============================================
// TYPES
// ============================================

export interface ActionResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  errors?: Record<string, string[]>;
  /** Done, but something needs a look (shown as a warning toast) */
  warning?: string;
}

// ============================================
// AUTHORIZATION HELPERS
// ============================================

type AuthorizeResult =
  | { ok: true; user: AppUser }
  | { ok: false; result: ActionResult<never> };

/**
 * Resolve the current application user and verify a permission.
 */
async function authorize(permission: string): Promise<AuthorizeResult> {
  const user = await getCurrentUser();

  if (!user) {
    return { ok: false, result: { success: false, error: 'Authentication required' } };
  }

  if (!hasPermission(user, permission)) {
    return { ok: false, result: { success: false, error: `Permission denied: ${permission}` } };
  }

  return { ok: true, user };
}


// ============================================
// LIST ACTIONS
// ============================================

/**
 * Get paginated list of sales orders
 */
export async function getSalesOrders(
  params: SalesOrderListParams = {}
): Promise<ActionResult<{
  data: SalesOrderListItem[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.list(params);
  return result;
}

/**
 * Get a single sales order by ID
 */
export async function getSalesOrder(id: string): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }

  return salesOrderService.getById(id);
}

/**
 * Get a single sales order by order number
 */
export async function getSalesOrderByNumber(
  orderNumber: string
): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }

  return salesOrderService.getByOrderNumber(orderNumber);
}

// ============================================
// CREATE/UPDATE ACTIONS
// ============================================

/**
 * Create a new sales order from form data
 */
export async function createSalesOrder(formData: FormData): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  const appUser = auth.user;

  // Parse form data
  const rawData = {
    orderDate: formData.get('orderDate') as string,
    requestedDeliveryDate: formData.get('requestedDeliveryDate') as string,
    customerId: formData.get('customerId') as string,
    salesRepId: formData.get('salesRepId') as string,
    warehouseId: formData.get('warehouseId') as string,
    currencyId: formData.get('currencyId') as string || 'USD',
    customerPoNumber: formData.get('customerPoNumber') as string,
    status: (formData.get('status') as OrderStatus) || 'draft',
    billingAddress: {
      street: formData.get('billingStreet') as string,
      city: formData.get('billingCity') as string,
      state: formData.get('billingState') as string,
      postalCode: formData.get('billingPostalCode') as string,
      country: formData.get('billingCountry') as string || 'US',
    },
    shippingAddress: {
      street: formData.get('shippingStreet') as string,
      city: formData.get('shippingCity') as string,
      state: formData.get('shippingState') as string,
      postalCode: formData.get('shippingPostalCode') as string,
      country: formData.get('shippingCountry') as string || 'US',
    },
    shippingMethodId: formData.get('shippingMethodId') as string,
    items: JSON.parse(formData.get('items') as string || '[]'),
    customerNotes: formData.get('customerNotes') as string,
    internalNotes: formData.get('internalNotes') as string,
  };

  // Validate form data
  const formValidation = salesOrderFormSchema.safeParse(rawData);
  if (!formValidation.success) {
    return {
      success: false,
      error: 'Validation failed',
      errors: formValidation.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }

  const result = await salesOrderService.createFromForm(formValidation.data, appUser.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Create sales order from JSON data
 */
export async function createSalesOrderFromData(
  data: unknown
): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  const appUser = auth.user;

  // Validate first
  const formValidation = salesOrderFormSchema.safeParse(data);
  if (!formValidation.success) {
    return {
      success: false,
      error: 'Validation failed',
      errors: formValidation.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }

  const result = await salesOrderService.createFromForm(formValidation.data, appUser.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Update an existing sales order
 */
export async function updateSalesOrder(
  id: string,
  formData: FormData
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const appUser = auth.user;

  // Parse form data
  const rawData: Record<string, unknown> = {};

  const fields = [
    'orderDate', 'requestedDeliveryDate', 'customerId', 'salesRepId',
    'warehouseId', 'currencyCode', 'customerPoNumber',
    'shippingMethod', 'customerNotes', 'internalNotes'
  ];

  for (const field of fields) {
    const value = formData.get(field);
    if (value !== null) {
      rawData[field] = value;
    }
  }

  // Handle addresses
  if (formData.get('billingStreet') !== null) {
    rawData.billingAddress = {
      street: formData.get('billingStreet') as string || null,
      city: formData.get('billingCity') as string || null,
      state: formData.get('billingState') as string || null,
      postalCode: formData.get('billingPostalCode') as string || null,
      country: formData.get('billingCountry') as string || null,
    };
  }

  if (formData.get('shippingStreet') !== null) {
    rawData.shippingAddress = {
      street: formData.get('shippingStreet') as string || null,
      city: formData.get('shippingCity') as string || null,
      state: formData.get('shippingState') as string || null,
      postalCode: formData.get('shippingPostalCode') as string || null,
      country: formData.get('shippingCountry') as string || null,
    };
  }

  // Convert dates
  if (rawData.orderDate) {
    rawData.orderDate = new Date(rawData.orderDate as string);
  }
  if (rawData.requestedDeliveryDate) {
    rawData.requestedDeliveryDate = new Date(rawData.requestedDeliveryDate as string);
  }

  // Validate
  const validation = updateSalesOrderSchema.safeParse(rawData);
  if (!validation.success) {
    return {
      success: false,
      error: 'Validation failed',
      errors: validation.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }

  const result = await salesOrderService.update(id, validation.data, appUser.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Update sales order from JSON data
 */
export async function updateSalesOrderFromData(
  id: string,
  data: unknown
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const appUser = auth.user;

  // Validate
  const validation = updateSalesOrderSchema.safeParse(data);
  if (!validation.success) {
    return {
      success: false,
      error: 'Validation failed',
      errors: validation.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }

  const result = await salesOrderService.update(id, validation.data, appUser.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Update product source only (allowed only for draft/pending status)
 */
export async function updateSalesOrderProductSource(
  id: string,
  productSource: 'direct' | 'warehouse'
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.update(
    id,
    { productSource },
    auth.user.id
  );

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Is there already a QuickBooks invoice for this order? Read-only, used by the
 * Edit Prices dialog so the user knows the invoice must be changed by hand.
 */
export async function checkSalesOrderQboInvoice(
  orderId: string
): Promise<ActionResult<{ checked: boolean; found: boolean; invoiceNumbers: string[] }>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }
  const order = await salesOrderService.getById(orderId);
  if (!order.success || !order.data) {
    return { success: false, error: 'Sales order not found' };
  }
  const { findQboInvoicesForOrder } = await import('../services/qbo-invoice-close.service');
  return { success: true, data: await findQboInvoicesForOrder(order.data.orderNumber) };
}

/**
 * Change line prices on an order in any status (Edit Prices dialog).
 * Amounts are in cents. `warning` is set when the order is already invoiced.
 */
export async function updateSalesOrderItemPrices(
  orderId: string,
  prices: Array<{ itemId: string; unitPrice: number; discountPercent: number; taxRate: number }>
): Promise<ActionResult<SalesOrderWithItems> & { warning?: string }> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.updateItemPrices(orderId, prices, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${orderId}`);
  }

  return result;
}

/**
 * Update order header and items from DTO (for Edit drawer)
 */
export async function updateSalesOrderFromDTO(
  orderId: string,
  dto: {
    orderDate: Date;
    requestedDeliveryDate: Date | null;
    customerId: string;
    salesRepId: string | null;
    warehouseId: string | null;
    currencyCode: string;
    customerPoNumber: string;
    status: OrderStatus;
    billingAddress: {
      street: string | null;
      city: string | null;
      state: string | null;
      postalCode: string | null;
      country: string | null;
    };
    shippingAddress: {
      street: string | null;
      city: string | null;
      state: string | null;
      postalCode: string | null;
      country: string | null;
    };
    shippingMethod: string | null;
    items: CreateSalesOrderItemDTO[];
    customerNotes: string | null;
    internalNotes: string | null;
    /** Typed in the form; saved when it differs from the current number (Nov 11 2026) */
    orderNumber?: string | null;
  }
): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  // Extract items and header data
  // const { items, ...headerData } = dto;
  // orderNumber is saved separately below (the header update ignores it)
  const { items, orderNumber, ...headerData } = dto;

  // New order number typed in the form: check it before saving anything, so a
  // taken number does not leave the order half-saved (Ankur, Nov 11 2026)
  let newOrderNumber: string | null = null;
  if (orderNumber && orderNumber.trim() !== '') {
    const current = await salesOrderService.getById(orderId);
    if (current.success && current.data && current.data.orderNumber !== orderNumber.trim()) {
      const check = await salesOrderService.validateNewOrderNumber(orderId, orderNumber);
      if (!check.ok) {
        return { success: false, error: check.error, errors: { orderNumber: [check.error] } };
      }
      newOrderNumber = check.orderNumber;
    }
  }

  // Update header fields
  const headerResult = await salesOrderService.update(orderId, headerData, auth.user.id);
  if (!headerResult.success) {
    return headerResult as ActionResult<SalesOrderWithItems>;
  }

  // Update items
  // const itemsResult = await salesOrderService.updateItems(orderId, items, auth.user.id);
  let itemsResult = await salesOrderService.updateItems(orderId, items, auth.user.id);

  // Then the number, and return the order with it
  if (itemsResult.success && newOrderNumber) {
    const numberResult = await salesOrderService.changeOrderNumber(orderId, newOrderNumber, auth.user.id);
    if (!numberResult.success) {
      revalidatePath('/sales-orders');
      return {
        success: false,
        error: `Order saved, but the number was not changed: ${numberResult.error ?? 'unknown error'}`,
        errors: numberResult.errors,
      };
    }
    const refreshed = await salesOrderService.getById(orderId);
    if (refreshed.success && refreshed.data) {
      itemsResult = refreshed;
    }
  }

  if (itemsResult.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${orderId}`);
    revalidatePath('/api/sales-orders');
  }

  return itemsResult;
}

/**
 * Change only the sales order number, in any status except cancelled
 * (Ankur, Nov 11 2026). Used by the "Change Number" button on orders that
 * can no longer be fully edited (confirmed, processing, shipped, delivered,
 * invoiced).
 */
export async function changeSalesOrderNumber(
  orderId: string,
  orderNumber: string
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.changeOrderNumber(orderId, orderNumber, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${orderId}`);
    revalidatePath('/api/sales-orders');
    revalidatePath('/operations');
  }

  return result;
}

/**
 * Update order items
 */
export async function updateSalesOrderItems(
  orderId: string,
  items: CreateSalesOrderItemDTO[]
): Promise<ActionResult<SalesOrderWithItems>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.updateItems(orderId, items, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${orderId}`);
    revalidatePath('/api/sales-orders');
  }

  return result;
}

/**
 * Soft delete a sales order
 */
export async function deleteSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.delete');
  if (!auth.ok) {
    return auth.result;
  }

  // const result = await salesOrderService.delete(id, auth.user.id);
  const result: ActionResult<SalesOrder> = await salesOrderService.delete(id, auth.user.id);

  if (result.success) {
    // Release the deleted draft's allocations: its warehouse / dealer stock and
    // its PO (Nov 12 2026). Before, a deleted draft kept them reserved. Done
    // after the delete (only drafts can be deleted, checked by the service), so
    // a refused delete never releases stock; a failure here is shown, not fatal.
    try {
      const { releaseAllocationsForCancelledOrder } = await import('../services/fulfillment-orchestration.service');
      const release = await releaseAllocationsForCancelledOrder(id);
      if (!release.success) {
        result.warning = `Order deleted, but its allocations were not released: ${release.error || 'unknown error'}`;
      } else if (release.warnings.length > 0) {
        result.warning = `Order deleted, but check the inventory: ${release.warnings.join('; ')}`;
      }
    } catch (releaseError) {
      console.error('[deleteSalesOrder] release allocations:', releaseError);
      result.warning = 'Order deleted, but its allocations could not be released. Please check the inventory.';
    }

    revalidatePath('/sales-orders');
    revalidatePath('/api/sales-orders');
    revalidatePath('/inventory');
    revalidatePath('/purchase-orders');
    revalidatePath('/operations');
  }

  return result;
}

// ============================================
// STATUS ACTIONS
// ============================================

/**
 * Submit a draft order (draft -> pending)
 */
export async function submitSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.submit(id, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * Confirm a pending order (pending -> confirmed)
 * Also creates a Purchase Order automatically for direct orders
 * Note: Inventory allocation happens when Pick Ticket is created (not here)
 *
 * skipPickTicket: the warehouse order was already picked up, so warehouse
 * allocations still 'pending' (no Pick Ticket) count as ready and are marked
 * 'allocated' once the order is confirmed.
 */
export async function confirmSalesOrder(
  id: string,
  options: { skipPickTicket?: boolean } = {}
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.approve');
  if (!auth.ok) {
    return auth.result;
  }

  const skippedWarehouseAllocationIds: string[] = [];

  // Check if all allocations are 'allocated' before confirming
  const { data: itemsWithAllocations } = await db
    .from('sales_order_items')
    .select(`
      id,
      customer_qty,
      products:product_id (item_type),
      allocations:fulfillment_allocations(id, status, quantity, fulfillment_source, purchase_order_id)
    `)
    .eq('sales_order_id', id);

  if (itemsWithAllocations && itemsWithAllocations.length > 0) {
    // Check each item has allocations
    for (const item of itemsWithAllocations) {
      // Skip service and non-inventory items (they don't need allocation), same as the drawer and validateOrderFullyAllocatedAction
      const product = (Array.isArray(item.products) ? item.products[0] : item.products) as { item_type: string | null } | null;
      if (product?.item_type === 'service' || product?.item_type === 'non_inventory') {
        continue;
      }

      // Cancelled allocations released their stock and no longer count
      const allocations = ((item.allocations as any[]) ?? []).filter((a: { status: string }) => a.status !== 'cancelled');

      if (allocations.length === 0) {
        return {
          success: false,
          error: 'Cannot confirm order. Some items have no allocations. Please allocate fulfillment sources for all items.',
        };
      }

      // Check all allocations are 'allocated' status OR have PO already linked (for manufacturer direct)
      const nonAllocated = allocations.filter((a: any) => {
        // Allocation is valid if:
        // 1. Status is 'allocated', OR
        // 2. It's manufacturer direct AND has purchase_order_id (PO already linked)
        const isAllocated = a.status === 'allocated';
        const hasPOLinked = a.fulfillment_source === 'direct' && a.purchase_order_id;
        // 3. Pick Ticket skipped for a warehouse allocation still pending
        const isSkippedWarehouse =
          options.skipPickTicket === true && a.fulfillment_source === 'gdc_inventory' && a.status === 'pending';

        if (isSkippedWarehouse) {
          skippedWarehouseAllocationIds.push(a.id);
          return false;
        }

        // Debug logging
        if (!isAllocated && !hasPOLinked) {
          console.log('❌ [confirmSalesOrder] Allocation NOT ready:', {
            id: a.id,
            status: a.status,
            fulfillment_source: a.fulfillment_source,
            purchase_order_id: a.purchase_order_id,
            isAllocated,
            hasPOLinked,
          });
        }

        return !isAllocated && !hasPOLinked;
      });
      if (nonAllocated.length > 0) {
        return {
          success: false,
          error: `Cannot confirm order. ${nonAllocated.length} allocation(s) are not yet assigned. Please assign all action buttons in the confirmation modal.`,
        };
      }

      // Check total allocated quantity matches customer quantity
      const totalAllocated = allocations.reduce((sum: number, a: any) => sum + a.quantity, 0);
      if (totalAllocated !== item.customer_qty) {
        return {
          success: false,
          error: `Cannot confirm order. Item allocated quantity (${totalAllocated}) doesn't match customer quantity (${item.customer_qty}).`,
        };
      }
    }
  }

  console.log('🔄 [confirmSalesOrder] Starting confirmation for SO:', id);

  const result = await salesOrderService.confirm(id, auth.user.id);

  console.log('📊 [confirmSalesOrder] Confirm result:', result.success ? 'SUCCESS' : 'FAILED');

  if (result.success && skippedWarehouseAllocationIds.length > 0) {
    // Stock was reserved when the allocation was created; only the status changes
    const { error: skipError } = await db
      .from('fulfillment_allocations')
      .update({ status: 'allocated', updated_at: new Date().toISOString() })
      .in('id', skippedWarehouseAllocationIds)
      .eq('status', 'pending');
    if (skipError) {
      console.error('❌ [confirmSalesOrder] Failed to mark skipped warehouse allocations:', skipError.message);
    }
  }

  if (result.success) {
    // Check if any allocations have direct fulfillment source (manufacturer)
    // Only direct orders need a supplier PO. Warehouse orders ship from our
    // own stock, so raising a PO would put a phantom order in front of the
    // supplier — and their confirmation would create a second shipment for an
    // order the warehouse is already fulfilling.

    console.log('🔍 [confirmSalesOrder] Checking for direct allocations...');

    // First get sales order item IDs
    const { data: orderItems, error: itemsError } = await db
      .from('sales_order_items')
      .select('id')
      .eq('sales_order_id', id);

    console.log('📦 [confirmSalesOrder] Order items:', orderItems?.length || 0, 'Error:', itemsError?.message || 'none');

    if (orderItems && orderItems.length > 0) {
      const itemIds = orderItems.map(item => item.id);
      console.log('🔑 [confirmSalesOrder] Item IDs:', itemIds);

      // Then check for direct allocations
      const { data: directAllocations, error: allocError } = await db
        .from('fulfillment_allocations')
        .select('id')
        .in('sales_order_item_id', itemIds)
        .eq('fulfillment_source', 'direct');

      console.log('🏭 [confirmSalesOrder] Direct allocations:', directAllocations?.length || 0, 'Error:', allocError?.message || 'none');
      console.log('📋 [confirmSalesOrder] Allocation IDs:', directAllocations?.map(a => a.id) || []);

      const hasDirectAllocations = directAllocations && directAllocations.length > 0;

      if (hasDirectAllocations) {
        console.log('✅ [confirmSalesOrder] Direct allocations found! Checking for linked POs...');

        // FIX: Check if allocations already have POs linked (Jenny's workflow)
        // If PO already exists, update it with sales_order_id instead of creating duplicate
        const { data: allocsWithDetails } = await db
          .from('fulfillment_allocations')
          .select('id, purchase_order_id')
          .in('id', directAllocations.map((a: any) => a.id));

        const linkedPOIds = allocsWithDetails
          ?.filter((a: any) => a.purchase_order_id !== null)
          .map((a: any) => a.purchase_order_id) || [];

        const hasLinkedPO = linkedPOIds.length > 0;

        if (hasLinkedPO) {
          // FIX: PO already linked - update existing PO(s) with sales_order_id
          console.log(`ℹ️ [confirmSalesOrder] Found ${linkedPOIds.length} existing PO(s) linked to allocations. Updating instead of creating new...`);

          try {
            // Update all linked POs with this sales_order_id. A PO also sold to
            // another order keeps that order's link (one PO, several orders).
            const { error: updateError } = await db
              .from('purchase_orders')
              .update({
                sales_order_id: id,
                updated_at: new Date().toISOString()
              })
              .in('id', linkedPOIds)
              .or(`sales_order_id.is.null,sales_order_id.eq.${id}`);

            if (updateError) {
              console.error('❌ [confirmSalesOrder] Failed to update linked POs:', updateError);
              // Don't fail the confirmation, just log the error
            } else {
              console.log(`✅ [confirmSalesOrder] Successfully linked ${linkedPOIds.length} existing PO(s) to Sales Order:`, id);
            }
          } catch (error) {
            console.error('❌ [confirmSalesOrder] Error updating linked POs:', error);
          }
        } else {
          // No existing PO linked - create new PO (existing behavior)
          console.log('ℹ️ [confirmSalesOrder] No existing PO linked. Creating new PO...');
          try {
            await createPurchaseOrderFromSalesOrder(id, auth.user.id);
            console.log('✅ [confirmSalesOrder] Purchase Order created successfully for Sales Order:', id);
          } catch (error) {
            console.error('❌ [confirmSalesOrder] Failed to auto-create PO for Sales Order:', id, error);
            console.error('❌ [confirmSalesOrder] Error details:', error instanceof Error ? error.message : error);
            console.error('❌ [confirmSalesOrder] Error stack:', error instanceof Error ? error.stack : 'no stack');
            // Don't fail the confirmation if PO creation fails
            // The PO can be created manually later if needed
          }
        }
      } else {
        console.log('ℹ️ [confirmSalesOrder] No direct allocations found - skipping PO creation');
      }
    } else {
      console.log('⚠️ [confirmSalesOrder] No order items found!');
    }

    console.log('🔄 [confirmSalesOrder] Revalidating paths...');
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
    revalidatePath('/purchase-orders');
    revalidatePath('/inventory');
    console.log('✅ [confirmSalesOrder] Paths revalidated');
  }

  console.log('🏁 [confirmSalesOrder] Returning result:', result.success ? 'SUCCESS' : 'FAILED');
  return result;
}

/**
 * Regenerate Purchase Order from Sales Order
 * Used when PO was deleted and needs to be recreated
 */
export async function regeneratePurchaseOrder(salesOrderId: string): Promise<ActionResult<{ poNumber: string }>> {
  const auth = await authorize('purchase_orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  // Check SO exists and is valid for PO creation
  const { data: so, error: soError } = await db
    .from('sales_orders')
    .select('id, status, order_series')
    .eq('id', salesOrderId)
    .is('deleted_at', null)
    .single();

  if (soError || !so) {
    return { success: false, error: 'Sales Order not found' };
  }

  // Validate status - must be confirmed or processing
  if (!['confirmed', 'processing'].includes(so.status)) {
    return { success: false, error: 'Sales Order must be confirmed or processing to create a PO' };
  }

  // Check if there are any 'direct' allocations (manufacturer fulfillment)
  // First get sales order item IDs
  const { data: orderItems } = await db
    .from('sales_order_items')
    .select('id')
    .eq('sales_order_id', salesOrderId);

  if (!orderItems || orderItems.length === 0) {
    return { success: false, error: 'No items found in this Sales Order' };
  }

  const itemIds = orderItems.map(item => item.id);

  // Then check for direct allocations
  const { data: directAllocations } = await db
    .from('fulfillment_allocations')
    .select('id')
    .in('sales_order_item_id', itemIds)
    .eq('fulfillment_source', 'direct');

  if (!directAllocations || directAllocations.length === 0) {
    return {
      success: false,
      error: 'No manufacturer (direct) allocations found. Purchase Orders are only created for direct manufacturer fulfillment.'
    };
  }

  // Check if PO already exists for this SO
  const { data: existingPO } = await db
    .from('purchase_orders')
    .select('id, po_number')
    .eq('sales_order_id', salesOrderId)
    .is('deleted_at', null)
    .single();

  if (existingPO) {
    return { success: false, error: `Purchase Order ${existingPO.po_number} already exists for this Sales Order` };
  }

  try {
    await createPurchaseOrderFromSalesOrder(salesOrderId, auth.user.id);

    // Get the created PO number
    const { data: newPO } = await db
      .from('purchase_orders')
      .select('po_number')
      .eq('sales_order_id', salesOrderId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${salesOrderId}`);
    revalidatePath('/purchase-orders');

    return {
      success: true,
      data: { poNumber: newPO?.po_number || 'Unknown' }
    };
  } catch (error) {
    console.error('Failed to regenerate PO:', error);
    return { success: false, error: 'Failed to create Purchase Order' };
  }
}

/**
 * Helper: Create Purchase Order from Sales Order
 */
async function createPurchaseOrderFromSalesOrder(
  salesOrderId: string,
  userId: string
): Promise<void> {
  console.log('🔄 Creating PO from Sales Order:', salesOrderId);

  // Get the sales order with items
  const soResult = await salesOrderService.getById(salesOrderId);
  if (!soResult.success || !soResult.data) {
    throw new Error('Failed to get sales order');
  }

  const salesOrder = soResult.data;

  // Get all sales order item IDs
  const itemIds = salesOrder.items.map(item => item.id);

  if (itemIds.length === 0) {
    console.log('ℹ️ No items in sales order, skipping PO creation');
    return;
  }

  // Get ONLY 'direct' fulfillment allocations (manufacturer orders)
  const { data: directAllocations, error: allocError } = await db
    .from('fulfillment_allocations')
    .select('id, sales_order_item_id, quantity, container_qty, notes')
    .in('sales_order_item_id', itemIds)
    .eq('fulfillment_source', 'direct');

  if (allocError) {
    console.error('❌ Error fetching direct allocations:', allocError);
    throw new Error('Failed to fetch direct allocations');
  }

  if (!directAllocations || directAllocations.length === 0) {
    console.log('ℹ️ No direct allocations found, skipping PO creation');
    return;
  }

  console.log(`📦 Found ${directAllocations.length} direct allocation(s)`);

  // Get sales order items data
  const { data: soItems, error: soItemsError } = await db
    .from('sales_order_items')
    .select('id, product_id, sku, description, unit_price')
    .in('id', directAllocations.map(a => a.sales_order_item_id));

  if (soItemsError) {
    console.error('❌ Error fetching sales order items:', soItemsError);
    throw new Error('Failed to fetch sales order items');
  }

  // Create map of SO item ID -> SO item data
  const soItemsMap = new Map(soItems?.map(item => [item.id, item]) || []);

  // Get product IDs from SO items
  const productIds = soItems?.map(item => item.product_id).filter(Boolean) || [];

  // Get products with supplier info
  const { data: products, error: productsError } = await db
    .from('products')
    .select('id, supplier_id, name')
    .in('id', productIds);

  if (productsError) {
    console.error('❌ Error fetching products:', productsError);
  }

  // Create map of product ID -> supplier ID
  const productSupplierMap = new Map(products?.map(p => [p.id, p.supplier_id]) || []);

  // Get all unique supplier IDs
  const supplierIds = Array.from(new Set(
    products?.map(p => p.supplier_id).filter(Boolean) || []
  )) as string[];

  // Get supplier details
  const { data: suppliers, error: suppliersError } = await db
    .from('suppliers')
    .select('id, name, primary_contact_name')
    .in('id', supplierIds);

  if (suppliersError) {
    console.error('❌ Error fetching suppliers:', suppliersError);
  }

  // Create map of supplier ID -> supplier data
  const suppliersMap = new Map(suppliers?.map(s => [s.id, s]) || []);

  // Group allocations by supplier
  const allocationsBySupplier = new Map<string | null, typeof directAllocations>();

  for (const allocation of directAllocations) {
    const soItem = soItemsMap.get(allocation.sales_order_item_id);
    const supplierId = soItem?.product_id ? productSupplierMap.get(soItem.product_id) || null : null;

    if (!allocationsBySupplier.has(supplierId)) {
      allocationsBySupplier.set(supplierId, []);
    }
    allocationsBySupplier.get(supplierId)!.push(allocation);
  }

  console.log(`🏢 Creating PO(s) for ${allocationsBySupplier.size} supplier(s)`);

  // Create PO for each supplier
  let supplierIndex = 0;
  for (const [supplierId, allocations] of allocationsBySupplier) {
    const supplier = supplierId ? suppliersMap.get(supplierId) : null;

    console.log(`📝 Creating PO for supplier: ${supplier?.name || 'Unknown'} (${allocations.length} item(s))`);

    // Extract number from SO number and create matching PO number
    // C-SO-2600052 → PO-2600052
    // C-SO2600057 → PO-2600057
    // Prefixes from Settings > Document Numbers (Dec 10 2026; was hardcoded C-SO- → PO-)
    // const soNumberPart = salesOrder.orderNumber.replace(/^C-?SO-?/i, '');
    // If multiple suppliers, append suffix like -A, -B, etc.
    const suffix = allocationsBySupplier.size > 1 ? `-${String.fromCharCode(65 + supplierIndex)}` : '';
    // const desiredPoNumber = `PO-${soNumberPart}${suffix}`;
    const desiredPoNumber = `${await deriveDocumentNumber(salesOrder.orderNumber, 'sales_order', 'purchase_order')}${suffix}`;

    // Check if PO number already exists
    const { data: existingPo } = await db
      .from('purchase_orders')
      .select('id')
      .eq('po_number', desiredPoNumber)
      .maybeSingle();

    let poNumber: string;
    if (existingPo) {
      // PO number exists, generate auto number
      const { data: autoPoNumber, error: poNumberError } = await db.rpc('generate_po_number');
      if (poNumberError || !autoPoNumber) {
        console.error('❌ Failed to generate PO number:', poNumberError);
        supplierIndex++;
        continue;
      }
      poNumber = autoPoNumber;
      console.log(`ℹ️ PO number ${desiredPoNumber} already exists, using auto-generated: ${poNumber}`);
    } else {
      poNumber = desiredPoNumber;
      console.log(`✅ Using SO-matched PO number: ${poNumber}`);
    }

    supplierIndex++;

    // Create PO items from allocations (use allocation quantity, not full SO item quantity)
    const poItems = allocations.map((allocation, index) => {
      const soItem = soItemsMap.get(allocation.sales_order_item_id);

      return {
        productId: soItem?.product_id || null,
        sku: soItem?.sku || '',
        description: soItem?.description || '',
        quantityOrdered: allocation.container_qty || allocation.quantity, // Use container_qty if available
        unitCode: 'EA',
        unitPrice: soItem?.unit_price || 0,
        taxRate: 0,
        sortOrder: index,
        allocationId: allocation.id,
        notes: allocation.notes,
      };
    });

    // Calculate totals
    const subtotal = poItems.reduce((sum, item) => sum + (item.unitPrice * item.quantityOrdered), 0);

    // Combine notes from all allocations
    const combinedNotes = allocations
      .filter(a => a.notes)
      .map(a => a.notes)
      .join('\n---\n');

    // Create the PO
    const { data: newPO, error } = await db
      .from('purchase_orders')
      .insert({
        po_number: poNumber,
        sales_order_id: salesOrderId,
        po_date: new Date().toISOString().split('T')[0],
        expected_delivery_date: salesOrder.requestedDeliveryDate
          ? new Date(salesOrder.requestedDeliveryDate).toISOString().split('T')[0]
          : null,
        status: 'draft',
        currency_code: salesOrder.currencyCode || 'USD',
        warehouse_id: salesOrder.warehouseId,
        order_series: salesOrder.orderSeries || null, // Without it the PO shows in no GDC tab
        subtotal: subtotal,
        tax_total: 0,
        shipping_cost: 0,
        grand_total: subtotal,
        vendor_address_street: '',
        vendor_address_city: '',
        vendor_address_state: '',
        vendor_address_postal_code: '',
        vendor_address_country: 'USA',
        ship_to_address_street: salesOrder.shippingAddressStreet || '',
        ship_to_address_city: salesOrder.shippingAddressCity || '',
        ship_to_address_state: salesOrder.shippingAddressState || '',
        ship_to_address_postal_code: salesOrder.shippingAddressPostalCode || '',
        ship_to_address_country: salesOrder.shippingAddressCountry || 'USA',
        internal_notes: `Auto-created from SO: ${salesOrder.orderNumber}${combinedNotes ? '\n\nAllocation Notes:\n' + combinedNotes : ''}`,
        created_by: userId,
        updated_by: userId,
      })
      .select('id')
      .single();

    if (error) {
      console.error('❌ Failed to create PO:', error);
      continue;
    }

    console.log(`✅ PO created: ${poNumber} (ID: ${newPO.id})`);

    // Create PO items
    if (newPO && poItems.length > 0) {
      const poItemsToInsert = poItems.map(item => ({
        purchase_order_id: newPO.id,
        product_id: item.productId || null,
        sku: item.sku,
        description: item.description,
        quantity_ordered: item.quantityOrdered,
        quantity_received: 0,
        unit_code: item.unitCode,
        unit_price: item.unitPrice,
        tax_rate: item.taxRate,
        line_total: item.unitPrice * item.quantityOrdered,
        sort_order: item.sortOrder,
        supplier_id: supplierId || null,
        supplier_name: supplier?.name || null,
      }));

      const { error: itemsError } = await db
        .from('purchase_order_items')
        .insert(poItemsToInsert);

      if (itemsError) {
        console.error('❌ Failed to create PO items:', itemsError);
      } else {
        console.log(`✅ Created ${poItemsToInsert.length} PO item(s)`);
      }
    }
  }

  console.log('✅ PO creation complete');
}

/**
 * Create Purchase Order from a single allocation
 * Used when clicking "Create PO" button in modal
 */
export async function createPurchaseOrderFromAllocation(
  salesOrderId: string,
  allocationId: string
): Promise<ActionResult<{ poNumber: string; poId: string }>> {
  const auth = await authorize('purchase_orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    console.log('🔄 [createPurchaseOrderFromAllocation] Creating PO from allocation:', allocationId);

    // Get the allocation with details
    const { data: allocation, error: allocError } = await db
      .from('fulfillment_allocations')
      .select('id, sales_order_item_id, quantity, container_qty, notes')
      .eq('id', allocationId)
      .eq('fulfillment_source', 'direct')
      .single();

    if (allocError || !allocation) {
      return { success: false, error: 'Allocation not found or not a direct allocation' };
    }

    // Get sales order item
    const { data: soItem, error: soItemError } = await db
      .from('sales_order_items')
      .select('id, product_id, sku, description, unit_price, sales_order_id')
      .eq('id', allocation.sales_order_item_id)
      .single();

    if (soItemError || !soItem) {
      return { success: false, error: 'Sales order item not found' };
    }

    // Get sales order
    const { data: salesOrder, error: soError } = await db
      .from('sales_orders')
      .select('order_number, customer_id, currency_code, warehouse_id, shipping_address_street, shipping_address_city, shipping_address_state, shipping_address_postal_code, shipping_address_country, requested_delivery_date, order_series')
      .eq('id', salesOrderId)
      .single();

    if (soError || !salesOrder) {
      return { success: false, error: 'Sales order not found' };
    }

    // Get product with supplier
    let supplierId: string | null = null;
    let supplierName: string | null = null;

    if (soItem.product_id) {
      const { data: product } = await db
        .from('products')
        .select('supplier_id, suppliers(name)')
        .eq('id', soItem.product_id)
        .single();

      if (product) {
        supplierId = product.supplier_id;
        const supplier = product.suppliers as any;
        supplierName = supplier?.name || null;
      }
    }

    // Generate PO number
    const { data: poNumber, error: poNumberError } = await db.rpc('generate_po_number');
    if (poNumberError || !poNumber) {
      return { success: false, error: 'Failed to generate PO number' };
    }

    console.log('📝 [createPurchaseOrderFromAllocation] Creating PO:', poNumber);

    // Calculate total
    const quantity = allocation.container_qty || allocation.quantity;
    const subtotal = soItem.unit_price * quantity;

    // Create PO
    const { data: newPO, error: poError } = await db
      .from('purchase_orders')
      .insert({
        po_number: poNumber,
        sales_order_id: salesOrderId,
        po_date: new Date().toISOString().split('T')[0],
        expected_delivery_date: salesOrder.requested_delivery_date
          ? new Date(salesOrder.requested_delivery_date).toISOString().split('T')[0]
          : null,
        status: 'draft',
        currency_code: salesOrder.currency_code || 'USD',
        warehouse_id: salesOrder.warehouse_id,
        order_series: salesOrder.order_series || null, // Copy order series from SO for Operations Dashboard tracking
        subtotal: subtotal,
        tax_total: 0,
        shipping_cost: 0,
        grand_total: subtotal,
        vendor_address_street: '',
        vendor_address_city: '',
        vendor_address_state: '',
        vendor_address_postal_code: '',
        vendor_address_country: 'USA',
        ship_to_address_street: salesOrder.shipping_address_street || '',
        ship_to_address_city: salesOrder.shipping_address_city || '',
        ship_to_address_state: salesOrder.shipping_address_state || '',
        ship_to_address_postal_code: salesOrder.shipping_address_postal_code || '',
        ship_to_address_country: salesOrder.shipping_address_country || 'USA',
        internal_notes: `Auto-created from SO: ${salesOrder.order_number} (Allocation: ${allocationId})${allocation.notes ? '\n\nNotes: ' + allocation.notes : ''}`,
        created_by: auth.user.id,
        updated_by: auth.user.id,
      })
      .select('id')
      .single();

    if (poError || !newPO) {
      console.error('❌ Failed to create PO:', poError);
      return { success: false, error: 'Failed to create Purchase Order' };
    }

    console.log('✅ [createPurchaseOrderFromAllocation] PO created:', poNumber);

    // Create PO item
    const { error: itemError } = await db
      .from('purchase_order_items')
      .insert({
        purchase_order_id: newPO.id,
        product_id: soItem.product_id || null,
        sku: soItem.sku,
        description: soItem.description,
        quantity_ordered: quantity,
        quantity_received: 0,
        unit_code: 'EA',
        unit_price: soItem.unit_price,
        tax_rate: 0,
        line_total: subtotal,
        sort_order: 0,
        supplier_id: supplierId,
        supplier_name: supplierName,
      });

    if (itemError) {
      console.error('❌ Failed to create PO item:', itemError);
      return { success: false, error: 'Failed to create PO item' };
    }

    console.log('✅ [createPurchaseOrderFromAllocation] PO item created');

    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${newPO.id}`);

    return {
      success: true,
      data: { poNumber, poId: newPO.id },
    };
  } catch (error) {
    console.error('❌ [createPurchaseOrderFromAllocation] Error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create Purchase Order',
    };
  }
}

/**
 * Create a single Purchase Order from multiple allocations (for manufacturer/direct allocations)
 */
export async function createPurchaseOrderFromMultipleAllocations(
  salesOrderId: string,
  allocationIds: string[]
): Promise<ActionResult<{ poNumber: string; poId: string }>> {
  const auth = await authorize('purchase_orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    console.log('🔄 [createPurchaseOrderFromMultipleAllocations] Creating PO from allocations:', allocationIds);

    if (allocationIds.length === 0) {
      return { success: false, error: 'No allocations provided' };
    }

    // Get all allocations with details
    const { data: allocations, error: allocError } = await db
      .from('fulfillment_allocations')
      .select('id, sales_order_item_id, quantity, container_qty, notes, purchase_order_id')
      .in('id', allocationIds)
      .eq('fulfillment_source', 'direct');

    if (allocError || !allocations || allocations.length === 0) {
      return { success: false, error: 'Allocations not found or not direct allocations' };
    }

    // Filter out allocations that already have a PO linked
    const allocationsWithoutPO = allocations.filter(a => !a.purchase_order_id);
    const allocationsWithPO = allocations.filter(a => a.purchase_order_id);

    if (allocationsWithPO.length > 0) {
      console.log(`⚠️ [createPurchaseOrderFromMultipleAllocations] ${allocationsWithPO.length} allocation(s) already have PO linked, skipping them`);
    }

    // If all allocations already have POs, return error
    if (allocationsWithoutPO.length === 0) {
      return {
        success: false,
        error: 'All selected allocations already have Purchase Orders linked. No new PO needed.',
      };
    }

    // Use only allocations without existing POs
    const allocationsToProcess = allocationsWithoutPO;

    // Get sales order items for all allocations
    const soItemIds = allocationsToProcess.map(a => a.sales_order_item_id);
    const { data: soItems, error: soItemsError } = await db
      .from('sales_order_items')
      .select('id, product_id, sku, description, unit_price, sales_order_id')
      .in('id', soItemIds);

    if (soItemsError || !soItems || soItems.length === 0) {
      return { success: false, error: 'Sales order items not found' };
    }

    // Get sales order
    const { data: salesOrder, error: soError } = await db
      .from('sales_orders')
      .select('order_number, customer_id, currency_code, warehouse_id, shipping_address_street, shipping_address_city, shipping_address_state, shipping_address_postal_code, shipping_address_country, requested_delivery_date, order_series')
      .eq('id', salesOrderId)
      .single();

    if (soError || !salesOrder) {
      return { success: false, error: 'Sales order not found' };
    }

    // Get product IDs to fetch suppliers
    const productIds = soItems.map(item => item.product_id).filter(Boolean) as string[];
    const { data: products } = await db
      .from('products')
      .select('id, supplier_id, suppliers(name)')
      .in('id', productIds);

    const productMap = new Map(products?.map(p => [p.id, p]) || []);

    // Generate PO number
    const { data: poNumber, error: poNumberError } = await db.rpc('generate_po_number');
    if (poNumberError || !poNumber) {
      return { success: false, error: 'Failed to generate PO number' };
    }

    console.log('📝 [createPurchaseOrderFromMultipleAllocations] Creating PO:', poNumber);

    // Calculate combined total
    let combinedSubtotal = 0;
    const poItemsData: any[] = [];

    allocationsToProcess.forEach((allocation, index) => {
      const soItem = soItems.find(si => si.id === allocation.sales_order_item_id);
      if (!soItem) return;

      const quantity = allocation.container_qty || allocation.quantity;
      const lineTotal = soItem.unit_price * quantity;
      combinedSubtotal += lineTotal;

      const product = soItem.product_id ? productMap.get(soItem.product_id) : null;
      const supplierId = product?.supplier_id || null;
      const supplierName = (product?.suppliers as any)?.name || null;

      poItemsData.push({
        product_id: soItem.product_id || null,
        sku: soItem.sku,
        description: soItem.description,
        quantity_ordered: quantity,
        quantity_received: 0,
        unit_code: 'EA',
        unit_price: soItem.unit_price,
        tax_rate: 0,
        line_total: lineTotal,
        sort_order: index,
        supplier_id: supplierId,
        supplier_name: supplierName,
      });
    });

    // Combine notes from all allocations
    const allNotes = allocationsToProcess
      .map(a => a.notes)
      .filter(Boolean)
      .join('\n');

    // Create PO
    const { data: newPO, error: poError } = await db
      .from('purchase_orders')
      .insert({
        po_number: poNumber,
        sales_order_id: salesOrderId,
        po_date: new Date().toISOString().split('T')[0],
        expected_delivery_date: salesOrder.requested_delivery_date
          ? new Date(salesOrder.requested_delivery_date).toISOString().split('T')[0]
          : null,
        status: 'draft',
        currency_code: salesOrder.currency_code || 'USD',
        warehouse_id: salesOrder.warehouse_id,
        order_series: salesOrder.order_series || null, // Copy order series from SO for Operations Dashboard tracking
        subtotal: combinedSubtotal,
        tax_total: 0,
        shipping_cost: 0,
        grand_total: combinedSubtotal,
        vendor_address_street: '',
        vendor_address_city: '',
        vendor_address_state: '',
        vendor_address_postal_code: '',
        vendor_address_country: 'USA',
        ship_to_address_street: salesOrder.shipping_address_street || '',
        ship_to_address_city: salesOrder.shipping_address_city || '',
        ship_to_address_state: salesOrder.shipping_address_state || '',
        ship_to_address_postal_code: salesOrder.shipping_address_postal_code || '',
        ship_to_address_country: salesOrder.shipping_address_country || 'USA',
        internal_notes: `Auto-created from SO: ${salesOrder.order_number} (${allocationsToProcess.length} items)${allNotes ? '\n\nNotes: ' + allNotes : ''}`,
        created_by: auth.user.id,
        updated_by: auth.user.id,
      })
      .select('id')
      .single();

    if (poError || !newPO) {
      console.error('❌ Failed to create PO:', poError);
      return { success: false, error: 'Failed to create Purchase Order' };
    }

    console.log('✅ [createPurchaseOrderFromMultipleAllocations] PO created:', poNumber);

    // Create all PO items
    const poItemsWithPOId = poItemsData.map(item => ({
      ...item,
      purchase_order_id: newPO.id,
    }));

    const { error: itemsError } = await db
      .from('purchase_order_items')
      .insert(poItemsWithPOId);

    if (itemsError) {
      console.error('❌ Failed to create PO items:', itemsError);
      return { success: false, error: 'Failed to create PO items' };
    }

    console.log(`✅ [createPurchaseOrderFromMultipleAllocations] ${poItemsData.length} PO items created`);

    // Update allocations to link them to the new PO and set status to 'allocated'
    const allocationIdsToUpdate = allocationsToProcess.map(a => a.id);
    const { error: updateAllocError } = await db
      .from('fulfillment_allocations')
      .update({
        purchase_order_id: newPO.id,
        status: 'allocated',
        updated_at: new Date().toISOString(),
      })
      .in('id', allocationIdsToUpdate);

    if (updateAllocError) {
      console.error('❌ Failed to update allocations with PO link:', updateAllocError);
      // Don't fail the whole operation, PO is already created
    } else {
      console.log(`✅ [createPurchaseOrderFromMultipleAllocations] ${allocationIdsToUpdate.length} allocations linked to PO`);
    }

    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${newPO.id}`);
    revalidatePath('/sales-orders');

    return {
      success: true,
      data: { poNumber, poId: newPO.id },
    };
  } catch (error) {
    console.error('❌ [createPurchaseOrderFromMultipleAllocations] Error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create Purchase Order',
    };
  }
}

/**
 * Start processing an order (confirmed -> processing)
 */
export async function processSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.process(id, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * Ship an order (processing -> shipped)
 */
export async function shipSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.ship(id, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * Deliver an order (shipped -> delivered)
 */
export async function deliverSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.deliver(id, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * Cancel an order
 * If warehouse fulfillment, deallocates inventory
 */
/**
 * Close out an order once it is invoiced in QuickBooks (Ankur, Nov 5 2026).
 * Manual control; a QuickBooks webhook can do the same later.
 */
export async function markSalesOrderInvoiced(
  id: string,
  details: { invoicedAt?: string | null; qboInvoiceNumber?: string | null } = {}
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.approve');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.markInvoiced(id, details, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * Undo "Mark as Invoiced": the order goes back to its previous status
 */
export async function reopenInvoicedSalesOrder(id: string): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.approve');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await salesOrderService.reopenInvoiced(id, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
  }

  return result;
}

/**
 * What "Mark as Shipped" would do (read only): tires that leave each
 * location, lines not touched, and reasons it is refused.
 */
export async function getManualShipPlan(
  id: string
): Promise<ActionResult<import('../services/fulfillment-orchestration.service').ManualShipPlan>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const { planManualShip } = await import('../services/fulfillment-orchestration.service');
  const plan = await planManualShip(id);
  if (!plan.success || !plan.data) {
    return { success: false, error: plan.error || 'Could not check the order' };
  }
  return { success: true, data: plan.data };
}

/**
 * Manual "Mark as Shipped" (Ankur, Nov 24 2026 call): the order left with the
 * broker's carrier. Reserved tires leave their warehouse / dealer location and
 * the ship date is saved.
 */
export async function markSalesOrderShipped(
  id: string,
  details: { shippedAt?: string | null } = {}
): Promise<ActionResult<{ shippedUnits: number }>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const { shipSalesOrderAllocationsManually } = await import('../services/fulfillment-orchestration.service');
  const result = await salesOrderService.markShippedManually(id, details, auth.user.id, shipSalesOrderAllocationsManually);
  if (!result.success || !result.data) {
    return { success: false, error: result.error || 'Could not mark the order shipped' };
  }

  revalidatePath('/sales-orders');
  revalidatePath(`/sales-orders/${id}`);
  revalidatePath('/inventory');
  revalidatePath('/operations');
  revalidatePath('/pick-tickets');

  const response: ActionResult<{ shippedUnits: number }> = {
    success: true,
    data: { shippedUnits: result.data.shippedUnits },
  };
  if (result.data.warnings.length > 0) {
    response.warning = result.data.warnings.join('; ');
  }
  return response;
}

export async function cancelSalesOrder(
  id: string,
  reason?: string
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.delete');
  if (!auth.ok) {
    return auth.result;
  }

  // Get the SO first to check if we need to deallocate
  const soResult = await salesOrderService.getById(id);
  if (!soResult.success || !soResult.data) {
    return { success: false, error: 'Sales order not found' };
  }

  const salesOrder = soResult.data;

  // // Only deallocate if order was confirmed and has warehouse
  // if (salesOrder.status === 'confirmed' && salesOrder.warehouseId) {
  //   await deallocateInventoryForSalesOrder(salesOrder, auth.user.id);
  // }
  //
  // (Old, before Nov 12 2026: allocations stayed "allocated" on a cancelled
  // order, so their warehouse / dealer stock stayed reserved and their PO stayed
  // sold - MWI C-SO2600038. Stock was also released before checking that the
  // order may be cancelled at all.)

  // Shipped / delivered / invoiced / cancelled orders cannot be cancelled:
  // check first, so no stock is released for a cancel that is then refused
  if (!ORDER_STATUS_TRANSITIONS[salesOrder.status]?.includes('cancelled')) {
    return { success: false, error: `Cannot cancel order in ${salesOrder.status} status` };
  }

  // 1. Release every open allocation: its own warehouse / dealer stock, and its PO
  const { releaseAllocationsForCancelledOrder } = await import('../services/fulfillment-orchestration.service');
  const release = await releaseAllocationsForCancelledOrder(id);
  if (!release.success) {
    return { success: false, error: release.error || 'Could not release the order allocations' };
  }

  // 2. Lines without any allocation: old way, as before (confirmed orders with a warehouse)
  if (salesOrder.status === 'confirmed' && salesOrder.warehouseId) {
    const linesWithoutAllocations = salesOrder.items.filter((item) => !release.itemIdsWithAllocations.has(item.id));
    if (linesWithoutAllocations.length > 0) {
      await deallocateInventoryForSalesOrder({ ...salesOrder, items: linesWithoutAllocations }, auth.user.id);
    }
  }

  const result: ActionResult<SalesOrder> = await salesOrderService.cancel(id, reason, auth.user.id);

  if (result.success) {
    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${id}`);
    revalidatePath('/inventory');
    revalidatePath('/purchase-orders');
    revalidatePath('/operations');
    if (release.warnings.length > 0) {
      result.warning = `Order cancelled, but check the inventory: ${release.warnings.join('; ')}`;
    }
  }

  return result;
}

/**
 * Helper: Deallocate inventory for cancelled Sales Order
 */
async function deallocateInventoryForSalesOrder(
  salesOrder: SalesOrderWithItems,
  userId: string
): Promise<void> {
  const { inventoryService } = await import('@/features/inventory/services/inventory.service');

  const reference = {
    type: 'sales_order',
    id: salesOrder.id,
    number: salesOrder.orderNumber,
  };

  for (const item of salesOrder.items) {
    if (!item.productId) {
      continue;
    }

    try {
      await inventoryService.deallocateByProductLocation(
        item.productId,
        salesOrder.warehouseId!,
        item.quantity,
        userId,
        reference
      );
    } catch (error) {
      // Log but don't fail - best effort deallocation
      console.error(`Failed to deallocate ${item.sku}:`, error);
    }
  }
}

// ============================================
// UTILITY ACTIONS
// ============================================

/**
 * Get order counts by status
 */
export async function getSalesOrderStatusCounts(): Promise<ActionResult<Record<OrderStatus, number>>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  return salesOrderService.getStatusCounts();
}

/**
 * Get the next order number
 */
export async function getNextOrderNumber(): Promise<ActionResult<string>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  return salesOrderService.getNextOrderNumber();
}

/**
 * Get customer addresses for auto-fill
 * Uses the customer module's service for addresses
 */
export async function getCustomerAddresses(customerId: string): Promise<ActionResult<{
  billing: {
    street: string | null;
    city: string | null;
    state: string | null;
    postalCode: string | null;
    country: string | null;
  };
  shipping: {
    street: string | null;
    city: string | null;
    state: string | null;
    postalCode: string | null;
    country: string | null;
  };
}>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  // Import customer service to fetch addresses
  const { customerService } = await import('@/features/customers/services');
  return customerService.getAddresses(customerId);
}

/**
 * Get product price for auto-fill (uses price matrix based on customer channel)
 *
 * @param productId - Product ID
 * @param customerId - Customer ID (optional - if provided, uses price matrix)
 * @param quantity - Quantity (optional - for quantity-based pricing tiers)
 */
export async function getProductPrice(
  productId: string,
  customerId?: string,
  quantity: number = 1
): Promise<ActionResult<{
  sku: string;
  name: string;
  description: string | null;
  unitPrice: number;
  priceSource: 'matrix' | 'base';
}>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    // Get product info
    const { data: product, error: productError } = await db
      .from('products')
      .select('sku, name, description, base_price')
      .eq('id', productId)
      .eq('status', 'active')
      .is('deleted_at', null)
      .single();

    if (productError) {
      throw new Error(`Failed to fetch product: ${productError.message}`);
    }

    let unitPrice = product.base_price;
    let priceSource: 'matrix' | 'base' = 'base';

    // If customerId provided, try to get price from price matrix
    if (customerId) {
      // Get customer's channel
      const { data: customer, error: customerError } = await db
        .from('customers')
        .select('channel')
        .eq('id', customerId)
        .is('deleted_at', null)
        .single();

      if (!customerError && customer?.channel) {
        // Look up price in price matrix (RPC returns array)
        const { data: priceData, error: priceError } = await db.rpc('get_product_price', {
          p_product_id: productId,
          p_channel: customer.channel,
          p_quantity: quantity,
        });

        // priceData is an array - get first result
        const matrixPrice = Array.isArray(priceData) ? priceData[0] : priceData;

        if (!priceError && matrixPrice && matrixPrice.price > 0) {
          unitPrice = matrixPrice.price;
          priceSource = 'matrix';
        }
      }
    }

    return {
      success: true,
      data: {
        sku: product.sku,
        name: product.name,
        description: product.description,
        unitPrice,
        priceSource,
      },
    };
  } catch (error) {
    console.error('getProductPrice error:', error);
    return {
      success: false,
      error: 'Failed to fetch product price',
    };
  }
}

/**
 * Get master data for sales order form
 * Uses customer module for customer data
 */
export async function getSalesOrderMasterData(): Promise<ActionResult<{
  customers: Array<{
    id: string;
    code: string;
    name: string;
    email: string | null;
    phone: string | null;
  }>;
  products: Array<{
    id: string;
    sku: string;
    name: string;
    description: string | null;
    unitPrice: number;
    itemType: 'inventory' | 'non_inventory' | 'service';
  }>;
  warehouses: Array<{
    id: string;
    code: string;
    name: string;
  }>;
  salesReps: Array<{
    id: string;
    name: string;
    email: string;
  }>;
}>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    // Import customer service to fetch customers
    const { customerService } = await import('@/features/customers/services');

    // Fetch all master data in parallel
    const [customersResult, productsResult, warehousesResult, usersResult] = await Promise.all([
      customerService.getForDropdown(),
      db.from('products')
        .select('id, sku, name, description, base_price, item_type')
        .eq('status', 'active')
        .eq('is_sellable', true)
        .is('deleted_at', null)
        .order('name'),
      db.from('locations')
        .select('id, location_code, name')
        .eq('is_active', true)
        .eq('location_type', 'warehouse')  // Only show actual warehouses, not drop_ship
        .is('deleted_at', null)
        .order('name'),
      db.from('users')
        .select('id, first_name, last_name, email')
        .eq('status', 'active')
        .is('deleted_at', null)
        .order('first_name'),
    ]);

    if (!customersResult.success) {throw new Error(customersResult.error);}
    if (productsResult.error) {throw productsResult.error;}
    if (warehousesResult.error) {throw warehousesResult.error;}
    if (usersResult.error) {throw usersResult.error;}

    return {
      success: true,
      data: {
        customers: (customersResult.data || []).map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          email: c.email,
          phone: c.phone,
        })),
        products: (productsResult.data || []).map((p) => ({
          id: p.id,
          sku: p.sku,
          name: p.name,
          description: p.description,
          unitPrice: p.base_price,
          itemType: (p.item_type as 'inventory' | 'non_inventory' | 'service') || 'inventory',
        })),
        warehouses: (warehousesResult.data || []).map((w) => ({
          id: w.id,
          code: w.location_code,
          name: w.name,
        })),
        salesReps: (usersResult.data || []).map((u) => ({
          id: u.id,
          name: `${u.first_name} ${u.last_name}`,
          email: u.email,
        })),
      },
    };
  } catch (error) {
    console.error('getSalesOrderMasterData error:', error);
    return {
      success: false,
      error: 'Failed to fetch master data',
    };
  }
}

// ============================================
// CREDIT HOLD ACTIONS
// ============================================

/**
 * Release credit hold on a sales order
 * Finance only - requires sales_orders.release_hold permission
 */
export async function releaseSalesOrderHold(
  orderId: string,
  note?: string
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('sales_orders.release_hold');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    // Get current order
    const { data: order, error: orderError } = await db
      .from('sales_orders')
      .select('id, credit_status, order_number')
      .eq('id', orderId)
      .is('deleted_at', null)
      .single();

    if (orderError || !order) {
      return { success: false, error: 'Sales order not found' };
    }

    if (order.credit_status !== 'hold') {
      return { success: false, error: 'Order is not on credit hold' };
    }

    // Update credit_status to 'ok'
    const { data: updatedOrder, error: updateError } = await db
      .from('sales_orders')
      .update({
        credit_status: 'ok',
        updated_by: auth.user.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId)
      .select()
      .single();

    if (updateError) {
      throw updateError;
    }

    // Record the release on the pending credit_release approval event
    const decidedAt = new Date().toISOString();
    const decisionNote = note || 'Credit hold released by finance';
    const { data: decidedEvents, error: approvalError } = await db
      .from('approval_events')
      .update({
        status: 'approved',
        decided_by: auth.user.id,
        decided_at: decidedAt,
        decision_note: decisionNote,
        updated_at: decidedAt,
      })
      .eq('subject_type', 'sales_order')
      .eq('subject_id', orderId)
      .eq('event_type', 'credit_release')
      .eq('status', 'pending')
      .select('id');

    if (approvalError) {
      console.error('Failed to record credit hold release:', approvalError);
    } else if (!decidedEvents || decidedEvents.length === 0) {
      // Holds placed before the pending event was logged correctly have no
      // pending row; record the release as its own approved event.
      const { error: insertError } = await db.from('approval_events').insert({
        event_type: 'credit_release',
        subject_type: 'sales_order',
        subject_id: orderId,
        status: 'approved',
        requested_by: auth.user.id,
        requested_at: decidedAt,
        decided_by: auth.user.id,
        decided_at: decidedAt,
        reason: 'Credit hold (no pending request was recorded)',
        decision_note: decisionNote,
      });
      if (insertError) {
        console.error('Failed to record credit hold release:', insertError);
      }
    }

    auditService.logUpdate(
      'sales_orders',
      'SalesOrder',
      orderId,
      { creditStatus: 'hold' },
      { creditStatus: 'ok', note: decisionNote },
      { userId: auth.user.id },
      `Released credit hold on sales order: ${order.order_number}`
    ).catch((err) => {
      console.error('Failed to log credit hold release audit:', err);
    });

    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${orderId}`);

    return {
      success: true,
      data: updatedOrder as SalesOrder,
    };
  } catch (error) {
    console.error('releaseSalesOrderHold error:', error);
    return {
      success: false,
      error: 'Failed to release credit hold',
    };
  }
}

/**
 * Get sales orders on credit hold
 */
export async function getSalesOrdersOnHold(): Promise<ActionResult<SalesOrderListItem[]>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const { data, error } = await db
      .from('sales_orders')
      .select(`
        id,
        order_number,
        customer_id,
        customers!inner (name),
        order_date,
        requested_delivery_date,
        status,
        credit_status,
        product_source,
        grand_total,
        currency_code,
        order_series,
        created_at
      `)
      .eq('credit_status', 'hold')
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) {
      throw error;
    }

    const orders: SalesOrderListItem[] = (data || []).map((row) => ({
      id: row.id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
      customerName: (row.customers as unknown as { name: string } | null)?.name || 'Unknown',
      orderDate: row.order_date,
      requestedDeliveryDate: row.requested_delivery_date,
      status: row.status as OrderStatus,
      creditStatus: row.credit_status as 'ok' | 'hold',
      // Matches the repository mapper, which defaults a null source to direct
      productSource: row.product_source || 'direct',
      orderSeries: row.order_series || null,
      grandTotal: row.grand_total,
      currencyCode: row.currency_code,
      itemCount: 0, // Not fetched for this list
      createdAt: new Date(row.created_at),
    }));

    return { success: true, data: orders };
  } catch (error) {
    console.error('getSalesOrdersOnHold error:', error);
    return { success: false, error: 'Failed to fetch orders on hold' };
  }
}

// ============================================
// PIPEDRIVE SYNC
// ============================================

/**
 * Update Sales Order's order series
 * Used by ViewPurchaseOrderDrawer to update the linked SO's order series
 */
export async function updateSalesOrderSeries(
  salesOrderId: string,
  orderSeries: string | null
): Promise<ActionResult<SalesOrder>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const { data, error } = await db
      .from('sales_orders')
      .update({
        order_series: orderSeries,
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', salesOrderId)
      .is('deleted_at', null)
      .select()
      .single();

    if (error) {
      console.error('updateSalesOrderSeries error:', error);
      return { success: false, error: 'Failed to update order series' };
    }

    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${salesOrderId}`);
    revalidatePath('/purchase-orders');

    return { success: true, data: data as SalesOrder };
  } catch (error) {
    console.error('updateSalesOrderSeries error:', error);
    return { success: false, error: 'Failed to update order series' };
  }
}

/**
 * Tires on a sales order allocated to Manufacturer (Direct) fulfillment.
 * Only these tires can earn commission: Galileo ships and invoices them.
 * Tires from GDC inventory or platinum dealers are invoiced by Gesher.
 */
async function countDirectTires(salesOrderId: string): Promise<number> {
  const { data, error } = await db
    .from('fulfillment_allocations')
    .select('quantity, status, sales_order_items!inner (sales_order_id, products:product_id (item_type))')
    .eq('sales_order_items.sales_order_id', salesOrderId)
    .eq('fulfillment_source', 'direct');

  if (error) {
    throw error;
  }

  return (data || []).reduce((sum, row) => {
    if (row.status === 'cancelled') {
      return sum;
    }
    const item = row.sales_order_items as unknown as { products: { item_type: string | null } | null } | null;
    return item?.products?.item_type === 'service' ? sum : sum + (row.quantity || 0);
  }, 0);
}

/**
 * Number of tires on a sales order that are allocated to Manufacturer (Direct)
 * fulfillment. The commission section uses it to enable "Commission only".
 */
export async function getSalesOrderDirectTireCount(
  salesOrderId: string
): Promise<ActionResult<{ directTireCount: number; commissionInvoiceNumber: string | null }>> {
  const auth = await authorize('orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const directTireCount = await countDirectTires(salesOrderId);

    // Invoice number of the commission invoice that billed this order, if any
    let commissionInvoiceNumber: string | null = null;
    const { data: order } = await db
      .from('sales_orders')
      .select('commission_invoice_id')
      .eq('id', salesOrderId)
      .maybeSingle();
    if (order?.commission_invoice_id) {
      const { data: invoice } = await db
        .from('invoices')
        .select('invoice_number')
        .eq('id', order.commission_invoice_id)
        .maybeSingle();
      commissionInvoiceNumber = invoice?.invoice_number || null;
    }

    return { success: true, data: { directTireCount, commissionInvoiceNumber } };
  } catch (error) {
    console.error('getSalesOrderDirectTireCount error:', error);
    return { success: false, error: 'Failed to read fulfillment allocations' };
  }
}

/**
 * Mark a sales order as commission-only (or not) and recalculate the commission.
 * Commission = tires allocated to Manufacturer (Direct) fulfillment x rate per tire.
 * Galileo invoices the customer for these tires; Gesher bills Galileo the commission.
 */
export async function updateSalesOrderCommission(
  salesOrderId: string,
  input: UpdateSalesOrderCommissionDTO
): Promise<ActionResult<{ commissionAmount: number; tireCount: number }>> {
  const auth = await authorize('orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const rate = Math.round(Number(input.commissionRate));
  if (!Number.isFinite(rate) || rate < 0 || rate > 1_000_000) {
    return { success: false, error: 'Commission rate must be between $0 and $10,000 per tire' };
  }

  const galileoInvoiceNumber = input.galileoInvoiceNumber?.trim() || null;
  if (galileoInvoiceNumber && galileoInvoiceNumber.length > 50) {
    return { success: false, error: 'Galileo invoice number must be 50 characters or less' };
  }

  try {
    const { data: order, error: orderError } = await db
      .from('sales_orders')
      .select('id, order_number, status, is_commission_only, commission_rate, commission_amount, galileo_invoice_number, commission_invoice_id')
      .eq('id', salesOrderId)
      .is('deleted_at', null)
      .single();

    if (orderError || !order) {
      return { success: false, error: 'Sales order not found' };
    }

    if (order.status === 'cancelled') {
      return { success: false, error: 'Cannot change commission on a cancelled order' };
    }

    if (order.commission_invoice_id) {
      return {
        success: false,
        error: 'Commission is already billed to Galileo. Cancel that commission invoice first to change it.',
      };
    }

    let tireCount: number;
    try {
      tireCount = await countDirectTires(salesOrderId);
    } catch (countError) {
      console.error('updateSalesOrderCommission allocations error:', countError);
      return { success: false, error: 'Failed to read fulfillment allocations' };
    }

    if (input.isCommissionOnly && tireCount === 0) {
      return {
        success: false,
        error: 'Commission only needs a Manufacturer (Direct) fulfillment allocation on this order',
      };
    }

    const commissionAmount = input.isCommissionOnly ? tireCount * rate : 0;

    // commission_amount is an INTEGER (cents) column
    if (commissionAmount > 2_147_483_647) {
      return { success: false, error: 'Commission amount is too large' };
    }

    const { error: updateError } = await db
      .from('sales_orders')
      .update({
        is_commission_only: input.isCommissionOnly,
        commission_rate: rate,
        commission_amount: commissionAmount,
        galileo_invoice_number: input.isCommissionOnly ? galileoInvoiceNumber : null,
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', salesOrderId)
      .is('deleted_at', null);

    if (updateError) {
      console.error('updateSalesOrderCommission error:', updateError);
      return { success: false, error: 'Failed to update commission' };
    }

    auditService.logUpdate(
      'sales_orders',
      'SalesOrder',
      salesOrderId,
      {
        isCommissionOnly: order.is_commission_only === true,
        commissionRate: order.commission_rate,
        commissionAmount: order.commission_amount,
        galileoInvoiceNumber: order.galileo_invoice_number,
      },
      {
        isCommissionOnly: input.isCommissionOnly,
        commissionRate: rate,
        commissionAmount,
        galileoInvoiceNumber: input.isCommissionOnly ? galileoInvoiceNumber : null,
      },
      { userId: auth.user.id },
      `Updated commission for sales order: ${order.order_number}`
    ).catch((err) => {
      console.error('Failed to log commission update audit:', err);
    });

    revalidatePath('/sales-orders');
    revalidatePath(`/sales-orders/${salesOrderId}`);

    return { success: true, data: { commissionAmount, tireCount } };
  } catch (error) {
    console.error('updateSalesOrderCommission error:', error);
    return { success: false, error: 'Failed to update commission' };
  }
}

/**
 * Sync order activity to Pipedrive
 * Called when order is delivered or manually triggered
 * Only syncs if customer is linked to Pipedrive
 */
export async function syncOrderToPipedrive(
  orderId: string
): Promise<ActionResult<{ synced: boolean; message: string }>> {
  const auth = await authorize('orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    // Get order with customer info
    const { data: order, error: orderError } = await db
      .from('sales_orders')
      .select(`
        id,
        order_number,
        total,
        status,
        customer_id,
        customers (
          id,
          name,
          pipedrive_person_id,
          pipedrive_deal_id
        )
      `)
      .eq('id', orderId)
      .single();

    if (orderError || !order) {
      return { success: false, error: 'Order not found' };
    }

    type CustomerType = {
      id: string;
      name: string;
      pipedrive_person_id: number | null;
      pipedrive_deal_id: number | null;
    };
    const customersData = order.customers as CustomerType | CustomerType[] | null;
    const customer = Array.isArray(customersData) ? customersData[0] : customersData;

    // Check if customer is linked to Pipedrive
    if (!customer?.pipedrive_person_id && !customer?.pipedrive_deal_id) {
      return {
        success: true,
        data: {
          synced: false,
          message: 'Customer not linked to Pipedrive',
        },
      };
    }

    // Import and use the push service
    const { pushOrderToPipedrive } = await import('@/features/pipedrive/actions');
    const syncResult = await pushOrderToPipedrive(orderId);

    if (syncResult.success) {
      return {
        success: true,
        data: {
          synced: true,
          message: 'Order activity synced to Pipedrive',
        },
      };
    } else {
      return {
        success: false,
        error: syncResult.error || 'Failed to sync to Pipedrive',
      };
    }
  } catch (error) {
    console.error('syncOrderToPipedrive error:', error);
    return {
      success: false,
      error: 'Failed to sync order to Pipedrive',
    };
  }
}

// ============================================
// ACTIVITY LOG (Nov 26 2026)
// ============================================

export interface SalesOrderActivityEntry {
  id: string;
  createdAt: string;
  action: string;
  module: string;
  entityType: string | null;
  description: string | null;
  userName: string | null;
  changes: Array<{ field: string; from: string; to: string }>;
}

/** Short text for a changed value in the log */
function activityValue(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return '–';
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

/**
 * The whole chain of one customer sales order, oldest first: its quote, the
 * order itself, allocations, stock moves for it, pick tickets / packing lists,
 * shipments, linked POs, ship and invoice. Same permission as opening the order.
 */
export async function getSalesOrderActivityLog(id: string): Promise<ActionResult<SalesOrderActivityEntry[]>> {
  const auth = await authorize('orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const { data: order, error: orderError } = await db
      .from('sales_orders')
      .select('id, order_number, quote_id')
      .eq('id', id)
      .maybeSingle();
    if (orderError || !order) {
      return { success: false, error: 'Sales order not found' };
    }

    // Records linked to the order (a missing table or column just adds nothing)
    const linkedIds = async (table: string): Promise<string[]> => {
      const { data, error } = await db.from(table).select('id').eq('sales_order_id', id).limit(200);
      if (error) {
        console.error(`[getSalesOrderActivityLog] ${table}:`, error.message);
        return [];
      }
      return (data ?? []).map((row: { id: string }) => row.id);
    };
    const [pickTickets, packingLists, shipments, purchaseOrders] = await Promise.all([
      linkedIds('pick_tickets'),
      linkedIds('packing_lists'),
      linkedIds('shipments'),
      linkedIds('purchase_orders'),
    ]);

    const { auditLogRepository } = await import('@/features/audit-logs/repositories/audit-log.repository');
    const logs = await auditLogRepository.findChain({
      entityIds: [order.id, order.quote_id, ...pickTickets, ...packingLists, ...shipments, ...purchaseOrders].filter(
        (value): value is string => !!value
      ),
      // Allocation logs keep the order id in metadata
      metadataMatches: [{ key: 'salesOrderId', value: order.id }],
      // Stock moves name the order number ("Allocated 2 units for sales order …")
      descriptionContains: order.order_number,
    });

    const entries: SalesOrderActivityEntry[] = logs.map((log) => {
      const changes = log.changes && typeof log.changes === 'object' ? log.changes : {};
      return {
        id: log.id,
        createdAt: new Date(log.createdAt).toISOString(),
        action: log.action,
        module: log.module,
        entityType: log.entityType,
        description: log.description,
        userName: log.userName || log.userEmail || null,
        changes: Object.entries(changes)
          .filter(([field]) => !['updated_at', 'updatedAt', 'updated_by', 'updatedBy'].includes(field))
          .slice(0, 15)
          .map(([field, change]) => {
            const pair = (change ?? {}) as { from?: unknown; to?: unknown };
            return { field, from: activityValue(pair.from), to: activityValue(pair.to) };
          }),
      };
    });

    return { success: true, data: entries };
  } catch (error) {
    console.error('[getSalesOrderActivityLog] Error:', error);
    return { success: false, error: 'Could not load the activity log' };
  }
}
