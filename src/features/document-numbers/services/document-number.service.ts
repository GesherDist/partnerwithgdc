/**
 * Document number formats (Settings > Document Numbers, Dec 10 2026)
 *
 * Stored in document_number_series (migration 179). The database functions
 * generate_quote_number / generate_order_number / generate_po_number /
 * generate_shipment_number read the same table, so a saved change applies to
 * the next number everywhere. Existing numbers are never renamed.
 *
 * Reading never fails: when the table is missing (migration 179 not run yet)
 * or a row is missing, the original formats are used.
 */

import { db } from '@/shared/lib/supabase/database';
import {
  DEFAULT_DOCUMENT_NUMBER_FORMATS,
  DOCUMENT_NUMBER_LABELS,
  DOCUMENT_NUMBER_TYPES,
  DOCUMENT_PREFIX_PATTERN,
  DOCUMENT_PREFIX_RULE,
  prefixLetters,
  type DocumentNumberFormat,
  type DocumentNumberFormatInput,
  type DocumentNumberType,
  type DocumentYearFormat,
} from '../types';
import { deriveLinkedNumber } from '../lib/derive';

type Result<T> = { success: true; data: T } | { success: false; error: string };

const YEAR_FORMATS: DocumentYearFormat[] = ['YY', 'YYYY', 'NONE'];

interface DbRow {
  doc_type: string;
  prefix: string;
  year_format: string;
  sequence_digits: number;
  previous_prefixes: string[] | null;
  updated_at: string | null;
  updated_by: string | null;
}

function isMissingTable(error: { code?: string } | null): boolean {
  return !!error && (error.code === '42P01' || error.code === 'PGRST205');
}

function defaults(docType: DocumentNumberType): DocumentNumberFormat {
  return { ...DEFAULT_DOCUMENT_NUMBER_FORMATS[docType], updatedAt: null, updatedByName: null };
}

/** All four formats (defaults where nothing is saved) */
export async function getDocumentNumberFormats(): Promise<Record<DocumentNumberType, DocumentNumberFormat>> {
  const result = {
    quote: defaults('quote'),
    sales_order: defaults('sales_order'),
    purchase_order: defaults('purchase_order'),
    shipment: defaults('shipment'),
    pick_ticket: defaults('pick_ticket'),
    packing_list: defaults('packing_list'),
  };

  try {
    const { data, error } = await db
      .from('document_number_series')
      .select('doc_type, prefix, year_format, sequence_digits, previous_prefixes, updated_at, updated_by');
    if (error) {
      console.error('[DocumentNumbers] Read failed, using default formats:', error.message);
      return result;
    }

    const rows = (data ?? []) as DbRow[];
    const userIds = [...new Set(rows.map((r) => r.updated_by).filter((id): id is string => !!id))];
    const names = new Map<string, string>();
    if (userIds.length > 0) {
      const { data: users } = await db.from('users').select('id, first_name, last_name, email').in('id', userIds);
      for (const u of users ?? []) {
        names.set(u.id, `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || '');
      }
    }

    for (const row of rows) {
      if (!DOCUMENT_NUMBER_TYPES.includes(row.doc_type as DocumentNumberType)) {
        continue;
      }
      const docType = row.doc_type as DocumentNumberType;
      result[docType] = {
        docType,
        prefix: row.prefix,
        yearFormat: (YEAR_FORMATS.includes(row.year_format as DocumentYearFormat) ? row.year_format : 'YY') as DocumentYearFormat,
        sequenceDigits: Number(row.sequence_digits) || 5,
        previousPrefixes: row.previous_prefixes ?? [],
        updatedAt: row.updated_at,
        updatedByName: row.updated_by ? names.get(row.updated_by) || null : null,
      };
    }
  } catch (error) {
    console.error('[DocumentNumbers] Read failed, using default formats:', error);
  }

  return result;
}

/**
 * Linked number for a converted document, e.g. quote QT-2600058 → C-SO-2600058,
 * in the saved formats. With the default formats it returns exactly what the
 * code returned before (QT-/C-SO-/PO-/SO).
 */
export async function deriveDocumentNumber(
  sourceNumber: string,
  sourceType: DocumentNumberType,
  targetType: DocumentNumberType
): Promise<string> {
  const formats = await getDocumentNumberFormats();
  const source = formats[sourceType];
  return deriveLinkedNumber(sourceNumber, [source.prefix, ...source.previousPrefixes], formats[targetType].prefix);
}

/** Every prefix used for a document type: the saved one first, then the earlier ones */
export async function getKnownPrefixes(docType: DocumentNumberType): Promise<string[]> {
  return knownPrefixesOf((await getDocumentNumberFormats())[docType]);
}

export function knownPrefixesOf(format: Pick<DocumentNumberFormat, 'prefix' | 'previousPrefixes'>): string[] {
  return [...new Set([format.prefix, ...format.previousPrefixes])];
}

/** Checks a new format; returns the cleaned value or an error message */
export function validateDocumentNumberFormat(
  docType: DocumentNumberType,
  input: DocumentNumberFormatInput,
  all: Record<DocumentNumberType, DocumentNumberFormat>
): Result<DocumentNumberFormatInput> {
  const prefix = (input.prefix ?? '').trim().toUpperCase();
  if (!DOCUMENT_PREFIX_PATTERN.test(prefix)) {
    return {
      success: false,
      error: `Prefix: ${DOCUMENT_PREFIX_RULE} (e.g. PO-, PO or C:SO)`,
    };
  }
  if (!YEAR_FORMATS.includes(input.yearFormat)) {
    return { success: false, error: 'Year must be YY, YYYY or none' };
  }
  const digits = Number(input.sequenceDigits);
  if (!Number.isInteger(digits) || digits < 3 || digits > 8) {
    return { success: false, error: 'Number digits must be between 3 and 8' };
  }

  // A prefix may belong to one document type only (also its old prefixes),
  // otherwise e.g. a shipping email reference could match the wrong record.
  // Separators are ignored for this check (PO, PO- and P.O count as the same).
  const bare = prefixLetters;
  for (const other of DOCUMENT_NUMBER_TYPES) {
    if (other === docType) {
      continue;
    }
    const used = knownPrefixesOf(all[other]);
    if (used.some((p) => bare(p) === bare(prefix))) {
      return { success: false, error: `Prefix "${prefix}" is already used for ${DOCUMENT_NUMBER_LABELS[other]}` };
    }
    // Nor the start of another one (e.g. "S" would also match SO… numbers),
    // because some code tells document types apart by how the number starts
    const clash = used.find((p) => bare(p).startsWith(bare(prefix)) || bare(prefix).startsWith(bare(p)));
    if (clash) {
      return {
        success: false,
        error: `Prefix "${prefix}" overlaps "${clash}" (${DOCUMENT_NUMBER_LABELS[other]}); choose a prefix that does not start the same way`,
      };
    }
  }

  return { success: true, data: { prefix, yearFormat: input.yearFormat, sequenceDigits: digits } };
}

/** Next number for a format (saved or not), from the database. Inserts nothing and uses up no sequence value. */
export async function previewDocumentNumber(
  docType: DocumentNumberType,
  input: DocumentNumberFormatInput,
  previousPrefixes: string[]
): Promise<Result<string>> {
  const { data, error } = await db.rpc('compute_document_number', {
    p_doc_type: docType,
    p_prefix: input.prefix,
    p_year_format: input.yearFormat,
    p_digits: input.sequenceDigits,
    p_previous_prefixes: previousPrefixes,
    p_peek: true,
  });
  if (error) {
    const missing = error.code === '42883' || error.code === 'PGRST202';
    return { success: false, error: missing ? 'Run migration 179 first' : error.message };
  }
  return { success: true, data: String(data) };
}

/** Saves a format. The old prefix is kept so the sequence continues. */
export async function saveDocumentNumberFormat(
  docType: DocumentNumberType,
  input: DocumentNumberFormatInput,
  userId: string
): Promise<Result<DocumentNumberFormat>> {
  if (!DOCUMENT_NUMBER_TYPES.includes(docType)) {
    return { success: false, error: 'Unknown document type' };
  }
  const all = await getDocumentNumberFormats();
  const checked = validateDocumentNumberFormat(docType, input, all);
  if (!checked.success) {
    return checked;
  }

  const current = all[docType];
  const previousPrefixes = [...new Set(
    current.prefix !== checked.data.prefix ? [...current.previousPrefixes, current.prefix] : current.previousPrefixes
  )].filter((p) => p !== checked.data.prefix);

  const { error } = await db.from('document_number_series').upsert(
    {
      doc_type: docType,
      prefix: checked.data.prefix,
      year_format: checked.data.yearFormat,
      sequence_digits: checked.data.sequenceDigits,
      previous_prefixes: previousPrefixes,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    },
    { onConflict: 'doc_type' }
  );
  if (error) {
    if (isMissingTable(error)) {
      return { success: false, error: 'Settings table missing: run migration 179 first' };
    }
    if (error.code === '23505') {
      return { success: false, error: `Prefix "${checked.data.prefix}" is already used by another document type` };
    }
    return { success: false, error: error.message };
  }

  const saved = (await getDocumentNumberFormats())[docType];
  return { success: true, data: saved };
}

/** Table / column of the numbers that are "highest existing + 1" */
const NUMBER_COLUMNS: Partial<Record<DocumentNumberType, { table: string; column: string }>> = {
  quote: { table: 'quotes', column: 'quote_number' },
  sales_order: { table: 'sales_orders', column: 'order_number' },
  purchase_order: { table: 'purchase_orders', column: 'po_number' },
  shipment: { table: 'shipments', column: 'shipment_number' },
};

function yearPart(yearFormat: DocumentYearFormat, now = new Date()): string {
  const year = String(now.getFullYear());
  return yearFormat === 'YY' ? year.slice(-2) : yearFormat === 'YYYY' ? year : '';
}

/**
 * Next number worked out in the app, in the saved format. Only for code that
 * already had its own fallback for when the generate_*_number() database
 * function cannot be called (before Dec 10 2026 those fallbacks had the QT- /
 * PO- prefixes hardcoded). The database function stays the normal path.
 */
export async function fallbackNextDocumentNumber(docType: DocumentNumberType): Promise<string> {
  const target = NUMBER_COLUMNS[docType];
  if (!target) {
    throw new Error(`No fallback numbering for ${docType}`);
  }
  const format = (await getDocumentNumberFormats())[docType];
  const year = yearPart(format.yearFormat);
  const prefixes = [...new Set([format.prefix, ...format.previousPrefixes])];
  const escaped = prefixes.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`^(?:${escaped.join('|')})${year}(\\d{${format.sequenceDigits}})$`);

  let maxSequence = 0;
  for (const prefix of prefixes) {
    const { data } = await db
      .from(target.table)
      .select(target.column)
      .like(target.column, `${prefix}${year}%`)
      .limit(5000);
    for (const row of (data ?? []) as unknown as Array<Record<string, string | null>>) {
      const match = row[target.column]?.match(pattern);
      if (match?.[1]) {
        maxSequence = Math.max(maxSequence, parseInt(match[1], 10));
      }
    }
  }

  return `${format.prefix}${year}${String(maxSequence + 1).padStart(format.sequenceDigits, '0')}`;
}
