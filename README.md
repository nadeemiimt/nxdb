# Rowtruth

Rowtruth keeps an agent's memory true to the database row it came from.

The app declares which memories depend on which rows. When a linked source record changes, Rowtruth retires those memories and records why. Before the agent answers, it reads the live record. A plan change in `subscriptions` can retire "customer is on the monthly plan" even though nobody mentioned the upgrade in a conversation.

Rowtruth sits above a small adapter interface: observe changes, and read the live record. Postgres is the default adapter. MongoDB, SQL Server, and Cassandra adapters keep the same memory behavior, with the change feed each database actually supports. One Rowtruth instance can watch several of those sources at the same time.

This version uses:

- TypeScript
- Declared tables or collections in Postgres, MongoDB, SQL Server, or Cassandra
- Record links that name the source, then the table or collection, then the row id
- A memory log stored in a Postgres database the customer already runs, or in process when no memory pool is given
- Source rows that stay in their home database
- Optional HTTP clients for Python, Go, and Java
- An MCP server so an agent host can launch Rowtruth as a tool

A Supabase project is one Postgres source among others. Live reads honor that project's RLS when the app supplies a role or JWT claims. LISTEN needs a session or direct URL.

## Features on this branch

These notes cover every feature now on this branch. The later how-to sections keep the setup details.

### Original memory rules

1. The app declares which source rows a fact depends on. Guessed links are refused.
2. When a linked row changes, Rowtruth retires the facts tied to that source row and records why.
3. A fact that depends on several rows retires if any of those rows change.
4. A memory can hold several facts. A change to one row retires only the facts tied to that row.
5. Before an answer, lookup, or freshness check, Rowtruth reads the live row. The live read is the backstop if a change feed lags.
6. A retired fact is never treated as current. The answer names a plan only from the live row.
7. Source rows stay in the database the customer already runs. Rowtruth stores facts, links, retirements, and last-read metadata.

### Thirteen layer features

1. **Durable memory.** Facts, links, retirements, and last reads can live in a Postgres database the customer already runs. After a restart they come back. Source rows are not copied into that log.
2. **Source on every link.** A stored link names the source, then the table or collection, then the row id. Postgres row 1 is not MongoDB row 1.
3. **Several sources.** One Rowtruth instance can watch Postgres, MongoDB, SQL Server, and Cassandra together. A change retires only the facts tied to the row that changed.
4. **Declared tables.** Rowtruth watches and reads only declared tables or collections. `subscriptions` is declared by default. Call `declareTable` before linking any other table.
5. **Live reads and RLS.** Live reads use the credentials the app supplies. For Postgres, including Supabase, the read can set a role and JWT claims so row-level security applies.
6. **Freshness.** `checkFreshness` re-reads the linked rows and reports whether each one changed. The result names the source, the read time, and whether that feed can lag.
7. **HTTP API.** The six agent calls are available under `/v1`. Rowtruth does not auto-generate REST or GraphQL over source tables.
8. **Operator view.** Facts, links, retirements, and the last live read per source. It is not a table editor.
9. **Migrations.** Numbered SQL migrations create Rowtruth tables only. Customer source tables are left alone.
10. **LISTEN and pooling.** Reads and writes can use a pooled Postgres URL. LISTEN needs a session or direct URL. A transaction pooler cannot carry LISTEN.
11. **Retirement notice.** When a fact retires, Rowtruth can call `onRetirement` or POST a small notice with the fact id, row, reason, and time.
12. **Tenant scope.** The host app can set a tenant id, a user id, or both. Facts saved under one scope stay hidden from another. Rowtruth does not add login.
13. **Supabase source.** A Supabase project is one Postgres source among others. Optional Realtime or `POST /v1/wakeup` can wake the watcher. The live read remains the backstop.

### Features added on this branch

14. **Java, Go, and Python clients.** Those languages call the `/v1` HTTP API. The Node host still owns adapters, migrate, declare, and watch.
15. **Optional database-credential security.** Except for the web demo, a host can require the same database user and password the app already uses. This is not a separate login product.
16. **RAM caps.** Process memory is bounded. Default caps: 256 active facts, 64 retired facts, 64 retirement records, 32 last live reads.
17. **Frequent and recent use.** RAM keeps facts that are used often or used just now. Lowest scores are dropped first under the caps.
18. **Preload prediction.** After a lookup or freshness check, Rowtruth guesses the next fact from those scores, hydrates it, and live-reads its rows. The next answer still live-reads.
19. **MCP.** An agent host can launch Rowtruth as an MCP server. The six agent operations are tools.

### Save and retire

```mermaid
flowchart TD
  save[Agent saves a fact and names the source rows]
  snap[Rowtruth snapshots the live rows]
  store[Fact and links go to the memory log]
  change[A linked source row changes]
  retire[Rowtruth retires only the facts tied to that source row]
  reason[Retirement keeps a reason and time]
  sibling[Facts tied to other rows stay active]
  save --> snap --> store
  store --> change --> retire --> reason
  retire --> sibling
```

### Live read before an answer

```mermaid
flowchart TD
  ask[Agent is about to answer]
  catchup[Catch up on the change feed]
  hydrate[Hydrate facts linked to the requested rows]
  live[Read the live source row]
  stale{Does the snapshot still match?}
  retire[Retire the fact and record why]
  answer[Answer from the live row]
  ask --> catchup --> hydrate --> live --> stale
  stale -->|no| retire --> answer
  stale -->|yes| answer
```

### Memory eviction and preload

```mermaid
flowchart TD
  use[Save, lookup, freshness, or explain counts as a use]
  score["Score = useCount + 1 / (1 + minutes idle)"]
  persist[Persist the durable log]
  cap{Over the RAM cap?}
  evict[Drop the lowest scores first]
  keep[Keep frequent and recent facts]
  predict[Pick the highest-scoring unused fact in RAM]
  preload[Hydrate that fact and live-read its rows]
  next[Next lookup still live-reads before answering]
  use --> score --> persist --> cap
  cap -->|yes| evict --> keep
  cap -->|no| keep
  keep --> predict --> preload --> next
```

### Agent calling MCP

```mermaid
flowchart TD
  host[Agent host launches npm run mcp]
  stdio[Host writes JSON-RPC on stdin]
  discover[server/discover or tools/list]
  toolCall[tools/call saveFact, lookupFacts, or another agent tool]
  rowtruth[Rowtruth runs the same live-read rules]
  reply[JSON-RPC result on stdout]
  host --> stdio --> discover --> toolCall --> rowtruth --> reply
```

`npm run mcp:http` uses the same tools over Streamable HTTP at `http://127.0.0.1:8788/mcp`.

## Requirements

- Node.js 20 or newer for the demo (`npm run demo` and `npm run demo:web`)
- Node.js 22 or newer for `npm test` (Vitest 5 wants Node 22+)
- A local Postgres database for the CLI demo
- Optional local MongoDB, SQL Server, or Cassandra if you want those choices in the web demo

### Ubuntu

```bash
sudo apt-get update
sudo apt-get install -y postgresql postgresql-contrib
sudo pg_ctlcluster 16 main start
sudo -u postgres psql -c "CREATE USER ubuntu WITH SUPERUSER PASSWORD 'ubuntu';"
sudo -u postgres psql -c "CREATE DATABASE rowtruth OWNER ubuntu;"
sudo -u postgres psql -c "CREATE DATABASE rowtruth_test OWNER ubuntu;"
```

If the cluster is already installed, start it with `sudo pg_ctlcluster 16 main start`.

### Mac

Install Node and Postgres with Homebrew, then start Postgres:

```bash
brew install node@22 postgresql@16
brew services start postgresql@16
```

Create the `ubuntu` user and the two databases. On a Mac, run these as your normal user if that user can already open `psql`:

```bash
psql postgres -c "CREATE USER ubuntu WITH SUPERUSER PASSWORD 'ubuntu';"
psql postgres -c "CREATE DATABASE rowtruth OWNER ubuntu;"
psql postgres -c "CREATE DATABASE rowtruth_test OWNER ubuntu;"
```

If `psql` is not on your `PATH`, use the Homebrew Postgres 16 binaries, for example `/opt/homebrew/opt/postgresql@16/bin/psql` on Apple Silicon or `/usr/local/opt/postgresql@16/bin/psql` on Intel.

### Database URL

Point Rowtruth at that database:

```bash
export DATABASE_URL=postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth
```

If `DATABASE_URL` is unset, the demo uses that same local URL.

## Run

```bash
npm install
npm test
npm run demo
```

`npm test` always runs the in-process unit tests. Database tests skip when that database is unreachable. Postgres remains required for the CLI demo. The web demo starts even if some databases are down; a missing database is reported on the page.

## Database adapters

`Rowtruth` talks to a `DatabaseAdapter`. The adapter reads the live record and reports changes. The live read is still the backstop if a change feed lags.

```ts
import { MongoAdapter, Rowtruth } from "./src/index.js";

const adapter = new MongoAdapter({
  url: "mongodb://127.0.0.1:27017/?replicaSet=rs0",
  dbName: "rowtruth",
});
const rowtruth = new Rowtruth({ adapter });
await rowtruth.migrate();
await rowtruth.startWatching();
const live = await rowtruth.liveRead("subscriptions", "1");
```

The existing constructor still accepts a Postgres `pool` and `connectionString`. Pass `sources` to watch several adapters in one memory. Pass `memoryPool` to keep facts, links, and retirements in a Postgres database the customer already runs.

```ts
const rowtruth = new Rowtruth({
  sources: [
    { id: "billing", adapter: postgresAdapter },
    { id: "profiles", adapter: mongoAdapter },
  ],
  memoryPool: pool,
  scope: { tenantId: "acme", userId: "agent-1" },
});
await rowtruth.declareTable("profiles", "profiles");
```

### Postgres

Change detection: a trigger writes `row_changes` and `NOTIFY`s `rowtruth_changes`. Rowtruth `LISTEN`s, drains the change table, and retires linked memories.

Reads and writes can use a pooled URL. `LISTEN` needs a session or direct URL. If `connectionString` points at a transaction pooler such as port 6543, pass `listenConnectionString`.

If the source is Supabase Postgres, pass the app's role or JWT claims so existing RLS policies apply. Rowtruth does not invent a second policy language. Optional Realtime or `POST /v1/wakeup` can wake the watcher. The live read is still the backstop.

```bash
export DATABASE_URL=postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth
npm test
```

If `ROWTRUTH_TEST_DATABASE_URL` or `DATABASE_URL` is unset, tests use `postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test`.

### MongoDB

Change detection: change streams when the deployment is a replica set. A standalone `mongod` cannot open a change stream, so the adapter polls the live collection. Polling can miss intermediate values between ticks, and memories stay active until the next poll or `catchUp`. The live read still returns the current document.

Replica set example:

```bash
mongod --replSet rs0 --bind_ip 127.0.0.1 --dbpath /data/mongodb
mongosh --eval 'rs.initiate({_id:"rs0", members:[{_id:0, host:"127.0.0.1:27017"}]})'
export MONGO_URL='mongodb://127.0.0.1:27017/?replicaSet=rs0'
npm test
```

Standalone fallback example:

```bash
mongod --bind_ip 127.0.0.1 --port 27018 --dbpath /data/mongodb-standalone
export MONGO_STANDALONE_URL='mongodb://127.0.0.1:27018'
npm test
```

### SQL Server

Change detection: Change Tracking. The adapter polls `CHANGETABLE`; SQL Server does not push Postgres-style notifications. Last-seen snapshots supply the old and new field values used in the retirement reason. If Change Tracking retention expires, the adapter compares live rows with those snapshots.

SQL Server needs a password that meets its policy. Tests default to `sa` / `Rowtruth_Test1` on `127.0.0.1:1433`.

```bash
export SQLSERVER_SERVER=127.0.0.1
export SQLSERVER_USER=sa
export SQLSERVER_PASSWORD='Rowtruth_Test1'
export SQLSERVER_DATABASE=rowtruth_test
npm test
```

Until the next poll or `catchUp`, a changed row can leave a linked memory active. The live read still returns the current row.

### Cassandra

Cassandra has no `LISTEN`/`NOTIFY` and no built-in row-change feed like Postgres. This adapter does not pretend otherwise.

- Writers that use the adapter helpers append a `row_changes` log row in the same application path.
- The adapter polls that log.
- A live-row poll also runs, so a raw CQL update that skipped the log is eventually seen.

Limits that can leave a memory stale until the next poll or `catchUp`:

- Cassandra does not notify Rowtruth when a row changes.
- A write that skips the change log is invisible until the live-row poll.
- Two updates between polls collapse into one observed change.
- The live read is still the answer backstop.

```bash
# Cassandra 5 needs Java 11 or 17
./bin/cassandra -f
export CASSANDRA_CONTACT_POINTS=127.0.0.1
export CASSANDRA_LOCAL_DC=datacenter1
export CASSANDRA_KEYSPACE=rowtruth_test
npm test
```

The demo:

1. Seeds customer `acme` on the `monthly` plan
2. Stores a memory linked to that `subscriptions` row
3. Asks the support agent about the plan
4. Changes the plan to `annual` in the database, outside any conversation
5. Asks again

Pass means no answer uses the retired plan, and every retirement shows its reason.

## What the agent sees

Each answer includes the live plan and the time of the live read. Retired memories stay in the store with a reason such as:

```text
subscriptions row 1 changed (plan monthly → annual) at 2026-12-28T16:00:00.000Z
```

The live read is the backstop if the change stream has not retired the memory yet.

## Agent calls

An agent uses `AgentMemoryTool`. Every lookup, freshness check, and answer still reads the live row. A retired fact is never treated as current.

```ts
import { AgentMemoryTool, Rowtruth } from "./src/index.js";

const rowtruth = new Rowtruth({ pool, connectionString });
await rowtruth.migrate();
await rowtruth.startWatching();
const tool = new AgentMemoryTool(rowtruth);

// 1. Save a fact linked to a record
const saved = await tool.saveFact("Customer acme is on the monthly plan", {
  source: "postgres",
  table: "subscriptions",
  rowId: "1",
});

// 2. Look up live facts for that record
const lookup = await tool.lookupFacts({ table: "subscriptions", rowId: "1" });
// lookup.liveFacts, lookup.retiredFacts, lookup.records[0].row

// 3. See why an old fact was retired
const why = await tool.explainRetirement(saved.facts[0].id);
// why.reason, why.retiredAt, why.rowId

// 4. Before answering, ask whether the linked row changed
const freshness = await tool.checkFreshness({
  table: "subscriptions",
  rowId: "1",
});
// freshness.changed, freshness.records[0].live, freshness.records[0].retirementReasons

// 5. Write a row through the library and keep the receipt
const receipt = await tool.writeRecord("subscriptions", "1", { plan: "annual" });
// receipt.row.plan === "annual"
// receipt.retiredMemories lists the facts this write retired

// 6. One memory can depend on several rows
await tool.saveFacts([
  {
    text: "Customer acme is on the monthly plan",
    records: { table: "subscriptions", rowId: "1" },
  },
  {
    text: "Customer beta is on the monthly plan",
    records: { table: "subscriptions", rowId: "2" },
  },
]);
```

`saveFact` also accepts several records when one fact depends on all of them. A change to one of those rows retires that fact. `saveFacts` stores several facts in one memory; a change to one source row retires only the facts tied to that row.

`checkFreshness` and `lookupFacts` accept one record or a list. Freshness names the source, when it was read, and whether that source's feed can lag. The live read is still the backstop if a change feed has not retired the fact yet.

The same calls work with the MongoDB, SQL Server, and Cassandra adapters. Pass that adapter into `Rowtruth` instead of a Postgres pool. One instance can take several sources.

The same six calls are available over HTTP at `/v1/saveFact`, `/v1/saveFacts`, `/v1/lookupFacts`, `/v1/explainRetirement`, `/v1/checkFreshness`, and `/v1/writeRecord`. Rowtruth does not auto-generate REST or GraphQL over source tables.

## MCP server

An agent host can launch Rowtruth as an MCP server. The server follows MCP protocol `2026-07-28`: JSON-RPC, `server/discover`, per-request `_meta`, `tools/list`, and `tools/call`. The six agent operations are the tools.

stdio is the transport a host launches as a subprocess:

```bash
npm run mcp
```

The host writes newline-delimited JSON-RPC to stdin and reads replies from stdout. Logs go to stderr. `DATABASE_URL` selects the Postgres source and memory log. When `ROWTRUTH_REQUIRE_CREDENTIALS=1`, the process reads `ROWTRUTH_USER` and `ROWTRUTH_PASSWORD` from the environment.

Streamable HTTP is also available on localhost:

```bash
npm run mcp:http
```

That binds `http://127.0.0.1:8788/mcp`. Each POST is one JSON-RPC request. Send `MCP-Protocol-Version`, `Mcp-Method`, and, for `tools/call`, `Mcp-Name`.

Older hosts that still send `initialize` can launch the stdio server. Modern hosts should send `server/discover` or call tools with `_meta`.

The host app supplies tenant or user scope. Rowtruth does not add login, OAuth, MFA, or SSO.

## Secure the library and HTTP API

Except for the web demo, a host can require the same database user and password the app already uses to connect. This is not a separate login product. When the option is on, a library call or `/v1` request without those credentials fails.

```ts
const credentials = { user: "ubuntu", password: "ubuntu" };
const rowtruth = new Rowtruth({
  pool,
  connectionString,
  requireDatabaseCredentials: true,
  databaseCredentials: credentials,
});

await rowtruth.withCredentials(credentials, () =>
  rowtruth.saveFact("Customer acme is on the monthly plan", {
    table: "subscriptions",
    rowId: "1",
  }),
);
```

Mount the HTTP API with the same option. Send the credentials as HTTP Basic auth:

```ts
handleMemoryApi(req, res, rowtruth, {
  requireDatabaseCredentials: true,
  databaseCredentials: credentials,
});
```

`Authorization: Basic` must decode to that database user and password. A missing or wrong header returns 401. The web demo leaves this option off so local browser use stays unauthenticated.

## Python, Go, and Java clients

Node can import the library. Java, Go, and Python call the `/v1` HTTP API. The Node host still owns adapters, `migrate`, `declareTable`, and `startWatching`. Start a server that mounts `handleMemoryApi`, then point a client at that base URL.

Python (`clients/python/rowtruth_client.py`):

```python
from rowtruth_client import RowtruthClient

client = RowtruthClient("http://127.0.0.1:8787")
# client = RowtruthClient("http://127.0.0.1:8787", user="ubuntu", password="ubuntu")
saved = client.save_fact("Customer acme is on the monthly plan", {"table": "subscriptions", "rowId": "1"})
lookup = client.lookup_facts({"table": "subscriptions", "rowId": "1"})
```

Go (`clients/go`):

```go
client := rowtruth.New("http://127.0.0.1:8787", "", "")
// client := rowtruth.New("http://127.0.0.1:8787", "ubuntu", "ubuntu")
saved, err := client.SaveFact("Customer acme is on the monthly plan", map[string]any{
    "table": "subscriptions", "rowId": "1",
})
```

Java (`clients/java/RowtruthClient.java`):

```java
RowtruthClient client = new RowtruthClient("http://127.0.0.1:8787");
// RowtruthClient client = new RowtruthClient("http://127.0.0.1:8787", "ubuntu", "ubuntu");
String saved = client.saveFact(
    "Customer acme is on the monthly plan",
    "{\"table\":\"subscriptions\",\"rowId\":\"1\"}"
);
```

Each client covers `saveFact`, `saveFacts`, `lookupFacts`, `explainRetirement`, `checkFreshness`, and `writeRecord`. Pass the database user and password when the host turned credential checks on.

## Bounded process memory

Facts must not accumulate forever in RAM. Prefer a durable Postgres memory log and live reads.

When an agent uses Rowtruth:

1. Pass `memoryPool` so facts, links, and retirements live in Postgres.
2. Treat RAM as a working set, not the system of record.
3. Call `lookupFacts` or `checkFreshness` before answering. Those calls hydrate the needed facts from Postgres and live-read the source row.
4. Do not keep a private copy of every historical fact in the agent process.

RAM keeps facts that are frequent or recent. Each fact tracks `useCount` and `lastUsedAt`. Save, lookup, freshness, and explain count as a use. The score is:

```
score = useCount + 1 / (1 + minutes since last use)
```

When a cap is exceeded, Rowtruth drops the lowest scores first. A fact used many times stays even after it goes idle. A fact used just now gets a recency boost of about 1. Ties drop the older last use, then the older created time. Retirement records and last live reads still drop oldest first.

After a lookup or freshness check, Rowtruth predicts the next fact: among active facts in RAM that were not just used, it picks the highest score. It hydrates that fact from Postgres when a memory pool is set, and live-reads the linked rows so the working set is warm. Preload is a hint. The next `lookupFacts` or `checkFreshness` still live-reads the source row before it answers. The guess can be wrong. It does not read conversation text. Use counts live in process memory and reset on restart. On startup the durable working set still loads the newest facts; after the process runs, eviction follows the score.

Default limits, applied after each persist:

| What stays in process | Default cap |
|---|---|
| Active facts | 256 |
| Retired facts | 64 |
| Retirement records | 64 |
| Last live reads | 32 |

```ts
const rowtruth = new Rowtruth({
  pool,
  connectionString,
  memoryPool: pool,
  memoryLimits: { maxActiveFacts: 256, maxRetiredFacts: 64 },
});
```

Without `memoryPool`, retired facts and last reads are still capped, but an evicted active fact cannot be reloaded. Use the durable store if the agent writes more facts than the cap. Source rows stay in their home database. The live read remains the answer backstop.

When a fact retires, Rowtruth can call `onRetirement` or POST a narrow notice with the fact id, row, reason, and time.

How the library is structured, how adapters retire memories, and how to add the next feature without breaking the live-read rule: [docs/agent-development.md](docs/agent-development.md).

A plain-language explanation of each feature is in [public/features.html](public/features.html). When the web demo is running, open [http://127.0.0.1:3847/features.html](http://127.0.0.1:3847/features.html).

## Web demo

The browser demo shows the same customer with Rowtruth off and on. A database picker switches among Postgres, MongoDB, SQL Server, and Cassandra. The Behind the scenes panel animates the write, the stored record, the change notice or poll, and the memory retirement. The Agent tools panel lets a person save a fact, look up live facts, check freshness, write a row and read the receipt, and keep a two-row memory when only one row changes.

Start the databases you want to try. Postgres is the default. MongoDB change streams need a replica set; a standalone `mongod` uses the poll fallback. SQL Server uses Change Tracking. Cassandra uses the change log plus a live-row poll.

```bash
npm install
npm run demo:web
```

Open [http://127.0.0.1:3847](http://127.0.0.1:3847). The feature notes are at [http://127.0.0.1:3847/features.html](http://127.0.0.1:3847/features.html).

If port 3847 is already taken, start the demo on 3850:

```bash
PORT=3850 npm run demo:web
```

Wait until the terminal prints `Rowtruth demo: http://127.0.0.1:3850`, then open [http://127.0.0.1:3850](http://127.0.0.1:3850). The default remains 3847 when `PORT` is unset.

If the browser shows JSON like `{"message":"Route GET:/ not found","error":"Not Found","statusCode":404}`, another app is listening on that port. Start Rowtruth on a free port with `PORT=3850` and open that URL.

Default connection points, all overridable with the adapter environment variables above:

- Postgres: `DATABASE_URL` or `postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth`
- MongoDB: `MONGO_URL` or `mongodb://127.0.0.1:27017/?replicaSet=rs0`, then `MONGO_STANDALONE_URL` or port `27018`
- SQL Server: `127.0.0.1:1433`, user `sa`, password `Rowtruth_Test1`, database `rowtruth`
- Cassandra: `127.0.0.1`, datacenter `datacenter1`, keyspace `rowtruth`

On the page:

1. Choose Postgres, MongoDB, SQL Server, or Cassandra
2. If that database is not running, the page says so and does not invent a plan or an answer
3. Read the current plan (starts as `monthly` for customers `acme` and `beta`)
4. Change a plan outside any conversation, for example acme monthly to annual
5. Watch Behind the scenes: the write, the stored record, the change event or poll, and the memory retirement
6. Ask the support agent with the tool off: it answers from the old memory and can still say monthly
7. Ask with the tool on: the linked memory is retired, the agent reads the live record, and the answer is the new plan, with the retirement reason
8. In Agent tools, save a fact linked to acme, beta, or both, then look up live facts for those rows
9. Check freshness before trusting a fact: the page shows whether the linked row changed, the live plan, and the retirement reason
10. Write a row through Rowtruth and read the receipt: the new plan plus the memories that write retired
11. Save a two-row memory, change only acme, then look up both: acme’s fact is retired and beta’s fact stays live
12. If two databases are running, save one fact per source, change only the Postgres plan, and confirm the other source's fact stays live
13. Open the operator view of facts, links, retirements, and the last live read per source

Reset demo restores the monthly records and the original memories for the selected database.

After the plan is changed to annual, the live Postgres plan is annual, the tool-off memory still says monthly, and the tool-on memory is retired:

![Plan changed to annual in Postgres](docs/screenshots/plan-changed-annual.png)

With the tool off, the agent still answers from the old memory:

![Tool off still answers monthly](docs/screenshots/tool-off-answer.png)

With the tool on, the agent reads the live row and shows why the old memory was retired:

![Tool on answers annual with the retirement reason](docs/screenshots/tool-on-answer.png)

Agent tools on the same page:

Saving a fact linked to acme:

![Saved fact linked to acme](docs/screenshots/agent-save-fact.png)

Looking up live facts for acme, including the live row:

![Live fact lookup for acme](docs/screenshots/agent-lookup.png)

Writing acme to annual through Rowtruth returns the new plan and the retired memories:

![Write receipt with retired memories](docs/screenshots/agent-write-receipt.png)

A freshness check after that write shows the row changed, the live annual plan, and the retirement reason:

![Freshness check after the plan change](docs/screenshots/agent-freshness.png)

After a two-row memory, changing only acme retires acme’s fact and leaves beta’s fact live:

![Two-row memory after only acme changed](docs/screenshots/agent-multi-record.png)
