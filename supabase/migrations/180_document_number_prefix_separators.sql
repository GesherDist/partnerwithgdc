-- ============================================
-- Migration: 180_document_number_prefix_separators.sql
-- Description: Allow _ . : in document number prefixes (e.g. C:SO, PO_, QT.)
-- Created: 2026-12-10
--
-- Why: migration 179 allowed only capital letters and hyphens in a prefix
-- (Settings > Document Numbers); "C:SO" was rejected.
--
-- Allowed now: starts with a capital letter, then capital letters and
-- - _ . : (max 10). Still no digits (the number part must stay unambiguous)
-- and no "/", spaces or commas (numbers end up in file names, URLs and
-- search filters).
--
-- Safe for existing data: only the CHECK on document_number_series.prefix
-- is widened (every saved prefix still passes) and compute_document_number
-- is replaced with the same body except the wider prefix rule and escaping
-- "." inside its regular expression. Nothing else changes. Re-runnable.
--
-- Rollback: re-run the CHECK and compute_document_number from migration 179
-- (only if no saved prefix uses _ . : by then).
-- ============================================

ALTER TABLE document_number_series DROP CONSTRAINT IF EXISTS document_number_series_prefix_check;
ALTER TABLE document_number_series ADD CONSTRAINT document_number_series_prefix_check
  CHECK (prefix ~ '^[A-Z][A-Z._:-]{0,9}$');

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
  IF p_prefix IS NULL OR p_prefix !~ '^[A-Z][A-Z._:-]{0,9}$' THEN
    RAISE EXCEPTION 'Invalid prefix "%": capital letters and - _ . : only, starting with a letter', p_prefix;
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
    -- Current prefix + valid previous ones. Prefixes hold only A-Z - _ . :
    -- and "." is the only one with a meaning in a regular expression, so it
    -- is escaped (C.SO → C\.SO).
    SELECT ARRAY(
      SELECT DISTINCT replace(p, '.', '\.') FROM unnest(array_prepend(p_prefix, COALESCE(p_previous_prefixes, '{}'))) AS p
      WHERE p ~ '^[A-Z][A-Z._:-]{0,9}$'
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
