CREATE TABLE IF NOT EXISTS shelf_imports (
  mid TEXT NOT NULL,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_ms INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  document TEXT,
  title TEXT,
  duplicate INTEGER NOT NULL DEFAULT 0,
  search_state TEXT,
  github_state TEXT,
  github_url TEXT,
  cloud_state TEXT,
  PRIMARY KEY (mid, position)
);
CREATE INDEX IF NOT EXISTS import_schedule ON shelf_imports(state, next_ms);
