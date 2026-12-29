import type pg from "pg";
import {
  CassandraAdapter,
  cassandraContactPoints,
} from "./adapters/cassandra.js";
import {
  DEFAULT_MONGO_STANDALONE_URL,
  DEFAULT_MONGO_URL,
  MongoAdapter,
  mongoUrl,
} from "./adapters/mongodb.js";
import { PostgresAdapter } from "./adapters/postgres.js";
import {
  SqlServerAdapter,
  sqlServerDatabase,
  sqlServerServer,
} from "./adapters/sqlserver.js";
import type { AdapterKind, ChangeFeedKind, DatabaseAdapter } from "./adapters/types.js";
import {
  changePlanOutsideConversation,
  createPool,
  databaseUrl,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "./db.js";
import { Rowtruth } from "./rowtruth.js";
import type { SubscriptionRow } from "./types.js";

export const DEMO_DATABASES = [
  "postgres",
  "mongodb",
  "sqlserver",
  "cassandra",
] as const;
export type DemoDatabase = (typeof DEMO_DATABASES)[number];

export type DemoDatabaseInfo = {
  id: DemoDatabase;
  label: string;
  available: boolean;
  reason: string | null;
  changeFeed: ChangeFeedKind | null;
  changeSummary: string;
};

export interface DemoBackend {
  readonly kind: DemoDatabase;
  readonly label: string;
  adapter: DatabaseAdapter;
  ping(): Promise<boolean>;
  unavailableReason(): string;
  migrate(): Promise<void>;
  resetRecords(): Promise<void>;
  insert(customerId: string, plan: string): Promise<SubscriptionRow>;
  changePlan(customerId: string, plan: string): Promise<SubscriptionRow>;
  readByCustomer(customerId: string): Promise<SubscriptionRow | null>;
  createRowtruth(): Rowtruth;
  close(): Promise<void>;
}

export function isDemoDatabase(value: string): value is DemoDatabase {
  return (DEMO_DATABASES as readonly string[]).includes(value);
}

export function databaseLabel(kind: DemoDatabase): string {
  switch (kind) {
    case "postgres":
      return "Postgres";
    case "mongodb":
      return "MongoDB";
    case "sqlserver":
      return "SQL Server";
    case "cassandra":
      return "Cassandra";
  }
}

export function changeSummary(feed: ChangeFeedKind | null, kind: DemoDatabase): string {
  switch (feed) {
    case "postgres-notify":
      return "Postgres trigger writes the change and NOTIFY wakes Rowtruth.";
    case "mongodb-change-stream":
      return "MongoDB change stream reports the document change.";
    case "mongodb-poll":
      return "This MongoDB deployment has no change stream, so Rowtruth polls the live document.";
    case "sqlserver-change-tracking":
      return "SQL Server does not notify. Rowtruth polls Change Tracking.";
    case "cassandra-change-log+poll":
      return "Cassandra does not notify. Rowtruth polls the change log and the live row.";
    default:
      return `${databaseLabel(kind)} change feed is not connected.`;
  }
}

export async function probeDatabases(): Promise<DemoDatabaseInfo[]> {
  const probes: Array<Promise<DemoDatabaseInfo>> = DEMO_DATABASES.map(
    async (kind) => {
      const backend = await createDemoBackend(kind);
      try {
        const available = await backend.ping();
        return {
          id: kind,
          label: backend.label,
          available,
          reason: available ? null : backend.unavailableReason(),
          changeFeed: available ? backend.adapter.changeFeed : null,
          changeSummary: changeSummary(
            available ? backend.adapter.changeFeed : null,
            kind,
          ),
        };
      } finally {
        await backend.close();
      }
    },
  );
  return Promise.all(probes);
}

export async function createDemoBackend(
  kind: DemoDatabase,
): Promise<DemoBackend> {
  switch (kind) {
    case "postgres":
      return createPostgresBackend();
    case "mongodb":
      return createMongoBackend();
    case "sqlserver":
      return createSqlServerBackend();
    case "cassandra":
      return createCassandraBackend();
  }
}

export function createPostgresBackend(
  pool?: pg.Pool,
  connectionString = databaseUrl(),
): DemoBackend {
  const ownedPool = pool ?? createPool(connectionString);
  const ownsPool = pool == null;
  const adapter = new PostgresAdapter({
    pool: ownedPool,
    connectionString,
  });
  return {
    kind: "postgres",
    label: "Postgres",
    adapter,
    ping: () => pingDatabase(ownedPool),
    unavailableReason: () =>
      `Postgres is not running at ${connectionString}.`,
    migrate: () => adapter.migrate(),
    resetRecords: () => resetDatabase(ownedPool),
    insert: (customerId, plan) => insertSubscription(ownedPool, customerId, plan),
    changePlan: (customerId, plan) =>
      changePlanOutsideConversation(ownedPool, customerId, plan),
    readByCustomer: (customerId) =>
      adapter.readSubscriptionByCustomer(customerId),
    createRowtruth: () =>
      new Rowtruth({
        pool: ownedPool,
        connectionString,
        memoryPool: ownedPool,
      }),
    close: async () => {
      await adapter.close();
      if (ownsPool) {
        await ownedPool.end();
      }
    },
  };
}

async function createMongoBackend(): Promise<DemoBackend> {
  const replica = new MongoAdapter({
    url: mongoUrl(DEFAULT_MONGO_URL),
    dbName: process.env.MONGO_DB?.trim() || "rowtruth",
    pollIntervalMs: 150,
  });
  if (await replica.ping()) {
    return mongoBackend(replica, mongoUrl(DEFAULT_MONGO_URL));
  }
  await replica.close();

  const standaloneUrl =
    process.env.MONGO_STANDALONE_URL?.trim() || DEFAULT_MONGO_STANDALONE_URL;
  const standalone = new MongoAdapter({
    url: standaloneUrl,
    dbName: process.env.MONGO_DB?.trim() || "rowtruth",
    pollIntervalMs: 150,
  });
  return mongoBackend(standalone, standaloneUrl);
}

function mongoBackend(adapter: MongoAdapter, url: string): DemoBackend {
  return {
    kind: "mongodb",
    label: "MongoDB",
    adapter,
    ping: () => adapter.ping(),
    unavailableReason: () => `MongoDB is not running at ${url}.`,
    migrate: () => adapter.migrate(),
    resetRecords: () => adapter.reset(),
    insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    changePlan: (customerId, plan) =>
      adapter.changePlanOutsideConversation(customerId, plan),
    readByCustomer: (customerId) =>
      adapter.readSubscriptionByCustomer(customerId),
    createRowtruth: () => new Rowtruth({ adapter }),
    close: () => adapter.close(),
  };
}

function createSqlServerBackend(): DemoBackend {
  const adapter = new SqlServerAdapter({
    database: process.env.SQLSERVER_DEMO_DATABASE?.trim() || "rowtruth",
    pollIntervalMs: 150,
  });
  return {
    kind: "sqlserver",
    label: "SQL Server",
    adapter,
    ping: () => adapter.ping(),
    unavailableReason: () =>
      `SQL Server is not running at ${sqlServerServer()}:${process.env.SQLSERVER_PORT?.trim() || "1433"} (database ${sqlServerDatabase("rowtruth")}).`,
    migrate: () => adapter.migrate(),
    resetRecords: () => adapter.reset(),
    insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    changePlan: (customerId, plan) =>
      adapter.changePlanOutsideConversation(customerId, plan),
    readByCustomer: (customerId) =>
      adapter.readSubscriptionByCustomer(customerId),
    createRowtruth: () => new Rowtruth({ adapter }),
    close: () => adapter.close(),
  };
}

function createCassandraBackend(): DemoBackend {
  const adapter = new CassandraAdapter({
    keyspace: process.env.CASSANDRA_DEMO_KEYSPACE?.trim() || "rowtruth",
    pollIntervalMs: 150,
  });
  return {
    kind: "cassandra",
    label: "Cassandra",
    adapter,
    ping: () => adapter.ping(),
    unavailableReason: () =>
      `Cassandra is not running at ${cassandraContactPoints().join(", ")}.`,
    migrate: () => adapter.migrate(),
    resetRecords: () => adapter.reset(),
    insert: (customerId, plan) => adapter.insertSubscription(customerId, plan),
    changePlan: (customerId, plan) =>
      adapter.changePlanOutsideConversation(customerId, plan),
    readByCustomer: (customerId) =>
      adapter.readSubscriptionByCustomer(customerId),
    createRowtruth: () => new Rowtruth({ adapter }),
    close: () => adapter.close(),
  };
}

export function recordNoun(kind: AdapterKind): string {
  return kind === "mongodb" ? "document" : "row";
}
