-- ============================================
-- Migration: 182_settings_section_permissions.sql
-- Description: One edit permission per Settings section (dashboard targets,
--              document numbers, order series)
-- Created: 2026-12-24
--
-- Why: the three sections check settings.edit in code, but that permission was
-- never added to the database, so only Super Admin could change them and it
-- could not be given on the Roles page. Each section gets its own permission:
--   settings.edit_dashboard_targets   Dashboard Targets
--   settings.edit_document_numbers    Document Numbers
--   settings.edit_order_series        Order Series
-- They sit under "View Settings Module", which is still needed to open the page.
--
-- Grants:
--   all three                    Super Admin, Admin (name 'admin', any case)
--   settings.edit_order_series   Operations (Jenny adds order series)
-- Other roles: tick them on the Roles page.
--
-- Needs the matching code change: until the code checks these names instead of
-- settings.edit, running this file changes nothing for users.
--
-- Safe: inserts permissions and role grants only; ON CONFLICT makes it
-- re-runnable. No existing grant is removed.
-- Note: re-running gives the grants below back if they were removed on the
-- Roles page.
-- Rollback:
--   DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE name IN
--     ('settings.edit_dashboard_targets', 'settings.edit_document_numbers', 'settings.edit_order_series'));
--   DELETE FROM permissions WHERE name IN
--     ('settings.edit_dashboard_targets', 'settings.edit_document_numbers', 'settings.edit_order_series');
-- ============================================

BEGIN;

-- 1. Permissions (children of settings.view_module)
INSERT INTO permissions (name, description, group_name, permission_type, parent_id, sort_order)
SELECT s.name, s.description, p.group_name, 'user', p.id, s.sort_order
FROM permissions p
CROSS JOIN (VALUES
  ('settings.edit_dashboard_targets', 'Edit Dashboard Targets', 1),
  ('settings.edit_document_numbers', 'Edit Document Numbers', 2),
  ('settings.edit_order_series', 'Edit Order Series', 3)
) AS s(name, description, sort_order)
WHERE p.name = 'settings.view_module'
ON CONFLICT (name) DO UPDATE SET
  description = EXCLUDED.description,
  group_name = EXCLUDED.group_name,
  parent_id = EXCLUDED.parent_id,
  sort_order = EXCLUDED.sort_order;

-- 2. Super Admin (bypasses checks in code; listed so the Roles page shows it)
--    and Admin: all three
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE (r.name = 'super_admin' OR LOWER(r.name) = 'admin')
  AND r.deleted_at IS NULL
  AND p.name IN (
    'settings.edit_dashboard_targets',
    'settings.edit_document_numbers',
    'settings.edit_order_series'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- 3. Operations (Jenny): order series only
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.name = 'Operations'
  AND r.deleted_at IS NULL
  AND p.name = 'settings.edit_order_series'
ON CONFLICT (role_id, permission_id) DO NOTHING;

COMMIT;

-- 4. Check: expect 7 rows (Admin 3, Operations 1, super_admin 3)
SELECT r.name AS role, p.name AS permission, p.description
FROM role_permissions rp
JOIN roles r ON r.id = rp.role_id
JOIN permissions p ON p.id = rp.permission_id
WHERE p.name IN (
  'settings.edit_dashboard_targets',
  'settings.edit_document_numbers',
  'settings.edit_order_series'
)
ORDER BY r.name, p.sort_order;
