# Rowtruth

Rowtruth keeps an agent's memory true to the database row it came from.

The app declares which memories depend on which rows. When a linked Postgres row changes, Rowtruth retires those memories and records why. Before the agent answers, it reads the live row. A plan change in `subscriptions` can retire "customer is on the monthly plan" even though nobody mentioned the upgrade in a conversation.

This first version uses:

- TypeScript
- A Postgres `subscriptions` table
- A simple in-process memory store (plain tables in memory; no Mem0 account)

## Requirements

- Node.js 20 or newer for the demo (`npm run demo` and `npm run demo:web`)
- Node.js 22 or newer for `npm test` (Vitest 5 wants Node 22+)
- A local Postgres database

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

`npm test` always runs the in-process unit tests. The pass-condition tests need Postgres. If the test database is unreachable, those tests skip and the README requirement above still applies.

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

## Web demo

The browser demo shows the same customer with Rowtruth off and on.

```bash
npm install
npm run demo:web
```

Open [http://127.0.0.1:3847](http://127.0.0.1:3847).

If port 3847 is already taken, start the demo on 3850:

```bash
PORT=3850 npm run demo:web
```

Then open [http://127.0.0.1:3850](http://127.0.0.1:3850).

If the browser shows JSON like `{"message":"Route GET:/ not found","error":"Not Found","statusCode":404}`, another app is listening on that port. Start Rowtruth on a free port with `PORT=3850` and open that URL.

On the page:

1. Read the current plan from Postgres (starts as `monthly` for customer `acme`)
2. Change the plan outside any conversation, for example monthly to annual
3. Ask the support agent with the tool off: it answers from the old memory and can still say monthly
4. Ask with the tool on: the linked memory is retired, the agent reads the live row, and the answer is the new plan, with the retirement reason

Reset demo restores the monthly row and the original memories.

After the plan is changed to annual, the live Postgres plan is annual, the tool-off memory still says monthly, and the tool-on memory is retired:

![Plan changed to annual in Postgres](docs/screenshots/plan-changed-annual.png)

With the tool off, the agent still answers from the old memory:

![Tool off still answers monthly](docs/screenshots/tool-off-answer.png)

With the tool on, the agent reads the live row and shows why the old memory was retired:

![Tool on answers annual with the retirement reason](docs/screenshots/tool-on-answer.png)
