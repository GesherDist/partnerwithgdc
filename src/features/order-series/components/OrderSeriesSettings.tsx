'use client';

/**
 * Settings > Order Series (Dec 10 2026)
 *
 * Add / edit / reorder order series (GDC 0, GDC 1, ...). Records store the
 * code as text, so a used code is locked and a used series can only be set
 * inactive, never deleted. Editing needs settings.edit_order_series; changes are audit
 * logged.
 */

import { useCallback, useEffect, useState } from 'react';
import { format } from 'date-fns';
import { ArrowDown, ArrowUp, Layers, Loader2, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/components/ui/card';
import { Button } from '@/shared/components/ui/button';
import { Input } from '@/shared/components/ui/input';
import { Label } from '@/shared/components/ui/label';
import { Switch } from '@/shared/components/ui/switch';
import { Badge } from '@/shared/components/ui/badge';
import { Skeleton } from '@/shared/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/shared/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/shared/components/ui/alert-dialog';
import { cn } from '@/shared/lib/utils';
import {
  addOrderSeries,
  editOrderSeries,
  getOrderSeriesSettingsData,
  removeOrderSeries,
  saveOrderSeriesOrder,
  type OrderSeriesSettingsData,
} from '../actions';
import { refreshOrderSeries } from '../hooks/useOrderSeries';
import {
  ORDER_SERIES_CODE_PATTERN,
  ORDER_SERIES_CODE_RULE,
  isOrderSeriesUsed,
  normalizeOrderSeriesCode,
  type OrderSeriesInput,
  type OrderSeriesSettingsItem,
} from '../types';

const EMPTY_INPUT: OrderSeriesInput = { code: '', description: '', isActive: true, isSupplierCycle: false };

function usageText(item: OrderSeriesSettingsItem): string {
  const { salesOrders, purchaseOrders, cycleCosts } = item.usage;
  const parts = [
    salesOrders > 0 && `${salesOrders} C-SO`,
    purchaseOrders > 0 && `${purchaseOrders} PO`,
    cycleCosts > 0 && `${cycleCosts} cost${cycleCosts === 1 ? '' : 's'}`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Not used';
}

// ============================================
// Add / edit dialog
// ============================================

interface EditDialogProps {
  /** null = add a new series */
  item: OrderSeriesSettingsItem | null;
  open: boolean;
  existingCodes: string[];
  onClose: () => void;
  onSaved: () => void;
}

function OrderSeriesDialog({ item, open, existingCodes, onClose, onSaved }: EditDialogProps) {
  const [input, setInput] = useState<OrderSeriesInput>(EMPTY_INPUT);
  const [saving, setSaving] = useState(false);
  const codeLocked = !!item && isOrderSeriesUsed(item.usage);

  useEffect(() => {
    if (open) {
      setInput(
        item
          ? { code: item.code, description: item.description, isActive: item.isActive, isSupplierCycle: item.isSupplierCycle }
          : EMPTY_INPUT
      );
    }
  }, [open, item]);

  const code = normalizeOrderSeriesCode(input.code);
  const codeError = !code
    ? null
    : !ORDER_SERIES_CODE_PATTERN.test(code)
      ? ORDER_SERIES_CODE_RULE
      : existingCodes.some((c) => c.toLowerCase() === code.toLowerCase() && c !== item?.code)
        ? `"${code}" already exists`
        : null;
  const canSave = !!code && !codeError && !saving;

  const handleSave = async () => {
    if (!canSave) {
      return;
    }
    setSaving(true);
    const payload = { ...input, code };
    const result = item ? await editOrderSeries(item.code, payload) : await addOrderSeries(payload);
    setSaving(false);
    if (!result.success) {
      toast.error(result.error);
      return;
    }
    toast.success(item ? `Order series ${result.data.code} saved` : `Order series ${result.data.code} added`);
    onSaved();
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{item ? `Edit ${item.code}` : 'Add order series'}</DialogTitle>
          <DialogDescription>
            {item
              ? 'Changes apply everywhere the series is listed.'
              : 'The new series shows in C-SO / PO dropdowns, cycle costs and as an Operations Dashboard tab.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="order-series-code">Code</Label>
            <Input
              id="order-series-code"
              value={input.code}
              maxLength={20}
              placeholder="e.g. GDC 4"
              disabled={codeLocked || saving}
              onChange={(e) => setInput({ ...input, code: e.target.value })}
              className={cn(codeError && 'border-destructive focus-visible:ring-destructive')}
            />
            {codeLocked ? (
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Lock className="h-3 w-3" />
                Used by {usageText(item!)}: the code is saved on those records, so it cannot change.
              </p>
            ) : codeError ? (
              <p className="text-xs text-destructive">{codeError}</p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Saved on every C-SO / PO of this series. It cannot change once used.
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="order-series-description">Description</Label>
            <Input
              id="order-series-description"
              value={input.description}
              maxLength={200}
              placeholder="e.g. Order series for Q2 → Q3 2027"
              disabled={saving}
              onChange={(e) => setInput({ ...input, description: e.target.value })}
            />
          </div>

          <div className="flex items-start justify-between gap-4 rounded-md border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="order-series-active">Active</Label>
              <p className="text-xs text-muted-foreground">
                Inactive: hidden for new C-SOs / POs; existing records and the dashboard tab still show it.
              </p>
            </div>
            <Switch
              id="order-series-active"
              checked={input.isActive}
              disabled={saving}
              onCheckedChange={(checked) => setInput({ ...input, isActive: checked })}
            />
          </div>

          <div className="flex items-start justify-between gap-4 rounded-md border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="order-series-supplier">Supplier cycle</Label>
              <p className="text-xs text-muted-foreground">
                Operations Dashboard edits its rows with supplier (Galileo) statuses, as for GDC 0.
              </p>
            </div>
            <Switch
              id="order-series-supplier"
              checked={input.isSupplierCycle}
              disabled={saving}
              onCheckedChange={(checked) => setInput({ ...input, isSupplierCycle: checked })}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={!canSave}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {item ? 'Save' : 'Add series'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================
// Settings card
// ============================================

export function OrderSeriesSettings() {
  const [data, setData] = useState<OrderSeriesSettingsData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; item: OrderSeriesSettingsItem | null }>({ open: false, item: null });
  const [deleting, setDeleting] = useState<OrderSeriesSettingsItem | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const result = await getOrderSeriesSettingsData();
    if (result.success) {
      setData(result.data);
      setLoadError(null);
    } else {
      setLoadError(result.error);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const afterChange = useCallback(async () => {
    await Promise.all([load(), refreshOrderSeries()]);
  }, [load]);

  const move = async (index: number, direction: -1 | 1) => {
    if (!data) {
      return;
    }
    const codes = data.items.map((i) => i.code);
    const target = index + direction;
    if (target < 0 || target >= codes.length) {
      return;
    }
    [codes[index], codes[target]] = [codes[target]!, codes[index]!];
    setBusy(true);
    const result = await saveOrderSeriesOrder(codes);
    setBusy(false);
    if (!result.success) {
      toast.error(result.error);
      return;
    }
    await afterChange();
  };

  const handleDelete = async () => {
    if (!deleting) {
      return;
    }
    setBusy(true);
    const result = await removeOrderSeries(deleting.code);
    setBusy(false);
    setDeleting(null);
    if (!result.success) {
      toast.error(result.error);
      return;
    }
    toast.success(`Order series ${deleting.code} deleted`);
    await afterChange();
  };

  const canEdit = !!data?.canEdit && data.tableReady;

  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">Order Series</h2>
        <p className="text-sm text-muted-foreground">
          Order cycles (GDC 0, GDC 1, ...) used on C-SOs, POs, cycle costs and the Operations Dashboard tabs.
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-3 space-y-0 pb-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="rounded-md bg-primary/10 p-1.5">
                <Layers className="h-4 w-4 text-primary" />
              </div>
              <CardTitle className="text-base">Series</CardTitle>
            </div>
            <CardDescription>
              Records keep the series code. A used code is locked, and a used series can only be set inactive.
            </CardDescription>
          </div>
          {canEdit && (
            <Button size="sm" onClick={() => setDialog({ open: true, item: null })} disabled={busy}>
              <Plus className="mr-1.5 h-4 w-4" />
              Add series
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {loadError ? (
            <p className="text-sm text-destructive">{loadError}</p>
          ) : !data ? (
            <div className="space-y-2">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-11 w-full" />
              ))}
            </div>
          ) : (
            <>
              {!data.tableReady && (
                <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Showing the default list. Run migration 181_order_series.sql to add or edit series.
                  {data.readError && (
                    <span className="mt-1 block font-mono text-[11px] text-amber-800">Database: {data.readError}</span>
                  )}
                </p>
              )}
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/40 hover:bg-muted/40">
                      {canEdit && <TableHead className="w-[72px]">Order</TableHead>}
                      <TableHead className="min-w-[110px]">Code</TableHead>
                      <TableHead className="min-w-[200px]">Description</TableHead>
                      <TableHead className="min-w-[150px]">Used by</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="min-w-[140px]">Last changed</TableHead>
                      {canEdit && <TableHead className="w-[90px] text-right">Actions</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.items.map((item, index) => {
                      const used = isOrderSeriesUsed(item.usage);
                      return (
                        <TableRow key={item.code} className={cn(!item.isActive && 'text-muted-foreground')}>
                          {canEdit && (
                            <TableCell className="py-2">
                              <div className="flex gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  aria-label={`Move ${item.code} up`}
                                  disabled={busy || index === 0}
                                  onClick={() => move(index, -1)}
                                >
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  aria-label={`Move ${item.code} down`}
                                  disabled={busy || index === data.items.length - 1}
                                  onClick={() => move(index, 1)}
                                >
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </TableCell>
                          )}
                          <TableCell className="py-2">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              {item.code}
                              {used && <Lock className="h-3 w-3 text-muted-foreground" aria-label="Code locked (in use)" />}
                            </div>
                          </TableCell>
                          <TableCell className="py-2 text-sm">{item.description || '—'}</TableCell>
                          <TableCell className="py-2 text-xs text-muted-foreground">{usageText(item)}</TableCell>
                          <TableCell className="py-2">
                            <div className="flex flex-wrap gap-1">
                              <Badge variant={item.isActive ? 'default' : 'secondary'} className="text-[11px]">
                                {item.isActive ? 'Active' : 'Inactive'}
                              </Badge>
                              {item.isSupplierCycle && (
                                <Badge variant="outline" className="text-[11px]">
                                  Supplier cycle
                                </Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="py-2 text-xs text-muted-foreground">
                            {item.updatedByName && item.updatedAt
                              ? `${format(new Date(item.updatedAt), 'MMM d, yyyy')} · ${item.updatedByName}`
                              : 'Default'}
                          </TableCell>
                          {canEdit && (
                            <TableCell className="py-2 text-right">
                              <div className="flex justify-end gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  aria-label={`Edit ${item.code}`}
                                  disabled={busy}
                                  onClick={() => setDialog({ open: true, item })}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7 text-destructive hover:text-destructive"
                                  aria-label={`Delete ${item.code}`}
                                  title={used ? 'In use: set it inactive instead' : 'Delete'}
                                  disabled={busy || used}
                                  onClick={() => setDeleting(item)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
              <p className="text-xs text-muted-foreground">
                After adding a series, set its tire costs in Products → cycle costs; without one, COGS uses the
                product&apos;s purchase cost.
                {!data.canEdit && ' You can view the series; editing needs the Edit Order Series permission.'}
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <OrderSeriesDialog
        open={dialog.open}
        item={dialog.item}
        existingCodes={data?.items.map((i) => i.code) ?? []}
        onClose={() => setDialog({ open: false, item: null })}
        onSaved={() => void afterChange()}
      />

      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && !busy && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.code}?</AlertDialogTitle>
            <AlertDialogDescription>
              No C-SO, PO or cycle cost uses it. It is removed from every list. You can add it again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleDelete();
              }}
              disabled={busy}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
