import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Database user and password the host already uses to connect.
 * This is not a separate login product.
 */
export type DatabaseCredentials = {
  user: string;
  password: string;
};

export function credentialsMatch(
  expected: DatabaseCredentials,
  given: DatabaseCredentials | undefined,
): boolean {
  if (!given) {
    return false;
  }
  return (
    safeEqual(expected.user, given.user) &&
    safeEqual(expected.password, given.password)
  );
}

export function parseBasicAuth(
  header: string | string[] | undefined,
): DatabaseCredentials | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) {
    return undefined;
  }
  const match = /^Basic\s+(\S+)$/i.exec(raw.trim());
  if (!match?.[1]) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return {
    user: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  };
}

export function basicAuthHeader(credentials: DatabaseCredentials): string {
  const token = Buffer.from(
    `${credentials.user}:${credentials.password}`,
    "utf8",
  ).toString("base64");
  return `Basic ${token}`;
}

/** Read user and password from a Postgres or MongoDB URL the app already uses. */
export function credentialsFromUrl(connectionString: string): DatabaseCredentials {
  const parsed = new URL(connectionString);
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!user) {
    throw new Error(
      "Database URL has no user. Pass databaseCredentials explicitly.",
    );
  }
  return { user, password };
}

function safeEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}
