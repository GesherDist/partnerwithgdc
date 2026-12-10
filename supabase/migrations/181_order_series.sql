-- ============================================
-- Migration: 181_order_series.sql
-- Description: Order series (GDC 0, GDC 1, ...) editable in Settings > Order Series
-- Created: 2026-12-10
--
-- Why: the list of order series (GDC 0–3) was fixed in code
-- (src/shared/lib/global-data.ts ORDER_SERIES). Jenny asked to add order
-- series from the app.
--
-- How records keep working: sales_orders.order_series,
-- purchase_orders.order_series and product_cycle_costs.order_series keep
-- storing the series CODE as text (e.g. 'GDC 1'), exactly as before. No
-- foreign key, no id, no data change. This table is only the list the app
-- shows in dropdowns, Operations Dashboard tabs and cycle costs.
--
-- Rules (also enforced in the app):
--   * code cannot be changed once the series is used by any C-SO, PO or
--     cycle cost (records store the code)
--   * a series is never deleted while used; it is set inactive instead
--     (hidden from dropdowns for new entries, still shown on records)
--   * is_supplier_cycle: rows of this series are edited with supplier
--     (Galileo) statuses on the Operations Dashboard; GDC 0 as before
--
-- Safe for existing data: only a new table, seeded with the same 4 series
-- the code had. Re-runnable (seed does not overwrite edited rows).
--
-- Rollback: DROP TABLE IF EXISTS order_series; (the app then falls back to
-- the GDC 0–3 list in code)
-- ============================================

CREATE TABLE IF NOT EXISTS order_series (
  code VARCHAR(20) PRIMARY KEY
    CHECK (code = btrim(code) AND char_length(code) BETWEEN 1 AND 20),
  description VARCHAR(200),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_supplier_cycle BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL
);

-- Codes are compared without case in the app (GDC 4 vs gdc 4)
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_series_code_lower ON order_series (lower(code));

COMMENT ON TABLE order_series IS 'Order series / cycles (GDC 0, GDC 1, ...) shown in the app. Records store the code as text.';
COMMENT ON COLUMN order_series.code IS 'Value saved on sales_orders / purchase_orders / product_cycle_costs.order_series; fixed once used';
COMMENT ON COLUMN order_series.is_active IS 'FALSE: hidden for new entries, still shown on existing records and dashboard tabs';
COMMENT ON COLUMN order_series.is_supplier_cycle IS 'Operations Dashboard edits rows of this series with supplier (Galileo) statuses';

ALTER TABLE order_series ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS order_series_read ON order_series;
CREATE POLICY order_series_read ON order_series
  FOR SELECT TO authenticated USING (true);

-- Same 4 series the code had (global-data.ts ORDER_SERIES)
INSERT INTO order_series (code, description, sort_order, is_active, is_supplier_cycle, created_at, updated_at)
VALUES
  ('GDC 0', 'Historical order series', 0, TRUE, TRUE, NOW(), NOW()),
  ('GDC 1', 'Order series for Q2 → Q3', 1, TRUE, FALSE, NOW(), NOW()),
  ('GDC 2', 'Order series for Q3 → Q4 → Q1', 2, TRUE, FALSE, NOW(), NOW()),
  ('GDC 3', 'Future order series', 3, TRUE, FALSE, NOW(), NOW())
ON CONFLICT (code) DO NOTHING;
