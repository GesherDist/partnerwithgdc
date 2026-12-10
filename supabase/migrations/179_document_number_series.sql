-- ============================================
-- Migration: 179_document_number_series.sql
-- Description: Document number formats editable in Settings > Document Numbers
-- Created: 2026-12-10
--
-- Why: the prefixes of auto-generated numbers were hardcoded in the generator
-- functions, so every format change needed a new migration (144, 145, 151,
-- 158, 159, 160). Now each document type has one row here (prefix, year part,
-- sequence digits) and the generators read it.
--
-- Covers:
--   Quote            QT-2600058    generate_quote_number       (highest existing + 1)
--   Customer SO      C-SO-2600058  generate_order_number       (highest existing + 1)
--   Purchase order   PO-2600058    generate_po_number          (highest existing + 1)
--   Shipment order   SO2600058     generate_shipment_number    (highest existing + 1)
--   Pick ticket      PT-2660001    generate_pick_ticket_number (pick_ticket_number_seq, as before)
--   Packing list     PL-2600001    generate_packing_list_number (packing_list_number_seq, as before)
-- Not covered (unchanged): invoices (numbers come from QuickBooks; the ERP
-- invoices table is not used) and credit notes (QuickBooks credit memos;
-- format CN-YYYY-NNNNN).
--
-- Safe for existing data:
--   - Seeds the CURRENT formats, so the next numbers are exactly what the old
--     functions returned. No existing number is renamed.
--   - The generator functions keep their names, arguments and return type
--     (CREATE OR REPLACE), so every .rpc('generate_..._number') call keeps working.
--   - When a prefix is changed, the old one is kept in previous_prefixes so the
--     sequence continues (PO-2600058 → PO2600059, not PO2600001). Pick tickets
--     and packing lists keep using their sequences, so they always continue.
--   - The format CHECK constraints on shipments (^(SO|PO)\d{7}$), pick_tickets
--     (^PT-[0-9]{7,}$) and packing_lists (^PL-[0-9]{7,}$) would reject any other
--     prefix. They are replaced by "not empty", like quotes (091), sales orders
--     (110) and purchase orders (113) already have. Added NOT VALID: existing
--     rows are not re-checked, new / changed rows are.
--   - Re-runnable.
--
-- Test (nothing is inserted; pick ticket / packing list peek at the sequence):
--   SELECT generate_quote_number(), generate_order_number(),
--          generate_po_number(), generate_shipment_number();
--   -> QT-26NNNNN, C-SO-26NNNNN, PO-26NNNNN, SO26NNNNN
--   SELECT compute_document_number('pick_ticket', 'PT-', 'YY', 5, '{}', TRUE),
--          compute_document_number('packing_list', 'PL-', 'YY', 5, '{}', TRUE);
--   (Do NOT run generate_pick_ticket_number() just to test: it uses up a number.)
--
-- Rollback: restore the old generator bodies by re-running migrations 158
-- (quote, order), 160 (PO), 145 (generate_shipment_number body) and 159 (pick
-- ticket, packing list); re-add the constraints from 148 and 159 if wanted; then
-- DROP FUNCTION next_document_number(TEXT);
-- DROP FUNCTION compute_document_number(TEXT, TEXT, TEXT, INTEGER, TEXT[], BOOLEAN);
-- DROP TABLE document_number_series;
-- ============================================

-- --------------------------------------------
-- 1. Settings table
-- --------------------------------------------
-- Prefix rules (also checked in the app): capital letters and hyphens only,
-- starts with a letter, max 10 characters. No digits, so the number part is
-- always unambiguous (matching code compares the digits).

CREATE TABLE IF NOT EXISTS document_number_series (
  doc_type VARCHAR(30) PRIMARY KEY
    CHECK (doc_type IN ('quote', 'sales_order', 'purchase_order', 'shipment', 'pick_ticket', 'packing_list')),
  prefix VARCHAR(10) NOT NULL
    CHECK (prefix ~ '^[A-Z][A-Z-]{0,9}$'),
  year_format VARCHAR(4) NOT NULL DEFAULT 'YY'
    CHECK (year_format IN ('YY', 'YYYY', 'NONE')),
  sequence_digits SMALLINT NOT NULL DEFAULT 5
    CHECK (sequence_digits BETWEEN 3 AND 8),
  previous_prefixes TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_document_number_series_prefix
  ON document_number_series (prefix);

COMMENT ON TABLE document_number_series IS 'Format of auto-generated document numbers, one row per document type (Settings > Document Numbers)';
COMMENT ON COLUMN document_number_series.prefix IS 'Text before the number, e.g. PO- or PO';
COMMENT ON COLUMN document_number_series.year_format IS 'YY (26), YYYY (2026) or NONE';
COMMENT ON COLUMN document_number_series.sequence_digits IS 'Digits of the running number, zero padded (5 → 00058)';
COMMENT ON COLUMN document_number_series.previous_prefixes IS 'Prefixes used before; still counted so the sequence continues after a change';

-- Server writes with the service role. Signed-in users may read (the
-- generators run with the caller's rights, e.g. the New PO drawer).
ALTER TABLE document_number_series ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS document_number_series_read ON document_number_series;
CREATE POLICY document_number_series_read ON document_number_series
  FOR SELECT TO authenticated USING (true);

-- Current formats. Earlier spellings still in the data go in previous_prefixes,
-- so they keep being recognised: PO without hyphen (migration 160) and
-- C-SO without hyphen (e.g. C-SO2600057).
INSERT INTO document_number_series (doc_type, prefix, year_format, sequence_digits, previous_prefixes) VALUES
  ('quote',          'QT-',   'YY', 5, '{}'),
  ('sales_order',    'C-SO-', 'YY', 5, '{C-SO}'),
  ('purchase_order', 'PO-',   'YY', 5, '{PO}'),
  ('shipment',       'SO',    'YY', 5, '{}'),
  ('pick_ticket',    'PT-',   'YY', 5, '{}'),
  ('packing_list',   'PL-',   'YY', 5, '{}')
ON CONFLICT (doc_type) DO NOTHING;

-- --------------------------------------------
-- 2. Format constraints that only allowed one prefix
-- --------------------------------------------

ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_number_format;
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_number_not_empty;
ALTER TABLE shipments ADD CONSTRAINT shipments_number_not_empty
  CHECK (LENGTH(TRIM(shipment_number)) > 0) NOT VALID;

ALTER TABLE pick_tickets DROP CONSTRAINT IF EXISTS pick_tickets_number_format;
ALTER TABLE pick_tickets DROP CONSTRAINT IF EXISTS pick_tickets_number_not_empty;
ALTER TABLE pick_tickets ADD CONSTRAINT pick_tickets_number_not_empty
  CHECK (LENGTH(TRIM(pick_ticket_number)) > 0) NOT VALID;

ALTER TABLE packing_lists DROP CONSTRAINT IF EXISTS packing_lists_number_format;
ALTER TABLE packing_lists DROP CONSTRAINT IF EXISTS packing_lists_number_not_empty;
ALTER TABLE packing_lists ADD CONSTRAINT packing_lists_number_not_empty
  CHECK (LENGTH(TRIM(packing_list_number)) > 0) NOT VALID;

-- --------------------------------------------
-- 3. Generic generator
-- --------------------------------------------
-- compute_document_number: next number for a given format.
--   p_peek = TRUE  → preview only (Settings page): uses up nothing.
--   p_peek = FALSE → the real next number. For pick tickets / packing lists
--                    this takes the next value of their sequence (as before).

CREATE OR REPLACE FUNCTION compute_document_number(
  p_doc_type TEXT,
  p_prefix TEXT,
  p_year_format TEXT,
  p_digits INTEGER,
  p_previous_prefixes TEXT[] DEFAULT '{}',
  p_peek BOOLEAN DEFAULT FALSE
)
RETURNS VARCHAR(50) AS $$
DECLARE
  year_part TEXT;
  prefixes TEXT[];
  pattern TEXT;
  seq_name TEXT;
  max_num BIGINT := 0;
  next_num BIGINT;
  candidate TEXT;
  taken BOOLEAN;
  attempts INTEGER := 0;
BEGIN
  IF p_prefix IS NULL OR p_prefix !~ '^[A-Z][A-Z-]{0,9}$' THEN
    RAISE EXCEPTION 'Invalid prefix "%": capital letters and hyphens only, starting with a letter', p_prefix;
  END IF;
  IF p_digits IS NULL OR p_digits < 3 OR p_digits > 8 THEN
    RAISE EXCEPTION 'Sequence digits must be between 3 and 8';
  END IF;

  year_part := CASE p_year_format
    WHEN 'YY' THEN TO_CHAR(NOW(), 'YY')
    WHEN 'YYYY' THEN TO_CHAR(NOW(), 'YYYY')
    WHEN 'NONE' THEN ''
    ELSE NULL
  END;
  IF year_part IS NULL THEN
    RAISE EXCEPTION 'Invalid year format "%"', p_year_format;
  END IF;

  seq_name := CASE p_doc_type
    WHEN 'pick_ticket' THEN 'pick_ticket_number_seq'
    WHEN 'packing_list' THEN 'packing_list_number_seq'
    ELSE NULL
  END;

  IF seq_name IS NOT NULL THEN
    -- Sequence based (as migration 159): never restarts
    IF p_peek THEN
      EXECUTE format('SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END FROM %I', seq_name)
      INTO next_num;
    ELSE
      next_num := nextval(seq_name::regclass);
    END IF;
  ELSE
    -- Highest existing number + 1 (as migrations 145 / 158 / 160).
    -- Current prefix + valid previous ones. Prefixes hold only A-Z and "-",
    -- so they are safe inside the regular expression.
    SELECT ARRAY(
      SELECT DISTINCT p FROM unnest(array_prepend(p_prefix, COALESCE(p_previous_prefixes, '{}'))) AS p
      WHERE p ~ '^[A-Z][A-Z-]{0,9}$'
    ) INTO prefixes;

    -- e.g. ^(?:PO-|PO)26(\d{5})$  → SUBSTRING returns the digits
    pattern := '^(?:' || array_to_string(prefixes, '|') || ')' || year_part || '(\d{' || p_digits || '})$';

    IF p_doc_type = 'quote' THEN
      SELECT COALESCE(MAX(CAST(SUBSTRING(quote_number FROM pattern) AS BIGINT)), 0)
      INTO max_num FROM quotes WHERE quote_number ~ pattern;
    ELSIF p_doc_type = 'sales_order' THEN
      SELECT COALESCE(MAX(CAST(SUBSTRING(order_number FROM pattern) AS BIGINT)), 0)
      INTO max_num FROM sales_orders WHERE order_number ~ pattern;
    ELSIF p_doc_type = 'purchase_order' THEN
      SELECT COALESCE(MAX(CAST(SUBSTRING(po_number FROM pattern) AS BIGINT)), 0)
      INTO max_num FROM purchase_orders WHERE po_number ~ pattern;
    ELSIF p_doc_type = 'shipment' THEN
      -- As before (migration 145): deleted shipments are not counted
      SELECT COALESCE(MAX(CAST(SUBSTRING(shipment_number FROM pattern) AS BIGINT)), 0)
      INTO max_num FROM shipments WHERE shipment_number ~ pattern AND deleted_at IS NULL;
    ELSE
      RAISE EXCEPTION 'Unknown document type "%"', p_doc_type;
    END IF;

    next_num := max_num + 1;
  END IF;

  -- Never hand out a number that already exists (e.g. typed by hand)
  LOOP
    IF next_num > (10::BIGINT ^ p_digits) - 1 THEN
      RAISE EXCEPTION 'Number range for % is full (% digits); increase the digits in Settings > Document Numbers', p_doc_type, p_digits;
    END IF;

    candidate := p_prefix || year_part || LPAD(next_num::TEXT, p_digits, '0');

    IF p_doc_type = 'quote' THEN
      SELECT EXISTS (SELECT 1 FROM quotes WHERE quote_number = candidate) INTO taken;
    ELSIF p_doc_type = 'sales_order' THEN
      SELECT EXISTS (SELECT 1 FROM sales_orders WHERE order_number = candidate) INTO taken;
    ELSIF p_doc_type = 'purchase_order' THEN
      SELECT EXISTS (SELECT 1 FROM purchase_orders WHERE po_number = candidate) INTO taken;
    ELSIF p_doc_type = 'shipment' THEN
      SELECT EXISTS (SELECT 1 FROM shipments WHERE shipment_number = candidate AND deleted_at IS NULL) INTO taken;
    ELSIF p_doc_type = 'pick_ticket' THEN
      SELECT EXISTS (SELECT 1 FROM pick_tickets WHERE pick_ticket_number = candidate AND deleted_at IS NULL) INTO taken;
    ELSE
      SELECT EXISTS (SELECT 1 FROM packing_lists WHERE packing_list_number = candidate AND deleted_at IS NULL) INTO taken;
    END IF;

    IF NOT taken THEN
      RETURN candidate;
    END IF;

    attempts := attempts + 1;
    IF attempts >= 100 THEN
      RAISE EXCEPTION 'Failed to generate a unique % number after % attempts', p_doc_type, attempts;
    END IF;

    IF seq_name IS NOT NULL AND NOT p_peek THEN
      next_num := nextval(seq_name::regclass);
    ELSE
      next_num := next_num + 1;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION compute_document_number(TEXT, TEXT, TEXT, INTEGER, TEXT[], BOOLEAN) IS 'Next document number for a given format (prefix + year + zero padded sequence). p_peek = TRUE uses up nothing.';

-- next_document_number: next number in the saved format. Falls back to the
-- original formats when the settings row is missing.
CREATE OR REPLACE FUNCTION next_document_number(p_doc_type TEXT)
RETURNS VARCHAR(50) AS $$
DECLARE
  cfg RECORD;
BEGIN
  SELECT prefix, year_format, sequence_digits, previous_prefixes
  INTO cfg
  FROM document_number_series
  WHERE doc_type = p_doc_type;

  IF FOUND THEN
    RETURN compute_document_number(p_doc_type, cfg.prefix, cfg.year_format, cfg.sequence_digits, cfg.previous_prefixes, FALSE);
  END IF;

  RETURN CASE p_doc_type
    WHEN 'quote' THEN compute_document_number('quote', 'QT-', 'YY', 5, '{}', FALSE)
    WHEN 'sales_order' THEN compute_document_number('sales_order', 'C-SO-', 'YY', 5, '{C-SO}', FALSE)
    WHEN 'purchase_order' THEN compute_document_number('purchase_order', 'PO-', 'YY', 5, '{PO}', FALSE)
    WHEN 'shipment' THEN compute_document_number('shipment', 'SO', 'YY', 5, '{}', FALSE)
    WHEN 'pick_ticket' THEN compute_document_number('pick_ticket', 'PT-', 'YY', 5, '{}', FALSE)
    WHEN 'packing_list' THEN compute_document_number('packing_list', 'PL-', 'YY', 5, '{}', FALSE)
  END;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION next_document_number(TEXT) IS 'Next document number in the format saved in document_number_series';

-- --------------------------------------------
-- 4. Existing generators now read the settings
-- --------------------------------------------
-- Same names / no arguments / VARCHAR(50), so nothing calling them changes.

CREATE OR REPLACE FUNCTION generate_quote_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('quote');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_quote_number() IS 'Next quote number in the format from Settings > Document Numbers (default QT-YYNNNNN)';

CREATE OR REPLACE FUNCTION generate_order_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('sales_order');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_order_number() IS 'Next customer sales order number in the format from Settings > Document Numbers (default C-SO-YYNNNNN)';

CREATE OR REPLACE FUNCTION generate_po_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('purchase_order');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_po_number() IS 'Next PO number in the format from Settings > Document Numbers (default PO-YYNNNNN)';

CREATE OR REPLACE FUNCTION generate_shipment_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('shipment');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_shipment_number() IS 'Next shipment order number in the format from Settings > Document Numbers (default SOYYNNNNN)';

CREATE OR REPLACE FUNCTION generate_pick_ticket_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('pick_ticket');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_pick_ticket_number() IS 'Next pick ticket number in the format from Settings > Document Numbers (default PT-YYNNNNN, from pick_ticket_number_seq)';

CREATE OR REPLACE FUNCTION generate_packing_list_number()
RETURNS VARCHAR(50) AS $$
BEGIN
  RETURN next_document_number('packing_list');
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION generate_packing_list_number() IS 'Next packing list number in the format from Settings > Document Numbers (default PL-YYNNNNN, from packing_list_number_seq)';
