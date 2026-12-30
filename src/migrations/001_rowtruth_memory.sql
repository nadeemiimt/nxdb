-- Rowtruth memory tables only. Source rows stay in the customer's databases.

CREATE TABLE IF NOT EXISTS rowtruth_memories (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  created_at TIMESTAMPTZ NOT NULL,
  retired_at TIMESTAMPTZ,
  retire_reason TEXT,
  tenant_id TEXT,
  user_id TEXT
);

CREATE TABLE IF NOT EXISTS rowtruth_facts (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES rowtruth_memories (id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  created_at TIMESTAMPTZ NOT NULL,
  retired_at TIMESTAMPTZ,
  retire_reason TEXT,
  observed JSONB NOT NULL DEFAULT '[]'::jsonb,
  tenant_id TEXT,
  user_id TEXT
);

CREATE TABLE IF NOT EXISTS rowtruth_links (
  memory_id TEXT NOT NULL REFERENCES rowtruth_memories (id) ON DELETE CASCADE,
  fact_id TEXT NOT NULL REFERENCES rowtruth_facts (id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  PRIMARY KEY (fact_id, source, table_name, row_id)
);

CREATE TABLE IF NOT EXISTS rowtruth_retirements (
  id BIGSERIAL PRIMARY KEY,
  memory_id TEXT NOT NULL,
  fact_id TEXT,
  memory_text TEXT NOT NULL,
  source TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  retired_at TIMESTAMPTZ NOT NULL,
  change_id BIGINT
);

CREATE TABLE IF NOT EXISTS rowtruth_last_reads (
  source TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  read_at TIMESTAMPTZ NOT NULL,
  feed_can_lag BOOLEAN NOT NULL,
  live JSONB,
  PRIMARY KEY (source, table_name, row_id)
);

CREATE INDEX IF NOT EXISTS rowtruth_links_source_row_idx
  ON rowtruth_links (source, table_name, row_id);

CREATE INDEX IF NOT EXISTS rowtruth_facts_scope_idx
  ON rowtruth_facts (tenant_id, user_id);
