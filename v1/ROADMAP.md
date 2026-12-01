# surqlize 1.0 roadmap

Each alpha is one commit on `v1-effect`, squash-merged from a pull request in this fork, and tagged `v1-effect-alpha.N`. alpha.0 was the setup: surqlize on the surrealdb 3.0 client. alpha.1 makes it usable and adoptable. alpha.2 puts Effect at its heart. alpha.3 composes it with surrealkit and brings the ORM's open work onto the 3.0 core. alpha.4 keeps it current with its dependencies and the servers it runs on.

✅ done · 🟡 in part · ⬜ to do

## 1.0.0-alpha.1: usable and adoptable

### 1. Install and upgrade

- ✅ Pin the SDK by its release ref, `surrealdb-3.0.0-alpha.2`. alpha.0 pins the pre-release ref, which holds the same package.
- ✅ A package ref of surqlize for each alpha: the built package at a tag of its own, so a consumer installs it with no build step and no build allowance. `prepare` stays for building from source.
- ✅ `MIGRATING.md` from surqlize 0.1 on surrealdb 2.x to 1.0, from alpha.0's notes:
  - the connection: `SurrealClient.connect`, sessions, and which client a call needs;
  - results typed by decoders;
  - the 3.0 error names;
  - a live subscription's id as a string;
  - retries, timeouts and signals;
  - the transaction callback;
  - an empty batch.
- ✅ Install notes for Bun and for a pnpm workspace: a named catalog and its build allowances.

Done when a fresh Bun project and a fresh pnpm workspace each install alpha.1 and run the README's quick start on SurrealDB 3.3.4 and on the embedded engine.

### 2. The embedded engine

- ✅ `orm()` over a client built on `@surrealdb/node`, with memory and file storage, shown in the README.
- ✅ The integration suite runs on the embedded engine as a target beside WebSocket, in CI, with no server.

### 3. Effect-native surqlize: `surqlize/effect`

- ✅ An entry that takes the SDK's `Surreal` service from its layers:
  - queries, batches and transactions are `Effect`s that fail with the SDK's tagged errors;
  - live queries and the store's changes are `Stream`s.
- ✅ The Promise API stays, built on the same core.
- ✅ Type tests that hold each entry's requirements and error channel exactly, and the SDK's capability gates.
- ✅ An Effect section in the README, whose examples are compiled and run.

### 4. Statements

- ✅ A surqlize query runs through the SDK's `execute` as a statement of its protocol, version 1 (`text`, `bind`, `decode`, `classify`). It then composes with any other producer of that protocol.

### 5. Left from alpha.0

- ✅ `AnyConnection` takes no `any`: it writes out the members the ORM calls, which relate across the SDK's `S`. It takes a client over WebSocket, on the engine, with extra services, and a session, and refuses one over HTTP. `db.surreal` is the connection given to `orm()`, typed as it was given.
- ✅ A `requestTimeout()` that runs out is a `DOMException` `TimeoutError`, with the SDK's error as its `cause`. Document it.
- ✅ Follow the SDK's alpha.3 for two client findings:
  - a namespace and database given to `connect` must already exist;
  - a reconnect message is logged on the first connection.

## 1.0.0-alpha.2: Effect at the heart

alpha.1's `surqlize/effect` is a wrapper over a Promise core. In alpha.2 the core becomes Effect, and the Promise API becomes a facade over it, the way the SDK's `surrealdb/promise` sits over `surrealdb`. The public Promise API and its behaviour stay as they are, so code written against alpha.0 or alpha.1 keeps working.

- ✅ Execution on the SDK's `Surreal` service: queries, batches and transactions are Effects in the core, and `surqlize/effect` is the core's own entry, not a wrapper. The Promise ORM runs them through a managed runtime and rejects with the same errors as before.
- ✅ Errors: each of surqlize's errors is a tagged error, and each operation's error channel names exactly what it can fail with.
- ✅ Live queries and the store: `Stream`s with a `Scope` in the core, and the store's state in a `SubscriptionRef`. The React, Solid, Svelte and Vue bindings stay on the facade, unchanged for their users.
- ✅ Resources and time: retries are `Schedule`s; timeouts are the SDK's request deadline or `Effect.timeout`; an aborted signal interrupts. Nothing runs detached.
- ✅ The migrator and the CLI as Effect programs.
- ✅ Schema: each table's value types give an Effect Schema, which decodes results and checks writes, in place of the hand-written parser.

Done when no `async`, `await` or `new Promise` remains outside the Promise facade and the framework bindings, and every test passes through both entries.

## 1.0.0-alpha.3: composing with surrealkit, and the ORM's open work

- ✅ Composition with surrealkit: `surqlize/surrealkit` builds surqlize's tables from the module effect-surrealkit generates, so the schema lives once, in SurrealKit's `.surql` ([v1/COMPOSITION.md](COMPOSITION.md)). `layer()` puts effect-surrealkit's client on the SDK's layer, and inside `db.transaction()` its statements and surqlize's queries commit or are cancelled together, on both APIs. It runs on effect-surrealkit 1.0.0-rc.3, surrealkit's release on the surrealdb 3.0 SDK.
- ✅ A generated module's own create input passes to `.content()` as it is. A write takes readonly arrays, tuples and sets at any depth: each type's `accept` is its `infer` with those readonly, and `.content()`, `.set()`, `.merge()` and `.replace()` are typed by it. A read and `parse()` still give mutable ones.
- ✅ `.withFetch()`: a relation's records fetched with the query that reaches them, typed by what is fetched ([surrealdb/surqlize#107](https://github.com/surrealdb/surqlize/issues/107)).
- ✅ Model helpers: a table bound to a class, with the class's queries and methods ([surrealdb/surqlize#106](https://github.com/surrealdb/surqlize/pull/106)).
- ✅ Computed fields in schema statements and migrations, those written as raw SurrealQL included ([surrealdb/surqlize#108](https://github.com/surrealdb/surqlize/issues/108), [#117](https://github.com/surrealdb/surqlize/pull/117)).
- ✅ The migrator reads `IN` and `INSIDE`, a parenthesised `THROW` and a field named `permissions` the way the server writes them ([surrealdb/surqlize#116](https://github.com/surrealdb/surqlize/pull/116)).
- ✅ Rolling back a changed field restores its stored definition with `OVERWRITE`, as for a computed field: SurrealDB 3.3.4 refuses a plain `DEFINE FIELD` on a field that exists.
- ✅ Record access that verifies an external JWT ([surrealdb/surqlize#115](https://github.com/surrealdb/surqlize/pull/115)).
- ✅ SurrealDB 3.0.x: a record selected by its id inside the batch or transaction that wrote it comes back without its `id`. Work around it in the renderer, or document it, so 3.0.x users are not surprised.
- ✅ SurrealDB 3.0.x: a sorted query that returns an object is refused ("Missing order idiom"), and 3.0 to 3.2 refuse one sorted by a field it does not return. Each sort key is selected under an alias and omitted, so it sorts on every version, by an expression too.
- ✅ TypeScript 7: the five README examples it rejects compile there too.

Where an item builds on an open pull request upstream, its work is brought onto the 3.0 core and its author is credited in the commit.

## 1.0.0-alpha.4: current with its dependencies

- ✅ effect-surrealkit 1.0.0-rc.5, whose generated manifests record the peers they run on. The test fixtures are regenerated by its emitter from their schema documents, which are kept beside them, and a unit test runs the installed emitter with `--check` on them, so a release that generates something else is caught. The optional peer stays `^1.0.0-rc.3`.
- ✅ CI tests the newest patch of each server line: SurrealDB 3.0.5, 3.1.6, 3.2.6, 3.3.5, and 4.0.1, the line the embedded engine runs and the first 4.x server tested. SurrealDB 4.0 runs a statement that loses a transaction conflict again by itself before it reports the conflict, so the store's conflict test now makes the conflict reach the store on every version.
- ✅ Version 1.0.0-alpha.4.

## Later

- SurrealDB 4.0's other differences, which the suite skips on a 4.x server and on the engine (`SURREALDB_4_CHANGED`): a field of a SCHEMAFULL table with rows changes only with `MIGRATE EXISTING ROWS`, SPLIT refuses a field the selection renames, and split rows sort differently by a hoisted alias.

## Building alpha.1

| Lane | Items | Depends on |
| --- | --- | --- |
| install | 1 | the SDK's release ref (exists) |
| engine | 2 | nothing |
| effect | 3 | nothing; the largest |
| statements | 4 | nothing |
| gaps | 5 | 3, for the connection type |

Each lane works on its own branch and lands in this pull request. The pull request is squash-merged as alpha.1 once every item is done or listed as left with its reason.
