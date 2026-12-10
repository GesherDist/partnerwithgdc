/**
 * Document number formats (Settings > Document Numbers, Dec 10 2026)
 *
 * Prefix / year / digits of the auto-generated numbers, stored in
 * document_number_series (migration 179) and read by the generate_*_number()
 * database functions.
 */

export type DocumentNumberType = 'quote' | 'sales_order' | 'purchase_order' | 'shipment' | 'pick_ticket' | 'packing_list';

export type DocumentYearFormat = 'YY' | 'YYYY' | 'NONE';

export interface DocumentNumberFormat {
  docType: DocumentNumberType;
  prefix: string;
  yearFormat: DocumentYearFormat;
  sequenceDigits: number;
  /** Prefixes used before; still counted so the sequence continues */
  previousPrefixes: string[];
  updatedAt: string | null;
  updatedByName: string | null;
}

export interface DocumentNumberFormatInput {
  prefix: string;
  yearFormat: DocumentYearFormat;
  sequenceDigits: number;
}

export const DOCUMENT_NUMBER_TYPES: DocumentNumberType[] = [
  'quote',
  'sales_order',
  'purchase_order',
  'shipment',
  'pick_ticket',
  'packing_list',
];

export const DOCUMENT_NUMBER_LABELS: Record<DocumentNumberType, string> = {
  quote: 'Quote',
  sales_order: 'Customer Sales Order (C-SO)',
  purchase_order: 'Purchase Order',
  shipment: 'Shipment Order (SO)',
  pick_ticket: 'Pick Ticket',
  packing_list: 'Packing List',
};

/**
 * Formats before they were editable (= migration 179 seed). Only used when the
 * settings cannot be read (table missing); everything else reads the saved
 * formats. previousPrefixes = earlier spellings still found in the data.
 */
export const DEFAULT_DOCUMENT_NUMBER_FORMATS: Record<
  DocumentNumberType,
  Omit<DocumentNumberFormat, 'updatedAt' | 'updatedByName'>
> = {
  quote: { docType: 'quote', prefix: 'QT-', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: [] },
  sales_order: { docType: 'sales_order', prefix: 'C-SO-', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: ['C-SO'] },
  purchase_order: { docType: 'purchase_order', prefix: 'PO-', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: ['PO'] },
  shipment: { docType: 'shipment', prefix: 'SO', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: [] },
  pick_ticket: { docType: 'pick_ticket', prefix: 'PT-', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: [] },
  packing_list: { docType: 'packing_list', prefix: 'PL-', yearFormat: 'YY', sequenceDigits: 5, previousPrefixes: [] },
};

/**
 * Starts with a capital letter, then capital letters and - _ . : (max 10).
 * Same as the DB check (migration 180; 179 allowed only letters and "-").
 * No digits, "/", spaces or commas.
 */
// export const DOCUMENT_PREFIX_PATTERN = /^[A-Z][A-Z-]{0,9}$/;
export const DOCUMENT_PREFIX_PATTERN = /^[A-Z][A-Z._:-]{0,9}$/;

export const DOCUMENT_PREFIX_RULE = 'Starts with a letter; then A–Z and - _ . : (max 10)';

/** Prefix letters only, to compare prefixes (PO, PO- and P.O count as the same) */
export const prefixLetters = (prefix: string) => prefix.replace(/[^A-Z]/gi, '').toUpperCase();
