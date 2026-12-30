# Agent development

This note is for a coding agent changing Rowtruth. It describes the library as it is, how memories are retired, and how to add a feature without breaking the live-read rule. It contains no secrets.

## What Rowtruth does

Rowtruth keeps an agent's memory true to the database row it came from.

1. The app or the agent saves a fact and declares which source rows it depends on.
2. When a linked row changes, Rowtruth retires the facts tied to that source row and records why.
3. Before an answer, the agent reads the live row. The live read is the backstop if a change feed lags.

A plan change in `subscriptions` can retire "customer is on the monthly plan" even though nobody mentioned the upgrade in a conversation.

Source rows stay in the database the customer already runs. Rowtruth stores facts, declared links, retirements, and last-read metadata. It does not copy source rows in as a second system of record.

## Features on this branch

### Original memory rules

- Declare the source rows a fact depends on. Do not guess links.
- Retire only the facts tied to the source row that changed, and record why.
- A fact linked to several rows retires if any of those rows change.
- A memory with several facts retires a fact only when that fact's row changes.
- Live-read before an answer. A retired fact is not current.
- Source rows stay in their home database.

### Thirteen layer features

1. Durable Postgres memory log for facts, links, retirements, and last reads.
2. Source name on every record link.
3. One memory can watch several sources.
4. Declared tables or collections only.
5. Live reads with the app's credentials and Postgres RLS.
6. Freshness names source, read time, and whether the feed can lag.
7. Small `/v1` HTTP API for the six agent calls.
8. Operator view of facts, links, retirements, and last reads.
9. Versioned migrations for Rowtruth tables only.
10. Pooling-safe Postgres LISTEN. A transaction pooler cannot carry LISTEN.
11. Narrow retirement notice: fact id, row, reason, and time.
12. Tenant or user scope supplied by the host. No login product.
13. Supabase as one Postgres source. Realtime is optional. Live read is the backstop.

### Features added on this branch

14. Java, Go, and Python HTTP clients for the six `/v1` calls.
15. Optional database-credential gate for the library, `/v1`, and the MCP server. The web demo stays unauthenticated.
16. RAM caps for active facts, retired facts, retirements, and last reads.
17. Frequent and recent retention. Score = `useCount + 1 / (1 + minutes since last use)`.
18. Preload prediction from those scores. Preload is a hint. The next answer still live-reads.
19. MCP server for protocol `2026-07-28`. Tools are the six agent operations. stdio and Streamable HTTP.

### Save and retire

```mermaid
flowchart TD
  save[saveFact or saveFacts]
  declare[Links must name declared source rows]
  snap[Snapshot the live rows]
  persist[Write the memory log]
  change[Linked row changes]
  retire[retireLinked retires facts for that source, table, and row]
  reason[Store the reason]
  save --> declare --> snap --> persist
  persist --> change --> retire --> reason
```

### Live read before an answer

```mermaid
flowchart TD
  agentCall[lookupFacts, checkFreshness, or SupportAgent.askAboutPlan]
  catchup[catchUp]
  hydrate[Hydrate linked facts from the durable log]
  live[liveRead the source row]
  match{Snapshot matches the live row?}
  retire[Retire with a live-read reason]
  answer[Return the live value]
  agentCall --> catchup --> hydrate --> live --> match
  match -->|no| retire --> answer
  match -->|yes| answer
```

### Memory eviction and preload

```mermaid
flowchart TD
  touch[Touch useCount and lastUsedAt]
  persist[persist writes Postgres]
  evict[evict drops lowest scores over the cap]
  lookup[lookupFacts or checkFreshness returns]
  predict[predictNextFact among unused active facts in RAM]
  preload[hydrateFact and liveRead]
  answer[Next answer still live-reads]
  touch --> persist --> evict --> lookup --> predict --> preload --> answer
```

### Agent calling MCP

```mermaid
flowchart TD
  launch[Host starts src/mcp-server.ts]
  meta[Request carries protocolVersion and clientCapabilities]
  listTools[tools/list]
  toolCall[tools/call]
  tool[Same Rowtruth agent operation]
  live[Live-read rules still apply]
  launch --> meta --> listTools --> toolCall --> tool --> live
```

## Library layout

| Path | Role |
|---|---|
| `src/rowtruth.ts` | Core: watch several sources, catch up, live read, save facts, freshness, write receipt |
| `src/agent-tools.ts` | Agent-facing wrapper around those calls |
| `src/http-api.ts` | Small `/v1` HTTP API for the six agent calls |
| `src/mcp.ts`, `src/mcp-stdio.ts`, `src/mcp-http.ts`, `src/mcp-server.ts` | MCP server: tools, stdio, Streamable HTTP |
| `src/credentials.ts` | Database user/password checks for the optional auth gate |
| `src/memory-limits.ts` | Caps for facts, retirements, and last reads kept in RAM |
| `src/fact-usage.ts` | Use counts, retention score, and next-fact prediction |
| `src/memory-store.ts` | Memories, facts, source-qualified links, retirements |
| `src/durable-store.ts` | Durable memory log in a Postgres database the customer already runs. Pass a `logId` when two Rowtruth instances share that database |
| `clients/python`, `clients/go`, `clients/java` | HTTP clients for hosts that cannot import the Node library |
| `src/migrate-memory.ts`, `src/migrations/` | Versioned migrations for Rowtruth tables only |
| `src/agent.ts` | Support agent that never answers from a retired memory |
| `src/naive-agent.ts` | Tool-off agent that answers only from memory |
| `src/reason.ts` | Retirement reason text from a change or a live-read mismatch |
| `src/adapters/` | Native Postgres, MongoDB, SQL Server, Cassandra adapters |
| `src/db.ts` | Postgres helpers used by the Postgres adapter and the CLI demo |
| `src/demo.ts`, `src/web/` | CLI and browser demos |
| `test/` | Unit tests, adapter tests, agent-tool tests |

Public exports live in `src/index.ts`.

## Records, memories, and facts

A record link is `{ source, table, rowId }`. `source` may be omitted when Rowtruth has one default source. The stored link always names the source, then the table or collection, then the row id.

- A **fact** is one statement, with its own row links, status, and optional live-row snapshot from `saveFact`.
- A **memory** is what `remember` or `saveFacts` returns. It holds one or more facts.
- `remember(text, links)` still works and creates a one-fact memory. It does not snapshot the live row. Prefer `saveFact` on the agent path so freshness can compare the live row with the snapshot.

Watch only declared tables or collections. Call `declareTable` before linking a table other than `subscriptions`. Do not guess links.

A fact may link to several rows, including rows on different sources. If any of those rows change, that fact is retired, because the statement depended on the row that changed.

A memory may hold several facts tied to different source rows. A change to one source row retires only the facts tied to that row. Sibling facts stay active. The memory stays `active` until every fact is retired.

The host app supplies tenant or user scope. Rowtruth does not add login, OAuth, MFA, or SSO.

When `requireDatabaseCredentials` is on, agent operations fail unless the caller presents the same database user and password the app already uses. HTTP callers send those values as Basic auth. The web demo leaves this option off.

## How an agent should use memory

Process memory grows if every fact stays in RAM. The agent path is:

1. Configure `memoryPool` so the durable log is the long-term store.
2. Save facts through `saveFact` / `saveFacts`. Persist writes Postgres, then RAM is trimmed to the caps.
3. Before answering, call `lookupFacts` or `checkFreshness`. Those calls hydrate the facts linked to the requested rows and live-read the source.
4. Use `explainRetirement` for a fact that may already have left RAM. It reloads that fact from Postgres when a memory pool is set.
5. Do not copy the whole fact history into the agent process.

Default caps: 256 active facts, 64 retired facts, 64 retirement records, 32 last live reads. Override with `memoryLimits`. Without a durable log, an evicted active fact is gone from that process. Source rows are never the thing being capped; they stay in the customer database. The live read still wins.

### What stays in RAM

Keep facts that are frequent or recent. Evict the rest under the caps.

Each fact has `useCount` and `lastUsedAt` in process memory. `saveFact`, `lookupFacts`, `checkFreshness`, and `explainRetirement` count as a use. Score:

```
score = useCount + 1 / (1 + minutes since last use)
```

`MemoryStore.evict` drops the lowest scores first until the active and retired caps hold. Ties drop the older last use, then the older `createdAt`. Retirement records and last live reads still drop oldest first. Use counts are not written to Postgres. A restart starts the counts at zero. `loadWorkingSet` still loads the newest facts on startup.

### Prediction and preload

After `lookupFacts` or `checkFreshness`, `preloadPredictedFact` guesses the next fact. Among active facts currently in RAM, excluding the facts just returned, it picks the highest score. Ties go to the more recently used fact. The method hydrates that fact from the durable log when a memory pool is set, then live-reads its linked rows. Preload does not increment `useCount`, so a guess cannot lock itself in.

Limits:

- The guess looks only at RAM use counts. It does not read the conversation.
- It can be wrong. A wrong guess only warms RAM and last-read metadata.
- Preload is not an answer. The next lookup or freshness check still live-reads the source row before returning.
- Facts that already left RAM are not candidates until a lookup hydrates them.

### MCP

`npm run mcp` starts the stdio server. `npm run mcp:http` starts Streamable HTTP on `127.0.0.1:8788/mcp`. Protocol version is `2026-07-28`. Tools are `saveFact`, `saveFacts`, `lookupFacts`, `explainRetirement`, `checkFreshness`, and `writeRecord`. Modern requests must carry `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `_meta`. The stdio server also accepts a legacy `initialize` handshake so older hosts can launch it.

## How memories are retired

Retirement has two paths. Both must leave a reason.

### Change feed

`startWatching` asks every source adapter to observe changes. `catchUp` drains each adapter and calls `MemoryStore.retireLinked(table, rowId, reason, changeId, source)`.

`retireLinked` retires active facts linked to that source, table, and row. It does not retire facts linked only to other rows or other sources.

Each adapter reports changes differently:

| Adapter | Live read | Change detection |
|---|---|---|
| Postgres | `SELECT` with the app-supplied role and JWT claims so RLS applies | Trigger writes `row_changes` and `NOTIFY rowtruth_changes`. LISTEN uses a session or direct URL |
| MongoDB | `findOne` on the declared collection | Change streams on a replica set; standalone polls |
| SQL Server | `SELECT` from the declared table | Change Tracking via polled `CHANGETABLE` |
| Cassandra | CQL read by id | Application `row_changes` log plus live-row poll. No NOTIFY |

Keep native adapters. Do not route MongoDB, SQL Server, or Cassandra through Supabase Wrappers.

A Supabase project is one Postgres source among others. Honor that project's RLS. If LISTEN is used, pass a session or direct URL. A transaction pooler on port 6543 cannot carry LISTEN. Optional Realtime or `POST /v1/wakeup` can wake Rowtruth. The live read remains the backstop.

Polling adapters can leave a linked fact active until the next poll or `catchUp`. Cassandra does not notify. The live read is still the answer backstop.

When a fact retires, Rowtruth can emit a narrow notice: fact id, source, table, row id, reason, and time.

### Live-read backstop

`saveFact` stores the live snapshot on the fact. `checkFreshness`, `lookupFacts`, and `contextForCustomer` read the live row with that source's credentials. If the snapshot no longer matches, Rowtruth retires the fact with a reason built from the old and live values, even if the change feed has not delivered the event yet.

Freshness results name the source, when it was read, and whether that source's feed can lag. The live value still wins.

`writeRecord` updates through `adapter.updateRecord`, reads the live row, catches up, and retires any remaining facts whose snapshot or pre-write value no longer matches. The receipt returns the live row and those retirements.

`remember` without a snapshot still relies on the change feed for retirement. Answers still live-read, so a lagging feed cannot make `SupportAgent` repeat a retired plan.

## Live-read rule

Do not break this:

- An answer names a plan only from the live row.
- A retired fact is not used as if it were current.
- `checkFreshness` and `lookupFacts` return the live value and the retirement reason.
- If the change feed has not run, the live read still wins.

`SupportAgent.askAboutPlan` catches up, live-reads, and answers from `context.live.row.plan`. Keep that order.

## Agent-facing calls

Use `AgentMemoryTool`, the same methods on `Rowtruth`, the `/v1` HTTP API, or the MCP tools:

| Call | Purpose |
|---|---|
| `saveFact(text, records)` | Save a fact linked to one or more records and snapshot the live rows |
| `saveFacts([{ text, records }])` | Save several facts in one memory |
| `lookupFacts(records)` | Live facts, retired facts, and the live rows |
| `explainRetirement(id)` | Why a fact or memory was retired. Reloads from the durable log if the fact left RAM |
| `checkFreshness(records)` | Whether the linked row changed, plus live value, source, read time, and lag |
| `writeRecord(table, rowId, patch, source?)` | Update a row and return the new value plus retired memories |

`records` may be one `{ source?, table, rowId }` or a list.

Do not auto-generate REST or GraphQL over source tables.

The operator view lists facts, links, retirements, and the last live read per source. It is not a table editor.

## How to add the next feature

1. Keep the adapter interface small. Live read, update, observe, drain. Do not hide a lagging feed behind a fake NOTIFY.
2. If the feature stores a new kind of memory, declare the source, table, and row. Guessed links retire the wrong facts.
3. If the feature answers from data, live-read first. Memory is a hint, not the source of truth. Preload may warm a predicted fact; it must not skip that live read.
4. If a row change should retire something, retire only the facts tied to that source row, and record a reason.
5. Add a test that fails if a stale fact is treated as live, and a test that a change to one source row leaves facts tied to other sources active.
6. Keep Postgres, MongoDB, SQL Server, and Cassandra adapters compiling. Adapter tests skip when that database is unreachable; unit tests with `test/fake-adapter.ts` should still cover the new agent call.
7. Update `README.md` with the agent call, update this file if the retirement or live-read path changed, and update `public/features.html` if a user-facing feature changed.

Do not put connection passwords, API keys, or customer data in docs, tests, or commits. Local defaults in the README are development placeholders only.

## Tests

```bash
npm test
npm run typecheck
```

`test/agent-tools.test.ts` and `test/multi-source.test.ts` cover save, lookup, retirement reason, freshness, write receipt, multi-record facts, and multi-source facts without a second database. `test/auth-memory.test.ts` covers credential checks and RAM caps. `test/usage-predict.test.ts` covers frequent and recent retention and the preload guess. `test/mcp.test.ts` lists MCP tools and calls one, including over stdio. `test/clients.test.ts` runs the Python, Go, and Java clients against a local `/v1` server. Postgres tests need a local `rowtruth_test` database. Other adapter tests skip when that database is down.
