ALTER TABLE photos ADD COLUMN thumbnail_key TEXT;
ALTER TABLE photos ADD COLUMN deleted_at TEXT;
ALTER TABLE polaroid_photos ADD COLUMN deleted_at TEXT;
ALTER TABLE intro_photos ADD COLUMN deleted_at TEXT;

CREATE INDEX IF NOT EXISTS idx_photos_gallery_active
ON photos (gallery_id, deleted_at, sort_order);

CREATE INDEX IF NOT EXISTS idx_polaroids_gallery_active
ON polaroid_photos (gallery_id, deleted_at, sort_order);

CREATE INDEX IF NOT EXISTS idx_intro_photos_gallery_active
ON intro_photos (gallery_id, deleted_at, sort_order);
