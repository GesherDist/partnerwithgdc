'use client';

import { useState, useTransition, useEffect } from 'react';
import Link from 'next/link';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@/shared/components/ui/sheet';
import { Badge } from '@/shared/components/ui/badge';
import { Button } from '@/shared/components/ui/button';
import { Separator } from '@/shared/components/ui/separator';
import { Skeleton } from '@/shared/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/shared/components/ui/table';
// Used only by the old Send Confirmation Dialog (replaced Nov 7 2026)
// import {
//   AlertDialog,
//   AlertDialogAction,
//   AlertDialogCancel,
//   AlertDialogContent,
//   AlertDialogDescription,
//   AlertDialogFooter,
//   AlertDialogHeader,
//   AlertDialogTitle,
// } from '@/shared/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/shared/components/ui/select';
import { Pencil, Building2, MapPin, Send, Loader2, Calendar, X, Layers, Warehouse, PackageCheck, ShoppingCart, FileText, Mail } from 'lucide-react';
import { PdfViewerModal } from '@/shared/components/pdf-viewer';
import { EmailPurchaseOrderDialog } from './EmailPurchaseOrderDialog';
import { toast } from 'sonner';
import { cn } from '@/shared/lib/utils';
import { usePurchaseOrder } from '../hooks/usePurchaseOrder';
// sendPurchaseOrder: now called through emailPurchaseOrderToSupplier (EmailPurchaseOrderDialog)
// import { sendPurchaseOrder, getSuppliersForDropdown, updatePOSupplier, getPurchaseOrderAllocations } from '../actions';
import { getSuppliersForDropdown, updatePOSupplier, getPurchaseOrderAllocations } from '../actions';
import type { PurchaseOrderAllocationSummary } from '../actions';
import { PO_STATUS_COLORS, PO_STATUS_LABELS } from '../types';
import type { ViewPurchaseOrderDrawerProps, SupplierSummary } from '../types';
// import { ORDER_SERIES } from '@/shared/lib/global-data';
// Order series list from Settings > Order Series (Dec 10 2026)
import { useOrderSeries } from '@/features/order-series/hooks/useOrderSeries';
import { orderSeriesOptions } from '@/features/order-series/types';
import { LOAD_STATUS_COLORS, LOAD_STATUS_LABELS } from '@/features/shipments/types';
import { updateSalesOrderSeries } from '@/features/sales-orders/actions';
import { useAuthStore } from '@/shared/stores';
import { ReceivePurchaseOrderDialog } from './ReceivePurchaseOrderDialog';
import { SellPurchaseOrderDialog } from './SellPurchaseOrderDialog';

/** PO statuses from which delivered tires can be received into a warehouse */
/** Receive into Warehouse works for any supplier-confirmed PO, whatever its later status (e.g. Invoiced) */
const NOT_RECEIVABLE_STATUSES = ['draft', 'sent', 'cancelled'];

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Format cents to currency with thousand separators
 */
function formatCurrency(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}

export function ViewPurchaseOrderDrawer({
  open,
  onClose,
  poId,
  onEdit,
}: ViewPurchaseOrderDrawerProps) {
  const { data: po, isLoading, refetch } = usePurchaseOrder(open ? poId : null);
  // startTransition was only used by the old Send dialog (replaced Nov 7 2026)
  // const [isPending, startTransition] = useTransition();
  const [isPending] = useTransition();
  // const [showSendDialog, setShowSendDialog] = useState(false);
  /** Send / Email PO dialog: "send" = draft PO (email + mark Sent), "email" = re-send */
  const [emailDialogMode, setEmailDialogMode] = useState<'send' | 'email' | null>(null);
  const [showReceiveDialog, setShowReceiveDialog] = useState(false);
  const orderSeriesList = useOrderSeries();
  const [showSellDialog, setShowSellDialog] = useState(false);
  const [showPdfModal, setShowPdfModal] = useState(false);
  const { hasPermission } = useAuthStore();

  // Inline editing state
  const [suppliers, setSuppliers] = useState<SupplierSummary[]>([]);
  const [isEditingSupplier, setIsEditingSupplier] = useState(false);
  const [isUpdatingSupplier, setIsUpdatingSupplier] = useState(false);
  // Order Series edit - updates the linked Sales Order
  const [isEditingOrderSeries, setIsEditingOrderSeries] = useState(false);
  const [isUpdatingOrderSeries, setIsUpdatingOrderSeries] = useState(false);
  // Warehouses state
  const [warehouses, setWarehouses] = useState<Array<{ id: string; name: string }>>([]);
  // Customer orders this container is allocated to
  const [allocations, setAllocations] = useState<PurchaseOrderAllocationSummary[]>([]);
  const [fullySold, setFullySold] = useState(false);
  const [soldOut, setSoldOut] = useState(false);

  // Load suppliers when editing
  useEffect(() => {
    if (isEditingSupplier && suppliers.length === 0) {
      loadSuppliers();
    }
  }, [isEditingSupplier, suppliers.length]);

  // Load warehouses on mount
  useEffect(() => {
    if (open) {
      loadWarehouses();
    }
  }, [open]);

  // Load customer allocations whenever the PO (re)loads
  useEffect(() => {
    let cancelled = false;
    setAllocations([]);
    setFullySold(false);
    setSoldOut(false);
    if (!open || !po?.id) {
      return;
    }
    getPurchaseOrderAllocations(po.id).then((result) => {
      if (!cancelled && result.success && result.data) {
        setAllocations(result.data.allocations);
        setFullySold(result.data.fullySold);
        setSoldOut(result.data.soldOut);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, po]);

  const loadSuppliers = async () => {
    const data = await getSuppliersForDropdown();
    setSuppliers(data);
  };

  const loadWarehouses = async () => {
    try {
      const { getAllLocationsAction } = await import('@/features/locations/actions');
      const result = await getAllLocationsAction({ type: 'warehouse' });

      if (result.success && result.data) {
        const locs = result.data.map((loc) => ({
          id: loc.id,
          name: `${loc.locationCode} - ${loc.name}`,
        }));
        setWarehouses(locs);
      }
    } catch (error) {
      console.error('Failed to load warehouses:', error);
    }
  };

  // Get current supplier from items (assuming all items have same supplier)
  const currentSupplier = po?.items.find((item) => item.supplierId)?.supplierName || null;
  const currentSupplierId = po?.items.find((item) => item.supplierId)?.supplierId || null;

  const handleEditClick = () => {
    if (po && onEdit) {
      // Call onEdit which will handle closing drawer and opening edit modal
      onEdit(po);
    }
  };

  const handleUpdateSupplier = async (supplierId: string) => {
    if (!po) { return; }

    const supplierIdValue = supplierId === 'none' ? null : supplierId;
    const supplier = suppliers.find((s) => s.id === supplierIdValue);
    const supplierName = supplier?.name || null;

    setIsUpdatingSupplier(true);
    try {
      const result = await updatePOSupplier(po.id, supplierIdValue, supplierName);
      if (result.success) {
        toast.success('Supplier updated');
        setIsEditingSupplier(false);
        refetch();
      } else {
        toast.error(result.error || 'Failed to update supplier');
      }
    } catch {
      toast.error('Failed to update supplier');
    } finally {
      setIsUpdatingSupplier(false);
    }
  };

  // Order Series edit - updates the linked Sales Order
  const handleUpdateOrderSeries = async (orderSeries: string) => {
    if (!po || !po.salesOrderId) {
      toast.error('No linked Sales Order to update');
      return;
    }

    const orderSeriesValue = orderSeries === 'none' ? null : orderSeries;

    setIsUpdatingOrderSeries(true);
    try {
      const result = await updateSalesOrderSeries(po.salesOrderId, orderSeriesValue);
      if (result.success) {
        toast.success('Order Series updated on Sales Order');
        setIsEditingOrderSeries(false);
        refetch();
      } else {
        toast.error(result.error || 'Failed to update Order Series');
      }
    } catch {
      toast.error('Failed to update Order Series');
    } finally {
      setIsUpdatingOrderSeries(false);
    }
  };

  // Can edit only for draft and sent POs
  // Editable at any status except cancelled (receipts and allocations are checked on save)
  const canInlineEdit = hasPermission('purchase_orders.edit') && po && po.status !== 'cancelled';
  // Same permissions as sendPurchaseOrder / updateSalesOrderSeries
  const canSend = hasPermission('purchase_orders.send');
  const canEditOrderSeries = hasPermission('orders.edit');
  // Sell the container to customer orders before it arrives: tires left to
  // sell, nothing received into stock (same rule as Sales Order → Add
  // Allocation). One PO can be sold to several orders; a PO linked to an order
  // without allocations (older direct link) counts as sold.
  const canSell =
    hasPermission('allocation.decide') &&
    !!po &&
    (!po.salesOrderId || allocations.length > 0) &&
    !fullySold &&
    !soldOut &&
    !['draft', 'sent', 'cancelled'].includes(po.status) &&
    po.items.every((item) => Number(item.quantityReceived ?? 0) === 0);

  // Replaced Nov 7 2026 by EmailPurchaseOrderDialog (emails the PDF, then marks Sent):
  // const handleSendToSupplier = () => {
  //   if (!po) {
  //     return;
  //   }
  //
  //   startTransition(async () => {
  //     try {
  //       const result = await sendPurchaseOrder(po.id);
  //       if (result.success) {
  //         toast.success(`PO ${po.poNumber} sent to supplier`);
  //         setShowSendDialog(false);
  //         refetch();
  //       } else {
  //         toast.error(result.error || 'Failed to send PO');
  //       }
  //     } catch (error) {
  //       console.error('Error sending PO:', error);
  //       toast.error('Failed to send PO');
  //     }
  //   });
  // };

  return (
    <Sheet open={open} onOpenChange={(isOpen) => {
      // Prevent closing while sending
      if (!isOpen && isPending) {
        return;
      }
      if (!isOpen) {
        onClose();
      }
    }}>
      <SheetContent className="w-full sm:max-w-2xl overflow-y-auto">
        <SheetHeader className="space-y-4">
          <div className="space-y-1">
            {isLoading ? (
              <>
                <Skeleton className="h-6 w-32" />
                <Skeleton className="h-4 w-24" />
              </>
            ) : po ? (
              <>
                <SheetTitle className="text-xl">{po.poNumber}</SheetTitle>
                <div className="flex items-center gap-3 text-sm text-muted-foreground">
                  <div className="flex items-center gap-1">
                    <Calendar className="h-3.5 w-3.5" />
                    <span>{new Date(po.poDate).toLocaleDateString()}</span>
                  </div>
                  {po.orderSeries && (
                    <Badge variant="secondary" className="text-xs font-medium">
                      {po.orderSeries}
                    </Badge>
                  )}
                  <Badge
                    variant="outline"
                    className={cn(
                      'text-xs font-medium',
                      po.load_status ? LOAD_STATUS_COLORS[po.load_status] : PO_STATUS_COLORS[po.status]
                    )}
                  >
                    {po.load_status ? LOAD_STATUS_LABELS[po.load_status] : PO_STATUS_LABELS[po.status]}
                  </Badge>
                </div>
              </>
            ) : null}
          </div>
        </SheetHeader>

        {isLoading ? (
          <div className="mt-6 space-y-6">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : po ? (
          <div className="mt-6 space-y-6">
            {/* Ship To Address */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                Ship To
              </h3>
              <div className="flex items-start gap-2 text-sm">
                <MapPin className="h-4 w-4 text-muted-foreground mt-0.5" />
                <div>
                  {po.shipToAddressStreet && <p>{po.shipToAddressStreet}</p>}
                  <p>
                    {[
                      po.shipToAddressCity,
                      po.shipToAddressState,
                      po.shipToAddressPostalCode,
                    ]
                      .filter(Boolean)
                      .join(', ')}
                  </p>
                  {po.shipToAddressCountry && <p>{po.shipToAddressCountry}</p>}
                </div>
              </div>
            </div>

            <Separator />

            {/* Supplier, Order Series & Warehouse - Editable */}
            <div className="grid grid-cols-3 gap-4">
              {/* Supplier */}
              <div className="flex items-start gap-3">
                <div className="text-muted-foreground mt-0.5 flex-shrink-0">
                  <Building2 className="h-4 w-4" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground mb-0.5">Supplier</p>
                  {isEditingSupplier ? (
                    <div className="flex items-center gap-2">
                      <Select
                        defaultValue={currentSupplierId || 'none'}
                        onValueChange={handleUpdateSupplier}
                        disabled={isUpdatingSupplier}
                      >
                        <SelectTrigger className="h-8 w-[180px]">
                          <SelectValue placeholder="Select supplier" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Select supplier</SelectItem>
                          {suppliers.map((supplier) => (
                            <SelectItem key={supplier.id} value={supplier.id}>
                              {supplier.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {isUpdatingSupplier ? (
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      ) : (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6"
                          onClick={() => setIsEditingSupplier(false)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground">
                        {currentSupplier || '-'}
                      </p>
                      {canInlineEdit && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6 text-muted-foreground hover:text-foreground"
                          onClick={() => setIsEditingSupplier(true)}
                          title="Edit supplier"
                        >
                          <Pencil className="h-3 w-3" />
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Order Series - Editable (updates linked Sales Order) */}
              <div className="flex items-start gap-3">
                <div className="text-muted-foreground mt-0.5 flex-shrink-0">
                  <Layers className="h-4 w-4" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground mb-0.5">Order Series</p>
                  {isEditingOrderSeries ? (
                    <div className="flex items-center gap-2">
                      <Select
                        defaultValue={po.orderSeries || 'none'}
                        onValueChange={handleUpdateOrderSeries}
                        disabled={isUpdatingOrderSeries}
                      >
                        <SelectTrigger className="h-8 w-[140px]">
                          <SelectValue placeholder="Select" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">None</SelectItem>
                          {orderSeriesOptions(orderSeriesList, po.orderSeries).map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {isUpdatingOrderSeries ? (
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      ) : (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6"
                          onClick={() => setIsEditingOrderSeries(false)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground">
                        {po.orderSeries || '-'}
                      </p>
                      {canEditOrderSeries && po.salesOrderId && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6 text-muted-foreground hover:text-foreground"
                          onClick={() => setIsEditingOrderSeries(true)}
                          title="Edit Order Series (updates Sales Order)"
                        >
                          <Pencil className="h-3 w-3" />
                        </Button>
                      )}
                    </div>
                  )}
                  {po.salesOrderId && (
                    <p className="text-xs text-muted-foreground mt-1">
                      From linked Sales Order
                    </p>
                  )}
                </div>
              </div>

              {/* Warehouse */}
              <div className="flex items-start gap-3">
                <div className="text-muted-foreground mt-0.5 flex-shrink-0">
                  <Warehouse className="h-4 w-4" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-muted-foreground mb-0.5">Warehouse</p>
                  <p className="text-sm font-medium text-foreground">
                    {po.warehouseId
                      ? warehouses.find(w => w.id === po.warehouseId)?.name || 'Loading...'
                      : 'Unallocated'}
                  </p>
                  {po.warehouseId && (
                    <p className="text-xs text-muted-foreground mt-1">
                      Inventory received here
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Customer orders this container is allocated to */}
            {allocations.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                  Allocated to Customers
                </h3>
                <div className="rounded-lg border divide-y">
                  {allocations.map((a) => (
                    <div key={a.id} className="flex items-center justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{a.customerName || 'Unknown customer'}</p>
                        <p className="text-xs text-muted-foreground">
                          {a.orderNumber || '-'}
                          {a.customerPoNumber ? ` · Customer PO ${a.customerPoNumber}` : ''}
                          {a.sku ? ` · ${a.sku}` : ''}
                        </p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <p className="text-sm font-semibold">{a.quantity} tires</p>
                        <p className="text-xs text-muted-foreground capitalize">{a.status}</p>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  {fullySold
                    ? 'The whole container is sold. These tires go to the customer, not into warehouse stock.'
                    : 'Only the tires not allocated above go into warehouse stock when received.'}
                </p>
              </div>
            )}

            <Separator />

            {/* Items */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                Items ({po.items.length})
              </h3>
              <div className="rounded-md border overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/50">
                      <TableHead className="font-semibold">Product</TableHead>
                      <TableHead className="text-right font-semibold">Qty</TableHead>
                      <TableHead className="text-right font-semibold">Unit Price</TableHead>
                      <TableHead className="text-right font-semibold">Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {po.items.map((item) => {
                      const isServiceOrNonInventory = item.itemType === 'service' || item.itemType === 'non_inventory';
                      return (
                        <TableRow key={item.id}>
                          <TableCell>
                            <div>
                              <p className="font-medium text-foreground">{item.sku}</p>
                              {item.description && (
                                <p className="text-sm text-muted-foreground">{item.description}</p>
                              )}
                              {item.supplierId && (
                                <Link
                                  href={`/suppliers/${item.supplierId}`}
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-xs inline-flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors mt-1"
                                >
                                  <Building2 className="h-3 w-3" />
                                  <span>{item.supplierName}</span>
                                </Link>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            {isServiceOrNonInventory ? (
                              <span className="text-muted-foreground">-</span>
                            ) : (
                              <>
                                <span className="font-medium">{item.quantityOrdered}</span>
                                {item.quantityReceived > 0 && (
                                  <p className="text-xs text-emerald-600">
                                    {item.quantityReceived} received
                                  </p>
                                )}
                              </>
                            )}
                          </TableCell>
                          <TableCell className="text-right">{formatCurrency(item.unitPrice)}</TableCell>
                          <TableCell className="text-right font-semibold">{formatCurrency(item.lineTotal)}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>

            <Separator />

            {/* Totals */}
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Subtotal</span>
                <span>{formatCurrency(po.subtotal)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Tax</span>
                <span>{formatCurrency(po.taxTotal)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Shipping</span>
                <span>{formatCurrency(po.shippingCost)}</span>
              </div>
              <Separator />
              <div className="flex justify-between font-semibold text-base">
                <span>Grand Total</span>
                <span>{formatCurrency(po.grandTotal)}</span>
              </div>
            </div>

            {/* Notes */}
            {(po.vendorNotes || po.internalNotes) && (
              <>
                <Separator />
                <div className="space-y-3">
                  {po.vendorNotes && (
                    <div>
                      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-2">
                        Vendor Notes
                      </h3>
                      <p className="text-sm whitespace-pre-wrap">{po.vendorNotes}</p>
                    </div>
                  )}
                  {po.internalNotes && (
                    <div>
                      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-2">
                        Internal Notes
                      </h3>
                      <p className="text-sm whitespace-pre-wrap">{po.internalNotes}</p>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* Actions */}
            <Separator />
            {/* Grid so the action buttons wrap instead of overflowing the drawer */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Button
                variant="outline"
                onClick={() => setShowPdfModal(true)}
                className="flex-1"
              >
                <FileText className="mr-2 h-4 w-4" />
                View PDF
              </Button>
              {hasPermission('purchase_orders.receive') &&
                !NOT_RECEIVABLE_STATUSES.includes(po.status) &&
                !fullySold &&
                po.items.some((item) => item.quantityOrdered > item.quantityReceived) && (
                <Button
                  variant="outline"
                  onClick={() => setShowReceiveDialog(true)}
                  className="flex-1"
                  disabled={isPending}
                >
                  <PackageCheck className="mr-2 h-4 w-4" />
                  Receive into Warehouse
                </Button>
              )}
              {canSell && (
                <Button
                  variant="outline"
                  onClick={() => setShowSellDialog(true)}
                  className="flex-1"
                  disabled={isPending}
                >
                  <ShoppingCart className="mr-2 h-4 w-4" />
                  Sell to Sales Order
                </Button>
              )}
              {onEdit && po.status !== 'cancelled' && (
                <Button
                  variant="outline"
                  onClick={handleEditClick}
                  className="flex-1"
                  disabled={isPending}
                >
                  <Pencil className="mr-2 h-4 w-4" />
                  Edit PO
                </Button>
              )}
              {canSend && po.status === 'draft' && po.items.some((item) => item.supplierId) && (
                <Button
                  onClick={() => setEmailDialogMode('send')}
                  className="flex-1"
                  disabled={isPending}
                >
                  {isPending ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Sending...
                    </>
                  ) : (
                    <>
                      <Send className="mr-2 h-4 w-4" />
                      Send to Supplier
                    </>
                  )}
                </Button>
              )}
              {canSend && po.status === 'draft' && !po.items.some((item) => item.supplierId) && (
                <Button disabled className="flex-1" title="Assign suppliers to items first">
                  <Send className="mr-2 h-4 w-4" />
                  Send to Supplier
                </Button>
              )}
              {/* Re-send the PO PDF by email (e.g. the supplier did not get it); status unchanged */}
              {canSend && po.status !== 'draft' && po.status !== 'cancelled' && po.items.some((item) => item.supplierId) && (
                <Button
                  variant="outline"
                  onClick={() => setEmailDialogMode('email')}
                  className="flex-1"
                >
                  <Mail className="mr-2 h-4 w-4" />
                  Email PO to Supplier
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-6 text-center text-muted-foreground">
            Purchase order not found
          </div>
        )}

        {/* PDF Viewer Modal (view + download, like Sales Order) */}
        {po && (
          <PdfViewerModal
            open={showPdfModal}
            onClose={() => setShowPdfModal(false)}
            pdfUrl={`/api/purchase-orders/${po.id}/pdf`}
            title={`Purchase Order - ${po.poNumber}`}
            fileName={`PurchaseOrder-${po.poNumber}.pdf`}
          />
        )}

        {/* Sell to Sales Order Dialog */}
        {po && canSell && (
          <SellPurchaseOrderDialog
            purchaseOrderId={po.id}
            open={showSellDialog}
            onOpenChange={setShowSellDialog}
            onSold={() => refetch()}
          />
        )}

        {/* Receive into Warehouse Dialog */}
        <ReceivePurchaseOrderDialog
          open={showReceiveDialog}
          purchaseOrderId={po?.id ?? null}
          onClose={() => setShowReceiveDialog(false)}
          onSuccess={() => refetch()}
        />

        {/* Send / Email PO Dialog (Nov 7 2026): emails the PO PDF to the selected supplier contacts.
            "send" (draft) also marks the PO as Sent; "email" re-sends a PO without changing its status. */}
        {po && (
          <EmailPurchaseOrderDialog
            open={emailDialogMode !== null}
            onOpenChange={(next) => {
              if (!next) {
                setEmailDialogMode(null);
              }
            }}
            purchaseOrderId={po.id}
            poNumber={po.poNumber}
            mode={emailDialogMode ?? 'email'}
            onDone={() => refetch()}
          />
        )}

        {/* Old Send Confirmation Dialog (status change only, no email) — replaced Nov 7 2026:
        <AlertDialog open={showSendDialog} onOpenChange={setShowSendDialog}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Send PO to Suppliers?</AlertDialogTitle>
              <AlertDialogDescription>
                This will send <span className="font-semibold">{po?.poNumber}</span> to suppliers:{' '}
                <span className="font-semibold">
                  {[...new Set(po?.items.filter((i) => i.supplierName).map((i) => i.supplierName))].join(', ') || 'N/A'}
                </span>.
                <br /><br />
                Suppliers will be able to view and respond to this PO in their portal.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={handleSendToSupplier} disabled={isPending}>
                {isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Sending...
                  </>
                ) : (
                  'Send PO'
                )}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        */}
      </SheetContent>
    </Sheet>
  );
}
