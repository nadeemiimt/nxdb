# Agent development

This note is for a coding agent changing Rowtruth. It describes the library as it is, how memories are retired, and how to add a feature without breaking the live-read rule. It contains no secrets.

## What Rowtruth does

Rowtruth keeps an agent's memory true to the database row it came from.

1. The app or the agent saves a fact and declares which rows it depends on.
2. When a linked row changes, Rowtruth retires the facts tied to that row and records why.
3. Before an answer, the agent reads the live row. The live read is the backstop if a change feed lags.

A plan change in `subscriptions` can retire "customer is on the monthly plan" even though nobody mentioned the upgrade in a conversation.

## Library layout

| Path | Role |
|---|---|
| `src/rowtruth.ts` | Core: watch, catch up, live read, save facts, freshness, write receipt |
| `src/agent-tools.ts` | Agent-facing wrapper around those calls |
| `src/memory-store.ts` | In-process memories, facts, links, retirements |
| `src/agent.ts` | Support agent that never answers from a retired memory |
| `src/naive-agent.ts` | Tool-off agent that answers only from memory |
| `src/reason.ts` | Retirement reason text from a change or a live-read mismatch |
| `src/adapters/` | Postgres, MongoDB, SQL Server, Cassandra |
| `src/db.ts` | Postgres helpers used by the Postgres adapter and the CLI demo |
| `src/demo.ts`, `src/web/` | CLI and browser demos |
| `test/` | Unit tests, adapter tests, agent-tool tests |

Public exports live in `src/index.ts`.

## Records, memories, and facts

This version still talks about `subscriptions` rows. A record is `{ table: "subscriptions", rowId }`.

- A **fact** is one statement, with its own row links, status, and optional live-row snapshot from `saveFact`.
- A **memory** is what `remember` or `saveFacts` returns. It holds one or more facts.
- `remember(text, links)` still works and creates a one-fact memory. It does not snapshot the live row. Prefer `saveFact` on the agent path so freshness can compare the live row with the snapshot.

A fact may link to several rows. If any of those rows change, that fact is retired, because the statement depended on the row that changed.

A memory may hold several facts tied to different rows. A change to one row retires only the facts tied to that row. Sibling facts stay active. The memory stays `active` until every fact is retired.

## How memories are retired

Retirement has two paths. Both must leave a reason.

### Change feed

`startWatching` asks the adapter to observe changes. `catchUp` drains `adapter.drainChanges()` and calls `MemoryStore.retireLinked(table, rowId, reason)`.

`retireLinked` retires active facts linked to that table and row. It does not retire facts linked only to other rows.

Each adapter reports changes differently:

| Adapter | Live read | Change detection |
|---|---|---|
| Postgres | `SELECT` from `subscriptions` | Trigger writes `row_changes` and `NOTIFY rowtruth_changes` |
| MongoDB | `findOne` on `subscriptions` | Change streams on a replica set; standalone polls |
| SQL Server | `SELECT` from `dbo.subscriptions` | Change Tracking via polled `CHANGETABLE` |
| Cassandra | CQL read by id / customer lookup | Application `row_changes` log plus live-row poll. No NOTIFY |

Polling adapters can leave a linked fact active until the next poll or `catchUp`. Cassandra does not notify. The live read is still the answer backstop.

### Live-read backstop

`saveFact` stores the live plan, status, and customer id on the fact. `checkFreshness`, `lookupFacts`, and `contextForCustomer` read the live row. If that snapshot no longer matches, Rowtruth retires the fact with a reason built from the old and live values, even if the change feed has not delivered the event yet.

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

Use `AgentMemoryTool`, or the same methods on `Rowtruth`:

| Call | Purpose |
|---|---|
| `saveFact(text, records)` | Save a fact linked to one or more records and snapshot the live rows |
| `saveFacts([{ text, records }])` | Save several facts in one memory |
| `lookupFacts(records)` | Live facts, retired facts, and the live rows |
| `explainRetirement(id)` | Why a fact or memory was retired |
| `checkFreshness(records)` | Whether the linked row changed, plus live value and reason |
| `writeRecord(table, rowId, patch)` | Update a row and return the new value plus retired memories |

`records` may be one `{ table, rowId }` or a list.

## How to add the next feature

1. Keep the adapter interface small. Live read, update, observe, drain. Do not hide a lagging feed behind a fake NOTIFY.
2. If the feature stores a new kind of memory, declare the row links. Guessed links retire the wrong facts.
3. If the feature answers from data, live-read first. Memory is a hint, not the source of truth.
4. If a row change should retire something, retire only the facts tied to that row, and record a reason.
5. Add a test that fails if a stale fact is treated as live, and a test that a change to one row leaves facts tied to other rows active.
6. Keep Postgres, MongoDB, SQL Server, and Cassandra adapters compiling. Adapter tests skip when that database is unreachable; unit tests with `test/fake-adapter.ts` should still cover the new agent call.
7. Update `README.md` with the agent call, and update this file if the retirement or live-read path changed.

Do not put connection passwords, API keys, or customer data in docs, tests, or commits. Local defaults in the README are development placeholders only.

## Tests

```bash
npm test
npm run typecheck
```

`test/agent-tools.test.ts` covers save, lookup, retirement reason, freshness, write receipt, and multi-record facts without a database. Postgres tests need a local `rowtruth_test` database. Other adapter tests skip when that database is down.
