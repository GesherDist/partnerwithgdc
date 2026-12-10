/**
 * Linked document numbers (pure helpers, no database)
 *
 * Numbers are chained so one deal keeps the same digits everywhere:
 *   QT-2600058 → C-SO-2600058 → PO-2600058 → SO2600058
 * The digits part is taken from the source number by removing its prefix,
 * then the target prefix is put in front.
 *
 * Every prefix comes from Settings > Document Numbers (current + earlier ones);
 * nothing here is hardcoded. A prefix is tried exactly first (longest first),
 * then with its hyphens optional, so "C-SO-" also handles C-SO2600057 and
 * "QT-" handles QT2600058, exactly like the old /^C-?SO-?/i and /^QT-?/i.
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "C-SO-" → /^C-?SO-?/i (hyphens optional) */
function loosePrefixPattern(prefix: string): RegExp {
  return new RegExp(`^${prefix.split('-').map(escapeRegExp).join('-?')}`, 'i');
}

/** Number without its document prefix, e.g. "C-SO-2600058" → "2600058" */
export function stripDocumentPrefix(documentNumber: string, knownPrefixes: string[]): string {
  const upper = documentNumber.toUpperCase();
  const prefixes = [...new Set(knownPrefixes.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (upper.startsWith(prefix.toUpperCase())) {
      return documentNumber.slice(prefix.length);
    }
  }
  for (const prefix of prefixes) {
    const loose = loosePrefixPattern(prefix);
    if (loose.test(documentNumber)) {
      return documentNumber.replace(loose, '');
    }
  }
  return documentNumber;
}

/** Same digits with another prefix, e.g. ("C-SO-2600058", "PO-") → "PO-2600058" */
export function deriveLinkedNumber(sourceNumber: string, sourcePrefixes: string[], targetPrefix: string): string {
  return `${targetPrefix}${stripDocumentPrefix(sourceNumber, sourcePrefixes)}`;
}

/**
 * Is this a customer sales order number (C-SO…) rather than an internal /
 * historical order (SO…)? Was `orderNumber.startsWith('C-SO')`; now any
 * customer order prefix from Settings > Document Numbers (current + earlier).
 */
export function isCustomerOrderNumber(
  orderNumber: string | null | undefined,
  customerOrderPrefixes: string[]
): boolean {
  if (!orderNumber) {
    return false;
  }
  return customerOrderPrefixes.some((prefix) => prefix.length > 0 && orderNumber.startsWith(prefix));
}
