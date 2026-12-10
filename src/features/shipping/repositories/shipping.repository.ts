/**
 * Shipping Repository
 *
 * Database operations for shipping tracking.
 */

import { createClient } from '@/shared/lib/supabase/server';
import { createAdminClient } from '@/shared/lib/supabase/admin';
import { getDocumentNumberFormats, knownPrefixesOf } from '@/features/document-numbers/services/document-number.service';
import { isCustomerOrderNumber } from '@/features/document-numbers/lib/derive';
import type {
  ShippingEmail,
  ShippingEmailWithInbound,
  ShipmentStatusHistory,
  ShippingEmailExtraction,
  ShipmentReference,
} from '../types';

// ============================================
// STATUS ORDER CONSTANTS (for regression prevention)
// ============================================

/**
 * Tracking status progression order.
 * Status can only move forward in this list, never backwards.
 * Exception is special - it's a side-effect status that doesn't affect progression.
 */
const TRACKING_STATUS_ORDER: string[] = [
  'booked',
  'container_picked',
  'loaded_on_vessel',
  'departed_origin',
  'in_transit',
  'arrived_port',
  'customs_clearance',
  'on_rail',
  'at_ramp',
  'out_for_delivery',
  'delivered',
];

/**
 * Load status progression order for Operations Dashboard.
 */
const LOAD_STATUS_ORDER: string[] = ['open', 'in_transit', 'delivered'];

/**
 * Check if new status is a valid progression from current status.
 * Returns true if the transition is allowed.
 */
function isValidStatusProgression(
  currentStatus: string | null,
  newStatus: string,
  statusOrder: string[]
): boolean {
  // No current status - any status is valid
  if (!currentStatus) return true;

  // Exception status is always allowed (it's a side-effect, not progression)
  if (newStatus === 'exception') return true;

  // Hold status is always allowed (it's a side-effect, not progression)
  if (newStatus === 'hold') return true;

  const currentIdx = statusOrder.indexOf(currentStatus);
  const newIdx = statusOrder.indexOf(newStatus);

  // If either status is not in the list, allow the update
  if (currentIdx === -1 || newIdx === -1) return true;

  // Only allow forward progression or same status
  return newIdx >= currentIdx;
}

// ============================================
// SHIPPING EMAILS
// ============================================

/**
 * Create a shipping email record from extraction
 * Includes idempotency check - returns existing record if already processed
 */
export async function createShippingEmail(data: {
  inbound_email_id: string;
  extraction: ShippingEmailExtraction;
}): Promise<ShippingEmail | null> {
  const supabase = createAdminClient();

  // Idempotency check: Return existing record if this inbound email was already processed
  const { data: existing } = await supabase
    .from('shipping_emails')
    .select('*')
    .eq('inbound_email_id', data.inbound_email_id)
    .single();

  if (existing) {
    console.log(`[Shipping] Shipping email already exists for inbound ${data.inbound_email_id}, returning existing`);
    return existing as ShippingEmail;
  }

  const { data: record, error } = await supabase
    .from('shipping_emails')
    .insert({
      inbound_email_id: data.inbound_email_id,
      container_number: data.extraction.containerNumber,
      mbl_number: data.extraction.mblNumber,
      so_number: data.extraction.soNumber,
      vessel_name: data.extraction.vesselName,
      voyage_number: data.extraction.voyageNumber,
      detected_status: data.extraction.detectedStatus,
      status_description: data.extraction.statusDescription,
      current_location: data.extraction.currentLocation,
      eta_port: data.extraction.etaPort,
      eta_ramp: data.extraction.etaRamp,
      lfd_date: data.extraction.lfdDate,
      delivery_date: data.extraction.deliveryDate,
      has_issue: data.extraction.hasIssue,
      issue_type: data.extraction.issueType,
      issue_description: data.extraction.issueDescription,
      is_transload: data.extraction.isTransload,
      new_container_number: data.extraction.newContainerNumber,
      is_processed: false,
      extraction_confidence: data.extraction.confidence,
      raw_extraction: data.extraction as unknown as Record<string, unknown>,
      key_points: data.extraction.keyPoints,
    })
    .select()
    .single();

  if (error) {
    console.error('[Shipping] Error creating shipping email:', error);
    return null;
  }

  return record as ShippingEmail;
}

/**
 * Get shipping emails with pagination
 */
export async function getShippingEmails(params: {
  page?: number;
  limit?: number;
  isProcessed?: boolean;
  hasIssue?: boolean;
}): Promise<{ data: ShippingEmailWithInbound[]; total: number }> {
  const supabase = await createClient();
  const { page = 1, limit = 20, isProcessed, hasIssue } = params;
  const offset = (page - 1) * limit;

  let query = supabase
    .from('shipping_emails')
    .select(
      `
      *,
      inbound_emails (
        id,
        subject,
        from_email,
        from_name,
        received_at
      )
    `,
      { count: 'exact' }
    )
    .order('created_at', { ascending: false });

  if (isProcessed !== undefined) {
    query = query.eq('is_processed', isProcessed);
  }

  if (hasIssue !== undefined) {
    query = query.eq('has_issue', hasIssue);
  }

  query = query.range(offset, offset + limit - 1);

  const { data, error, count } = await query;

  if (error) {
    console.error('[Shipping] Error fetching shipping emails:', error);
    return { data: [], total: 0 };
  }

  return { data: data as ShippingEmailWithInbound[], total: count || 0 };
}

/**
 * Get a single shipping email by ID
 */
export async function getShippingEmailById(
  id: string
): Promise<ShippingEmailWithInbound | null> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('shipping_emails')
    .select(
      `
      *,
      inbound_emails (
        id,
        subject,
        from_email,
        from_name,
        received_at,
        text_body
      )
    `
    )
    .eq('id', id)
    .single();

  if (error) {
    console.error('[Shipping] Error fetching shipping email:', error);
    return null;
  }

  return data as ShippingEmailWithInbound;
}

// ============================================
// SO NUMBER NORMALIZATION
// ============================================

/** Customer order / shipment / PO prefixes from Settings > Document Numbers (Dec 10 2026) */
interface NumberPrefixes {
  customerOrder: string[];
  shipment: string[];
  purchaseOrder: string[];
}

async function loadNumberPrefixes(): Promise<NumberPrefixes> {
  const formats = await getDocumentNumberFormats();
  return {
    customerOrder: knownPrefixesOf(formats.sales_order),
    shipment: knownPrefixesOf(formats.shipment),
    purchaseOrder: knownPrefixesOf(formats.purchase_order),
  };
}

/** The prefix of `value` from this list (longest first), or null */
function matchPrefix(value: string, prefixes: string[]): string | null {
  const upper = value.toUpperCase();
  return [...prefixes].sort((a, b) => b.length - a.length).find((p) => upper.startsWith(p.toUpperCase())) ?? null;
}

/**
 * Normalize SO number to all possible formats for matching
 * Handles multiple formats:
 * - SO2600012 (compact: Galileo shipment/load numbers - SOYYNNNNN)
 * - C-SO-2600064 (current: Customer sales orders - C-SO-YYNNNNN)
 * - C-SO-2026-00012 (old expanded format - backward compatibility)
 * - SO-2026-00012 (very old format - backward compatibility)
 *
 * Dec 10 2026: the customer order and shipment prefixes (C-SO-, SO, and any
 * set later) come from Settings > Document Numbers. The two expanded formats
 * are old data only and stay as they were. With the default prefixes this
 * returns the same formats as before (plus the hyphenless C-SO2600064).
 *
 * Returns array of possible formats to try
 */
function normalizeSoNumber(soNumber: string, prefixes: NumberPrefixes): string[] {
  const formats: string[] = [soNumber.toUpperCase()]; // Always include original
  // const compactShipmentMatch = soNumber.match(/^SO(\d{2})(\d{5})$/i);
  // const currentCustomerMatch = soNumber.match(/^C-SO-(\d{2})(\d{5})$/i);

  // The digits after a known prefix (SO2600012 / C-SO-2600064 → 2600012 / 2600064)
  let digits: string | null = null;
  const prefix = matchPrefix(soNumber, [...prefixes.customerOrder, ...prefixes.shipment]);
  if (prefix) {
    const rest = soNumber.slice(prefix.length);
    if (/^\d+$/.test(rest)) {
      digits = rest;
    }
  }

  // Old expanded formats: C-SO-2026-00012 / SO-2026-00012 → 2600012
  const expandedMatch = soNumber.match(/^(?:C-SO|SO)-(\d{4})-(\d{5})$/i);
  if (!digits && expandedMatch && expandedMatch[1] && expandedMatch[2]) {
    digits = `${expandedMatch[1].slice(2)}${expandedMatch[2]}`;
  }

  if (digits) {
    for (const p of [...prefixes.customerOrder, ...prefixes.shipment]) {
      formats.push(`${p}${digits}`.toUpperCase());
    }
    // Old expanded spellings of a YYNNNNN number
    const yyMatch = digits.match(/^(\d{2})(\d{5})$/);
    if (yyMatch && yyMatch[1] && yyMatch[2]) {
      const yearFull = `20${yyMatch[1]}`;
      formats.push(`SO-${yearFull}-${yyMatch[2]}`); // Very old expanded format
      formats.push(`C-SO-${yearFull}-${yyMatch[2]}`); // Old customer expanded format
    }
  }

  return [...new Set(formats)]; // Remove duplicates
}

// ============================================
// SHIPMENT MATCHING
// ============================================

/** Shipment columns + its sales order, for matching results */
const SHIPMENT_REFERENCE_SELECT = `
  id,
  shipment_number,
  sales_order_id,
  sales_orders (
    order_number,
    customer_po_number,
    customers (
      id,
      name
    )
  )
`;

function toShipmentReference(row: Record<string, unknown>): ShipmentReference {
  const salesOrderData = row.sales_orders as unknown as {
    order_number: string;
    customer_po_number: string | null;
    customers: { id: string; name: string } | null;
  } | null;
  return {
    id: String(row.id),
    shipment_number: String(row.shipment_number),
    sales_order_id: (row.sales_order_id as string | null) ?? null,
    order_number: salesOrderData?.order_number,
    customer_name: salesOrderData?.customers?.name || null,
    customer_po_number: salesOrderData?.customer_po_number || null,
  };
}

/**
 * Find shipment by Shipment Order number or container number
 * Priority: a purchase order number in the email (PO26200004 → that PO's
 * shipment), the Shipment Order (SO2600034 = shipments.shipment_number), its
 * purchase order (PO-2600034), a customer sales order (C-SO…), then the
 * container number (can be shared)
 *
 * NOTE: SO/Shipment number matching handles multiple formats:
 * - SO2600012 (compact - Galileo shipment/load numbers - SOYYNNNNN)
 * - C-SO-2600064 (current - Customer sales orders - C-SO-YYNNNNN)
 * - C-SO-2026-00012 (old expanded customer format - backward compatibility)
 * - SO-2026-00012 (very old expanded format - backward compatibility)
 */
/** PO2600034 / PO-2600034 → every PO prefix (Settings > Document Numbers) */
function purchaseOrderFormats(reference: string, prefixes: NumberPrefixes): string[] {
  // const digits = reference.replace(/^PO-?/, '');
  // return [...new Set([reference, `PO-${digits}`, `PO${digits}`])];
  const prefix = matchPrefix(reference, prefixes.purchaseOrder);
  const digits = prefix ? reference.slice(prefix.length) : reference;
  return [...new Set([reference, ...prefixes.purchaseOrder.map((p) => `${p}${digits}`)])];
}

/** Newest shipment of the first purchase order found among these numbers */
async function findShipmentByPurchaseOrder(
  supabase: ReturnType<typeof createAdminClient>,
  poNumbers: string[],
  reference: string
): Promise<ShipmentReference | null> {
  if (poNumbers.length === 0) {
    return null;
  }
  const { data: po } = await supabase
    .from('purchase_orders')
    .select('id, po_number')
    .in('po_number', poNumbers)
    .is('deleted_at', null)
    .limit(1)
    .maybeSingle();
  if (!po) {
    return null;
  }
  const { data: shipment } = await supabase
    .from('shipments')
    .select(SHIPMENT_REFERENCE_SELECT)
    .eq('purchase_order_id', po.id)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!shipment) {
    return null;
  }
  console.log(`[Shipping] Matched by purchase order: ${reference} → ${po.po_number} → ${shipment.shipment_number}`);
  return toShipmentReference(shipment);
}

export async function findShipmentByReference(
  containerNumber?: string | null,
  soNumber?: string | null
): Promise<ShipmentReference | null> {
  const supabase = createAdminClient();
  const reference = soNumber?.trim().toUpperCase() || null;
  // C-SO… is a customer sales order; PO… is our purchase order; SO… in a
  // shipping email is the Shipment Order (load), the shipment created from
  // PO-… (PO-2600034 → SO2600034)
  // Dec 10 2026: prefixes from Settings > Document Numbers (were 'C-' and 'PO')
  const prefixes = await loadNumberPrefixes();
  // const isCustomerOrder = !!reference && reference.startsWith('C-');
  // const isPurchaseOrder = !!reference && reference.startsWith('PO');
  const isCustomerOrder = !!reference && isCustomerOrderNumber(reference, prefixes.customerOrder);
  const isPurchaseOrder = !!reference && !isCustomerOrder && !!matchPrefix(reference, prefixes.purchaseOrder);

  // PRIORITY 1a: purchase order number → that PO's shipment
  if (reference && isPurchaseOrder) {
    const byPurchaseOrder = await findShipmentByPurchaseOrder(supabase, purchaseOrderFormats(reference, prefixes), reference);
    if (byPurchaseOrder) {
      return byPurchaseOrder;
    }
  }

  if (reference && !isCustomerOrder && !isPurchaseOrder) {
    // const shipmentFormats = normalizeSoNumber(reference).filter((f) => !f.startsWith('C-'));
    const shipmentFormats = normalizeSoNumber(reference, prefixes).filter(
      (f) => !isCustomerOrderNumber(f, prefixes.customerOrder) && !f.startsWith('C-SO-')
    );

    // PRIORITY 1: Shipment Order number = shipments.shipment_number
    const { data: byNumber } = await supabase
      .from('shipments')
      .select(SHIPMENT_REFERENCE_SELECT)
      .in('shipment_number', shipmentFormats)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (byNumber) {
      console.log(`[Shipping] Matched by shipment order: ${reference} → ${byNumber.shipment_number}`);
      return toShipmentReference(byNumber);
    }

    // PRIORITY 2: the load's purchase order (the shipment got another number
    // because SO… was taken)
    // const poNumbers = shipmentFormats.filter((f) => /^SO\d/.test(f)).map((f) => `PO-${f.slice(2)}`);
    const poNumbers = shipmentFormats.flatMap((f) => {
      const shipmentPrefix = matchPrefix(f, prefixes.shipment);
      const rest = shipmentPrefix ? f.slice(shipmentPrefix.length) : '';
      return shipmentPrefix && /^\d/.test(rest) ? [`${prefixes.purchaseOrder[0]}${rest}`] : [];
    });
    const byPurchaseOrder = await findShipmentByPurchaseOrder(supabase, poNumbers, reference);
    if (byPurchaseOrder) {
      return byPurchaseOrder;
    }
  }

  // PRIORITY 3: a customer sales order (C-SO…) named in the email
  if (reference && isCustomerOrder) {
    const { data: salesOrder } = await supabase
      .from('sales_orders')
      .select('id')
      // .in('order_number', [...normalizeSoNumber(reference), reference.replace(/^C-SO-?/, 'C-SO')])
      .in('order_number', normalizeSoNumber(reference, prefixes))
      .is('deleted_at', null)
      .limit(1)
      .maybeSingle();

    if (salesOrder) {
      const { data: bySalesOrder } = await supabase
        .from('shipments')
        .select(SHIPMENT_REFERENCE_SELECT)
        .eq('sales_order_id', salesOrder.id)
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (bySalesOrder) {
        console.log(`[Shipping] Matched by sales order: ${reference} → ${bySalesOrder.shipment_number}`);
        return toShipmentReference(bySalesOrder);
      }
    }
  }

  // PRIORITY 3b (Dec 10 2026): the exact number in another format, for
  // prefixes changed in Settings > Document Numbers (e.g. a PO prefix that
  // does not start with "PO"). Only runs when nothing above matched.
  if (reference) {
    const { data: exactShipment } = await supabase
      .from('shipments')
      .select(SHIPMENT_REFERENCE_SELECT)
      .eq('shipment_number', reference)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (exactShipment) {
      console.log(`[Shipping] Matched by exact shipment number: ${reference}`);
      return toShipmentReference(exactShipment);
    }

    const byExactPurchaseOrder = await findShipmentByPurchaseOrder(supabase, [reference], reference);
    if (byExactPurchaseOrder) {
      return byExactPurchaseOrder;
    }

    const { data: exactSalesOrder } = await supabase
      .from('sales_orders')
      .select('id')
      .eq('order_number', reference)
      .is('deleted_at', null)
      .limit(1)
      .maybeSingle();
    if (exactSalesOrder) {
      const { data: bySalesOrder } = await supabase
        .from('shipments')
        .select(SHIPMENT_REFERENCE_SELECT)
        .eq('sales_order_id', exactSalesOrder.id)
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (bySalesOrder) {
        console.log(`[Shipping] Matched by exact sales order number: ${reference} → ${bySalesOrder.shipment_number}`);
        return toShipmentReference(bySalesOrder);
      }
    }
  }

  // PRIORITY 4: container number, then the original container (transload)
  if (containerNumber) {
    for (const column of ['container_number', 'original_container_number']) {
      const { data } = await supabase
        .from('shipments')
        .select(SHIPMENT_REFERENCE_SELECT)
        .eq(column, containerNumber)
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (data) {
        console.log(`[Shipping] Matched by ${column}: ${containerNumber} → ${data.shipment_number}`);
        return toShipmentReference(data);
      }
    }
  }

  return null;
}

// ============================================
// SHIPMENT UPDATE
// ============================================

/**
 * Update shipment with tracking info
 * Includes regression protection for status and ETA
 *
 * @param shipmentId - The shipment to update
 * @param data - Tracking data to update
 * @param eventTimestamp - Optional timestamp of the email event (for ETA comparison)
 */
export async function updateShipmentTracking(
  shipmentId: string,
  data: {
    container_number?: string;
    mbl_number?: string;
    vessel_name?: string;
    voyage_number?: string;
    tracking_status?: string;
    eta_port_tracking?: string;
    eta_ramp?: string;
    lfd_date?: string;
    has_issue?: boolean;
    issue_type?: string;
    issue_description?: string;
    transload_container?: string;
    original_container_number?: string;
    is_transloaded?: boolean;
    port_of_discharge?: string;
    final_destination?: string;
  },
  eventTimestamp?: string
): Promise<boolean> {
  const supabase = createAdminClient();

  // Get current shipment state for comparison
  const { data: current, error: fetchError } = await supabase
    .from('shipments')
    .select('tracking_status, eta_port_tracking, eta_ramp, last_tracking_update')
    .eq('id', shipmentId)
    .single();

  if (fetchError) {
    console.error('[Shipping] Error fetching current shipment:', fetchError);
    return false;
  }

  const updateData: Record<string, unknown> = { ...data };

  // MAP SHIPPING FIELDS TO STANDARD SHIPMENT FIELDS
  // So they show in the Shipments list UI
  if (data.container_number) {
    updateData.tracking_number = data.container_number; // Container # = Tracking #
  }
  if (data.vessel_name) {
    updateData.carrier = data.vessel_name; // Vessel name as carrier
  }
  // If no vessel but we have container, set carrier to SEAIR Global (freight forwarder)
  if (!data.vessel_name && data.container_number) {
    updateData.carrier = 'SEAIR Global';
  }

  // STATUS REGRESSION PROTECTION
  // Only allow status to move forward in the progression order
  if (data.tracking_status && current?.tracking_status) {
    if (!isValidStatusProgression(current.tracking_status, data.tracking_status, TRACKING_STATUS_ORDER)) {
      console.log(
        `[Shipping] Skipping status regression: ${current.tracking_status} → ${data.tracking_status}`
      );
      delete updateData.tracking_status;
    }
  }

  // ETA COMPARISON USING EVENT TIMESTAMP
  // Only update ETA if this event is newer than the last tracking update
  const currentLastUpdate = current?.last_tracking_update
    ? new Date(current.last_tracking_update).getTime()
    : 0;
  const eventTime = eventTimestamp
    ? new Date(eventTimestamp).getTime()
    : Date.now();

  // If this event is older than the last update, skip ETA updates
  if (eventTime < currentLastUpdate) {
    console.log(
      `[Shipping] Skipping ETA update from older event: event=${eventTimestamp}, last=${current?.last_tracking_update}`
    );
    delete updateData.eta_port_tracking;
    delete updateData.eta_ramp;
  }

  // Remove undefined values
  Object.keys(updateData).forEach((key) => {
    if (updateData[key] === undefined) {
      delete updateData[key];
    }
  });

  // If nothing to update after filtering, return success
  if (Object.keys(updateData).length === 0) {
    console.log('[Shipping] No updates needed after regression checks');
    return true;
  }

  // Add timestamps
  updateData.last_tracking_update = new Date().toISOString();
  updateData.updated_at = new Date().toISOString();

  const { error } = await supabase
    .from('shipments')
    .update(updateData)
    .eq('id', shipmentId);

  if (error) {
    console.error('[Shipping] Error updating shipment tracking:', error);
    return false;
  }

  return true;
}

// ============================================
// STATUS HISTORY
// ============================================

/**
 * Deduplication window in milliseconds (5 minutes)
 * Prevents duplicate status history entries from webhook retries
 */
const STATUS_HISTORY_DEDUP_WINDOW_MS = 5 * 60 * 1000;

/**
 * Create status history entry
 * Includes idempotency check - skips if same status exists within dedup window
 */
export async function createStatusHistory(data: {
  shipment_id: string;
  status: string;
  location?: string;
  inbound_email_id?: string;
  shipping_email_id?: string;
  notes?: string;
  raw_extract?: Record<string, unknown>;
}): Promise<ShipmentStatusHistory | null> {
  const supabase = createAdminClient();

  // Idempotency check: Skip if same status was recorded within the dedup window
  const dedupCutoff = new Date(Date.now() - STATUS_HISTORY_DEDUP_WINDOW_MS).toISOString();

  const { data: existing } = await supabase
    .from('shipment_status_history')
    .select('id, status_date')
    .eq('shipment_id', data.shipment_id)
    .eq('status', data.status)
    .gte('status_date', dedupCutoff)
    .order('status_date', { ascending: false })
    .limit(1)
    .single();

  if (existing) {
    console.log(
      `[Shipping] Skipping duplicate status history: ${data.status} already recorded at ${existing.status_date}`
    );
    return existing as ShipmentStatusHistory;
  }

  const { data: record, error } = await supabase
    .from('shipment_status_history')
    .insert({
      shipment_id: data.shipment_id,
      status: data.status,
      status_date: new Date().toISOString(),
      location: data.location,
      inbound_email_id: data.inbound_email_id,
      shipping_email_id: data.shipping_email_id,
      notes: data.notes,
      raw_extract: data.raw_extract,
    })
    .select()
    .single();

  if (error) {
    console.error('[Shipping] Error creating status history:', error);
    return null;
  }

  return record as ShipmentStatusHistory;
}

/**
 * Get status history for a shipment
 */
export async function getShipmentStatusHistory(
  shipmentId: string
): Promise<ShipmentStatusHistory[]> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('shipment_status_history')
    .select('*')
    .eq('shipment_id', shipmentId)
    .order('status_date', { ascending: false });

  if (error) {
    console.error('[Shipping] Error fetching status history:', error);
    return [];
  }

  return data as ShipmentStatusHistory[];
}

// ============================================
// LINKING
// ============================================

/**
 * Purchase order (supplier load) of a shipment, or null
 */
export async function getShipmentPurchaseOrderId(shipmentId: string): Promise<string | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from('shipments')
    .select('purchase_order_id')
    .eq('id', shipmentId)
    .maybeSingle();

  if (error) {
    console.error('[Shipping] Error reading shipment purchase order:', error);
    return null;
  }

  return data?.purchase_order_id ?? null;
}

/**
 * Link shipping email to shipment
 */
export async function linkShippingEmailToShipment(
  shippingEmailId: string,
  shipmentId: string
): Promise<boolean> {
  const supabase = createAdminClient();

  const { error } = await supabase
    .from('shipping_emails')
    .update({
      shipment_id: shipmentId,
      is_processed: true,
      is_matched: true,
      processed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', shippingEmailId);

  if (error) {
    console.error('[Shipping] Error linking email to shipment:', error);
    return false;
  }

  return true;
}

/**
 * Mark shipping email as processed (without match)
 */
export async function markShippingEmailProcessed(
  shippingEmailId: string
): Promise<boolean> {
  const supabase = createAdminClient();

  const { error } = await supabase
    .from('shipping_emails')
    .update({
      is_processed: true,
      is_matched: false,
      processed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', shippingEmailId);

  if (error) {
    console.error('[Shipping] Error marking email processed:', error);
    return false;
  }

  return true;
}

// ============================================
// SHIPMENT LOAD STATUS UPDATE (for Operations Dashboard)
// ============================================

/**
 * Map tracking status to load_status (for Operations Dashboard)
 * Tracking status from emails → load_status that Jenny sees
 */
const TRACKING_TO_LOAD_STATUS: Record<string, string> = {
  booked: 'open',
  container_picked: 'open',
  loaded_on_vessel: 'open',
  departed_origin: 'in_transit',
  in_transit: 'in_transit',
  arrived_port: 'in_transit',
  customs_clearance: 'in_transit',
  on_rail: 'in_transit',
  at_ramp: 'in_transit',
  out_for_delivery: 'in_transit',
  delivered: 'delivered',
  exception: 'hold',
};

/** Action Required texts written by tracking automation (safe to replace) */
// const AUTO_ACTION_MESSAGES = new Set([
// Nov 26 2026: exported for the CMA CGM "container on another booking" note
export const CMA_OTHER_TRIP_ACTION = 'Container reused on another CMA booking - confirm delivery';
export const AUTO_ACTION_MESSAGES = new Set([
  CMA_OTHER_TRIP_ACTION,
  'PO Confirmed - Awaiting Shipping Details', // set by the supplier portal
  'In Transit - Awaiting Delivery',
  'Arrived at Port - Awaiting Customs',
  'Customs Clearance in Progress',
  'On Rail - En Route to Ramp',
  'At Ramp - Ready for Pickup',
  'Out for Delivery',
  'Delivered',
  'Exception - Requires Attention',
]);

/**
 * Update shipment load_status based on tracking status
 * This updates the status shown in Operations Dashboard
 * Includes regression protection for load_status
 */
export async function updateShipmentLoadStatus(
  shipmentId: string,
  trackingStatus: string
): Promise<boolean> {
  const supabase = createAdminClient();

  const loadStatus = TRACKING_TO_LOAD_STATUS[trackingStatus] || 'open';

  // Get current load_status for regression check
  const { data: current, error: fetchError } = await supabase
    .from('shipments')
    .select('load_status, action_required')
    .eq('id', shipmentId)
    .single();

  if (fetchError) {
    console.error('[Shipping] Error fetching current load_status:', fetchError);
    return false;
  }

  // LOAD STATUS REGRESSION PROTECTION
  if (current?.load_status && !isValidStatusProgression(current.load_status, loadStatus, LOAD_STATUS_ORDER)) {
    console.log(
      `[Shipping] Skipping load_status regression: ${current.load_status} → ${loadStatus}`
    );
    return true; // Not an error, just skip the update
  }

  // Build action_required message based on status
  let actionRequired = '';
  switch (trackingStatus) {
    case 'in_transit':
    case 'departed_origin':
      actionRequired = 'In Transit - Awaiting Delivery';
      break;
    case 'arrived_port':
      actionRequired = 'Arrived at Port - Awaiting Customs';
      break;
    case 'customs_clearance':
      actionRequired = 'Customs Clearance in Progress';
      break;
    case 'on_rail':
      actionRequired = 'On Rail - En Route to Ramp';
      break;
    case 'at_ramp':
      actionRequired = 'At Ramp - Ready for Pickup';
      break;
    case 'out_for_delivery':
      actionRequired = 'Out for Delivery';
      break;
    case 'delivered':
      actionRequired = 'Delivered';
      break;
    case 'exception':
      actionRequired = 'Exception - Requires Attention';
      break;
  }

  // Only replace Action Required when it is empty or one of our own messages;
  // a note typed by the operations team must survive tracking updates.
  const currentAction = current?.action_required?.trim() || '';
  const canReplaceAction = !currentAction || AUTO_ACTION_MESSAGES.has(currentAction);

  const { error } = await supabase
    .from('shipments')
    .update({
      load_status: loadStatus,
      ...(canReplaceAction ? { action_required: actionRequired } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', shipmentId);

  if (error) {
    console.error('[Shipping] Error updating shipment load_status:', error);
    return false;
  }

  console.log(
    `[Shipping] Updated shipment ${shipmentId} load_status: ${trackingStatus} → ${loadStatus}`
  );
  return true;
}

// ============================================
// PURCHASE ORDER STATUS (supplier load tracking)
// ============================================

/**
 * Purchase order status for a tracking status (CMA CGM sync and shipping emails).
 * Tracking only moves the supplier load: the shipment and its purchase order.
 * The customer's sales order status is never changed by tracking.
 * Departed / in transit → in_transit; delivered → received.
 */
export function purchaseOrderStatusForTracking(trackingStatus: string): string | null {
  switch (trackingStatus) {
    case 'booked':
    case 'container_picked':
      return 'ready_to_ship';
    case 'loaded_on_vessel':
    case 'departed_origin':
    case 'in_transit':
    case 'arrived_port':
    case 'customs_clearance':
    case 'on_rail':
    case 'at_ramp':
    case 'out_for_delivery':
      return 'in_transit';
    case 'delivered':
      return 'received';
    default:
      return null;
  }
}

/**
 * Update purchase order status based on shipping tracking status
 * Called when shipment tracking status changes (e.g., delivered → PO received)
 */
export async function updatePurchaseOrderStatus(
  purchaseOrderId: string,
  newStatus: string
): Promise<boolean> {
  const supabase = createAdminClient();

  // First get current status to check if update is needed
  const { data: currentPO, error: fetchError } = await supabase
    .from('purchase_orders')
    .select('status')
    .eq('id', purchaseOrderId)
    .single();

  if (fetchError || !currentPO) {
    console.error('[Shipping] Error fetching purchase order:', fetchError);
    return false;
  }

  // PO status order - can only move forward
  const statusOrder = ['draft', 'sent', 'confirmed', 'in_production', 'ready_to_ship', 'in_transit', 'partial', 'received'];
  const currentIndex = statusOrder.indexOf(currentPO.status);
  const newIndex = statusOrder.indexOf(newStatus);

  // Only update if moving forward in the workflow
  if (newIndex <= currentIndex) {
    console.log(
      `[Shipping] Skipping PO status update: current=${currentPO.status}, proposed=${newStatus}`
    );
    return true; // Not an error, just no update needed
  }

  // Don't update cancelled orders
  if (currentPO.status === 'cancelled') {
    console.log('[Shipping] Skipping PO status update: order is cancelled');
    return true;
  }

  const { error } = await supabase
    .from('purchase_orders')
    .update({
      status: newStatus,
      updated_at: new Date().toISOString(),
    })
    .eq('id', purchaseOrderId);

  if (error) {
    console.error('[Shipping] Error updating purchase order status:', error);
    return false;
  }

  console.log(
    `[Shipping] Updated PO ${purchaseOrderId} status: ${currentPO.status} → ${newStatus}`
  );
  return true;
}
