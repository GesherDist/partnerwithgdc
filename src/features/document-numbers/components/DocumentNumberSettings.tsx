'use client';

/**
 * Settings > Document Numbers (Dec 10 2026)
 *
 * Prefix / year / digits of auto-generated Quote, Customer Sales Order,
 * Purchase Order, Shipment Order, Pick Ticket and Packing List numbers, in one
 * table with a live "next number" preview per row. A change applies to the
 * next number only; existing numbers keep their format. Editing needs
 * settings.edit_document_numbers; every saved row is audit logged.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { format } from 'date-fns';
import { Hash } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/components/ui/card';
import { Button } from '@/shared/components/ui/button';
import { Input } from '@/shared/components/ui/input';
import { Skeleton } from '@/shared/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/shared/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/shared/components/ui/table';
import { cn } from '@/shared/lib/utils';
import {
  getDocumentNumberSettings,
  previewDocumentNumberFormat,
  updateDocumentNumberFormat,
  type DocumentNumberSettingsData,
} from '../actions';
import {
  DOCUMENT_NUMBER_LABELS,
  DOCUMENT_PREFIX_PATTERN,
  DOCUMENT_PREFIX_RULE,
  type DocumentNumberType,
  type DocumentYearFormat,
} from '../types';

type SavedFormat = DocumentNumberSettingsData['formats'][number];

interface Draft {
  prefix: string;
  yearFormat: DocumentYearFormat;
  digits: number;
}

const YEAR_OPTIONS: Array<{ value: DocumentYearFormat; label: string }> = [
  { value: 'YY', label: 'YY (26)' },
  { value: 'YYYY', label: 'YYYY (2026)' },
  { value: 'NONE', label: 'None' },
];

const DIGIT_OPTIONS = [3, 4, 5, 6, 7, 8];

/** Short names for the table (the full labels are used in messages) */
const SHORT_LABELS: Record<DocumentNumberType, { name: string; hint: string }> = {
  quote: { name: 'Quote', hint: 'Quotes page, Pipedrive deals, PO emails' },
  sales_order: { name: 'Customer Sales Order', hint: 'C-SO, from a quote or New Sales Order' },
  purchase_order: { name: 'Purchase Order', hint: 'From a C-SO allocation or New PO' },
  shipment: { name: 'Shipment Order', hint: 'SO, from a PO or New Shipment' },
  pick_ticket: { name: 'Pick Ticket', hint: 'Own running counter' },
  packing_list: { name: 'Packing List', hint: 'Own running counter' },
};

const toDraft = (f: SavedFormat): Draft => ({ prefix: f.prefix, yearFormat: f.yearFormat, digits: f.sequenceDigits });

const cleanPrefix = (prefix: string) => prefix.trim().toUpperCase();

const isChanged = (draft: Draft, saved: SavedFormat) =>
  cleanPrefix(draft.prefix) !== saved.prefix || draft.yearFormat !== saved.yearFormat || draft.digits !== saved.sequenceDigits;

function yearPart(yearFormat: DocumentYearFormat): string {
  const year = String(new Date().getFullYear());
  return yearFormat === 'YY' ? year.slice(-2) : yearFormat === 'YYYY' ? year : '';
}

/**
 * Instant estimate of the next number for a draft, shown while typing: the
 * running number of the saved format with the new prefix / year / digits.
 * The server preview (same row, a moment later) replaces it when it differs,
 * e.g. when the new format would restart the count.
 */
function estimateNextNumber(saved: SavedFormat, draft: Draft): string | null {
  if (!saved.nextNumber) {
    return null;
  }
  const savedYear = yearPart(saved.yearFormat);
  const head = `${saved.prefix}${savedYear}`;
  if (!saved.nextNumber.startsWith(head)) {
    return null;
  }
  const sequence = Number(saved.nextNumber.slice(head.length));
  if (!Number.isFinite(sequence)) {
    return null;
  }
  return `${cleanPrefix(draft.prefix)}${yearPart(draft.yearFormat)}${String(sequence).padStart(draft.digits, '0')}`;
}

/** Next number after the change: instant estimate, then the server preview */
function useNextNumber(saved: SavedFormat, draft: Draft, enabled: boolean) {
  const [state, setState] = useState<{ value: string | null; error: string | null; confirmed: boolean }>({
    value: saved.nextNumber,
    error: null,
    confirmed: true,
  });
  const prefix = cleanPrefix(draft.prefix);
  const changed = isChanged(draft, saved);
  const valid = DOCUMENT_PREFIX_PATTERN.test(prefix);

  useEffect(() => {
    if (!changed) {
      setState({ value: saved.nextNumber, error: null, confirmed: true });
      return;
    }
    if (!enabled || !valid) {
      setState({ value: null, error: null, confirmed: true });
      return;
    }
    let active = true;
    // Shown at once while the server checks
    setState({ value: estimateNextNumber(saved, { prefix, yearFormat: draft.yearFormat, digits: draft.digits }), error: null, confirmed: false });
    const timer = setTimeout(() => {
      previewDocumentNumberFormat(saved.docType, { prefix, yearFormat: draft.yearFormat, sequenceDigits: draft.digits }).then(
        (result) => {
          if (!active) {
            return;
          }
          setState(
            result.success
              ? { value: result.data, error: null, confirmed: true }
              : { value: null, error: result.error, confirmed: true }
          );
        }
      );
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [saved, prefix, draft.yearFormat, draft.digits, changed, valid, enabled]);

  return state;
}

interface RowProps {
  saved: SavedFormat;
  draft: Draft;
  canEdit: boolean;
  disabled: boolean;
  onChange: (draft: Draft) => void;
  onPreviewError: (docType: DocumentNumberType, error: string | null) => void;
}

function FormatRow({ saved, draft, canEdit, disabled, onChange, onPreviewError }: RowProps) {
  const prefix = cleanPrefix(draft.prefix);
  const prefixValid = DOCUMENT_PREFIX_PATTERN.test(prefix);
  const changed = isChanged(draft, saved);
  const next = useNextNumber(saved, draft, canEdit);
  const id = (name: string) => `doc-number-${saved.docType}-${name}`;
  const label = SHORT_LABELS[saved.docType];

  useEffect(() => {
    onPreviewError(saved.docType, next.error);
  }, [saved.docType, next.error, onPreviewError]);

  return (
    <TableRow className={cn(changed && 'bg-primary/5 hover:bg-primary/5')}>
      <TableCell className="align-top py-3">
        <div className="font-medium text-foreground">{label.name}</div>
        <div className="text-xs text-muted-foreground">{label.hint}</div>
        {saved.previousPrefixes.length > 0 && (
          <div className="mt-1 text-xs text-muted-foreground">
            Earlier: <span className="font-mono">{saved.previousPrefixes.join(', ')}</span>
          </div>
        )}
      </TableCell>

      <TableCell className="align-top py-3">
        <Input
          id={id('prefix')}
          aria-label={`${label.name} prefix`}
          value={draft.prefix}
          maxLength={10}
          disabled={!canEdit || disabled}
          className={cn('h-9 w-32 font-mono uppercase', !prefixValid && 'border-destructive focus-visible:ring-destructive')}
          onChange={(e) => onChange({ ...draft, prefix: e.target.value.toUpperCase() })}
        />
        {!prefixValid && <p className="mt-1 w-40 text-xs text-destructive">{DOCUMENT_PREFIX_RULE}</p>}
      </TableCell>

      <TableCell className="align-top py-3">
        <Select
          value={draft.yearFormat}
          onValueChange={(v) => onChange({ ...draft, yearFormat: v as DocumentYearFormat })}
          disabled={!canEdit || disabled}
        >
          <SelectTrigger id={id('year')} aria-label={`${label.name} year`} className="h-9 w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {YEAR_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </TableCell>

      <TableCell className="align-top py-3">
        <Select
          value={String(draft.digits)}
          onValueChange={(v) => onChange({ ...draft, digits: Number(v) })}
          disabled={!canEdit || disabled}
        >
          <SelectTrigger id={id('digits')} aria-label={`${label.name} number digits`} className="h-9 w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DIGIT_OPTIONS.map((d) => (
              <SelectItem key={d} value={String(d)}>
                {d}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </TableCell>

      <TableCell className="align-top py-3">
        <div className="flex h-9 items-center font-mono text-sm font-semibold text-foreground">
          {saved.nextNumber ?? '—'}
        </div>
      </TableCell>

      <TableCell className="align-top py-3">
        <div className="flex h-9 items-center font-mono text-sm">
          {!changed ? (
            <span className="text-muted-foreground">—</span>
          ) : next.error ? null : (
            <span className={cn('font-semibold text-primary', !next.confirmed && 'opacity-70')}>{next.value ?? '—'}</span>
          )}
        </div>
        {next.error && <p className="mt-1 max-w-xs text-xs text-destructive">{next.error}</p>}
      </TableCell>

      <TableCell className="align-top py-3 text-xs text-muted-foreground">
        <div className="flex h-9 items-center">
          {saved.updatedByName && saved.updatedAt
            ? `${format(new Date(saved.updatedAt), 'MMM d, yyyy')} · ${saved.updatedByName}`
            : 'Default'}
        </div>
      </TableCell>
    </TableRow>
  );
}

export function DocumentNumberSettings() {
  const [loaded, setLoaded] = useState<DocumentNumberSettingsData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<DocumentNumberType, Draft>>>({});
  const [previewErrors, setPreviewErrors] = useState<Partial<Record<DocumentNumberType, string | null>>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    getDocumentNumberSettings().then((result) => {
      if (!active) {
        return;
      }
      if (result.success) {
        setLoaded(result.data);
        setDrafts(Object.fromEntries(result.data.formats.map((f) => [f.docType, toDraft(f)])));
      } else {
        setLoadError(result.error);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const onPreviewError = useCallback((docType: DocumentNumberType, error: string | null) => {
    setPreviewErrors((prev) => (prev[docType] === error ? prev : { ...prev, [docType]: error }));
  }, []);

  const changedRows = useMemo(
    () => (loaded ? loaded.formats.filter((f) => drafts[f.docType] && isChanged(drafts[f.docType]!, f)) : []),
    [loaded, drafts]
  );
  const hasInvalid = changedRows.some(
    (f) => !DOCUMENT_PREFIX_PATTERN.test(cleanPrefix(drafts[f.docType]!.prefix)) || !!previewErrors[f.docType]
  );

  const handleReset = () => {
    if (loaded) {
      setDrafts(Object.fromEntries(loaded.formats.map((f) => [f.docType, toDraft(f)])));
    }
  };

  const handleSave = async () => {
    if (!loaded || changedRows.length === 0 || hasInvalid) {
      return;
    }
    setSaving(true);
    const updated = new Map<DocumentNumberType, SavedFormat>();
    const failed: string[] = [];
    // One at a time: each save checks the prefix against the others
    for (const row of changedRows) {
      const draft = drafts[row.docType]!;
      const result = await updateDocumentNumberFormat(row.docType, {
        prefix: cleanPrefix(draft.prefix),
        yearFormat: draft.yearFormat,
        sequenceDigits: draft.digits,
      });
      if (result.success) {
        updated.set(row.docType, result.data);
      } else {
        failed.push(`${DOCUMENT_NUMBER_LABELS[row.docType]}: ${result.error}`);
      }
    }
    setSaving(false);

    if (updated.size > 0) {
      const formats = loaded.formats.map((f) => updated.get(f.docType) ?? f);
      setLoaded({ ...loaded, formats });
      setDrafts((prev) => {
        const nextDrafts = { ...prev };
        for (const [docType, saved] of updated) {
          nextDrafts[docType] = toDraft(saved);
        }
        return nextDrafts;
      });
      toast.success(updated.size === 1 ? 'Number format saved' : `${updated.size} number formats saved`);
    }
    for (const message of failed) {
      toast.error(message);
    }
  };

  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">Document Numbers</h2>
        <p className="text-sm text-muted-foreground">
          Prefix and format of every new auto-generated number. Existing numbers are not changed.
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-3 space-y-0 pb-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="rounded-md bg-primary/10 p-1.5">
                <Hash className="h-4 w-4 text-primary" />
              </div>
              <CardTitle className="text-base">Number Series</CardTitle>
            </div>
            <CardDescription>
              Converted documents keep the same digits:{' '}
              <span className="font-mono text-xs">QT-2600058 → C-SO-2600058 → PO-2600058 → SO2600058</span>
            </CardDescription>
            {/* Prefix rules (same as DOCUMENT_PREFIX_PATTERN / migration 180) */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Prefix rules:</span>
              <span>starts with a letter (A–Z), max 10 characters · symbols allowed</span>
              {['-', '_', '.', ':'].map((symbol) => (
                <kbd key={symbol} className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {symbol}
                </kbd>
              ))}
              <span>· not allowed: digits, spaces, / , and other symbols</span>
            </div>
          </div>
          {loaded?.canEdit && (
            <div className="flex shrink-0 items-center gap-2">
              {changedRows.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {changedRows.length} unsaved {changedRows.length === 1 ? 'change' : 'changes'}
                </span>
              )}
              <Button variant="outline" size="sm" onClick={handleReset} disabled={saving || changedRows.length === 0}>
                Reset
              </Button>
              <Button size="sm" onClick={handleSave} disabled={saving || changedRows.length === 0 || hasInvalid}>
                {saving ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {loadError ? (
            <p className="text-sm text-destructive">{loadError}</p>
          ) : !loaded ? (
            <div className="space-y-2">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/40 hover:bg-muted/40">
                      <TableHead className="min-w-[200px]">Document</TableHead>
                      <TableHead>Prefix</TableHead>
                      <TableHead>Year</TableHead>
                      <TableHead>Digits</TableHead>
                      <TableHead className="min-w-[140px]">Next number</TableHead>
                      <TableHead className="min-w-[160px]">After change</TableHead>
                      <TableHead className="min-w-[140px]">Last changed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loaded.formats.map((f) =>
                      drafts[f.docType] ? (
                        <FormatRow
                          key={f.docType}
                          saved={f}
                          draft={drafts[f.docType]!}
                          canEdit={loaded.canEdit}
                          disabled={saving}
                          onChange={(draft) => setDrafts((prev) => ({ ...prev, [f.docType]: draft }))}
                          onPreviewError={onPreviewError}
                        />
                      ) : null
                    )}
                  </TableBody>
                </Table>
              </div>
              <p className="text-xs text-muted-foreground">
                After a prefix change the running number continues (earlier prefixes are still counted). Pick tickets
                and packing lists use their own counter.
                {!loaded.canEdit && ' You can view these formats; editing needs the Edit Document Numbers permission.'}
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
