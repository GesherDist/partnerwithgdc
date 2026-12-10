/**
 * Shipping Extraction Service
 *
 * Extracts shipping tracking data from forwarded emails using OpenAI GPT-4o.
 * Server-side only.
 */

import OpenAI from 'openai';
import { getDocumentNumberFormats, knownPrefixesOf } from '@/features/document-numbers/services/document-number.service';
import type {
  ShippingEmailExtraction,
  ShipmentTrackingStatus,
  ShipmentIssueType,
} from '../types';

// ============================================
// CONSTANTS
// ============================================

const MODEL = 'gpt-4o';

const DAY_MS = 24 * 60 * 60 * 1000;
// A date without a year is placed between 90 days before and ~9 months
// after the email date: recent past events (delivered, discharged, LFD just
// passed) keep this year, an early-year date in a late-year email is next year.
const RECENT_PAST_DAYS = 90;
const FUTURE_DAYS = 275;

// Status keywords for fallback detection
const STATUS_KEYWORDS: Record<ShipmentTrackingStatus, string[]> = {
  booked: ['booked', 'booking confirmed', 'booking received'],
  container_picked: ['container picked', 'picked up', 'gated out', 'empty pickup'],
  loaded_on_vessel: ['loaded', 'on board', 'vessel loaded', 'shipped on board'],
  departed_origin: ['departed', 'sailed', 'vessel departed', 'etd'],
  in_transit: ['in transit', 'en route', 'sailing', 'on water'],
  arrived_port: ['arrived', 'port arrival', 'vessel arrived', 'discharged', 'pod arrival'],
  customs_clearance: ['customs', 'clearance', 'cleared customs', 'cfs'],
  on_rail: ['rail', 'train', 'intermodal', 'on train', 'rail departure'],
  at_ramp: ['at ramp', 'arrived ramp', 'ramp arrival', 'destination ramp'],
  out_for_delivery: ['out for delivery', 'dispatched', 'en route to consignee', 'dray'],
  delivered: ['delivered', 'pod', 'proof of delivery', 'delivery confirmed'],
  exception: ['exception', 'problem', 'issue', 'failed'],
};

// Issue keywords for fallback detection
const ISSUE_KEYWORDS: Record<ShipmentIssueType, string[]> = {
  container_damaged: ['damaged', 'damage', 'broken', 'wet damage', 'cargo damage'],
  transload_required: ['transload', 'trans-load', 'transfer cargo', 'new container'],
  customs_hold: ['customs hold', 'held by customs', 'inspection', 'exam'],
  delayed: ['delayed', 'delay', 'postponed', 'behind schedule', 'rolled'],
  lfd_approaching: ['last free day', 'lfd', 'free time expiring', 'demurrage warning'],
  demurrage_risk: ['demurrage', 'storage charges', 'detention', 'per diem'],
  // Not 'delivery address': every SEAIR email has a "Delivery Address:" field
  address_change: ['address change', 'new address', 'update address', 'address updated', 'change of address'],
  additional_charges: ['additional charge', 'extra charge', 'surcharge', 'chassis fee'],
};

const EXTRACTION_PROMPT = `You are a shipping logistics expert AI. Extract shipping tracking information from forwarded emails.

IMPORTANT CONTEXT:
- These are emails between SEAIR Global (freight forwarder), Galileo (supplier in India), and Gesher Distribution (importer in USA)
- Container numbers format: 4 letters + 7 digits (e.g., TCLU8042633, SEGU4010515, CMAU9623325)
- MBL format: SEAOTB##### or similar shipping line formats
{{NUMBER_FORMATS}}
- Preserve the original format from email!

CRITICAL - TRANSLOAD HANDLING:
- Look for "NEW CONT#", "NEW CONTAINER", "new container" in subject or body
- If transload occurred, the NEW container number is the CURRENT/ACTIVE one
- Set containerNumber to the NEW container (the one goods are currently in)
- Set isTransload to true
- Put the ORIGINAL container in the statusDescription for reference

EXTRACT THE FOLLOWING:

1. Container Number (CRITICAL - if transload, use the NEW container number!)
2. MBL Number (Master Bill of Lading)
3. SO Number (Sales Order - Gesher's reference, usually in subject)
4. Vessel Name & Voyage Number
5. ETA to US Port
6. ETA to Rail Ramp (if applicable)
7. LFD (Last Free Day) - CRITICAL for avoiding demurrage charges
8. Current Status (from the list below)
9. Current Location
10. Any Issues or Exceptions

STATUS VALUES (choose the most recent/current one):
- booked: Shipment booked, not yet picked
- container_picked: Container collected from port/yard
- loaded_on_vessel: On the ship
- departed_origin: Ship has sailed from origin port
- in_transit: On the ocean
- arrived_port: Arrived at US port (POD)
- customs_clearance: Going through customs
- on_rail: On train to inland destination
- at_ramp: Arrived at rail ramp
- out_for_delivery: Being delivered to consignee
- delivered: Delivered to final destination
- exception: Problem occurred (use only if there's a blocking issue)

ISSUE TYPES (if any issue detected):
- container_damaged: Physical damage to container or cargo
- transload_required: Cargo needs to move to new container
- customs_hold: Held by customs for inspection
- delayed: Behind schedule
- lfd_approaching: Last Free Day is within 3 days
- demurrage_risk: Risk of storage charges
- address_change: The email says the delivery address is new or has changed (a "Delivery Address:" field on its own is NOT an issue)
- additional_charges: Extra fees needed

DATE FORMAT: Return dates as YYYY-MM-DD (e.g., 2025-08-25)
- SEAIR is a US office: a date like 11/04 is MM/DD (November 4). Read it as DD/MM only when the first number is above 12 (e.g., 23/11).
- If the email gives no year, use the EMAIL DATE (given with the email) to pick it:
  - the date is on/after the email date, or up to 90 days before it -> the email date's year
  - the date is more than 90 days before the email date -> the next year
  - e.g., email date 2026-10-23: "11/04" -> 2026-11-04, "10/21" -> 2026-10-21, "01/20" -> 2027-01-20

Return ONLY valid JSON in this exact format:
{
  "containerNumber": "TCLU8042633",
  "mblNumber": "SEAOTB17624",
  "soNumber": "{{CUSTOMER_ORDER_EXAMPLE}}",
  "vesselName": "MSC VESSEL NAME",
  "voyageNumber": "ABC123",
  "etaPort": "2025-08-25",
  "etaRamp": "2025-08-28",
  "lfdDate": "2025-08-30",
  "deliveryDate": null,
  "detectedStatus": "in_transit",
  "statusDescription": "Vessel departed from Nhava Sheva, currently in transit to US port",
  "currentLocation": "At Sea - Indian Ocean",
  "hasIssue": false,
  "issueType": null,
  "issueDescription": null,
  "isTransload": false,
  "newContainerNumber": null,
  "confidence": 0.95,
  "keyPoints": [
    "Container departed origin port",
    "ETA to US port is Aug 25",
    "LFD is Aug 30"
  ]
}`;

// ============================================
// OPENAI EXTRACTION
// ============================================

/**
 * Extract shipping info from email using OpenAI GPT-4o
 */
export async function extractShippingInfo(
  emailSubject: string,
  emailBody: string,
  emailDate?: string
): Promise<ShippingEmailExtraction> {
  const parsedEmailDate = emailDate ? new Date(emailDate) : new Date();
  const referenceDate = isNaN(parsedEmailDate.getTime()) ? new Date() : parsedEmailDate;
  const finish = (extraction: ShippingEmailExtraction) =>
    normalizeExtractionDates(extraction, referenceDate);

  // Dec 10 2026: customer order / shipment prefixes from Settings > Document
  // Numbers (with the default formats the prompt text is the same as before)
  const numberPrefixes = await getNumberPrefixesForExtraction();
  const fallbackExtraction = (subject: string, body: string) =>
    fallbackExtractionWithPrefixes(subject, body, numberPrefixes.all);

  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error('[Shipping] OPENAI_API_KEY not configured');
      return finish(fallbackExtraction(emailSubject, emailBody));
    }

    const openai = new OpenAI({ apiKey });

    const userPrompt = `Extract shipping information from this forwarded email:

EMAIL DATE: ${referenceDate.toISOString().slice(0, 10)}

SUBJECT: ${emailSubject}

BODY:
${emailBody}

Return ONLY valid JSON, no markdown code blocks or additional text.`;

    const response = await openai.chat.completions.create({
      model: MODEL,
      max_tokens: 2048,
      temperature: 0.1,
      messages: [
        { role: 'system', content: numberPrefixes.prompt },
        { role: 'user', content: userPrompt },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) {
      console.error('[Shipping] No response from OpenAI');
      return finish(fallbackExtraction(emailSubject, emailBody));
    }

    // Parse JSON response
    const jsonText = content.trim();
    // Handle potential markdown code blocks
    const cleanJson = jsonText
      .replace(/^```json\n?/, '')
      .replace(/^```\n?/, '')
      .replace(/\n?```$/, '')
      .trim();

    const extracted = JSON.parse(cleanJson) as ShippingEmailExtraction;

    // Validate and enhance with keyword detection
    const fullText = emailSubject + ' ' + emailBody;

    // If no status detected, try keyword detection
    if (!extracted.detectedStatus) {
      const keywordStatus = detectStatusFromKeywords(fullText);
      if (keywordStatus) {
        extracted.detectedStatus = keywordStatus;
      } else {
        extracted.detectedStatus = 'in_transit'; // Default
      }
    }

    // Issues: the AI read the email in context, so its "no issue" stands.
    // Keyword matching is only the fallback when the AI call fails: SEAIR
    // emails carry labels like "Delivery Address:" that are not issues.

    return finish(extracted);
  } catch (error) {
    console.error('[Shipping] Extraction error:', error);
    return finish(fallbackExtraction(emailSubject, emailBody));
  }
}

// ============================================
// DATE YEAR CORRECTION
// ============================================

/**
 * Keep a YYYY-MM-DD date when it falls in the expected window around the
 * email date; otherwise (wrong or guessed year, e.g. 2023 for "11/04") move it
 * to the year that puts it in that window.
 */
export function resolveDateYear(value: string | null | undefined, emailDate: Date): string | null {
  if (!value) {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return value;
  }
  const month = Number(match[2]);
  const day = Number(match[3]);
  const reference = Date.UTC(emailDate.getUTCFullYear(), emailDate.getUTCMonth(), emailDate.getUTCDate());
  const inWindow = (time: number) => {
    const days = (time - reference) / DAY_MS;
    return days >= -RECENT_PAST_DAYS && days <= FUTURE_DAYS;
  };

  if (inWindow(Date.UTC(Number(match[1]), month - 1, day))) {
    return value;
  }

  const baseYear = emailDate.getUTCFullYear();
  for (const year of [baseYear, baseYear + 1, baseYear - 1]) {
    const time = Date.UTC(year, month - 1, day);
    const date = new Date(time);
    // Skip a day that does not exist in that year (Feb 29)
    if (date.getUTCMonth() === month - 1 && date.getUTCDate() === day && inWindow(time)) {
      return `${year}-${match[2]}-${match[3]}`;
    }
  }
  return value;
}

function normalizeExtractionDates(
  extraction: ShippingEmailExtraction,
  emailDate: Date
): ShippingEmailExtraction {
  return {
    ...extraction,
    etaPort: resolveDateYear(extraction.etaPort, emailDate),
    etaRamp: resolveDateYear(extraction.etaRamp, emailDate),
    lfdDate: resolveDateYear(extraction.lfdDate, emailDate),
    deliveryDate: resolveDateYear(extraction.deliveryDate, emailDate),
  };
}

// ============================================
// FALLBACK EXTRACTION (Regex-based)
// ============================================

/**
 * Fallback extraction using regex patterns
 * Used when OpenAI API fails or is not available
 */
function fallbackExtractionWithPrefixes(
  subject: string,
  body: string,
  customPrefixes: string[] = []
): ShippingEmailExtraction {
  const fullText = subject + ' ' + body;

  // Check for transload scenario - look for NEW CONT# or NEW CONTAINER patterns
  const isTransload = /transload|trans-load|new\s*cont(ainer)?#?/i.test(fullText);

  // Extract NEW container number first (for transload scenarios)
  // Patterns: "NEW CONT# CMAU9623325", "NEW CONTAINER CMAU9623325", "new container CMAU9623325"
  const newContainerMatch = fullText.match(/NEW\s*CONT(?:AINER)?#?\s*([A-Z]{4}\d{7})/i);

  // Extract original container number (CNTR # or CONTAINER #)
  const originalContainerMatch = fullText.match(/CNTR\s*#?\s*([A-Z]{4}\d{7})/i);

  // Fallback: find any container number
  const anyContainerMatch = fullText.match(/\b([A-Z]{4}\d{7})\b/);

  // Determine which container to use as primary
  // If transload, prefer NEW container; otherwise use original or any found
  let primaryContainer: string | null = null;
  let newContainerNumber: string | null = null;

  if (isTransload && newContainerMatch?.[1]) {
    // Transload: NEW container is the active one
    primaryContainer = newContainerMatch[1];
    newContainerNumber = newContainerMatch[1];
  } else if (originalContainerMatch?.[1]) {
    primaryContainer = originalContainerMatch[1];
  } else if (anyContainerMatch?.[1]) {
    primaryContainer = anyContainerMatch[1];
  }

  // If we found a new container but primary is still original, swap them
  if (newContainerMatch?.[1] && primaryContainer !== newContainerMatch[1]) {
    newContainerNumber = newContainerMatch[1];
    // For transload completed emails, use new container as primary
    if (/transload.*completed|completed.*transload/i.test(fullText)) {
      primaryContainer = newContainerMatch[1];
    }
  }

  // MBL number: Various formats
  const mblMatch = fullText.match(/\b(SEAOTB\d+|[A-Z]{6,}\d{5,})\b/i);

  // SO/Shipment number: Multiple formats
  // - SO2600028 (Shipment/Load number from Galileo - SOYYNNNNN)
  // - C-SO-2600064 (Customer Sales Order - C-SO-YYNNNNN)
  // - C-SO-2026-00003 (Old expanded format for backward compatibility)
  // - SO-2026-00003 (Very old format for backward compatibility)
  // const soMatch = fullText.match(/\b(C-SO-\d{2}\d{5}|C-SO-\d{4}-\d{5}|SO-\d{4}-\d{5}|SO\d{7})\b/i);
  // Dec 10 2026: the old expanded formats (old data) first, then every customer
  // order / shipment prefix from Settings > Document Numbers + 7 digits
  // (default prefixes C-SO-, C-SO, SO give the same matches as before)
  const prefixAlternatives = [...customPrefixes]
    .sort((a, b) => b.length - a.length)
    .map((prefix) => `${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d{7}`);
  const soMatch = fullText.match(
    new RegExp(`\\b(C-SO-\\d{4}-\\d{5}|SO-\\d{4}-\\d{5}${prefixAlternatives.map((a) => `|${a}`).join('')})\\b`, 'i')
  );

  // Dates: Various formats
  const datePattern = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\w+ \d{1,2},? \d{4})\b/g;
  const dates = fullText.match(datePattern) || [];

  // Detect status and issues from keywords
  let detectedStatus = detectStatusFromKeywords(fullText) || 'in_transit';
  const detectedIssue = detectIssueFromKeywords(fullText);

  // If transload completed, update status
  if (/transload.*completed|completed.*transload/i.test(fullText)) {
    detectedStatus = 'at_ramp'; // Transload typically happens at ramp
  }

  // Build status description
  let statusDescription = 'Extracted via fallback method - manual review recommended';
  if (isTransload && originalContainerMatch?.[1] && newContainerMatch?.[1]) {
    statusDescription = `Transloaded from ${originalContainerMatch[1]} to ${newContainerMatch[1]}`;
  }

  return {
    containerNumber: primaryContainer,
    mblNumber: mblMatch?.[1] || null,
    soNumber: soMatch?.[1]?.toUpperCase() || null,
    vesselName: null,
    voyageNumber: null,
    etaPort: dates[0] ? formatDate(dates[0]) : null,
    etaRamp: dates[1] ? formatDate(dates[1]) : null,
    lfdDate: null,
    deliveryDate: null,
    detectedStatus,
    statusDescription,
    currentLocation: null,
    hasIssue: detectedIssue !== null || isTransload,
    issueType: isTransload ? 'transload_required' : detectedIssue,
    issueDescription: isTransload
      ? `Transload: Original ${originalContainerMatch?.[1] || 'unknown'} → New ${newContainerMatch?.[1] || 'unknown'}`
      : (detectedIssue ? `Detected: ${detectedIssue}` : null),
    isTransload,
    newContainerNumber,
    confidence: 0.5, // Slightly higher confidence with better extraction
    keyPoints: [
      'Fallback extraction used',
      isTransload ? `Transload detected: ${newContainerNumber || 'new container'}` : null,
      'Manual review recommended',
    ].filter(Boolean) as string[],
  };
}

/**
 * Detect status from keywords in text
 */
function detectStatusFromKeywords(text: string): ShipmentTrackingStatus | null {
  const lowerText = text.toLowerCase();

  // Check in reverse order (most specific first)
  const statusOrder: ShipmentTrackingStatus[] = [
    'delivered',
    'out_for_delivery',
    'at_ramp',
    'on_rail',
    'customs_clearance',
    'arrived_port',
    'in_transit',
    'departed_origin',
    'loaded_on_vessel',
    'container_picked',
    'booked',
  ];

  for (const status of statusOrder) {
    const keywords = STATUS_KEYWORDS[status];
    if (keywords.some((kw) => lowerText.includes(kw))) {
      return status;
    }
  }

  return null;
}

/**
 * Detect issue from keywords in text
 */
function detectIssueFromKeywords(text: string): ShipmentIssueType | null {
  const lowerText = text.toLowerCase();

  for (const [issue, keywords] of Object.entries(ISSUE_KEYWORDS)) {
    if (keywords.some((kw) => lowerText.includes(kw))) {
      return issue as ShipmentIssueType;
    }
  }

  return null;
}

/**
 * Format date string to YYYY-MM-DD
 */
function formatDate(dateStr: string): string | null {
  try {
    // Already in YYYY-MM-DD format
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return dateStr;
    }

    const date = new Date(dateStr);
    if (isNaN(date.getTime())) {
      return null;
    }

    const isoDate = date.toISOString().split('T')[0];
    return isoDate ?? null;
  } catch {
    return null;
  }
}

/**
 * Extraction prompt and fallback prefixes with the customer order and
 * shipment prefixes from Settings > Document Numbers. Never throws (the
 * settings read falls back to the default formats).
 */
async function getNumberPrefixesForExtraction(): Promise<{ all: string[]; prompt: string }> {
  const formats = await getDocumentNumberFormats();
  const customerOrder = formats.sales_order;
  const shipment = formats.shipment;
  const shape = (f: typeof customerOrder) =>
    `${f.prefix}${f.yearFormat === 'NONE' ? '' : f.yearFormat}${'N'.repeat(f.sequenceDigits)}`;
  const example = (f: typeof customerOrder, sequence: number) =>
    `${f.prefix}${f.yearFormat === 'YY' ? '26' : f.yearFormat === 'YYYY' ? '2026' : ''}${String(sequence).padStart(f.sequenceDigits, '0')}`;
  // Earlier prefixes that differ by more than a hyphen (C-SO vs C-SO- is not mentioned)
  const older = (f: typeof customerOrder) => {
    const bare = (p: string) => p.replace(/[^A-Z]/gi, '').toUpperCase();
    const list = f.previousPrefixes.filter((p) => bare(p) !== bare(f.prefix));
    return list.length > 0 ? `; older ones may start with ${list.map((p) => `"${p}"`).join(' or ')}` : '';
  };

  const numberFormats = [
    `- SO numbers format: ${shape(customerOrder)} (e.g., ${example(customerOrder, 64)}) for customer sales orders${older(customerOrder)}`,
    `- Shipment/Load numbers: ${shape(shipment)} (e.g., ${example(shipment, 12)}) - Galileo container/load tracking numbers${older(shipment)}`,
  ].join('\n');

  return {
    all: [...knownPrefixesOf(customerOrder), ...knownPrefixesOf(shipment)],
    prompt: EXTRACTION_PROMPT.replace('{{NUMBER_FORMATS}}', numberFormats).replace(
      '{{CUSTOMER_ORDER_EXAMPLE}}',
      example(customerOrder, 64)
    ),
  };
}
