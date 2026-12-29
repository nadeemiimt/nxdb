-- Keep more than one Rowtruth memory log in the same Postgres database.
-- Demo sessions and the multi-source watcher must not overwrite each other.

ALTER TABLE rowtruth_memories
  ADD COLUMN IF NOT EXISTS log_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE rowtruth_facts
  ADD COLUMN IF NOT EXISTS log_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE rowtruth_links
  ADD COLUMN IF NOT EXISTS log_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE rowtruth_retirements
  ADD COLUMN IF NOT EXISTS log_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE rowtruth_last_reads
  ADD COLUMN IF NOT EXISTS log_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE rowtruth_last_reads
  DROP CONSTRAINT IF EXISTS rowtruth_last_reads_pkey;

ALTER TABLE rowtruth_last_reads
  ADD PRIMARY KEY (log_id, source, table_name, row_id);

CREATE INDEX IF NOT EXISTS rowtruth_memories_log_idx
  ON rowtruth_memories (log_id);

CREATE INDEX IF NOT EXISTS rowtruth_facts_log_idx
  ON rowtruth_facts (log_id);
