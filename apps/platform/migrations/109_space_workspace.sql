-- Rename the Toolkit workspace to "Space" (key stays 'toolkit'; only an
-- untouched name is changed, a name set by the owner is kept).
BEGIN;
UPDATE core.workspaces
   SET name = 'Space', icon = 'layers',
       description = 'Ruang aplikasi pribadi & publik: Utilities, QR & PDF, short link, snippet, verifikasi dokumen, developer API, lab, migrasi dan aplikasi seperti Itinerary',
       updated_at = now()
 WHERE key = 'toolkit' AND name = 'Toolkit';
COMMIT;
