# surqlize 1.0 roadmap

Each alpha is one commit on `v1-effect`, squash-merged from a pull request in this fork, and tagged `v1-effect-alpha.N`. alpha.0 was the setup: surqlize on the surrealdb 3.0 client. alpha.1 makes it usable and adoptable. alpha.2 puts Effect at its heart. alpha.3 composes it with surrealkit.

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

## 1.0.0-alpha.3: composing with surrealkit

It depends on `effect-surrealkit` running on the surrealdb 3.0 SDK. That means:
- its client and test kit on the 3.0 client and `NodeEngine.layer`;
- its mapper emitting the SDK's statement protocol itself;
- its peer ranges on `^3.0.0-alpha`.

The steps here:
- ⬜ One source of truth for the schema: decide, and record, whether surrealkit's generated schema becomes surqlize's tables, or surqlize reads surrealkit's descriptors.
- ⬜ surrealkit's statements and surqlize's queries in one transaction, composed as layers in the Effect core.

## Later

- ⬜ SurrealDB 3.0.x: inside a batch or transaction, a record selected by its id right after it was written there comes back without its `id`; whole-table selects keep it. Document it, or work around it in the renderer, as 3.0.x users still need.
- ⬜ The open work upstream: model helpers, `.withFetch()`, computed fields in migrations, record JWT access and the migrator fixes, brought onto `v1-effect` as each lands.

## Building alpha.1

| Lane | Items | Depends on |
| --- | --- | --- |
| install | 1 | the SDK's release ref (exists) |
| engine | 2 | nothing |
| effect | 3 | nothing; the largest |
| statements | 4 | nothing |
| gaps | 5 | 3, for the connection type |

Each lane works on its own branch and lands in this pull request. The pull request is squash-merged as alpha.1 once every item is done or listed as left with its reason.
