const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Reject names that cannot be quoted safely as SQL or CQL identifiers. */
export function assertIdent(name: string, label = "identifier"): string {
  const trimmed = name.trim();
  if (!IDENT.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${name}`);
  }
  return trimmed;
}

export function quotePgIdent(name: string): string {
  return `"${assertIdent(name).replace(/"/g, '""')}"`;
}

export function quoteSqlServerIdent(name: string): string {
  return `[${assertIdent(name).replace(/]/g, "]]")}]`;
}

export function quoteCassandraIdent(name: string): string {
  return assertIdent(name);
}
