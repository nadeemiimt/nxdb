/**
 * Transaction-mode poolers drop LISTEN/NOTIFY. Session or direct URLs keep it.
 * Port 6543 is the common Supabase transaction pooler port.
 */
export function looksLikeTransactionPooler(connectionString: string): boolean {
  const raw = connectionString.trim();
  try {
    const parsed = new URL(raw);
    if (parsed.port === "6543") {
      return true;
    }
    const pooler = parsed.searchParams.get("pgbouncer");
    const mode = parsed.searchParams.get("pool_mode");
    if (pooler === "true" || mode === "transaction") {
      return true;
    }
  } catch {
    // Fall through to a string check for non-URL connection strings.
  }
  return /:6543(\/|$|\?)/.test(raw) || /pool_mode=transaction/i.test(raw);
}

export function listenUrlFor(options: {
  connectionString: string;
  listenConnectionString?: string;
}): string {
  const listen = options.listenConnectionString?.trim();
  if (listen) {
    if (looksLikeTransactionPooler(listen)) {
      throw new Error(
        "LISTEN needs a session or direct Postgres URL, not a transaction pooler",
      );
    }
    return listen;
  }
  if (looksLikeTransactionPooler(options.connectionString)) {
    throw new Error(
      "LISTEN needs a session or direct Postgres URL. Pass listenConnectionString when reads and writes use a transaction pooler.",
    );
  }
  return options.connectionString;
}
