/**
 * Sales Orders Service
 *
 * Business logic layer for Sales Orders module.
 * Handles validation, business rules, and orchestration.
 */

import { salesOrderRepository } from '../repositories/sales-order.repository';
import {
  createSalesOrderSchema,
  updateSalesOrderSchema,
  formToCreateDTO,
  type CreateSalesOrderInput,
  type UpdateSalesOrderInput,
  type SalesOrderFormInput,
} from '../lib/schemas';
import type {
  SalesOrder,
  SalesOrderWithItems,
  SalesOrderListItem,
  SalesOrderListParams,
  OrderStatus,
  CreateSalesOrderItemDTO,
} from '../types';
import { ORDER_STATUS_TRANSITIONS as STATUS_TRANSITIONS, PRICE_EDITABLE_ORDER_STATUSES, MANUAL_SHIP_ORDER_STATUSES, STOCK_ONLY_SHIP_ORDER_STATUSES } from '../types';
import { auditService } from '@/shared/lib/audit';
// Type only (erased at build): see markShippedManually
import type { shipSalesOrderAllocationsManually } from './fulfillment-orchestration.service';
type ShipAllocationsFn = typeof shipSalesOrderAllocationsManually;
import { db } from '@/shared/lib/supabase/database';

// Helper to convert sales order to audit data (exclude large/sensitive fields)
function salesOrderToAuditData(order: SalesOrder | SalesOrderWithItems): Record<string, unknown> {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    customerId: order.customerId,
    status: order.status,
    subtotal: order.subtotal,
    discountTotal: order.discountTotal,
    taxTotal: order.taxTotal,
    grandTotal: order.grandTotal,
    requestedDeliveryDate: order.requestedDeliveryDate,
  };
}

// ============================================
// TYPES
// ============================================

interface ServiceResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  errors?: Record<string, string[]>;
}

interface PaginatedServiceResult<T> {
  success: boolean;
  data?: {
    data: T[];
    meta: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      hasNextPage: boolean;
      hasPreviousPage: boolean;
    };
  };
  error?: string;
}

// ============================================
// UTILITY FUNCTIONS
// ============================================

/**
 * Validate status transition
 */
function isValidStatusTransition(currentStatus: OrderStatus, newStatus: OrderStatus): boolean {
  const allowedTransitions = STATUS_TRANSITIONS[currentStatus];
  return allowedTransitions.includes(newStatus);
}

/**
 * Republish the customer's Pipedrive purchase history when an order enters or
 * leaves the statuses counted as purchases. Never throws (see the service).
 */
async function refreshPipedrivePurchaseHistory(orderId: string, statuses: OrderStatus[]): Promise<void> {
  const { PURCHASE_HISTORY_ORDER_STATUSES } = await import('@/features/pipedrive/gdc/config');
  const counted = PURCHASE_HISTORY_ORDER_STATUSES as readonly string[];
  if (!statuses.some((status) => counted.includes(status))) {
    return;
  }
  const { refreshPurchaseHistoryForOrder } = await import('@/features/pipedrive/gdc/purchase-history.service');
  await refreshPurchaseHistoryForOrder(orderId);
}

/**
 * Update the "ERP Order Status" of the Pipedrive deal the order came from (via
 * its quote), if any. Background; never fails the status change.
 */
function syncPipedriveOrderStatus(salesOrderId: string): void {
  void import('@/features/pipedrive/gdc/order-status.service')
    .then(({ syncOrderStatusInBackground }) => syncOrderStatusInBackground({ salesOrderId }))
    .catch((error) => console.error('[Pipedrive] Order status sync could not start:', error));
}

/**
 * Republish the Pipedrive purchase history of the given customers after an
 * edit of an order counted as a purchase (header or lines). Runs in the
 * background and never throws: saving the order must not wait for Pipedrive.
 */
function refreshPipedrivePurchaseHistoryAfterEdit(customerIds: Array<string | null | undefined>, statuses: OrderStatus[]): void {
  void (async () => {
    try {
      const { PURCHASE_HISTORY_ORDER_STATUSES } = await import('@/features/pipedrive/gdc/config');
      const counted = PURCHASE_HISTORY_ORDER_STATUSES as readonly string[];
      if (!statuses.some((status) => counted.includes(status))) {
        return;
      }
      const { refreshPurchaseHistoryForCustomers } = await import('@/features/pipedrive/gdc/purchase-history.service');
      await refreshPurchaseHistoryForCustomers(customerIds);
    } catch (error) {
      console.error('[PurchaseHistory] Refresh after order edit failed:', error);
    }
  })();
}


// ============================================
// SERVICE
// ============================================

export const salesOrderService = {
  /**
   * Get paginated list of sales orders
   */
  async list(params: SalesOrderListParams = {}): Promise<PaginatedServiceResult<SalesOrderListItem>> {
    try {
      const result = await salesOrderRepository.findMany(params);

      return {
        success: true,
        data: result,
      };
    } catch (error) {
      console.error('SalesOrderService.list error:', error);
      return {
        success: false,
        error: 'Failed to fetch sales orders',
      };
    }
  },

  /**
   * Get a single sales order by ID
   */
  async getById(id: string): Promise<ServiceResult<SalesOrderWithItems>> {
    try {
      const order = await salesOrderRepository.findById(id);

      if (!order) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.getById error:', error);
      return {
        success: false,
        error: 'Failed to fetch sales order',
      };
    }
  },

  /**
   * Get a single sales order by order number
   */
  async getByOrderNumber(orderNumber: string): Promise<ServiceResult<SalesOrderWithItems>> {
    try {
      const order = await salesOrderRepository.findByOrderNumber(orderNumber);

      if (!order) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.getByOrderNumber error:', error);
      return {
        success: false,
        error: 'Failed to fetch sales order',
      };
    }
  },

  /**
   * Create a new sales order from form data
   */
  async createFromForm(
    input: SalesOrderFormInput,
    userId?: string
  ): Promise<ServiceResult<SalesOrderWithItems>> {
    try {
      // Convert form data to DTO
      const dto = formToCreateDTO(input);

      // Validate with schema
      const validation = createSalesOrderSchema.safeParse(dto);
      if (!validation.success) {
        return {
          success: false,
          error: 'Validation failed',
          errors: validation.error.flatten().fieldErrors as Record<string, string[]>,
        };
      }

      // Check for duplicate order number if manually entered
      if (input.orderNumber && input.orderNumber.trim() !== '') {
        const existing = await salesOrderRepository.findByOrderNumber(input.orderNumber.trim());
        if (existing) {
          return {
            success: false,
            error: `Sales order number "${input.orderNumber}" already exists.`,
            errors: { orderNumber: [`Order number "${input.orderNumber}" already exists`] },
          };
        }
      }

      // Create order
      const order = await salesOrderRepository.create(validation.data, userId);

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.createFromForm error:', error);
      return {
        success: false,
        error: 'Failed to create sales order',
      };
    }
  },

  /**
   * Create a new sales order from DTO
   */
  async create(
    input: CreateSalesOrderInput,
    userId?: string
  ): Promise<ServiceResult<SalesOrderWithItems>> {
    try {
      // Validate input
      const validation = createSalesOrderSchema.safeParse(input);
      if (!validation.success) {
        return {
          success: false,
          error: 'Validation failed',
          errors: validation.error.flatten().fieldErrors as Record<string, string[]>,
        };
      }

      // Create order
      const order = await salesOrderRepository.create(validation.data, userId);

      // Log audit event (fire and forget)
      auditService.logCreate(
        'sales_orders',
        'SalesOrder',
        order.id,
        salesOrderToAuditData(order),
        { userId },
        `Created sales order: ${order.orderNumber}`
      ).catch((err) => {
        console.error('Failed to log sales order create audit:', err);
      });

      // Send notification (async, non-blocking)
      this.sendSalesOrderCreatedNotification(order, userId).catch((err) => {
        console.error('Failed to send sales order created notification:', err);
      });

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.create error:', error);
      return {
        success: false,
        error: 'Failed to create sales order',
      };
    }
  },

  /**
   * Send notification for sales order created (helper method)
   */
  async sendSalesOrderCreatedNotification(
    order: SalesOrderWithItems,
    userId?: string
  ): Promise<void> {
    console.log('[SalesOrderService] Sending notification for SO:', order.orderNumber);
    try {
      const { notificationService } = await import('@/features/notifications/services/notification.service');
      await notificationService.notifySalesOrderCreated({
        salesOrderId: order.id,
        orderNumber: order.orderNumber,
        customerName: order.customer?.name || 'Unknown Customer',
        totalAmount: order.grandTotal,
        createdBy: userId,
      });
      console.log('[SalesOrderService] Notification sent successfully for SO:', order.orderNumber);
    } catch (error) {
      console.error('[SalesOrderService] Failed to send notification:', error);
      throw error;
    }
  },

  /**
   * Update an existing sales order
   */
  async update(
    id: string,
    input: UpdateSalesOrderInput,
    userId?: string
  ): Promise<ServiceResult<SalesOrder>> {
    try {
      // Check if order exists
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      // Check if order can be edited (draft, pending, confirmed, processing)
      if (['cancelled', 'shipped', 'delivered', 'invoiced'].includes(existing.status)) {
        return {
          success: false,
          error: `Cannot edit order in ${existing.status} status. Order has been ${existing.status}.`,
        };
      }

      // Validate input
      const validation = updateSalesOrderSchema.safeParse(input);
      if (!validation.success) {
        return {
          success: false,
          error: 'Validation failed',
          errors: validation.error.flatten().fieldErrors as Record<string, string[]>,
        };
      }

      // Capture old data for audit before update
      const oldAuditData = salesOrderToAuditData(existing);

      // Update order
      const order = await salesOrderRepository.update(id, validation.data, userId);

      // Log audit event (fire and forget)
      auditService.logUpdate(
        'sales_orders',
        'SalesOrder',
        order.id,
        oldAuditData,
        salesOrderToAuditData(order),
        { userId },
        `Updated sales order: ${order.orderNumber}`
      ).catch((err) => {
        console.error('Failed to log sales order update audit:', err);
      });

      // Pipedrive purchase history shows the order number and date per
      // customer; a changed customer updates both customers' notes
      if (
        existing.customerId !== order.customerId ||
        existing.orderNumber !== order.orderNumber ||
        String(existing.orderDate) !== String(order.orderDate)
      ) {
        refreshPipedrivePurchaseHistoryAfterEdit([existing.customerId, order.customerId], [existing.status, order.status]);
      }

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.update error:', error);
      return {
        success: false,
        error: 'Failed to update sales order',
      };
    }
  },

  /**
   * Check a new order number before saving: trimmed, 1-50 characters, and not
   * used by another open order. Returns the trimmed number, or an error.
   */
  async validateNewOrderNumber(
    id: string,
    orderNumber: string | null | undefined
  ): Promise<{ ok: true; orderNumber: string } | { ok: false; error: string }> {
    const value = (orderNumber ?? '').trim();
    if (!value) {
      return { ok: false, error: 'Sales order number cannot be empty.' };
    }
    if (value.length > 50) {
      return { ok: false, error: 'Sales order number can be at most 50 characters.' };
    }
    const other = await salesOrderRepository.findByOrderNumber(value);
    if (other && other.id !== id) {
      return { ok: false, error: `Sales order number "${value}" is already used by another order.` };
    }
    return { ok: true, orderNumber: value };
  },

  /**
   * Change the sales order number by hand, in any status except cancelled
   * (Ankur, Nov 11 2026: "unable to edit Sales Order numbers manually").
   * Only the number changes; items, allocations, POs, shipments and invoices
   * link by id and stay attached. Numbers already copied elsewhere keep the
   * old number: auto-created PO numbers, and the "so_number" field on
   * QuickBooks invoices (which must then use the new number).
   */
  async changeOrderNumber(id: string, orderNumber: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }
      if (existing.status === 'cancelled') {
        return { success: false, error: 'The number of a cancelled order cannot be changed.' };
      }

      const check = await this.validateNewOrderNumber(id, orderNumber);
      if (!check.ok) {
        return { success: false, error: check.error, errors: { orderNumber: [check.error] } };
      }
      if (check.orderNumber === existing.orderNumber) {
        return { success: true, data: existing };
      }

      const order = await salesOrderRepository.updateOrderNumber(id, check.orderNumber, userId);

      auditService.log({
        action: 'update',
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: order.id,
        oldData: { orderNumber: existing.orderNumber },
        newData: { orderNumber: order.orderNumber },
        userId,
        description: `Sales order number changed: ${existing.orderNumber} → ${order.orderNumber}`,
      }).catch((err) => {
        console.error('Failed to log sales order number change audit:', err);
      });

      // Pipedrive purchase history shows the order number
      refreshPipedrivePurchaseHistoryAfterEdit([existing.customerId], [existing.status]);

      return { success: true, data: order };
    } catch (error) {
      if (error instanceof Error && error.message === 'ORDER_NUMBER_TAKEN') {
        const message = `Sales order number "${orderNumber.trim()}" is already used by another order.`;
        return { success: false, error: message, errors: { orderNumber: [message] } };
      }
      console.error('SalesOrderService.changeOrderNumber error:', error);
      return { success: false, error: 'Failed to change sales order number' };
    }
  },

  /**
   * Change line prices on an order in any status (Ankur, Nov 4 2026; all
   * statuses since Dec 30 2026): unit price, discount and tax only. Product and
   * quantity stay locked because allocations, pick tickets and inventory depend
   * on them. Draft and pending orders also keep the full Edit. `warning` is set
   * when the order is already invoiced, as the invoice needs the same change.
   */
  async updateItemPrices(
    id: string,
    prices: Array<{ itemId: string; unitPrice: number; discountPercent: number; taxRate: number }>,
    userId?: string
  ): Promise<ServiceResult<SalesOrderWithItems> & { warning?: string }> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }
      if (!PRICE_EDITABLE_ORDER_STATUSES.includes(existing.status)) {
        return {
          success: false,
          error: `Prices can't be changed on an order in ${existing.status} status.`,
        };
      }
      if (prices.length === 0) {
        return { success: false, error: 'No prices to update' };
      }
      for (const p of prices) {
        if (!Number.isInteger(p.unitPrice) || p.unitPrice < 0) {
          return { success: false, error: 'Unit price must be zero or more' };
        }
        if (p.discountPercent < 0 || p.discountPercent > 100 || p.taxRate < 0 || p.taxRate > 100) {
          return { success: false, error: 'Discount and tax must be between 0 and 100%' };
        }
      }

      const oldAuditData = salesOrderToAuditData(existing);
      await salesOrderRepository.updateItemPrices(id, prices, userId);
      const order = await salesOrderRepository.findById(id);

      auditService.logUpdate(
        'sales_orders',
        'SalesOrder',
        id,
        oldAuditData,
        order ? salesOrderToAuditData(order) : oldAuditData,
        { userId },
        `Updated prices on sales order: ${existing.orderNumber}`
      ).catch((err) => {
        console.error('Failed to log sales order price audit:', err);
      });

      // Pipedrive purchase history shows the tire prices
      refreshPipedrivePurchaseHistoryAfterEdit([existing.customerId], [existing.status]);

      // An invoice made from this order keeps the old prices
      const { count } = await db
        .from('invoices')
        .select('id', { count: 'exact', head: true })
        .eq('sales_order_id', id)
        .is('deleted_at', null)
        .neq('status', 'cancelled');
      // Invoices are raised in QuickBooks, so an invoiced order may have none here
      const warning =
        existing.status === 'invoiced'
          ? `${existing.orderNumber} price updated in ERP. This order is already invoiced, so please update ${existing.qboInvoiceNumber ? `invoice ${existing.qboInvoiceNumber}` : 'the invoice'} manually in QuickBooks.`
          : count
            ? 'This order already has an invoice. Update the invoice too so it matches the new prices.'
            : undefined;

      return { success: true, data: order!, warning };
    } catch (error) {
      console.error('SalesOrderService.updateItemPrices error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update prices',
      };
    }
  },

  /**
   * Update order items
   */
  async updateItems(
    id: string,
    items: CreateSalesOrderItemDTO[],
    userId?: string
  ): Promise<ServiceResult<SalesOrderWithItems>> {
    try {
      // Check if order exists
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      // Check if order can be edited (draft, pending, confirmed, processing)
      if (['cancelled', 'shipped', 'delivered', 'invoiced'].includes(existing.status)) {
        return {
          success: false,
          error: `Cannot edit items for order in ${existing.status} status. Order has been ${existing.status}.`,
        };
      }

      // Validate items
      if (items.length === 0) {
        return {
          success: false,
          error: 'At least one item is required',
        };
      }

      // Replace items
      await salesOrderRepository.replaceItems(id, items, userId);

      // Return updated order
      const order = await salesOrderRepository.findById(id);

      // Pipedrive purchase history shows the tire quantities and prices
      refreshPipedrivePurchaseHistoryAfterEdit([existing.customerId], [existing.status]);

      return {
        success: true,
        data: order!,
      };
    } catch (error) {
      console.error('SalesOrderService.updateItems error:', error);
      return {
        success: false,
        error: 'Failed to update order items',
      };
    }
  },

  /**
   * Soft delete a sales order
   */
  async delete(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    try {
      // Check if order exists
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      // Only allow deletion of draft orders
      if (existing.status !== 'draft') {
        return {
          success: false,
          error: 'Only draft orders can be deleted',
        };
      }

      const order = await salesOrderRepository.softDelete(id, userId);

      // Log audit event (fire and forget)
      auditService.logDelete(
        'sales_orders',
        'SalesOrder',
        order.id,
        salesOrderToAuditData(existing),
        { userId },
        `Deleted sales order: ${order.orderNumber}`
      ).catch((err) => {
        console.error('Failed to log sales order delete audit:', err);
      });

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.delete error:', error);
      return {
        success: false,
        error: 'Failed to delete sales order',
      };
    }
  },

  // ==========================================
  // STATUS TRANSITIONS
  // ==========================================

  /**
   * Submit order (draft -> pending)
   */
  async submit(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    return this.transitionStatus(id, 'pending', userId);
  },

  /**
   * Confirm order (pending -> confirmed)
   */
  async confirm(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    return this.transitionStatus(id, 'confirmed', userId);
  },

  /**
   * Start processing (confirmed -> processing)
   */
  async process(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    return this.transitionStatus(id, 'processing', userId);
  },

  /**
   * Ship order (processing -> shipped)
   */
  async ship(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    return this.transitionStatus(id, 'shipped', userId);
  },

  /**
   * Deliver order (shipped -> delivered)
   */
  async deliver(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    return this.transitionStatus(id, 'delivered', userId);
  },

  /**
   * Cancel order (any except delivered -> cancelled)
   */
  async cancel(
    id: string,
    reason?: string,
    userId?: string
  ): Promise<ServiceResult<SalesOrder>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      // Check if transition is valid
      if (!isValidStatusTransition(existing.status, 'cancelled')) {
        return {
          success: false,
          error: `Cannot cancel order in ${existing.status} status`,
        };
      }

      const order = await salesOrderRepository.updateStatus(
        id,
        'cancelled',
        userId,
        reason
      );

      // Cancelling a placed order removes it from the customer's Pipedrive purchase history
      await refreshPipedrivePurchaseHistory(id, [existing.status, 'cancelled']);
      // Pipedrive deal: ERP Order Status (background, orders from linked quotes only)
      syncPipedriveOrderStatus(id);

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.cancel error:', error);
      return {
        success: false,
        error: 'Failed to cancel sales order',
      };
    }
  },

  /**
   * Manual "Mark as Shipped" (Ankur, Nov 24 2026 call). Outgoing loads go with
   * whatever carrier the broker picks, so there is no carrier integration: the
   * user marks a confirmed / processing C-SO shipped with the ship date. The
   * reserved warehouse / dealer tires leave their location (on_hand and
   * allocated go down) and the allocations become fulfilled. See
   * shipSalesOrderAllocationsManually for the pick ticket rules. All or
   * nothing: if the order cannot be saved, the stock is put back.
   */
  async markShippedManually(
    id: string,
    details: { shippedAt?: string | null },
    userId: string | undefined,
    // Passed in by the server action: this service is also bundled into client
    // pages (invoices), and the allocation service pulls in server-only code
    shipAllocations: ShipAllocationsFn
  ): Promise<ServiceResult<{ shippedUnits: number; warnings: string[] }>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }
      // Already shipped / delivered / invoiced: only the stock moves, status stays
      const stockOnly = STOCK_ONLY_SHIP_ORDER_STATUSES.includes(existing.status);
      if (!stockOnly && !MANUAL_SHIP_ORDER_STATUSES.includes(existing.status)) {
        return {
          success: false,
          error: `Only confirmed or processing orders can be marked shipped (this one is ${existing.status})`,
        };
      }

      const today = new Date().toISOString().slice(0, 10);
      // The user's "today" can be a day ahead of UTC
      const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const shippedAt = details.shippedAt?.trim() || today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(shippedAt) || Number.isNaN(Date.parse(shippedAt))) {
        return { success: false, error: 'Enter a valid ship date' };
      }
      if (shippedAt > latest) {
        return { success: false, error: 'Ship date cannot be in the future' };
      }

      let dateSaved = true;
      // const { shipSalesOrderAllocationsManually } = await import('./fulfillment-orchestration.service');
      const shipped = await shipAllocations({
        salesOrderId: id,
        orderNumber: existing.orderNumber,
        userId,
        requireStock: stockOnly,
        // Runs after the stock moved; a failure here puts the stock back
        finish: async () => {
          const now = new Date().toISOString();
          const base: Record<string, unknown> = stockOnly
            ? { updated_at: now, updated_by: userId || null }
            : { status: 'shipped', updated_at: now, updated_by: userId || null };
          let { data, error } = await db
            .from('sales_orders')
            .update({ ...base, shipped_at: shippedAt, shipped_by: userId || null })
            .eq('id', id)
            .eq('status', existing.status) // nobody changed the order meanwhile
            .select('id');
          // Migration 177 not run yet: still ship, without the date
          if (error && /shipped_(at|by)/.test(error.message)) {
            console.warn('[markShippedManually] shipped_at column missing (run migration 177); status saved without the date');
            dateSaved = false;
            ({ data, error } = await db
              .from('sales_orders')
              .update(base)
              .eq('id', id)
              .eq('status', existing.status)
              .select('id'));
          }
          if (error) {
            return { success: false, error: error.message };
          }
          if (!data || data.length === 0) {
            return { success: false, error: 'The order was changed by someone else. Refresh and try again.' };
          }
          return { success: true };
        },
      });
      if (!shipped.success) {
        return { success: false, error: shipped.error || 'Could not mark the order shipped' };
      }
      const newStatus: OrderStatus = stockOnly ? existing.status : 'shipped';

      const warnings = [...shipped.warnings];
      if (!dateSaved) {
        warnings.push('The ship date was not saved (database update pending)');
      }

      auditService.log({
        action: 'update', // status_change
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: id,
        oldData: { status: existing.status },
        newData: { status: newStatus, shippedAt, shippedUnits: shipped.shippedUnits },
        userId,
        description: stockOnly
          ? `Sales order ${existing.orderNumber} (${existing.status}): ${shipped.shippedUnits} reserved tires taken out of stock, shipped on ${shippedAt}`
          : `Sales order ${existing.orderNumber} marked shipped manually on ${shippedAt} (${shipped.shippedUnits} tires left stock): ${existing.status} → shipped`,
      }).catch((err) => {
        console.error('Failed to log sales order shipped audit:', err);
      });

      if (!stockOnly) {
        try {
          await refreshPipedrivePurchaseHistory(id, [existing.status, 'shipped']);
          syncPipedriveOrderStatus(id);
        } catch (error) {
          console.error('[markShippedManually] Pipedrive update failed (ship kept):', error);
        }
      }

      return { success: true, data: { shippedUnits: shipped.shippedUnits, warnings } };
    } catch (error) {
      console.error('SalesOrderService.markShippedManually error:', error);
      return { success: false, error: 'Failed to mark the order shipped' };
    }
  },

  /**
   * Close out an order once it is invoiced in QuickBooks (Ankur, Nov 5 2026:
   * the ERP is done with an order when it is invoiced, paid or not).
   * Confirmed / processing / shipped / delivered orders only.
   */
  async markInvoiced(
    id: string,
    details: { invoicedAt?: string | null; qboInvoiceNumber?: string | null },
    userId?: string
  ): Promise<ServiceResult<SalesOrder>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }
      if (existing.status === 'invoiced') {
        return { success: false, error: 'Sales order is already invoiced' };
      }
      if (!isValidStatusTransition(existing.status, 'invoiced')) {
        return {
          success: false,
          error: `Only confirmed, processing, shipped or delivered orders can be marked invoiced (this one is ${existing.status})`,
        };
      }

      const today = new Date().toISOString().slice(0, 10);
      // The user's "today" can be a day ahead of UTC
      const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const invoicedAt = details.invoicedAt?.trim() || today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(invoicedAt) || Number.isNaN(Date.parse(invoicedAt))) {
        return { success: false, error: 'Enter a valid invoice date' };
      }
      if (invoicedAt > latest) {
        return { success: false, error: 'Invoice date cannot be in the future' };
      }
      const qboInvoiceNumber = details.qboInvoiceNumber?.trim() || null;
      if (qboInvoiceNumber && qboInvoiceNumber.length > 50) {
        return { success: false, error: 'QuickBooks invoice number is too long (max 50 characters)' };
      }

      const order = await salesOrderRepository.markInvoiced(id, existing.status, { invoicedAt, qboInvoiceNumber }, userId);
      if (!order) {
        return { success: false, error: 'The order was changed by someone else. Refresh and try again.' };
      }

      auditService.log({
        action: 'update', // status_change
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: order.id,
        oldData: { status: existing.status },
        newData: { status: 'invoiced', invoicedAt, qboInvoiceNumber },
        userId,
        description: `Sales order ${order.orderNumber} marked invoiced${qboInvoiceNumber ? ` (QuickBooks invoice ${qboInvoiceNumber})` : ''}: ${existing.status} → invoiced`,
      }).catch((err) => {
        console.error('Failed to log sales order invoiced audit:', err);
      });

      await refreshPipedrivePurchaseHistory(id, [existing.status, 'invoiced']);
      syncPipedriveOrderStatus(id);

      return { success: true, data: order };
    } catch (error) {
      console.error('SalesOrderService.markInvoiced error:', error);
      return { success: false, error: 'Failed to mark the order invoiced' };
    }
  },

  /**
   * Undo "Mark as Invoiced" (e.g. marked by mistake): back to the status the
   * order had before.
   */
  async reopenInvoiced(id: string, userId?: string): Promise<ServiceResult<SalesOrder>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }
      if (existing.status !== 'invoiced') {
        return { success: false, error: 'Only an invoiced order can be reopened' };
      }
      const toStatus: OrderStatus =
        existing.statusBeforeInvoiced && existing.statusBeforeInvoiced !== 'invoiced'
          ? existing.statusBeforeInvoiced
          : 'confirmed';

      const order = await salesOrderRepository.reopenInvoiced(id, toStatus, userId);
      if (!order) {
        return { success: false, error: 'The order was changed by someone else. Refresh and try again.' };
      }

      auditService.log({
        action: 'update', // status_change
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: order.id,
        oldData: { status: 'invoiced', invoicedAt: existing.invoicedAt, qboInvoiceNumber: existing.qboInvoiceNumber },
        newData: { status: toStatus },
        userId,
        description: `Sales order ${order.orderNumber} reopened: invoiced → ${toStatus}`,
      }).catch((err) => {
        console.error('Failed to log sales order reopen audit:', err);
      });

      await refreshPipedrivePurchaseHistory(id, ['invoiced', toStatus]);
      syncPipedriveOrderStatus(id);

      return { success: true, data: order };
    } catch (error) {
      console.error('SalesOrderService.reopenInvoiced error:', error);
      return { success: false, error: 'Failed to reopen the order' };
    }
  },

  /**
   * Status set by the warehouse flow: a pick ticket reaching "shipped" and a
   * packing list reaching "delivered".
   *
   * Nov 16 2026: those three call sites wrote sales_orders.status straight to
   * the database, so the change left no audit row and Pipedrive was never
   * told (Build Brief: "every state change writes an audit row").
   *
   * The database write is deliberately byte-for-byte what those call sites did
   * before, so nothing that works today starts failing:
   * - no status-transition check. An order reaches "shipped" from "confirmed"
   *   as well as from "processing", and ORDER_STATUS_TRANSITIONS does not
   *   allow confirmed -> shipped, so transitionStatus() would now reject work
   *   that succeeds today
   * - the only guard is the one that was already there: an order already
   *   invoiced (closed out) keeps its status
   * - no deleted_at filter, and the row is written even when it already holds
   *   the target status, exactly as before (that write bumps updated_at, which
   *   the Pipedrive reconcile cron reads)
   *
   * Only the audit row and the Pipedrive update are new, and both run solely
   * when the status really changed, so a repeat does not add noise. Pipedrive
   * is best-effort: a CRM failure never turns a completed status change into a
   * reported failure.
   */
  async setFulfilmentStatus(
    id: string,
    newStatus: Extract<OrderStatus, 'shipped' | 'delivered'>,
    userId?: string
  ): Promise<ServiceResult<{ changed: boolean }>> {
    try {
      const { data: existing, error: fetchError } = await db
        .from('sales_orders')
        .select('id, order_number, status')
        .eq('id', id)
        .maybeSingle();

      if (fetchError) {
        return { success: false, error: fetchError.message };
      }
      if (!existing) {
        return { success: false, error: 'Sales order not found' };
      }

      const oldStatus = existing.status as OrderStatus;
      // Same guard as before: a closed-out order keeps its status
      if (oldStatus === 'invoiced') {
        return { success: true, data: { changed: false } };
      }

      const { error: updateError } = await db
        .from('sales_orders')
        .update({
          status: newStatus,
          updated_at: new Date().toISOString(),
          updated_by: userId || null,
        })
        .eq('id', id);

      if (updateError) {
        return { success: false, error: updateError.message };
      }

      // Nothing actually changed (the order was already at this status): the
      // row is refreshed as before, but no audit row and no Pipedrive call
      if (oldStatus === newStatus) {
        return { success: true, data: { changed: false } };
      }

      auditService.log({
        action: 'update', // status_change
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: id,
        oldData: { status: oldStatus },
        newData: { status: newStatus },
        userId,
        description: `Sales order ${existing.order_number} status changed by the warehouse flow: ${oldStatus} → ${newStatus}`,
      }).catch((err) => {
        console.error('Failed to log sales order fulfilment status audit:', err);
      });

      try {
        await refreshPipedrivePurchaseHistory(id, [oldStatus, newStatus]);
        syncPipedriveOrderStatus(id);
      } catch (error) {
        console.error('[setFulfilmentStatus] Pipedrive update failed (status change kept):', error);
      }

      return { success: true, data: { changed: true } };
    } catch (error) {
      console.error('SalesOrderService.setFulfilmentStatus error:', error);
      return { success: false, error: 'Failed to update the sales order status' };
    }
  },

  /**
   * Generic status transition
   */
  async transitionStatus(
    id: string,
    newStatus: OrderStatus,
    userId?: string
  ): Promise<ServiceResult<SalesOrder>> {
    try {
      const existing = await salesOrderRepository.findById(id);
      if (!existing) {
        return {
          success: false,
          error: 'Sales order not found',
        };
      }

      // Check if already in the target status
      if (existing.status === newStatus) {
        return {
          success: false,
          error: `Sales order is already ${newStatus}`,
        };
      }

      // Check if transition is valid
      if (!isValidStatusTransition(existing.status, newStatus)) {
        return {
          success: false,
          error: `Cannot transition from ${existing.status} to ${newStatus}`,
        };
      }

      const order = await salesOrderRepository.updateStatus(id, newStatus, userId);

      // Log audit event for status change (fire and forget)
      auditService.log({
        action: 'update', // status_change
        module: 'sales_orders',
        entityType: 'SalesOrder',
        entityId: order.id,
        oldData: { status: existing.status },
        newData: { status: newStatus },
        userId,
        description: `Sales order ${order.orderNumber} status changed: ${existing.status} → ${newStatus}`,
      }).catch((err) => {
        console.error('Failed to log sales order status change audit:', err);
      });

      // Keep the customer's Pipedrive purchase history in step with placed orders
      await refreshPipedrivePurchaseHistory(id, [existing.status, newStatus]);
      // Pipedrive deal: ERP Order Status (background, orders from linked quotes only)
      syncPipedriveOrderStatus(id);

      return {
        success: true,
        data: order,
      };
    } catch (error) {
      console.error('SalesOrderService.transitionStatus error:', error);
      return {
        success: false,
        error: 'Failed to update order status',
      };
    }
  },

  // ==========================================
  // STATISTICS
  // ==========================================

  /**
   * Get order counts by status
   */
  async getStatusCounts(): Promise<ServiceResult<Record<OrderStatus, number>>> {
    try {
      const counts = await salesOrderRepository.getCountsByStatus();
      return {
        success: true,
        data: counts,
      };
    } catch (error) {
      console.error('SalesOrderService.getStatusCounts error:', error);
      return {
        success: false,
        error: 'Failed to fetch status counts',
      };
    }
  },

  /**
   * Get next order number
   */
  async getNextOrderNumber(): Promise<ServiceResult<string>> {
    try {
      const orderNumber = await salesOrderRepository.getNextOrderNumber();
      return {
        success: true,
        data: orderNumber,
      };
    } catch (error) {
      console.error('SalesOrderService.getNextOrderNumber error:', error);
      return {
        success: false,
        error: 'Failed to generate order number',
      };
    }
  },
};

export type SalesOrderService = typeof salesOrderService;
