CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  customer_id TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS row_changes (
  id BIGSERIAL PRIMARY KEY,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  old_row JSONB,
  new_row JSONB,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS row_changes_unprocessed_idx
  ON row_changes (id)
  WHERE processed_at IS NULL;

CREATE OR REPLACE FUNCTION rowtruth_capture_subscription_change()
RETURNS trigger AS $$
DECLARE
  change_id BIGINT;
  payload JSONB;
  changed_row_id TEXT;
BEGIN
  changed_row_id := COALESCE(NEW.id, OLD.id)::text;

  INSERT INTO row_changes (table_name, row_id, op, old_row, new_row)
  VALUES (
    'subscriptions',
    changed_row_id,
    TG_OP,
    CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END
  )
  RETURNING id INTO change_id;

  payload := jsonb_build_object(
    'change_id', change_id,
    'table', 'subscriptions',
    'row_id', changed_row_id,
    'op', TG_OP
  );
  PERFORM pg_notify('rowtruth_changes', payload::text);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS rowtruth_subscriptions_change ON subscriptions;
CREATE TRIGGER rowtruth_subscriptions_change
AFTER INSERT OR UPDATE OR DELETE ON subscriptions
FOR EACH ROW
EXECUTE FUNCTION rowtruth_capture_subscription_change();

CREATE OR REPLACE FUNCTION rowtruth_capture_declared_change()
RETURNS trigger AS $$
DECLARE
  change_id BIGINT;
  payload JSONB;
  changed_row_id TEXT;
  row_json JSONB;
BEGIN
  row_json := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  changed_row_id := COALESCE(row_json->>'id', row_json->>'row_id');
  IF changed_row_id IS NULL THEN
    RAISE EXCEPTION 'Rowtruth declared tables need an id column';
  END IF;

  INSERT INTO row_changes (table_name, row_id, op, old_row, new_row)
  VALUES (
    TG_TABLE_NAME,
    changed_row_id,
    TG_OP,
    CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END
  )
  RETURNING id INTO change_id;

  payload := jsonb_build_object(
    'change_id', change_id,
    'table', TG_TABLE_NAME,
    'row_id', changed_row_id,
    'op', TG_OP
  );
  PERFORM pg_notify('rowtruth_changes', payload::text);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
