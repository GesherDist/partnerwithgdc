/**
 * Purchase Orders Repository
 *
 * Data access layer for Purchase Orders module.
 * Per client doc: POs always go to Galileo (Alon) - single supplier
 */

import { db } from '@/shared/lib/supabase/database';
import type {
  PurchaseOrder,
  PurchaseOrderItem,
  PurchaseOrderWithItems,
  POListItem,
  POListParams,
  CreatePurchaseOrderDTO,
  UpdatePurchaseOrderDTO,
  POStatus,
  PaginatedResult,
  SalesOrderSummary,
  LocationSummary,
} from '../types';
import { calculatePOTotals, calculateLineTotal } from '../lib/schemas';

// ============================================
// DATABASE ROW TYPES
// ============================================

interface DbPurchaseOrder {
  id: string;
  po_number: string;
  po_date: string;
  expected_delivery_date: string | null;
  sales_order_id: string | null;
  warehouse_id: string | null;
  currency_code: string;
  status: POStatus;
  order_series: string | null;  // Can be set directly for unallocated POs or inherited from SO
  vendor_address_street: string | null;
  vendor_address_city: string | null;
  vendor_address_state: string | null;
  vendor_address_postal_code: string | null;
  vendor_address_country: string | null;
  ship_to_address_street: string | null;
  ship_to_address_city: string | null;
  ship_to_address_state: string | null;
  ship_to_address_postal_code: string | null;
  ship_to_address_country: string | null;
  subtotal: number;
  tax_total: number;
  shipping_cost: number;
  grand_total: number;
  vendor_notes: string | null;
  internal_notes: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  deleted_at: string | null;
}

interface DbPOItem {
  id: string;
  purchase_order_id: string;
  product_id: string;
  sales_order_item_id: string | null;
  sku: string;
  description: string | null;
  quantity_ordered: number;
  quantity_received: number;
  unit_code: string;
  unit_price: number;
  tax_rate: number;
  line_total: number;
  sort_order: number;
  supplier_id: string | null;
  supplier_name: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
}

// ============================================
// REPOSITORY
// ============================================

class PurchaseOrderRepositoryImpl {
  /**
   * Find all purchase orders with pagination and filtering
   */
  async findMany(params: POListParams = {}): Promise<PaginatedResult<POListItem>> {
    const {
      page = 1,
      limit = 10,
      search,
      status,
      salesOrderId,
      sold,
      dateFrom,
      dateTo,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = params;

    const offset = (page - 1) * limit;

    let query = db
      .from('purchase_orders')
      .select(
        `
        id,
        po_number,
        po_date,
        expected_delivery_date,
        status,
        order_series,
        grand_total,
        currency_code,
        created_at,
        sales_order_id,
        warehouse_id,
        supplier_confirmed_at,
        production_status,
        sales_orders:sales_order_id (
          order_series,
          order_number,
          customers:customer_id (name)
        ),
        locations:warehouse_id (
          name
        ),
        shipments!purchase_order_id (
          id,
          shipment_number,
          load_status,
          created_at
        )
      `,
        { count: 'exact' }
      )
      .is('deleted_at', null);

    if (search) {
      query = query.ilike('po_number', `%${search}%`);
    }

    if (status) {
      query = query.eq('status', status);
    }

    if (salesOrderId) {
      query = query.eq('sales_order_id', salesOrderId);
    }

    // Sold = the container is linked to a customer sales order
    if (sold === 'sold') {
      query = query.not('sales_order_id', 'is', null);
    } else if (sold === 'available') {
      query = query.is('sales_order_id', null);
    }

    if (dateFrom) {
      query = query.gte('po_date', dateFrom);
    }
    if (dateTo) {
      query = query.lte('po_date', dateTo);
    }

    const sortFieldMap: Record<string, string> = {
      poNumber: 'po_number',
      poDate: 'po_date',
      expectedDeliveryDate: 'expected_delivery_date',
      grandTotal: 'grand_total',
      orderSeries: 'order_series',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    };

    const dbSortField = sortFieldMap[sortBy] || sortBy || 'created_at';
    query = query.order(dbSortField, { ascending: sortOrder === 'asc' });
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;

    if (error) {
      throw new Error(`Failed to fetch purchase orders: ${error.message}`);
    }

    const total = count ?? 0;
    const totalPages = Math.ceil(total / limit);

    const poIds = (data || []).map((row) => row.id);
    const { counts: itemCounts, suppliers: itemSuppliers } = await this.getItemCountsAndSuppliers(poIds);

    return {
      data: (data || []).map((row) => this.mapToListItem(row, itemCounts, itemSuppliers)),
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    };
  }

  /**
   * Find a single PO by ID with all items
   */
  async findById(id: string): Promise<PurchaseOrderWithItems | null> {
    const { data: po, error } = await db
      .from('purchase_orders')
      .select('*')
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {return null;}
      throw new Error(`Failed to fetch purchase order: ${error.message}`);
    }

    if (!po) {return null;}

    const items = await this.findItemsByPOId(id);

    const [salesOrder, warehouse] = await Promise.all([
      po.sales_order_id ? this.getSalesOrderSummary(po.sales_order_id) : null,
      po.warehouse_id ? this.getLocationSummary(po.warehouse_id) : null,
    ]);

    return {
      ...this.mapToPurchaseOrder(po as DbPurchaseOrder),
      // orderSeries: prefer linked Sales Order's order_series, fallback to PO's own order_series
      orderSeries: salesOrder?.orderSeries || po.order_series || null,
      items,
      salesOrder: salesOrder || undefined,
      warehouse: warehouse || undefined,
    };
  }

  /**
   * Find a single PO by PO number
   */
  async findByPONumber(poNumber: string): Promise<PurchaseOrderWithItems | null> {
    const { data, error } = await db
      .from('purchase_orders')
      .select('id')
      .eq('po_number', poNumber)
      .is('deleted_at', null)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {return null;}
      throw new Error(`Failed to fetch purchase order: ${error.message}`);
    }

    if (!data) {return null;}

    return this.findById(data.id);
  }

  /**
   * Find all items for a PO
   */
  async findItemsByPOId(poId: string): Promise<PurchaseOrderItem[]> {
    const { data, error } = await db
      .from('purchase_order_items')
      .select(`*, products:product_id (item_type)`)
      .eq('purchase_order_id', poId)
      .order('sort_order', { ascending: true });

    if (error) {
      throw new Error(`Failed to fetch PO items: ${error.message}`);
    }

    return (data || []).map((row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rowData = row as any;
      const itemType = rowData.products?.item_type as 'inventory' | 'non_inventory' | 'service' | undefined;
      return this.mapToPOItem(rowData as DbPOItem, itemType);
    });
  }

  /**
   * Get item counts and suppliers for multiple POs
   */
  private async getItemCountsAndSuppliers(poIds: string[]): Promise<{
    counts: Record<string, number>;
    suppliers: Record<string, string[]>;
  }> {
    if (poIds.length === 0) {
      return { counts: {}, suppliers: {} };
    }

    const { data, error } = await db
      .from('purchase_order_items')
      .select('purchase_order_id, supplier_name')
      .in('purchase_order_id', poIds);

    if (error) {
      throw new Error(`Failed to fetch item data: ${error.message}`);
    }

    const counts: Record<string, number> = {};
    const suppliers: Record<string, Set<string>> = {};

    for (const row of data || []) {
      counts[row.purchase_order_id] = (counts[row.purchase_order_id] || 0) + 1;
      if (row.supplier_name) {
        if (!suppliers[row.purchase_order_id]) {
          suppliers[row.purchase_order_id] = new Set();
        }
        suppliers[row.purchase_order_id]!.add(row.supplier_name);
      }
    }

    // Convert Sets to arrays
    const suppliersArrays: Record<string, string[]> = {};
    for (const [poId, supplierSet] of Object.entries(suppliers)) {
      suppliersArrays[poId] = Array.from(supplierSet);
    }

    return { counts, suppliers: suppliersArrays };
  }

  /**
   * Get the next PO number
   * Format: PO-YYNNNNN (e.g., PO-2600073)
   * - PO: prefix
   * - Hyphen separator
   * - YY: last 2 digits of current year (e.g., 26 for 2026)
   * - NNNNN: 5-digit sequence number (padded with zeros)
   */
  async getNextPONumber(): Promise<string> {
    // Dec 10 2026: same generator as everywhere else (generate_po_number reads
    // Settings > Document Numbers). The code below is the fallback when the
    // database function cannot be called.
    const { data: generated, error: generateError } = await db.rpc('generate_po_number');
    if (!generateError && typeof generated === 'string' && generated.length > 0) {
      return generated;
    }
    console.error('[PurchaseOrderRepository] generate_po_number failed, using fallback:', generateError?.message);

    // Fallback in the saved format (was hardcoded PO-YYNNNNN, kept below)
    const { fallbackNextDocumentNumber } = await import('@/features/document-numbers/services/document-number.service');
    return fallbackNextDocumentNumber('purchase_order');

    // // Get current year (last 2 digits)
    // const currentYear = new Date().getFullYear();
    // const yearSuffix = String(currentYear).slice(-2); // e.g., "26" for 2026
    //
    // // Find the last PO number - check both formats (with and without hyphen)
    // // New format: PO-YYNNNNN (e.g., PO-2600076)
    // // Old format: POYYNNNNN (e.g., PO2600076)
    // const { data: allPOs } = await db
    //   .from('purchase_orders')
    //   .select('po_number')
    //   .or(`po_number.ilike.PO-${yearSuffix}%,po_number.ilike.PO${yearSuffix}%`)
    //   .order('po_number', { ascending: false })
    //   .limit(10);
    //
    // let maxSequence = 0;
    //
    // if (allPOs && allPOs.length > 0) {
    //   for (const po of allPOs) {
    //     // Try new format: PO-YYNNNNN
    //     const matchNew = po.po_number.match(/^PO-\d{2}(\d{5})$/);
    //     if (matchNew && matchNew[1]) {
    //       const seq = parseInt(matchNew[1], 10);
    //       if (seq > maxSequence) maxSequence = seq;
    //     }
    //     // Try old format: POYYNNNNN (without hyphen)
    //     const matchOld = po.po_number.match(/^PO\d{2}(\d{5})$/);
    //     if (matchOld && matchOld[1]) {
    //       const seq = parseInt(matchOld[1], 10);
    //       if (seq > maxSequence) maxSequence = seq;
    //     }
    //   }
    // }
    //
    // // Generate new PO number: PO-YYNNNNN (with hyphen)
    // const poNumber = `PO-${yearSuffix}${String(maxSequence + 1).padStart(5, '0')}`;
    //
    // return poNumber;
  }

  /**
   * Create a new PO with items
   */
  async create(data: CreatePurchaseOrderDTO, userId?: string): Promise<PurchaseOrderWithItems> {
    // Use provided PO number or auto-generate
    const poNumber = data.poNumber?.trim() || await this.getNextPONumber();
    const totals = calculatePOTotals(data.items, 0);

    // If linked to Sales Order, fetch order_series from SO
    let orderSeries = data.orderSeries || null;
    if (data.salesOrderId && !orderSeries) {
      const { data: soData } = await db
        .from('sales_orders')
        .select('order_series')
        .eq('id', data.salesOrderId)
        .single();

      if (soData?.order_series) {
        orderSeries = soData.order_series;
      }
    }

    const { data: po, error: poError } = await db
      .from('purchase_orders')
      .insert({
        po_number: poNumber,
        po_date: data.poDate.toISOString().split('T')[0],
        expected_delivery_date: data.expectedDeliveryDate?.toISOString().split('T')[0] || null,
        sales_order_id: data.salesOrderId || null,
        warehouse_id: data.warehouseId || null,
        currency_code: data.currencyCode || 'USD',
        status: data.status || 'draft',
        order_series: orderSeries,  // Copy from SO if linked, else use provided value
        vendor_address_street: data.vendorAddress.street,
        vendor_address_city: data.vendorAddress.city,
        vendor_address_state: data.vendorAddress.state,
        vendor_address_postal_code: data.vendorAddress.postalCode,
        vendor_address_country: data.vendorAddress.country,
        ship_to_address_street: data.shipToAddress.street,
        ship_to_address_city: data.shipToAddress.city,
        ship_to_address_state: data.shipToAddress.state,
        ship_to_address_postal_code: data.shipToAddress.postalCode,
        ship_to_address_country: data.shipToAddress.country,
        subtotal: totals.subtotal,
        tax_total: totals.taxTotal,
        shipping_cost: totals.shippingCost,
        grand_total: totals.grandTotal,
        vendor_notes: data.vendorNotes || null,
        internal_notes: data.internalNotes || null,
        created_by: userId || null,
        updated_by: userId || null,
      })
      .select()
      .single();

    if (poError) {
      throw new Error(`Failed to create purchase order: ${poError.message}`);
    }

    const itemsToInsert = data.items.map((item, index) => ({
      purchase_order_id: po.id,
      product_id: item.productId,
      sales_order_item_id: item.salesOrderItemId || null,
      sku: item.sku,
      description: item.description,
      quantity_ordered: item.quantityOrdered,
      quantity_received: 0,
      unit_code: item.unitCode,
      unit_price: item.unitPrice,
      tax_rate: item.taxRate,
      line_total: calculateLineTotal(item.quantityOrdered, item.unitPrice),
      sort_order: index,
      supplier_id: item.supplierId || null,
      supplier_name: item.supplierName || null,
      created_by: userId || null,
      updated_by: userId || null,
    }));

    const { error: itemsError } = await db
      .from('purchase_order_items')
      .insert(itemsToInsert);

    if (itemsError) {
      await db.from('purchase_orders').delete().eq('id', po.id);
      throw new Error(`Failed to create PO items: ${itemsError.message}`);
    }

    return this.findById(po.id) as Promise<PurchaseOrderWithItems>;
  }

  /**
   * Update an existing PO
   */
  async update(id: string, data: UpdatePurchaseOrderDTO, userId?: string): Promise<PurchaseOrder> {
    const updateData: Record<string, unknown> = {
      updated_by: userId || null,
      updated_at: new Date().toISOString(),
    };

    if (data.poDate !== undefined) {
      updateData.po_date = data.poDate.toISOString().split('T')[0];
    }
    if (data.expectedDeliveryDate !== undefined) {
      updateData.expected_delivery_date = data.expectedDeliveryDate?.toISOString().split('T')[0] || null;
    }
    if (data.poNumber !== undefined) {updateData.po_number = data.poNumber;}
    if (data.warehouseId !== undefined) {updateData.warehouse_id = data.warehouseId;}
    if (data.currencyCode !== undefined) {updateData.currency_code = data.currencyCode;}
    if (data.orderSeries !== undefined) {updateData.order_series = data.orderSeries;}
    if (data.vendorAddress !== undefined) {
      updateData.vendor_address_street = data.vendorAddress.street;
      updateData.vendor_address_city = data.vendorAddress.city;
      updateData.vendor_address_state = data.vendorAddress.state;
      updateData.vendor_address_postal_code = data.vendorAddress.postalCode;
      updateData.vendor_address_country = data.vendorAddress.country;
    }
    if (data.shipToAddress !== undefined) {
      updateData.ship_to_address_street = data.shipToAddress.street;
      updateData.ship_to_address_city = data.shipToAddress.city;
      updateData.ship_to_address_state = data.shipToAddress.state;
      updateData.ship_to_address_postal_code = data.shipToAddress.postalCode;
      updateData.ship_to_address_country = data.shipToAddress.country;
    }
    if (data.vendorNotes !== undefined) {updateData.vendor_notes = data.vendorNotes;}
    if (data.internalNotes !== undefined) {updateData.internal_notes = data.internalNotes;}

    // If items are provided, recalculate totals
    if (data.items && data.items.length > 0) {
      const totals = calculatePOTotals(data.items, 0);
      updateData.subtotal = totals.subtotal;
      updateData.tax_total = totals.taxTotal;
      updateData.shipping_cost = totals.shippingCost;
      updateData.grand_total = totals.grandTotal;
    }

    const { data: result, error } = await db
      .from('purchase_orders')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update purchase order: ${error.message}`);
    }

    // Update items if provided
    if (data.items && data.items.length > 0) {
      await this.updateItems(id, data.items, userId);
    }

    // Sync order_series to linked SO if order_series was updated
    if (data.orderSeries !== undefined) {
      await this.syncOrderSeriesToLinkedSO(id, data.orderSeries, userId);
    }

    return this.mapToPurchaseOrder(result as DbPurchaseOrder);
  }

  /**
   * Update items for a PO, keeping the existing rows (diff by item id):
   * - an item with the id of an existing row updates that row; its
   *   quantity_received and id stay, so receipts, shipment items and cost
   *   components linked to it are kept
   * - an item without a known id is inserted (quantity_received 0)
   * - an existing row not in the list is deleted
   * The service checks beforehand that received / allocated tires are not lost.
   */
  private async updateItems(
    poId: string,
    items: UpdatePurchaseOrderDTO['items'],
    userId?: string
  ): Promise<void> {
    if (!items || items.length === 0) {
      return;
    }

    const { data: existingRows, error: loadError } = await db
      .from('purchase_order_items')
      .select('id')
      .eq('purchase_order_id', poId);

    if (loadError) {
      throw new Error(`Failed to load PO items: ${loadError.message}`);
    }

    const existingIds = new Set((existingRows ?? []).map((row) => row.id as string));
    const keptIds = new Set<string>();
    const now = new Date().toISOString();

    const fieldsOf = (item: NonNullable<UpdatePurchaseOrderDTO['items']>[number], index: number) => ({
      product_id: item.productId,
      sales_order_item_id: item.salesOrderItemId || null,
      sku: item.sku,
      description: item.description,
      quantity_ordered: item.quantityOrdered,
      unit_code: item.unitCode,
      unit_price: item.unitPrice,
      tax_rate: item.taxRate,
      line_total: calculateLineTotal(item.quantityOrdered, item.unitPrice),
      sort_order: index,
      supplier_id: item.supplierId || null,
      supplier_name: item.supplierName || null,
      updated_by: userId || null,
      updated_at: now,
    });

    const toInsert: Record<string, unknown>[] = [];
    for (const [index, item] of items.entries()) {
      if (item.id && existingIds.has(item.id)) {
        keptIds.add(item.id);
        const { error } = await db
          .from('purchase_order_items')
          .update(fieldsOf(item, index))
          .eq('id', item.id)
          .eq('purchase_order_id', poId);
        if (error) {
          throw new Error(`Failed to update PO item: ${error.message}`);
        }
      } else {
        toInsert.push({
          ...fieldsOf(item, index),
          purchase_order_id: poId,
          quantity_received: 0,
          created_by: userId || null,
        });
      }
    }

    if (toInsert.length > 0) {
      const { error } = await db.from('purchase_order_items').insert(toInsert);
      if (error) {
        throw new Error(`Failed to insert PO items: ${error.message}`);
      }
    }

    const removedIds = [...existingIds].filter((id) => !keptIds.has(id));
    if (removedIds.length > 0) {
      const { error } = await db.from('purchase_order_items').delete().in('id', removedIds).eq('purchase_order_id', poId);
      if (error) {
        throw new Error(`Failed to delete removed PO items: ${error.message}`);
      }
    }
  }

  /**
   * Update PO status
   */
  async updateStatus(id: string, status: POStatus, userId?: string): Promise<PurchaseOrder> {
    const updateData: Record<string, unknown> = {
      status,
      updated_by: userId || null,
      updated_at: new Date().toISOString(),
    };

    if (status === 'cancelled') {
      updateData.cancelled_at = new Date().toISOString();
      updateData.cancelled_by = userId || null;
    }

    const { data: result, error } = await db
      .from('purchase_orders')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update PO status: ${error.message}`);
    }

    return this.mapToPurchaseOrder(result as DbPurchaseOrder);
  }

  /**
   * Soft delete a PO
   */
  async softDelete(id: string, userId?: string): Promise<PurchaseOrder> {
    const { data, error } = await db
      .from('purchase_orders')
      .update({
        deleted_at: new Date().toISOString(),
        updated_by: userId || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to delete purchase order: ${error.message}`);
    }

    return this.mapToPurchaseOrder(data as DbPurchaseOrder);
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  private async getSalesOrderSummary(soId: string): Promise<SalesOrderSummary | null> {
    const { data, error } = await db
      .from('sales_orders')
      .select('id, order_number, status, order_series')
      .eq('id', soId)
      .single();

    if (error || !data) {return null;}

    return {
      id: data.id,
      orderNumber: data.order_number,
      status: data.status,
      orderSeries: data.order_series,
    };
  }

  private async getLocationSummary(locationId: string): Promise<LocationSummary | null> {
    const { data, error } = await db
      .from('locations')
      // The column is location_code; it is exposed as `code` on LocationSummary
      .select('id, location_code, name')
      .eq('id', locationId)
      .single();

    if (error || !data) {return null;}

    return {
      id: data.id,
      code: data.location_code,
      name: data.name,
    };
  }

  // ==========================================
  // MAPPING FUNCTIONS
  // ==========================================

  private mapToPurchaseOrder(data: DbPurchaseOrder): PurchaseOrder {
    return {
      id: data.id,
      poNumber: data.po_number,
      poDate: new Date(data.po_date),
      expectedDeliveryDate: data.expected_delivery_date ? new Date(data.expected_delivery_date) : null,
      salesOrderId: data.sales_order_id,
      warehouseId: data.warehouse_id,
      currencyCode: data.currency_code,
      status: data.status,
      // orderSeries is set separately from linked Sales Order, not from PO table
      orderSeries: null,
      vendorAddressStreet: data.vendor_address_street,
      vendorAddressCity: data.vendor_address_city,
      vendorAddressState: data.vendor_address_state,
      vendorAddressPostalCode: data.vendor_address_postal_code,
      vendorAddressCountry: data.vendor_address_country,
      shipToAddressStreet: data.ship_to_address_street,
      shipToAddressCity: data.ship_to_address_city,
      shipToAddressState: data.ship_to_address_state,
      shipToAddressPostalCode: data.ship_to_address_postal_code,
      shipToAddressCountry: data.ship_to_address_country,
      subtotal: data.subtotal,
      taxTotal: data.tax_total,
      shippingCost: data.shipping_cost,
      grandTotal: data.grand_total,
      vendorNotes: data.vendor_notes,
      internalNotes: data.internal_notes,
      cancelledAt: data.cancelled_at ? new Date(data.cancelled_at) : null,
      cancelledBy: data.cancelled_by,
      cancellationReason: data.cancellation_reason,
      createdAt: new Date(data.created_at),
      updatedAt: new Date(data.updated_at),
      createdBy: data.created_by,
      updatedBy: data.updated_by,
      deletedAt: data.deleted_at ? new Date(data.deleted_at) : null,
    };
  }

  private mapToPOItem(
    data: DbPOItem,
    itemType?: 'inventory' | 'non_inventory' | 'service'
  ): PurchaseOrderItem {
    return {
      id: data.id,
      purchaseOrderId: data.purchase_order_id,
      productId: data.product_id,
      salesOrderItemId: data.sales_order_item_id,
      sku: data.sku,
      description: data.description,
      quantityOrdered: data.quantity_ordered,
      quantityReceived: data.quantity_received,
      unitCode: data.unit_code,
      unitPrice: data.unit_price,
      taxRate: Number(data.tax_rate),
      lineTotal: data.line_total,
      sortOrder: data.sort_order,
      supplierId: data.supplier_id,
      supplierName: data.supplier_name,
      itemType,
      createdAt: new Date(data.created_at),
      updatedAt: new Date(data.updated_at),
      createdBy: data.created_by,
      updatedBy: data.updated_by,
    };
  }

  private mapToListItem(
    data: {
      id: string;
      po_number: string;
      po_date: string;
      expected_delivery_date: string | null;
      status: POStatus;
      order_series: string | null;
      grand_total: number;
      currency_code: string;
      created_at: string;
      sales_order_id: string | null;
      warehouse_id: string | null;
      supplier_confirmed_at: string | null;
      production_status: 'not_started' | 'in_production' | 'ready_to_ship' | 'shipped' | null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sales_orders: any; // Joined data from sales_orders table
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      locations: any; // Joined data from locations table
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      shipments: any; // Joined data from shipments table
    },
    itemCounts: Record<string, number>,
    itemSuppliers: Record<string, string[]>
  ): POListItem {
    // Get orderSeries: prefer PO's own order_series, fallback to linked Sales Order
    const orderSeries = data.order_series || data.sales_orders?.order_series || null;

    // Extract latest shipment info (most recent by created_at)
    const shipments = data.shipments || [];
    const latestShipment = shipments.length > 0
      ? shipments.sort((a: any, b: any) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        )[0]
      : null;

    return {
      id: data.id,
      poNumber: data.po_number,
      poDate: data.po_date,
      expectedDeliveryDate: data.expected_delivery_date,
      status: data.status,
      orderSeries,
      grandTotal: data.grand_total,
      currencyCode: data.currency_code,
      itemCount: itemCounts[data.id] || 0,
      createdAt: new Date(data.created_at),
      suppliers: itemSuppliers[data.id] || [],
      salesOrderNumber: data.sales_orders?.order_number || null,
      customerName: data.sales_orders?.customers?.name || null,
      warehouseLocationName: data.locations?.name || null,
      // Shipment info (using load_status for Operations Dashboard)
      latestShipmentStatus: latestShipment?.load_status || null,
      latestShipmentNumber: latestShipment?.shipment_number || null,
      latestShipmentId: latestShipment?.id || null,
      totalShipments: shipments.length,
      // Supplier confirmation and production status
      supplierConfirmedAt: data.supplier_confirmed_at || null,
      productionStatus: data.production_status || null,
    };
  }

  /**
   * Sync order_series from PO to linked Sales Order
   * Called when order_series is updated on a PO that has a linked SO
   */
  async syncOrderSeriesToLinkedSO(
    poId: string,
    orderSeries: string | null,
    userId?: string
  ): Promise<void> {
    // Get the PO to find linked SO
    const { data: po, error: poError } = await db
      .from('purchase_orders')
      .select('sales_order_id')
      .eq('id', poId)
      .single();

    if (poError || !po?.sales_order_id) {
      // No linked SO, nothing to sync
      return;
    }

    // Update the linked SO's order_series
    const { error: soError } = await db
      .from('sales_orders')
      .update({
        order_series: orderSeries,
        updated_by: userId || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', po.sales_order_id);

    if (soError) {
      console.error('Failed to sync order_series to linked SO:', soError);
      throw new Error(`Failed to sync order_series to linked SO: ${soError.message}`);
    }

    console.log(`[PO] Synced order_series '${orderSeries}' to SO ${po.sales_order_id}`);
  }

  /**
   * Update order_series on PO and sync to linked SO if exists
   */
  async updateOrderSeries(
    poId: string,
    orderSeries: string | null,
    userId?: string
  ): Promise<void> {
    // Update the PO's order_series
    const { error: poError } = await db
      .from('purchase_orders')
      .update({
        order_series: orderSeries,
        updated_by: userId || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', poId);

    if (poError) {
      throw new Error(`Failed to update PO order_series: ${poError.message}`);
    }

    // Sync to linked SO if exists
    await this.syncOrderSeriesToLinkedSO(poId, orderSeries, userId);
  }

  /**
   * Update order_series on multiple POs (called when SO's order_series changes)
   */
  async updateOrderSeriesForSalesOrder(
    salesOrderId: string,
    orderSeries: string | null,
    userId?: string
  ): Promise<void> {
    const { error } = await db
      .from('purchase_orders')
      .update({
        order_series: orderSeries,
        updated_by: userId || null,
        updated_at: new Date().toISOString(),
      })
      .eq('sales_order_id', salesOrderId);

    if (error) {
      console.error('Failed to update order_series on linked POs:', error);
      throw new Error(`Failed to sync order_series to linked POs: ${error.message}`);
    }

    console.log(`[PO] Updated order_series '${orderSeries}' on all POs linked to SO ${salesOrderId}`);
  }
}

export const purchaseOrderRepository = new PurchaseOrderRepositoryImpl();
export type PurchaseOrderRepository = typeof purchaseOrderRepository;
