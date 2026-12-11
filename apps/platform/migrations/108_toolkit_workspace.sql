-- Toolkit workspace: utilities, short links, snippets, document verification,
-- developer API, lab catalog and the migration center (moved from the former
-- *.febro.id utility sites). Organizations opt in through Settings Center.
BEGIN;
INSERT INTO core.workspaces(key, name, description, icon, color, sort_order)
VALUES ('toolkit', 'Toolkit', 'Utilities, QR & PDF, short links, snippets, verifikasi dokumen, developer API dan migrasi', 'grid', 'violet', 30)
ON CONFLICT (key) DO NOTHING;
COMMIT;
