/**
 * Purchase Orders Server Actions
 *
 * Next.js server actions for Purchase Orders feature.
 *
 * Every action authenticates the caller and checks the matching
 * `purchase_orders.*` permission before touching the service layer.
 */

'use server';

import { revalidatePath } from 'next/cache';
import { purchaseOrderService } from '../services/purchase-order.service';
import { createClient } from '@/shared/lib/supabase/server';
import { getCurrentUser, hasPermission } from '@/shared/lib/auth';
import type { AppUser } from '@/shared/stores/auth.store';
import type { POListParams, SupplierSummary } from '../types';
import { productCycleCostRepository } from '@/features/products/repositories/product-cycle-cost.repository';
// import { ORDER_SERIES } from '@/shared/lib/global-data';
// Order series list from Settings > Order Series (Dec 10 2026)
import { isKnownOrderSeries } from '@/features/order-series/services/order-series.service';
import type {
  CreatePOInput,
  UpdatePOInput,
} from '../lib/schemas';

// ============================================
// TYPES
// ============================================

interface ActionResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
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
// LIST PURCHASE ORDERS
// ============================================

export async function listPurchaseOrders(params: POListParams = {}) {
  const auth = await authorize('purchase_orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.list(params);
  return result;
}

// ============================================
// GET PURCHASE ORDER
// ============================================

export async function getPurchaseOrder(id: string) {
  const auth = await authorize('purchase_orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.getById(id);
  return result;
}

// ============================================
// CREATE PURCHASE ORDER
// ============================================

export async function createPurchaseOrder(data: CreatePOInput) {
  const auth = await authorize('purchase_orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.create(data, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
  }

  return result;
}

// ============================================
// UPDATE PURCHASE ORDER
// ============================================

export async function updatePurchaseOrder(id: string, data: UpdatePOInput) {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.update(id, data, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
    // A warehouse change moves received stock
    revalidatePath('/inventory');
  }

  return result;
}

// ============================================
// DELETE PURCHASE ORDER
// ============================================

export async function deletePurchaseOrder(id: string) {
  const auth = await authorize('purchase_orders.delete');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.delete(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
  }

  return result;
}

// ============================================
// STATUS TRANSITIONS
// ============================================

export async function sendPurchaseOrder(id: string) {
  const auth = await authorize('purchase_orders.send');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.send(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

// ============================================
// EMAIL PO TO SUPPLIER (Ankur's email, Nov 6 2026)
// ============================================

export interface PurchaseOrderEmailRecipientOption {
  email: string;
  name: string | null;
  supplierName: string;
  role: string;
}

/** Supplier email addresses the PO can be sent to (primary contact + supplier contacts) */
export async function getPurchaseOrderEmailRecipients(
  id: string
): Promise<ActionResult<PurchaseOrderEmailRecipientOption[]>> {
  const auth = await authorize('purchase_orders.send');
  if (!auth.ok) {
    return auth.result;
  }
  try {
    const po = await purchaseOrderService.getById(id);
    if (!po.success || !po.data) {
      return { success: false, error: po.error || 'Purchase order not found' };
    }
    const { getPurchaseOrderRecipients } = await import('../services/email.service');
    return { success: true, data: await getPurchaseOrderRecipients(po.data) };
  } catch (error) {
    console.error('[getPurchaseOrderEmailRecipients]', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to load supplier emails' };
  }
}

/**
 * Email the PO PDF to the selected supplier addresses. With markSent (a draft PO,
 * "Send to Supplier"), the PO moves to Sent once at least one email went out;
 * if no email could be sent the status is left unchanged.
 */
export async function emailPurchaseOrderToSupplier(
  id: string,
  emails: string[],
  options: { markSent?: boolean } = {}
): Promise<ActionResult<{ sentTo: string[]; errors: string[]; statusUpdated: boolean }>> {
  const auth = await authorize('purchase_orders.send');
  if (!auth.ok) {
    return auth.result;
  }
  try {
    const po = await purchaseOrderService.getById(id);
    if (!po.success || !po.data) {
      return { success: false, error: po.error || 'Purchase order not found' };
    }
    if (po.data.status === 'cancelled') {
      return { success: false, error: 'A cancelled PO cannot be emailed' };
    }

    const { getPurchaseOrderRecipients, sendPurchaseOrderEmail } = await import('../services/email.service');
    // Only addresses that belong to this PO's suppliers can be emailed
    const wanted = new Set(emails.map((e) => e.trim().toLowerCase()));
    const recipients = (await getPurchaseOrderRecipients(po.data)).filter((r) => wanted.has(r.email.toLowerCase()));
    if (recipients.length === 0) {
      return { success: false, error: 'Select at least one supplier email' };
    }

    const { sentTo, errors } = await sendPurchaseOrderEmail(po.data, recipients);

    // Event log: who emailed the PO, to whom, and any failure (fire and forget).
    // audit_action has no 'email' value, so 'update' is used, as for PO status changes.
    const { auditService } = await import('@/shared/lib/audit');
    auditService.log({
      action: 'update',
      module: 'purchase_orders',
      entityType: 'PurchaseOrder',
      entityId: po.data.id,
      userId: auth.user.id,
      description: sentTo.length
        ? `Purchase order ${po.data.poNumber} emailed to supplier: ${sentTo.join(', ')}${errors.length ? ` (failed: ${errors.join('; ')})` : ''}`
        : `Purchase order ${po.data.poNumber} email to supplier FAILED: ${errors.join('; ')}`,
      metadata: {
        event: options.markSent ? 'po_sent_to_supplier_email' : 'po_emailed_to_supplier',
        sentTo,
        failed: errors,
        recipients: recipients.map((r) => ({ email: r.email, name: r.name, supplier: r.supplierName, role: r.role })),
      },
    }).catch((err) => {
      console.error('Failed to log purchase order email audit:', err);
    });

    if (sentTo.length === 0) {
      return { success: false, error: errors[0] || 'The email could not be sent' };
    }

    let statusUpdated = false;
    if (options.markSent && po.data.status === 'draft') {
      const sent = await purchaseOrderService.send(id, auth.user.id);
      statusUpdated = sent.success;
      if (!sent.success) {
        errors.push(`Email sent, but the status could not be set to Sent: ${sent.error ?? 'unknown error'}`);
      }
    }

    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
    return { success: true, data: { sentTo, errors, statusUpdated } };
  } catch (error) {
    console.error('[emailPurchaseOrderToSupplier]', error);
    return { success: false, error: error instanceof Error ? error.message : 'Failed to email the PO' };
  }
}

export async function confirmPurchaseOrder(id: string) {
  const auth = await authorize('purchase_orders.confirm');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.confirm(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

export async function markPurchaseOrderPartial(id: string) {
  const auth = await authorize('purchase_orders.receive');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.markPartial(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

export async function markPurchaseOrderReceived(id: string) {
  const auth = await authorize('purchase_orders.receive');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.markReceived(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

/**
 * Data for the "Receive into Warehouse" dialog (pending qty per item,
 * suggested qty, physical warehouses)
 */
export async function getPurchaseOrderReceivingInfo(id: string) {
  const auth = await authorize('purchase_orders.receive');
  if (!auth.ok) {
    return auth.result;
  }

  const { poReceivingService } = await import('@/features/inventory/services/po-receiving.service');
  return poReceivingService.getReceivingInfo(id);
}

/**
 * Operations dashboard rows carry a shipment id or a PO id. Returns the PO id
 * to receive against, or null (e.g. warehouse / sales-order rows).
 *
 * NOTE: If PO has a C-SO (Customer Sales Order) allocation, returns null
 * because goods go directly to customer, not to warehouse.
 */
export async function findReceivablePurchaseOrderId(rowId: string): Promise<ActionResult<string | null>> {
  const auth = await authorize('purchase_orders.receive');
  if (!auth.ok) {
    return auth.result;
  }

  const { db } = await import('@/shared/lib/supabase/database');

  let poId: string | null = null;

  // Check if rowId is a shipment
  const { data: shipment } = await db
    .from('shipments')
    .select('purchase_order_id')
    .eq('id', rowId)
    .maybeSingle();

  if (shipment) {
    poId = shipment.purchase_order_id || null;
  } else {
    // Check if rowId is a PO directly
    const { data: po } = await db
      .from('purchase_orders')
      .select('id')
      .eq('id', rowId)
      .is('deleted_at', null)
      .maybeSingle();

    poId = po?.id || null;
  }

  // If no PO found, return null
  if (!poId) {
    return { success: true, data: null };
  }

  // Check if PO has any C-SO (Customer Sales Order) allocations
  // If yes, goods go to customer, not warehouse - don't show receive button
  const { data: allocations } = await db
    .from('fulfillment_allocations')
    .select(`
      id,
      sales_order_item:sales_order_items(
        sales_order:sales_orders(order_number)
      )
    `)
    .eq('purchase_order_id', poId)
    .limit(10);

  // Check if any allocation has a C-SO (order_number starts with "C-SO", or a
  // customer order prefix set in Settings > Document Numbers, Dec 10 2026)
  const { getKnownPrefixes } = await import('@/features/document-numbers/services/document-number.service');
  const { isCustomerOrderNumber } = await import('@/features/document-numbers/lib/derive');
  const customerOrderPrefixes = await getKnownPrefixes('sales_order');
  const hasCSO = allocations?.some(alloc => {
    const soItem = alloc.sales_order_item;
    const so = Array.isArray(soItem) ? soItem[0]?.sales_order : (soItem as any)?.sales_order;
    const orderNumber = Array.isArray(so) ? so[0]?.order_number : so?.order_number;
    // return orderNumber?.startsWith('C-SO');
    return isCustomerOrderNumber(orderNumber, customerOrderPrefixes);
  });

  // If C-SO exists, don't show receive button (goods go to customer)
  if (hasCSO) {
    return { success: true, data: null };
  }

  // Check if PO is already fully received
  // If all items have received_quantity >= quantity_ordered, don't show button
  const { data: poItems } = await db
    .from('purchase_order_items')
    // Columns are quantity_received (not received_quantity); this table has
    // no deleted_at, and filtering on it made the whole query fail
    .select('quantity_ordered, quantity_received')
    .eq('purchase_order_id', poId);

  if (poItems && poItems.length > 0) {
    const allReceived = poItems.every(item =>
      (item.quantity_received || 0) >= (item.quantity_ordered || 0)
    );

    if (allReceived) {
      return { success: true, data: null };
    }
  }

  return { success: true, data: poId };
}

/**
 * Receive tires from a PO into a warehouse (inventory on_hand += qty)
 */
export async function receivePurchaseOrderIntoStock(input: {
  purchaseOrderId: string;
  locationId: string;
  lines: { poItemId: string; quantity: number }[];
  notes?: string;
}) {
  const auth = await authorize('purchase_orders.receive');
  if (!auth.ok) {
    return auth.result;
  }

  if (!input?.purchaseOrderId || !input.locationId || !Array.isArray(input.lines) || input.lines.length > 200) {
    return { success: false, error: 'Invalid receive request' };
  }

  const { poReceivingService } = await import('@/features/inventory/services/po-receiving.service');
  const result = await poReceivingService.receivePurchaseOrder({
    purchaseOrderId: input.purchaseOrderId,
    locationId: input.locationId,
    lines: input.lines.map((l) => ({ poItemId: String(l.poItemId), quantity: Number(l.quantity) })),
    notes: input.notes?.slice(0, 500),
    userId: auth.user.id,
    source: 'manual',
  });

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${input.purchaseOrderId}`);
    revalidatePath('/inventory');
    revalidatePath('/master-inventory');
    revalidatePath('/operations');
    revalidatePath('/dashboard');
  }

  return result;
}

export async function cancelPurchaseOrder(id: string) {
  const auth = await authorize('purchase_orders.cancel');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.cancel(id, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

// ============================================
// INLINE UPDATE ACTIONS
// ============================================

/**
 * Update PO supplier (applies to all items)
 */
export async function updatePOSupplier(
  id: string,
  supplierId: string | null,
  supplierName: string | null
): Promise<ActionResult> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.updateSupplier(id, supplierId, supplierName, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

/**
 * Update PO order series
 */
export async function updatePOOrderSeries(
  id: string,
  orderSeries: string | null
): Promise<ActionResult> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  const result = await purchaseOrderService.updateOrderSeries(id, orderSeries, auth.user.id);

  if (result.success) {
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
  }

  return result;
}

/**
 * Update PO load status (Operations Dashboard tracking)
 * This updates only the load_status field, not the system PO status
 * @deprecated Use updatePOSupplierStatus instead
 */
export async function updatePOLoadStatus(
  id: string,
  loadStatus: string
): Promise<ActionResult> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const supabase = await createClient();

    const { error } = await supabase
      .from('purchase_orders')
      .update({
        load_status: loadStatus,
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', id);

    if (error) {
      console.error('[updatePOLoadStatus] Error:', error);
      return {
        success: false,
        error: 'Failed to update load status',
      };
    }

    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${id}`);
    revalidatePath('/dashboard/operations');

    return { success: true };
  } catch (err) {
    console.error('[updatePOLoadStatus] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

/**
 * Update PO Supplier/Production Status
 * This updates the system PO status (draft → confirmed → in_production, etc.)
 * When status changes to "confirmed" or "in_production", shipment is auto-created
 */
export async function updatePOSupplierStatus(
  id: string,
  newStatus: string
): Promise<ActionResult<{ shipmentCreated?: boolean; shipmentNumber?: string }>> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const result = await purchaseOrderService.updateSupplierStatus(id, newStatus, auth.user.id);

    if (result.success) {
      revalidatePath('/purchase-orders');
      revalidatePath(`/purchase-orders/${id}`);
      revalidatePath('/dashboard/operations');
      revalidatePath('/shipments');
    }

    return result;
  } catch (err) {
    console.error('[updatePOSupplierStatus] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

// ============================================
// UPDATE SHIPMENT LOAD STATUS
// ============================================

/**
 * Update Shipment Load Status
 * This updates the shipment's load_status field (AVAILABLE, OPEN, SOLD, IN_TRANSIT, etc.)
 * If no shipment exists, it creates one first
 */
export async function updateShipmentLoadStatus(
  poId: string,
  loadStatus: string,
  shipmentId?: string,
  // Nov 25 2026 (Ankur, Nov 24 call): "Delivered" from the PO screen with the delivery date
  options: { deliveredOn?: string | null } = {}
): Promise<ActionResult<{ receivedUnits: number }>> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const supabase = await createClient();

    // ----------------------------------------
    // Delivered (Nov 25 2026): PO 50/51 are in transit to Kansas and there is
    // no live carrier tracking yet. Marking the container delivered here saves
    // the delivery date on the shipment and the PO (Operations Dashboard), and
    // puts clear stock POs into their warehouse once, the same way a delivered
    // container does from the Operations Dashboard / CMA / email.
    // ----------------------------------------
    const isDelivered = loadStatus === 'delivered';
    let deliveredOn: string | null = null;
    let wasDelivered = false;
    const { poReceivingService } = await import('@/features/inventory/services/po-receiving.service');
    if (isDelivered) {
      deliveredOn = options.deliveredOn?.trim() || new Date().toISOString().slice(0, 10);
      // The user's "today" can be a day ahead of UTC
      const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveredOn) || Number.isNaN(Date.parse(deliveredOn))) {
        return { success: false, error: 'Enter a valid delivery date' };
      }
      if (deliveredOn > latest) {
        return { success: false, error: 'Delivery date cannot be in the future' };
      }
      const { data: poRow } = await supabase
        .from('purchase_orders')
        .select('status')
        .eq('id', poId)
        .maybeSingle();
      if (!poRow) {
        return { success: false, error: 'Purchase order not found' };
      }
      if (['draft', 'sent', 'cancelled'].includes(poRow.status)) {
        return { success: false, error: `Purchase order is ${poRow.status}; it must be confirmed before it can be delivered` };
      }
      // Read before the update: stock is received only on the change to delivered
      wasDelivered = await poReceivingService.isPurchaseOrderDelivered(poId);
      if (!wasDelivered && shipmentId) {
        wasDelivered = await poReceivingService.isShipmentDelivered(shipmentId);
      }
    }
    // Extra shipment fields for Delivered (none for the other statuses, as before)
    const deliveredFields: Record<string, unknown> = isDelivered ? { actual_arrival: deliveredOn } : {};

    // If we have a shipment ID, update it directly
    if (shipmentId) {
      const { error } = await supabase
        .from('shipments')
        .update({
          load_status: loadStatus,
          ...deliveredFields,
          updated_at: new Date().toISOString(),
          updated_by: auth.user.id,
        })
        .eq('id', shipmentId);

      if (error) {
        console.error('[updateShipmentLoadStatus] Error updating shipment:', error);
        return { success: false, error: 'Failed to update shipment status' };
      }
    } else {
      // Find existing shipment for this PO
      const { data: existingShipment, error: findError } = await supabase
        .from('shipments')
        .select('id')
        .eq('purchase_order_id', poId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (findError) {
        console.error('[updateShipmentLoadStatus] Error finding shipment:', findError);
        return { success: false, error: 'Failed to find shipment' };
      }

      if (existingShipment) {
        // Update existing shipment
        const { error: updateError } = await supabase
          .from('shipments')
          .update({
            load_status: loadStatus,
            ...deliveredFields,
            updated_at: new Date().toISOString(),
            updated_by: auth.user.id,
          })
          .eq('id', existingShipment.id);

        if (updateError) {
          console.error('[updateShipmentLoadStatus] Error updating shipment:', updateError);
          return { success: false, error: 'Failed to update shipment status' };
        }
      } else {
        // No shipment exists - create one via the service
        await purchaseOrderService.createSupplierShipment(poId, auth.user.id);

        // Now update the newly created shipment with the load_status
        const { data: newShipment } = await supabase
          .from('shipments')
          .select('id')
          .eq('purchase_order_id', poId)
          .order('created_at', { ascending: false })
          .limit(1)
          .single();

        if (newShipment) {
          await supabase
            .from('shipments')
            .update({
              load_status: loadStatus,
              ...deliveredFields,
              updated_at: new Date().toISOString(),
              updated_by: auth.user.id,
            })
            .eq('id', newShipment.id);
        }
      }
    }

    let receivedUnits = 0;
    let warning: string | undefined;
    if (isDelivered) {
      // The PO row too (Operations Dashboard reads load_status / actual_delivery_date there)
      const { error: poError } = await supabase
        .from('purchase_orders')
        .update({
          load_status: 'delivered',
          actual_delivery_date: deliveredOn,
          updated_at: new Date().toISOString(),
          updated_by: auth.user.id,
        })
        .eq('id', poId);
      if (poError) {
        console.error('[updateShipmentLoadStatus] PO delivered fields:', poError);
        warning = 'The shipment is delivered, but the delivery date was not saved on the PO.';
      }

      // Put the tires into stock once (only on the change to delivered)
      const before = await poReceivingService.getReceivingInfo(poId);
      if (!wasDelivered) {
        await poReceivingService.autoReceiveForPurchaseOrder(poId, auth.user.id);
      }
      const after = await poReceivingService.getReceivingInfo(poId);
      if (before.success && after.success) {
        const receivedBefore = before.data.items.reduce((sum, item) => sum + item.received, 0);
        const receivedAfter = after.data.items.reduce((sum, item) => sum + item.received, 0);
        receivedUnits = Math.max(0, receivedAfter - receivedBefore);
        // Not received automatically: pre-sold leftovers, no physical warehouse on the PO,
        // or delivered before. The user picks qty + warehouse with "Receive into Warehouse".
        const left = after.data.canReceive
          ? after.data.items.filter((item) => item.isStockItem).reduce((sum, item) => sum + item.suggested, 0)
          : 0;
        if (left > 0) {
          const note = `${left} tires are not in warehouse stock yet. Open the PO and use "Receive into Warehouse" to pick the warehouse.`;
          warning = warning ? `${warning} ${note}` : note;
        }
      }

      const { auditService } = await import('@/shared/lib/audit');
      auditService.log({
        action: 'update',
        module: 'purchase_orders',
        entityType: 'PurchaseOrder',
        entityId: poId,
        newData: { loadStatus: 'delivered', actualDeliveryDate: deliveredOn, receivedUnits },
        userId: auth.user.id,
        description: `Container marked delivered from the PO screen on ${deliveredOn}${receivedUnits > 0 ? ` (${receivedUnits} tires received into stock)` : ''}`,
      }).catch((err) => {
        console.error('[updateShipmentLoadStatus] audit:', err);
      });

      revalidatePath('/inventory');
      revalidatePath('/master-inventory');
      revalidatePath('/dashboard');
    }

    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${poId}`);
    revalidatePath('/dashboard/operations');
    revalidatePath('/operations');

    // return { success: true };
    return { success: true, data: { receivedUnits }, warning };
  } catch (err) {
    console.error('[updateShipmentLoadStatus] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

// ============================================
// UPDATE PO PRODUCTION STATUS
// ============================================

/**
 * Update PO production status (Not Started → In Production → Ready to Ship → Shipped)
 * This is used from the main PO page, not the supplier portal
 * If shipment doesn't exist, it will be created automatically
 */
export async function updatePOProductionStatus(
  poId: string,
  productionStatus: 'not_started' | 'in_production' | 'ready_to_ship' | 'shipped'
): Promise<{ success: boolean; error?: string; shipmentCreated?: boolean }> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return { success: false, error: 'Permission denied' };
  }

  try {
    const supabase = await createClient();

    // Update PO production_status field
    const { error: updateError } = await supabase
      .from('purchase_orders')
      .update({
        production_status: productionStatus,
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', poId);

    if (updateError) {
      console.error('[updatePOProductionStatus] Error updating PO:', updateError);
      return { success: false, error: 'Failed to update production status' };
    }

    // Map production_status to PO status for workflow tracking
    let newPOStatus: string | null = null;
    if (productionStatus === 'in_production') {
      newPOStatus = 'in_production';
    } else if (productionStatus === 'ready_to_ship') {
      newPOStatus = 'ready_to_ship';
    } else if (productionStatus === 'shipped') {
      newPOStatus = 'in_transit';
    }

    if (newPOStatus) {
      await supabase
        .from('purchase_orders')
        .update({ status: newPOStatus })
        .eq('id', poId);
    }

    // Check if shipment exists for this PO
    let { data: shipment } = await supabase
      .from('shipments')
      .select('id')
      .eq('purchase_order_id', poId)
      .is('deleted_at', null)
      .maybeSingle();

    let shipmentCreated = false;

    // If no shipment exists, create one
    if (!shipment) {
      console.log(`[updatePOProductionStatus] No shipment found for PO ${poId}, creating...`);
      try {
        await purchaseOrderService.createSupplierShipment(poId, auth.user.id);
        shipmentCreated = true;

        // Get the newly created shipment
        const { data: newShipment } = await supabase
          .from('shipments')
          .select('id')
          .eq('purchase_order_id', poId)
          .is('deleted_at', null)
          .maybeSingle();

        shipment = newShipment;
        console.log(`[updatePOProductionStatus] ✅ Shipment created: ${shipment?.id}`);
      } catch (shipmentError) {
        console.error('[updatePOProductionStatus] Failed to create shipment:', shipmentError);
        // Continue - production status is updated, but shipment creation failed
      }
    }

    // Update shipment status based on production status
    if (shipment) {
      const shipmentUpdateData: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      };

      // Map production status to shipment status
      if (productionStatus === 'in_production') {
        shipmentUpdateData.status = 'in_production';
      } else if (productionStatus === 'ready_to_ship') {
        shipmentUpdateData.status = 'ready_to_ship';
      } else if (productionStatus === 'shipped') {
        shipmentUpdateData.status = 'in_transit';
        shipmentUpdateData.load_status = 'in_transit';
      }

      await supabase
        .from('shipments')
        .update(shipmentUpdateData)
        .eq('id', shipment.id);
    }

    // Revalidate paths
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${poId}`);
    revalidatePath('/operations');
    revalidatePath('/dashboard/operations');
    revalidatePath('/shipments');

    return { success: true, shipmentCreated };
  } catch (err) {
    console.error('[updatePOProductionStatus] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

// ============================================
// ADMIN CONFIRM/REJECT PO
// ============================================

/**
 * Admin Confirm Purchase Order
 * Used when admin wants to accept/confirm a PO on behalf of the supplier.
 * This sets supplier_confirmed_at, production_status = 'not_started',
 * and auto-creates a shipment (same behavior as supplier portal).
 *
 * Flow:
 * 1. Validate PO is not already confirmed/rejected
 * 2. Update supplier_confirmed_at, production_status
 * 3. Transition PO status to 'confirmed' (if needed)
 * 4. Create shipment with load_status = 'available'
 */
export async function adminConfirmPurchaseOrder(
  poId: string,
  expectedCompletionDate?: string,
  notes?: string
): Promise<ActionResult<{ shipmentId?: string }>> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const supabase = await createClient();

    // Check current state
    const { data: po, error: fetchError } = await supabase
      .from('purchase_orders')
      .select('id, po_number, status, supplier_confirmed_at, supplier_rejected_at')
      .eq('id', poId)
      .single();

    if (fetchError || !po) {
      return { success: false, error: 'Purchase order not found' };
    }

    if (po.supplier_confirmed_at) {
      return { success: false, error: 'Purchase order already confirmed' };
    }

    if (po.supplier_rejected_at) {
      return { success: false, error: 'Purchase order has been rejected' };
    }

    console.log(`[adminConfirmPurchaseOrder] Confirming PO ${po.po_number}, current status: ${po.status}`);

    // Update PO with confirmation details AND status to 'confirmed'
    const { error: updateError } = await supabase
      .from('purchase_orders')
      .update({
        supplier_confirmed_at: new Date().toISOString(),
        supplier_confirmed_by: auth.user.id,
        expected_completion_date: expectedCompletionDate || null,
        supplier_notes: notes || null,
        production_status: 'not_started',
        status: 'confirmed', // Directly set status to confirmed
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', poId);

    if (updateError) {
      console.error('[adminConfirmPurchaseOrder] Error updating PO:', updateError);
      return { success: false, error: 'Failed to confirm purchase order' };
    }

    console.log(`[adminConfirmPurchaseOrder] ✅ PO ${po.po_number} confirmed, now creating shipment...`);

    // Check if shipment already exists
    let { data: shipment } = await supabase
      .from('shipments')
      .select('id, shipment_number')
      .eq('purchase_order_id', poId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    // If no shipment exists, create one
    if (!shipment) {
      console.log(`[adminConfirmPurchaseOrder] No shipment found for PO ${po.po_number}, creating...`);
      try {
        await purchaseOrderService.createSupplierShipment(poId, auth.user.id);

        const { data: newShipment } = await supabase
          .from('shipments')
          .select('id, shipment_number')
          .eq('purchase_order_id', poId)
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        shipment = newShipment;

        if (shipment) {
          console.log(`[adminConfirmPurchaseOrder] ✅ Shipment ${shipment.shipment_number} created with load_status='available'`);
        }
      } catch (shipmentError) {
        console.error('[adminConfirmPurchaseOrder] Failed to create shipment:', shipmentError);
        // Return success but warn about shipment
        revalidatePath('/purchase-orders');
        revalidatePath(`/purchase-orders/${poId}`);
        revalidatePath('/operations');

        return {
          success: true,
          data: {},
          error: 'PO confirmed but shipment creation failed - please create manually',
        };
      }
    } else {
      console.log(`[adminConfirmPurchaseOrder] Shipment ${shipment.shipment_number} already exists for PO ${po.po_number}`);
    }

    // Revalidate paths
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${poId}`);
    revalidatePath('/supplier-portal');
    revalidatePath('/supplier-portal/purchase-orders');
    revalidatePath('/operations');
    revalidatePath('/shipments');

    return {
      success: true,
      data: { shipmentId: shipment?.id },
    };
  } catch (err) {
    console.error('[adminConfirmPurchaseOrder] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

/**
 * Admin Reject Purchase Order
 * Used when admin wants to reject a PO on behalf of the supplier.
 * This sets supplier_rejected_at and supplier_rejection_reason.
 */
export async function adminRejectPurchaseOrder(
  poId: string,
  rejectionReason: string
): Promise<ActionResult> {
  const auth = await authorize('purchase_orders.edit');
  if (!auth.ok) {
    return auth.result;
  }

  if (!rejectionReason.trim()) {
    return { success: false, error: 'Rejection reason is required' };
  }

  try {
    const supabase = await createClient();

    // Check current state
    const { data: po, error: fetchError } = await supabase
      .from('purchase_orders')
      // status is read for the audit "before" snapshot
      .select('id, po_number, status, supplier_confirmed_at, supplier_rejected_at')
      .eq('id', poId)
      .single();

    if (fetchError || !po) {
      return { success: false, error: 'Purchase order not found' };
    }

    if (po.supplier_rejected_at) {
      return { success: false, error: 'Purchase order already rejected' };
    }

    if (po.supplier_confirmed_at) {
      return { success: false, error: 'Cannot reject a confirmed purchase order' };
    }

    // Update PO with rejection details
    const { error: updateError } = await supabase
      .from('purchase_orders')
      .update({
        supplier_rejected_at: new Date().toISOString(),
        supplier_rejected_by: auth.user.id,
        // The column is supplier_rejection_reason; the old name did not exist,
        // so every admin rejection failed on this update (Nov 16 2026)
        supplier_rejection_reason: rejectionReason.trim(),
        status: 'cancelled',
        updated_at: new Date().toISOString(),
        updated_by: auth.user.id,
      })
      .eq('id', poId);

    if (updateError) {
      console.error('[adminRejectPurchaseOrder] Error updating PO:', updateError);
      return { success: false, error: 'Failed to reject purchase order' };
    }

    // The supplier's own rejection is audited in supplier-portal.service; an
    // admin rejecting on their behalf is the same business event, so it is
    // recorded too. Fire and forget: never fail a rejection that went through.
    const { auditService } = await import('@/shared/lib/audit');
    auditService.log({
      action: 'update',
      module: 'purchase_orders',
      entityType: 'PurchaseOrder',
      entityId: poId,
      oldData: { supplierRejectedAt: null, status: po.status },
      newData: { supplierRejectedAt: new Date().toISOString(), status: 'cancelled' },
      userId: auth.user.id,
      description: `Purchase order ${po.po_number} rejected by an admin on the supplier's behalf - ${rejectionReason.trim()}`,
      metadata: { event: 'po_rejected_by_admin', rejectionReason: rejectionReason.trim() },
    }).catch((err) => {
      console.error('Failed to log admin PO rejection audit:', err);
    });

    // Revalidate paths
    revalidatePath('/purchase-orders');
    revalidatePath(`/purchase-orders/${poId}`);
    revalidatePath('/supplier-portal');
    revalidatePath('/supplier-portal/purchase-orders');
    revalidatePath('/operations');

    return { success: true };
  } catch (err) {
    console.error('[adminRejectPurchaseOrder] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}

// ============================================
// GET NEXT PO NUMBER
// ============================================

export async function getNextPONumber(): Promise<ActionResult<string>> {
  const auth = await authorize('purchase_orders.create');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    const supabase = await createClient();
    const { data, error } = await supabase.rpc('generate_po_number');

    if (error) {
      console.error('[getNextPONumber] Error:', error);
      return { success: false, error: 'Failed to generate PO number' };
    }

    return { success: true, data: data as string };
  } catch (err) {
    console.error('[getNextPONumber] Error:', err);
    return { success: false, error: 'Failed to generate PO number' };
  }
}

// ============================================
// COST BY ORDER CYCLE (default PO line price)
// ============================================

/** Product cost (cents) by product id for one order series; products without one use their base cost */
export async function getCycleCostsForOrderSeries(orderSeries: string): Promise<ActionResult<Record<string, number>>> {
  const auth = await authorize('purchase_orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }
  // if (!ORDER_SERIES.some((s) => s.code === orderSeries)) {
  if (!(await isKnownOrderSeries(orderSeries))) {
    return { success: false, error: `Unknown order series: ${orderSeries}` };
  }

  try {
    const costs = await productCycleCostRepository.mapBySeries(orderSeries);
    return { success: true, data: costs };
  } catch (err) {
    console.error('[getCycleCostsForOrderSeries] Error:', err);
    return { success: false, error: 'Failed to load order series costs' };
  }
}

// ============================================
// GET SUPPLIERS FOR DROPDOWN
// ============================================

export async function getSuppliersForDropdown(): Promise<SupplierSummary[]> {
  const auth = await authorize('purchase_orders.view_module');
  if (!auth.ok) {
    return [];
  }

  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('suppliers')
      .select('id, name, primary_contact_name')
      .eq('status', 'active')
      .is('deleted_at', null)
      .order('name');

    if (error) {
      console.error('[getSuppliersForDropdown] Error:', error);
      return [];
    }

    return (data || []).map((s) => ({
      id: s.id,
      name: s.name,
      primaryContactName: s.primary_contact_name,
    }));
  } catch (err) {
    console.error('[getSuppliersForDropdown] Error:', err);
    return [];
  }
}

// ============================================
// GET UNALLOCATED PURCHASE ORDERS
// ============================================

/**
 * Get purchase orders that are not yet linked to any sales order.
 * Used for allocation dialog to link existing POs to customer SOs.
 *
 * Filters:
 * - sales_order_id IS NULL (not linked to any SO)
 * - deleted_at IS NULL (not deleted)
 * - Must have at least one shipment created (shipment exists for this PO)
 * - Not already used in fulfillment_allocations
 * - Must have GDC Inventory location (not Kansas/Nebraska warehouse)
 *
 * @returns Array of unallocated POs with basic info
 */
export async function getUnallocatedPurchaseOrders(): Promise<ActionResult<any[]>> {
  const auth = await authorize('purchase_orders.view_module');
  if (!auth.ok) {
    return auth.result;
  }

  try {
    // Permission checked above; read with the server client so the list does not
    // depend on row-level policies (same as the other PO lookups in this file)
    const { db: supabase } = await import('@/shared/lib/supabase/database');

    // Containers can be sold before they arrive (Ankur, Nov 4 2026): POs headed to
    // GDC Inventory, Kansas or Nebraska are all offered, as long as no tires have
    // been received into stock yet (received tires are sold from GDC Inventory)
    const { data: warehouseLocations } = await supabase
      .from('locations')
      .select('id')
      .eq('location_type', 'warehouse');
    const warehouseIds = (warehouseLocations || []).map((l) => l.id);

    // Get PO IDs that have shipments created
    const { data: posWithShipments, error: shipmentError } = await supabase
      .from('shipments')
      .select('purchase_order_id')
      .not('purchase_order_id', 'is', null);

    if (shipmentError) {
      console.warn('[getUnallocatedPurchaseOrders] Error fetching POs with shipments:', shipmentError);
    }

    // Get unique PO IDs that have shipments
    const poIdsWithShipments = [...new Set(
      (posWithShipments || [])
        .map(s => s.purchase_order_id)
        .filter((id): id is string => id !== null)
    )];

    console.log(`📊 [getUnallocatedPurchaseOrders] POs with shipments: ${poIdsWithShipments.length}`);

    // If no POs have shipments, return empty array
    if (poIdsWithShipments.length === 0) {
      console.log('⚠️ [getUnallocatedPurchaseOrders] No POs have shipments created yet');
      return {
        success: true,
        data: [],
      };
    }

    // One PO can be sold to several customer orders (Ankur, Nov 5 2026): a PO
    // is left out only once every tire on it is allocated (cancelled
    // allocations free their tires)
    const { getPurchaseOrderSoldStates } = await import('../services/po-sold-state.service');
    const soldStates = await getPurchaseOrderSoldStates(poIdsWithShipments);
    const allocatedPOIds = poIdsWithShipments.filter((id) => soldStates.get(id)?.fullySold);

    console.log(`📊 [getUnallocatedPurchaseOrders] Fully allocated PO IDs: ${allocatedPOIds.length}`);

    // Filter: POs with shipments that still have tires to sell
    const eligiblePOIds = poIdsWithShipments.filter(id => !allocatedPOIds.includes(id));

    console.log(`📊 [getUnallocatedPurchaseOrders] Eligible PO IDs (with shipment, not allocated): ${eligiblePOIds.length}`);

    // If no eligible POs, return empty array
    if (eligiblePOIds.length === 0) {
      console.log('⚠️ [getUnallocatedPurchaseOrders] All POs with shipments are already allocated');
      return {
        success: true,
        data: [],
      };
    }

    // Nothing received yet: received tires are already in warehouse stock
    const { data: receivedItems } = await supabase
      .from('purchase_order_items')
      .select('purchase_order_id')
      .in('purchase_order_id', eligiblePOIds)
      .gt('quantity_received', 0);
    const receivedPOIds = new Set((receivedItems || []).map((r) => r.purchase_order_id));
    const notReceivedPOIds = eligiblePOIds.filter((id) => !receivedPOIds.has(id));
    if (notReceivedPOIds.length === 0) {
      return { success: true, data: [] };
    }

    // Unallocated POs with a shipment, headed to a warehouse (GDC Inventory, Kansas, Nebraska)
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('id, po_number, po_date, expected_delivery_date, status, grand_total, order_series, warehouse_id, sales_order_id, warehouse:locations!warehouse_id(name, location_code)')
      .in('id', notReceivedPOIds)       // Shipment, not fully allocated, nothing received
      .is('deleted_at', null)            // Not deleted
      .neq('status', 'cancelled')
      .in('warehouse_id', warehouseIds.length > 0 ? warehouseIds : ['00000000-0000-0000-0000-000000000000'])
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      console.error('[getUnallocatedPurchaseOrders] Database Error:', error);
      return {
        success: false,
        error: `Failed to fetch unallocated POs: ${error.message || 'Unknown error'}`,
      };
    }

    // Map location name. A PO linked to a sales order without any allocation
    // (older direct link) stays sold, as before.
    const result = (data || [])
      .filter((po) => !po.sales_order_id || soldStates.get(po.id)?.hasAllocations)
      .map(po => ({
        ...po,
        location_name: (po as any).warehouse?.name || null,
        ordered_qty: soldStates.get(po.id)?.orderedQty ?? 0,
        allocated_qty: soldStates.get(po.id)?.soldQty ?? 0,
      }));

    console.log(`✅ [getUnallocatedPurchaseOrders] Found ${result.length} POs (with shipments, unallocated, not received)`);
    if (result.length > 0) {
      console.log('  POs:', result.map(po => `${po.po_number} (${po.status})`).join(', '));
    }

    return {
      success: true,
      data: result,
    };
  } catch (err) {
    console.error('[getUnallocatedPurchaseOrders] Error:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'An unexpected error occurred',
    };
  }
}


// ============================================
// CUSTOMER ALLOCATIONS ON A PO (container sold to customer orders)
// ============================================

export interface PurchaseOrderAllocationSummary {
  id: string;
  salesOrderId: string | null;
  orderNumber: string | null;
  customerName: string | null;
  customerPoNumber: string | null;
  sku: string | null;
  quantity: number;
  fulfillmentSource: string;
  status: string;
}

/**
 * Which customer orders this PO (container) is allocated to, and whether the
 * whole container is sold (then it is not received into warehouse stock).
 */
export async function getPurchaseOrderAllocations(purchaseOrderId: string): Promise<
  ActionResult<{ allocations: PurchaseOrderAllocationSummary[]; fullySold: boolean; soldOut: boolean }>
> {
  const auth = await authorize('purchase_orders.view_detail');
  if (!auth.ok) {
    return auth.result;
  }
  try {
    const { db } = await import('@/shared/lib/supabase/database');
    const { data, error } = await db
      .from('fulfillment_allocations')
      .select(`
        id, quantity, fulfillment_source, status,
        sales_order_items (sku, sales_orders (id, order_number, customer_po_number, customers (name)))
      `)
      .eq('purchase_order_id', purchaseOrderId)
      .neq('status', 'cancelled')
      .order('created_at', { ascending: true });
    if (error) {
      return { success: false, error: error.message };
    }
    const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
    const allocations: PurchaseOrderAllocationSummary[] = (data || []).map((row) => {
      const item = one(row.sales_order_items as unknown as { sku: string | null; sales_orders: unknown } | null);
      const so = one(item?.sales_orders as
        | { id: string; order_number: string; customer_po_number: string | null; customers: unknown }
        | null);
      const customer = one(so?.customers as { name: string } | null);
      return {
        id: row.id,
        salesOrderId: so?.id ?? null,
        orderNumber: so?.order_number ?? null,
        customerName: customer?.name ?? null,
        customerPoNumber: so?.customer_po_number ?? null,
        sku: item?.sku ?? null,
        quantity: Number(row.quantity || 0),
        fulfillmentSource: row.fulfillment_source,
        status: row.status,
      };
    });
    const { poReceivingService } = await import('@/features/inventory/services/po-receiving.service');
    const fullySold = await poReceivingService.isPurchaseOrderFullySold(purchaseOrderId);
    // No tires left to sell to another customer order (Sell to Sales Order)
    const { getPurchaseOrderSoldStates } = await import('../services/po-sold-state.service');
    const soldOut = !!(await getPurchaseOrderSoldStates([purchaseOrderId])).get(purchaseOrderId)?.fullySold;
    return { success: true, data: { allocations, fullySold, soldOut } };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Failed to load allocations' };
  }
}
