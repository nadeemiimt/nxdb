import sql from "mssql";
import { assertIdent, quoteSqlServerIdent } from "../ident.js";
import type { RecordPatch, RowChange, SubscriptionRow } from "../types.js";
import { ChangeBuffer, startInterval, type PollHandle } from "./change-buffer.js";
import {
  mapGenericRecord,
  mapSubscriptionFields,
  snapshotRow,
} from "./mapping.js";
import type { ChangeListener, DatabaseAdapter } from "./types.js";

export const DEFAULT_SQLSERVER_PASSWORD = "Rowtruth_Test1";

export type SqlServerAdapterOptions = {
  server?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  pollIntervalMs?: number;
  sourceId?: string;
};

/**
 * SQL Server adapter. Change Tracking records which rows changed.
 * The adapter polls CHANGETABLE; SQL Server does not push NOTIFY.
 * Last-seen snapshots supply old/new values for the retirement reason.
 */
export class SqlServerAdapter implements DatabaseAdapter {
  readonly kind = "sqlserver" as const;
  readonly changeFeed = "sqlserver-change-tracking" as const;
  readonly sourceId: string;
  readonly feedCanLag = true;

  private readonly config: sql.config;
  private readonly database: string;
  private readonly pollIntervalMs: number;
  private pool: sql.ConnectionPool | null = null;
  private watching = false;
  private closed = false;
  private stopPoll: PollHandle | null = null;
  private onHint: (() => unknown) | null = null;
  private lastVersion = 0;
  private readonly buffer = new ChangeBuffer();
  private readonly snapshots = new Map<string, Record<string, unknown>>();
  private readonly declared = new Set<string>(["subscriptions"]);

  constructor(options: SqlServerAdapterOptions = {}) {
    this.database = options.database?.trim() || sqlServerDatabase();
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.sourceId = options.sourceId?.trim() || "sqlserver";
    this.config = {
      server: options.server?.trim() || sqlServerServer(),
      port: options.port ?? sqlServerPort(),
      user: options.user?.trim() || sqlServerUser(),
      password: options.password ?? sqlServerPassword(),
      database: this.database,
      options: {
        encrypt: true,
        trustServerCertificate: true,
      },
    };
  }

  declaredTables(): string[] {
    return [...this.declared];
  }

  async declareTable(table: string): Promise<void> {
    const name = assertIdent(table, "table");
    this.declared.add(name);
    if (name === "subscriptions") {
      return;
    }
    const pool = await this.connect();
    const trackingTable = await pool.request().query(`
      SELECT 1 AS enabled
      FROM sys.change_tracking_tables
      WHERE object_id = OBJECT_ID('dbo.${name}')
    `);
    if (trackingTable.recordset.length === 0) {
      await pool.request().query(`
        ALTER TABLE dbo.${quoteSqlServerIdent(name)}
        ENABLE CHANGE_TRACKING
        WITH (TRACK_COLUMNS_UPDATED = ON)
      `);
    }
  }

  async ping(): Promise<boolean> {
    const master = new sql.ConnectionPool({
      ...this.config,
      database: "master",
      connectionTimeout: 2000,
      requestTimeout: 2000,
    });
    try {
      await master.connect();
      await master.request().query("SELECT 1 AS ok");
      return true;
    } catch {
      return false;
    } finally {
      await master.close().catch(() => undefined);
    }
  }

  async migrate(): Promise<void> {
    await this.ensureDatabase();
    const pool = await this.connect();
    await pool.request().query(`
      IF OBJECT_ID('dbo.subscriptions', 'U') IS NULL
      BEGIN
        CREATE TABLE dbo.subscriptions (
          id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          customer_id NVARCHAR(128) NOT NULL UNIQUE,
          [plan] NVARCHAR(64) NOT NULL,
          [status] NVARCHAR(64) NOT NULL CONSTRAINT DF_subscriptions_status DEFAULT 'active',
          updated_at DATETIME2 NOT NULL CONSTRAINT DF_subscriptions_updated DEFAULT SYSUTCDATETIME()
        );
      END
    `);

    const trackingDb = await pool.request().query(`
      SELECT 1 AS enabled
      FROM sys.change_tracking_databases
      WHERE database_id = DB_ID()
    `);
    if (trackingDb.recordset.length === 0) {
      await pool.request().query(`
        ALTER DATABASE [${this.database.replace(/]/g, "]]")}]
        SET CHANGE_TRACKING = ON
        (CHANGE_RETENTION = 2 DAYS, AUTO_CLEANUP = ON)
      `);
    }

    const trackingTable = await pool.request().query(`
      SELECT 1 AS enabled
      FROM sys.change_tracking_tables
      WHERE object_id = OBJECT_ID('dbo.subscriptions')
    `);
    if (trackingTable.recordset.length === 0) {
      await pool.request().query(`
        ALTER TABLE dbo.subscriptions
        ENABLE CHANGE_TRACKING
        WITH (TRACK_COLUMNS_UPDATED = ON)
      `);
    }

    await this.captureSnapshots();
    this.lastVersion = await this.currentVersion();
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    this.requireDeclared(table);
    if (table !== "subscriptions") {
      const pool = await this.connect();
      const result = await pool
        .request()
        .input("id", sql.NVarChar, rowId)
        .query(
          `SELECT * FROM dbo.${quoteSqlServerIdent(table)} WHERE CAST(id AS NVARCHAR(128)) = @id`,
        );
      return result.recordset[0]
        ? mapGenericRecord(result.recordset[0] as Record<string, unknown>)
        : null;
    }
    const pool = await this.connect();
    const result = await pool
      .request()
      .input("id", sql.Int, Number(rowId))
      .query(
        `SELECT id, customer_id, [plan], [status], updated_at
         FROM dbo.subscriptions
         WHERE id = @id`,
      );
    return result.recordset[0] ? mapSqlRow(result.recordset[0]) : null;
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    this.requireDeclared(table);
    if (table !== "subscriptions") {
      return this.updateGeneric(table, rowId, patch);
    }
    if (patch.plan == null && patch.status == null) {
      throw new Error("A record update needs a plan or status");
    }
    const pool = await this.connect();
    const result = await pool
      .request()
      .input("id", sql.Int, Number(rowId))
      .input("plan", sql.NVarChar, patch.plan ?? null)
      .input("status", sql.NVarChar, patch.status ?? null)
      .query(
        `UPDATE dbo.subscriptions
         SET [plan] = COALESCE(@plan, [plan]),
             [status] = COALESCE(@status, [status]),
             updated_at = SYSUTCDATETIME()
         OUTPUT INSERTED.id, INSERTED.customer_id, INSERTED.[plan], INSERTED.[status], INSERTED.updated_at
         WHERE id = @id`,
      );
    if (!result.recordset[0]) {
      throw new Error(`No subscriptions row ${rowId}`);
    }
    return mapSqlRow(result.recordset[0]);
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    const pool = await this.connect();
    const result = await pool
      .request()
      .input("customer_id", sql.NVarChar, customerId)
      .query(
        `SELECT id, customer_id, [plan], [status], updated_at
         FROM dbo.subscriptions
         WHERE customer_id = @customer_id`,
      );
    return result.recordset[0] ? mapSqlRow(result.recordset[0]) : null;
  }

  async startWatching(onHint: () => unknown): Promise<void> {
    if (this.watching) {
      return;
    }
    this.onHint = onHint;
    await this.captureSnapshots();
    this.lastVersion = await this.currentVersion();
    this.stopPoll = startInterval(this.pollIntervalMs, async () => {
      const found = await this.pollDeclared();
      if (found) {
        await this.onHint?.();
      }
    });
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    this.onHint = null;
    if (this.stopPoll) {
      this.stopPoll.stop();
      await this.stopPoll.idle();
      this.stopPoll = null;
    }
  }

  async drainChanges(): Promise<RowChange[]> {
    await this.pollDeclared();
    return this.buffer.drain().map((change) => ({
      ...change,
      source: change.source ?? this.sourceId,
    }));
  }

  async observeRecord(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): Promise<() => void> {
    return this.buffer.observe(table, rowId, listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopWatching();
    if (this.pool) {
      await this.pool.close();
      this.pool = null;
    }
  }

  async reset(): Promise<void> {
    const pool = await this.connect();
    await pool.request().query("DELETE FROM dbo.subscriptions");
    this.buffer.drain();
    await this.captureSnapshots();
    this.lastVersion = await this.currentVersion();
  }

  async insertSubscription(
    customerId: string,
    plan: string,
    status = "active",
  ): Promise<SubscriptionRow> {
    const pool = await this.connect();
    const result = await pool
      .request()
      .input("customer_id", sql.NVarChar, customerId)
      .input("plan", sql.NVarChar, plan)
      .input("status", sql.NVarChar, status)
      .query(
        `INSERT INTO dbo.subscriptions (customer_id, [plan], [status])
         OUTPUT INSERTED.id, INSERTED.customer_id, INSERTED.[plan], INSERTED.[status], INSERTED.updated_at
         VALUES (@customer_id, @plan, @status)`,
      );
    return mapSqlRow(result.recordset[0]);
  }

  async changePlanOutsideConversation(
    customerId: string,
    plan: string,
  ): Promise<SubscriptionRow> {
    const pool = await this.connect();
    const result = await pool
      .request()
      .input("customer_id", sql.NVarChar, customerId)
      .input("plan", sql.NVarChar, plan)
      .query(
        `UPDATE dbo.subscriptions
         SET [plan] = @plan, updated_at = SYSUTCDATETIME()
         OUTPUT INSERTED.id, INSERTED.customer_id, INSERTED.[plan], INSERTED.[status], INSERTED.updated_at
         WHERE customer_id = @customer_id`,
      );
    if (!result.recordset[0]) {
      throw new Error(`No subscription for customer ${customerId}`);
    }
    return mapSqlRow(result.recordset[0]);
  }

  private async ensureDatabase(): Promise<void> {
    const master = new sql.ConnectionPool({
      ...this.config,
      database: "master",
    });
    await master.connect();
    try {
      await master.request().query(`
        IF DB_ID(N'${this.database.replace(/'/g, "''")}') IS NULL
          CREATE DATABASE [${this.database.replace(/]/g, "]]")}]
      `);
    } finally {
      await master.close();
    }
  }

  private async connect(): Promise<sql.ConnectionPool> {
    if (this.closed) {
      throw new Error("SQL Server adapter is closed");
    }
    if (!this.pool) {
      this.pool = new sql.ConnectionPool(this.config);
      await this.pool.connect();
    }
    return this.pool;
  }

  private async currentVersion(): Promise<number> {
    const pool = await this.connect();
    const result = await pool
      .request()
      .query("SELECT CHANGE_TRACKING_CURRENT_VERSION() AS version");
    return Number(result.recordset[0]?.version ?? 0);
  }

  private async minValidVersion(): Promise<number> {
    const pool = await this.connect();
    const result = await pool.request().query(`
      SELECT CHANGE_TRACKING_MIN_VALID_VERSION(OBJECT_ID('dbo.subscriptions')) AS version
    `);
    return Number(result.recordset[0]?.version ?? 0);
  }

  private async captureSnapshots(): Promise<void> {
    this.snapshots.clear();
    const pool = await this.connect();
    const result = await pool.request().query(
      `SELECT id, customer_id, [plan], [status], updated_at FROM dbo.subscriptions`,
    );
    for (const raw of result.recordset) {
      const row = mapSqlRow(raw);
      this.snapshots.set(String(row.id), snapshotRow(row));
    }
    for (const table of this.declared) {
      if (table === "subscriptions") {
        continue;
      }
      const generic = await pool
        .request()
        .query(`SELECT * FROM dbo.${quoteSqlServerIdent(table)}`);
      for (const raw of generic.recordset) {
        const row = mapGenericRecord(raw as Record<string, unknown>);
        this.snapshots.set(`${table}\0${String(row.id)}`, snapshotRow(row));
      }
    }
  }

  private requireDeclared(table: string): void {
    if (!this.declared.has(table)) {
      throw new Error(
        `Table ${table} is not declared on source ${this.sourceId}. Declare it before watching or reading.`,
      );
    }
  }

  private async updateGeneric(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    const fields: Record<string, unknown> = { ...(patch.fields ?? {}) };
    if (patch.plan != null) {
      fields.plan = patch.plan;
    }
    if (patch.status != null) {
      fields.status = patch.status;
    }
    const columns = Object.keys(fields);
    if (columns.length === 0) {
      throw new Error("A record update needs a plan, status, or fields");
    }
    const pool = await this.connect();
    const request = pool.request().input("id", sql.NVarChar, rowId);
    const assignments = columns.map((column, index) => {
      const name = assertIdent(column, "column");
      request.input(`f${index}`, fields[column] as never);
      return `${quoteSqlServerIdent(name)} = @f${index}`;
    });
    const result = await request.query(
      `UPDATE dbo.${quoteSqlServerIdent(table)}
       SET ${assignments.join(", ")}
       OUTPUT INSERTED.*
       WHERE CAST(id AS NVARCHAR(128)) = @id`,
    );
    if (!result.recordset[0]) {
      throw new Error(`No ${table} row ${rowId}`);
    }
    return mapGenericRecord(result.recordset[0] as Record<string, unknown>);
  }

  private async pollDeclared(): Promise<boolean> {
    if (this.closed || !this.pool) {
      return false;
    }
    let found = await this.pollChangeTracking();
    for (const table of this.declared) {
      if (table === "subscriptions") {
        continue;
      }
      if (await this.pollGenericTable(table)) {
        found = true;
      }
    }
    return found;
  }

  private async pollGenericTable(table: string): Promise<boolean> {
    const pool = await this.connect();
    const result = await pool
      .request()
      .query(`SELECT * FROM dbo.${quoteSqlServerIdent(table)}`);
    const seen = new Set<string>();
    let found = false;
    for (const raw of result.recordset) {
      const row = mapGenericRecord(raw as Record<string, unknown>);
      const rowId = String(row.id);
      const snapKey = `${table}\0${rowId}`;
      seen.add(snapKey);
      const next = snapshotRow(row);
      const previous = this.snapshots.get(snapKey) ?? null;
      if (!previous) {
        this.snapshots.set(snapKey, next);
        this.buffer.push({
          source: this.sourceId,
          tableName: table,
          rowId,
          op: "INSERT",
          oldRow: null,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      } else if (JSON.stringify(previous) !== JSON.stringify(next)) {
        this.snapshots.set(snapKey, next);
        this.buffer.push({
          source: this.sourceId,
          tableName: table,
          rowId,
          op: "UPDATE",
          oldRow: previous,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      }
    }
    for (const [snapKey, previous] of this.snapshots) {
      if (!snapKey.startsWith(`${table}\0`) || seen.has(snapKey)) {
        continue;
      }
      this.snapshots.delete(snapKey);
      this.buffer.push({
        source: this.sourceId,
        tableName: table,
        rowId: snapKey.slice(table.length + 1),
        op: "DELETE",
        oldRow: previous,
        newRow: null,
        changedAt: new Date(),
      });
      found = true;
    }
    return found;
  }

  private async pollChangeTracking(): Promise<boolean> {
    const minValid = await this.minValidVersion();
    if (this.lastVersion < minValid) {
      // Retention expired. Fall back to comparing live rows with snapshots.
      return this.resyncFromLiveRows();
    }

    const pool = await this.connect();
    const result = await pool
      .request()
      .input("since", sql.BigInt, this.lastVersion)
      .query(`
        SELECT
          CT.SYS_CHANGE_VERSION AS change_version,
          CT.SYS_CHANGE_OPERATION AS change_op,
          CT.id AS changed_id,
          s.customer_id,
          s.[plan],
          s.[status],
          s.updated_at
        FROM CHANGETABLE(CHANGES dbo.subscriptions, @since) AS CT
        LEFT JOIN dbo.subscriptions AS s ON s.id = CT.id
        ORDER BY CT.SYS_CHANGE_VERSION, CT.id
      `);

    let found = false;
    let maxVersion = this.lastVersion;
    for (const raw of result.recordset) {
      const rowId = String(raw.changed_id);
      const op = String(raw.change_op);
      maxVersion = Math.max(maxVersion, Number(raw.change_version ?? 0));
      const live =
        raw.customer_id == null
          ? null
          : mapSqlRow({
              id: raw.changed_id,
              customer_id: raw.customer_id,
              plan: raw.plan,
              status: raw.status,
              updated_at: raw.updated_at,
            });

      if (op === "I" && live) {
        const next = snapshotRow(live);
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "INSERT",
          oldRow: null,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
        continue;
      }

      if (op === "D") {
        const previous = this.snapshots.get(rowId) ?? null;
        this.snapshots.delete(rowId);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "DELETE",
          oldRow: previous,
          newRow: null,
          changedAt: new Date(),
        });
        found = true;
        continue;
      }

      if (live) {
        const previous = this.snapshots.get(rowId) ?? null;
        const next = snapshotRow(live);
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "UPDATE",
          oldRow: previous,
          newRow: next,
          changedAt: live.updatedAt,
        });
        found = true;
      }
    }

    this.lastVersion = Math.max(maxVersion, await this.currentVersion());
    return found;
  }

  private async resyncFromLiveRows(): Promise<boolean> {
    const pool = await this.connect();
    const result = await pool.request().query(
      `SELECT id, customer_id, [plan], [status], updated_at FROM dbo.subscriptions`,
    );
    const seen = new Set<string>();
    let found = false;
    for (const raw of result.recordset) {
      const row = mapSqlRow(raw);
      const rowId = String(row.id);
      seen.add(rowId);
      const next = snapshotRow(row);
      const previous = this.snapshots.get(rowId) ?? null;
      if (!previous) {
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "INSERT",
          oldRow: null,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      } else if (
        String(previous.plan) !== String(next.plan) ||
        String(previous.status) !== String(next.status) ||
        String(previous.customer_id) !== String(next.customer_id)
      ) {
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "UPDATE",
          oldRow: previous,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      }
    }
    for (const [rowId, previous] of this.snapshots) {
      if (seen.has(rowId)) {
        continue;
      }
      this.snapshots.delete(rowId);
      this.buffer.push({
        tableName: "subscriptions",
        rowId,
        op: "DELETE",
        oldRow: previous,
        newRow: null,
        changedAt: new Date(),
      });
      found = true;
    }
    this.lastVersion = await this.currentVersion();
    return found;
  }
}

export function sqlServerServer(fallback = "127.0.0.1"): string {
  return process.env.SQLSERVER_SERVER?.trim() || fallback;
}

export function sqlServerPort(fallback = 1433): number {
  const raw = process.env.SQLSERVER_PORT?.trim();
  return raw ? Number(raw) : fallback;
}

export function sqlServerUser(fallback = "sa"): string {
  return process.env.SQLSERVER_USER?.trim() || fallback;
}

export function sqlServerPassword(
  fallback = DEFAULT_SQLSERVER_PASSWORD,
): string {
  return process.env.SQLSERVER_PASSWORD?.trim() || fallback;
}

export function sqlServerDatabase(fallback = "rowtruth_test"): string {
  return process.env.SQLSERVER_DATABASE?.trim() || fallback;
}

function mapSqlRow(row: Record<string, unknown>): SubscriptionRow {
  return mapSubscriptionFields({
    id: Number(row.id),
    customerId: row.customer_id,
    plan: row.plan,
    status: row.status,
    updatedAt: row.updated_at,
  });
}
