'use server';

/**
 * Document number actions (Settings > Document Numbers, Dec 10 2026)
 *
 * View: settings.view_module. Preview / save: settings.edit_document_numbers (save is audit logged).
 */

import { revalidatePath } from 'next/cache';
import { getCurrentUser, hasPermission } from '@/shared/lib/auth';
import {
  getDocumentNumberFormats,
  previewDocumentNumber,
  saveDocumentNumberFormat,
  validateDocumentNumberFormat,
} from '../services/document-number.service';
import {
  DOCUMENT_NUMBER_LABELS,
  DOCUMENT_NUMBER_TYPES,
  type DocumentNumberFormat,
  type DocumentNumberFormatInput,
  type DocumentNumberType,
} from '../types';

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export interface DocumentNumberSettingsData {
  formats: Array<DocumentNumberFormat & { nextNumber: string | null }>;
  canEdit: boolean;
}

export async function getDocumentNumberSettings(): Promise<ActionResult<DocumentNumberSettingsData>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: 'Authentication required' };
  }
  if (!hasPermission(user, 'settings.view_module')) {
    return { success: false, error: 'Permission denied: settings.view_module' };
  }

  const all = await getDocumentNumberFormats();
  const formats = await Promise.all(
    DOCUMENT_NUMBER_TYPES.map(async (docType) => {
      const format = all[docType];
      const next = await previewDocumentNumber(docType, format, format.previousPrefixes);
      return { ...format, nextNumber: next.success ? next.data : null };
    })
  );

  return { success: true, data: { formats, canEdit: hasPermission(user, 'settings.edit_document_numbers') } };
}

/** Next number for an unsaved format (live preview while editing) */
export async function previewDocumentNumberFormat(
  docType: DocumentNumberType,
  input: DocumentNumberFormatInput
): Promise<ActionResult<string>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: 'Authentication required' };
  }
  if (!hasPermission(user, 'settings.edit_document_numbers')) {
    return { success: false, error: 'Permission denied: settings.edit_document_numbers' };
  }
  if (!DOCUMENT_NUMBER_TYPES.includes(docType)) {
    return { success: false, error: 'Unknown document type' };
  }

  const all = await getDocumentNumberFormats();
  const checked = validateDocumentNumberFormat(docType, input, all);
  if (!checked.success) {
    return checked;
  }
  // Same sequence the saved format would continue (old prefix still counted)
  const current = all[docType];
  const previous = [...new Set([...current.previousPrefixes, current.prefix])].filter((p) => p !== checked.data.prefix);
  return previewDocumentNumber(docType, checked.data, previous);
}

export async function updateDocumentNumberFormat(
  docType: DocumentNumberType,
  input: DocumentNumberFormatInput
): Promise<ActionResult<DocumentNumberFormat & { nextNumber: string | null }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: 'Authentication required' };
  }
  if (!hasPermission(user, 'settings.edit_document_numbers')) {
    return { success: false, error: 'Permission denied: settings.edit_document_numbers' };
  }

  const before = (await getDocumentNumberFormats())[docType];
  const saved = await saveDocumentNumberFormat(docType, input, user.id);
  if (!saved.success) {
    return saved;
  }
  const after = saved.data;
  const next = await previewDocumentNumber(docType, after, after.previousPrefixes);

  // Event log (fire and forget)
  const describe = (f: DocumentNumberFormat) => `${f.prefix} / year ${f.yearFormat} / ${f.sequenceDigits} digits`;
  const { auditService } = await import('@/shared/lib/audit');
  auditService.log({
    action: 'update',
    module: 'settings',
    entityType: 'DocumentNumberFormat',
    userId: user.id,
    description: `${DOCUMENT_NUMBER_LABELS[docType]} number format changed: ${describe(before)} → ${describe(after)}`,
    metadata: {
      docType,
      before: { prefix: before.prefix, yearFormat: before.yearFormat, sequenceDigits: before.sequenceDigits },
      after: { prefix: after.prefix, yearFormat: after.yearFormat, sequenceDigits: after.sequenceDigits },
    },
  });

  revalidatePath('/settings');
  return { success: true, data: { ...after, nextNumber: next.success ? next.data : null } };
}
