CREATE TABLE IF NOT EXISTS gallery_categories (
  id TEXT PRIMARY KEY,
  gallery_id TEXT NOT NULL,
  category_key TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (gallery_id) REFERENCES galleries(id) ON DELETE CASCADE,
  UNIQUE (gallery_id, category_key)
);

CREATE INDEX IF NOT EXISTS idx_gallery_categories_order
ON gallery_categories (gallery_id, sort_order, created_at);
