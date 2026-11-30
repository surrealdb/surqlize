# Migrating from surqlize 0.1 to 1.0

This guide is for a project that uses surqlize 0.1 on the `surrealdb` 2.x SDK and moves to surqlize 1.0, which runs on the `surrealdb` 3.0 SDK (`3.0.0-alpha.2`). surqlize 1.0 is in alpha. It is a proposal on a fork, not a SurrealDB release.

The schema (`table`, `edge`, `t.*`) and the query builder (`db.select()`, `db.create()`, `.where()`, `.return()` and the rest) work as they did. What changes is the connection you give `orm()`, and the parts of surqlize that touch the SDK. Each section below names one change, with a "Before" (surqlize 0.1 on `surrealdb` 2.x) and an "After" (surqlize 1.0 on `surrealdb` 3.0).

This guide covers what surqlize users meet. For every 2.x call of the SDK itself and its 3.0 form, see [the SDK's MIGRATING.md](https://github.com/benpsnyder/surrealdb.js).

## Installing

The `surrealdb` 3.0 SDK is not on npm. Install it, and surqlize, from git package refs. Each holds the built package, so nothing is built on install. surqlize's tags have the form `surqlize-<version>`, such as `surqlize-1.0.0-alpha.3`. `effect` 4 is a peer of the SDK and of surqlize, so install it too.

Before:

```json
{
  "dependencies": {
    "surqlize": "^0.1.0",
    "surrealdb": "^2.1.0"
  }
}
```

After:

```bash
bun add surqlize@github:benpsnyder/surqlize#surqlize-1.0.0-alpha.3 \
  surrealdb@github:benpsnyder/surrealdb.js#surrealdb-3.0.0-alpha.4 \
  effect@^4.1.7
```

```json
{
  "dependencies": {
    "effect": "^4.1.7",
    "surqlize": "github:benpsnyder/surqlize#surqlize-1.0.0-alpha.3",
    "surrealdb": "github:benpsnyder/surrealdb.js#surrealdb-3.0.0-alpha.4"
  }
}
```

- The README's [Installation](README.md#installation) section has the details for Bun and for pnpm.
- The 3.0 SDK is ESM only and needs Node 22.19 or later. A CommonJS program loads it with `require` of an ES module.
- Your project and surqlize must still resolve one copy of `surrealdb`. See [One copy of `surrealdb`](README.md#one-copy-of-surrealdb).

## The connection

### Connecting

In 2.x you made a `Surreal`, then connected it, signed in and chose a namespace and database. In 3.0 a client exists only once it is connected. `SurrealClient.connect()` from `surrealdb/promise` resolves once the connection is open and signed in.

- The namespace and database are brands: `Namespace("app")` and `Database("main")`, from `surrealdb`.
- `auth` is a function that returns the credentials. The password is `Redacted.make(...)`, from `effect`, so it never prints. The client asks `auth` again when it reconnects, so it signs in again by itself.

Before:

```ts
import { Surreal } from "surrealdb";
import { orm } from "surqlize";

const surreal = new Surreal();
await surreal.connect("ws://localhost:8000");
await surreal.signin({ username: "root", password: "root" });
await surreal.use({ namespace: "app", database: "main" });

const db = orm(surreal, user);
```

After:

```ts
import { Redacted } from "effect";
import { Database, Namespace } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { orm } from "surqlize";

const surreal = await SurrealClient.connect("ws://localhost:8000", {
  namespace: Namespace("app"),
  database: Database("main"),
  auth: () => ({ username: "root", password: Redacted.make("root") }),
});

const db = orm(surreal, user);
```

- Close the client with `surreal.close()`, or declare it with `await using`.
- The address is typed by its scheme. A URL read from configuration goes through the SDK's `isWebSocketUrl()` first.
- In `3.0.0-alpha.2`, a namespace and database given to `connect` should already exist: a query on ones that do not may be refused, depending on the server. Over WebSocket, `await surreal.use({ namespace, database })` after connecting creates them.

### No unconnected client

0.1 code often built an ORM over a client that was never connected, to build or print queries: `orm(new Surreal(), user)`. 3.0 has no such client. To build queries with no server, connect a client over the SDK's test transport from `surrealdb/testing`.

Before:

```ts
import { Surreal } from "surrealdb";

const db = orm(new Surreal(), user);
console.log(db.select("user").toString());
```

After:

```ts
import { Layer } from "effect";
import { Surreal } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import * as TestTransport from "surrealdb/testing";

const surreal = await SurrealClient.connect(
  Layer.provideMerge(Surreal.layer({}), TestTransport.layer()),
);
const db = orm(surreal, user);
console.log(db.select("user").toString());
```

### Sessions

`orm()` takes a client, or a session that the client's `newSession()` or a session's `fork()` gives. A session takes its namespace, database and `auth` as options, or later through `use()` and `signin()`. `forkSession()` is now `fork()`, and `closeSession()` is now `close()`. A token is an `AccessToken`, made from a `Redacted` string.

Before:

```ts
const tenant = await surreal.newSession();
await tenant.signin({ username: "root", password: "root" });
await tenant.use({ namespace: "app", database: "tenant_a" });

const session = await surreal.forkSession();
await session.authenticate(userToken);
const db = orm(session, user);
await session.closeSession();
```

After:

```ts
import { AccessToken, Database, Namespace } from "surrealdb";

const root = () => ({ username: "root", password: Redacted.make("root") });

const tenant = await surreal.newSession({
  namespace: Namespace("app"),
  database: Database("tenant_a"),
  auth: root,
});

const forked = await tenant.fork();
await forked.authenticate(AccessToken(Redacted.make(userToken)));
const db = orm(forked, user);
await forked.close();
```

A session from `newSession()` or `fork()`, and the client, work with `await using`.

### Which client a call needs

surqlize now checks at compile time that a connection can do what an entry needs.

| Call | Needs |
| --- | --- |
| `orm()` | A client over WebSocket (`ws://`, `wss://`), or a session of one. It needs live queries and interactive transactions. A client over HTTP does not compile. |
| `plan`, `migrate`, `rollback`, `applied`, `introspect` from `surqlize/migrate` | Any client, an HTTP client included. They only send `query`. |
| `db.batch()`, `db.transaction()`, `db.live()` | The ORM's client or session. Inside a transaction, `tx.batch()`, `tx.transaction()` and `tx.live()` fail with an `OrmError`. |
| `createStore(db)` | It follows a `SurrealClient`'s `statusChanges()` to tell when the connection drops. For an ORM over a session, pass `{ connection }`. |

Before:

```ts
const surreal = new Surreal();
await surreal.connect("http://localhost:8000");
const db = orm(surreal, user); // accepted
```

After:

```ts
const http = await SurrealClient.connect("http://localhost:8000", options);
orm(http, user); // does not compile: no live queries or interactive transactions
await migrate(http, [user]); // compiles: the migrator only sends queries

const ws = await SurrealClient.connect("ws://localhost:8000", options);
const db = orm(ws, user);
```

`orm()` no longer takes the request scope that 2.x's `surreal.withSignal()` returned. Use `db.withSignal()` instead (see [Retries, timeouts and signals](#retries-timeouts-and-signals)).

## Results typed by decoders

surqlize's own queries are typed as before: `await db.select("user")` gives typed, parsed rows.

A call you make on the client itself is different. In 3.0 it answers `unknown` unless you give it a `decoder`. A decoder is an Effect Schema or any Standard Schema, and every `t.*` type is one. There is no type argument such as `query<T>()` any more.

`.prepare()` now returns a `BoundQuery` with a `decoder`. Passing that decoder types the answer and runs it through the query's own parsing. In 0.1, a prepared query was typed but not parsed.

Before:

```ts
const [users] = await surreal.query<[User[]]>("SELECT * FROM user");

const prepared = db.select("user").prepare();
const [rows] = await surreal.query(prepared); // typed, not parsed
```

After:

```ts
import { Table } from "surrealdb";
import { t } from "surqlize";

const people = await surreal.select(new Table("person"), {
  decoder: t.array(t.object({ name: t.string() })),
}); // { name: string }[]

const sum = await surreal.run("fn::add", [1, 2], { decoder: t.number() }); // number

const prepared = db.select("user").prepare();
const [rows] = await surreal.query(prepared, { decoder: prepared.decoder }); // typed and parsed
```

A prepared query does not carry `.signal()`, `.requestTimeout()` or `.retry()`. Pass the SDK's `{ signal, requestTimeout }` with the call.

## The 3.0 error names

The SDK's errors now carry a `Surreal` prefix. These are the ones a surqlize user is most likely to catch:

| 2.x | 3.0 |
| --- | --- |
| `UnsuccessfulApiError`, its status and body under `response` | `SurrealUnsuccessfulApiError`, with `path`, `method`, `status`, `headers` and `body` on the error itself |
| `NotFoundError` | `SurrealNotFoundError` |
| `AlreadyExistsError` | `SurrealAlreadyExistsError` |
| `NotAllowedError` | `SurrealNotAllowedError` |
| `QueryError` | `SurrealQueryError` |
| `ValidationError` (the server's) | `SurrealValidationError` |
| `ThrownError` | `SurrealThrownError` |
| `ServerError` | No class. `ServerFailure` is a type: the union of the server's ten error classes |
| `LiveSubscriptionError` | `SurrealLiveClosedError` |
| `isRetryableConflict(error)` | `isTransactionConflict(error)` |

Where surqlize raises them:

- A `db.api()` call whose status is outside 2xx rejects with `SurrealUnsuccessfulApiError`. Its message no longer contains the status; read `error.status`.
- A batch that creates a record that already exists rejects with `SurrealAlreadyExistsError`.
- A live query on a table that does not exist rejects with `SurrealNotFoundError`.

Before:

```ts
import { isRetryableConflict, UnsuccessfulApiError } from "surrealdb";

try {
  await db.api(echo).post("/echo", { text: "hi" });
} catch (error) {
  if (error instanceof UnsuccessfulApiError) {
    console.log(error.response.status, error.response.body);
  }
  if (isRetryableConflict(error)) retryLater();
}
```

After:

```ts
import { isTransactionConflict, SurrealUnsuccessfulApiError } from "surrealdb";

try {
  await db.api(echo).post("/echo", { text: "hi" });
} catch (error) {
  if (error instanceof SurrealUnsuccessfulApiError) {
    console.log(error.status, error.body);
  }
  if (isTransactionConflict(error)) retryLater();
}
```

surqlize's own errors keep their names: `OrmError`, `ValidationError` (a write that fails the schema), `DuplicateSurrealError` and `TypeParseError`, all from `surqlize`.

## A live subscription's id is a string

`sub.id` was a `Uuid`. It is now the SDK's `LiveQueryId`, a branded string. To make one from text, for the SDK's `liveOf()`, call `LiveQueryId(text)`. A managed subscription is registered again after a reconnect, and its `id` changes to the new one.

Before:

```ts
import type { Uuid } from "surrealdb";

const sub = await db.live("user");
const id: Uuid = sub.id;
store.set("live", id.toString());
```

After:

```ts
import type { LiveQueryId } from "surrealdb";

const sub = await db.live("user");
const id: LiveQueryId = sub.id; // already a string
store.set("live", id);
```

Two more changes to live queries:

- An unmanaged subscription (one with a `.return()` projection) now ends when its connection drops. Its iteration finishes without a `KILLED` message, and `isAlive` turns `false`. In 0.1 it went silent and `isAlive` stayed `true`.
- `KILLED` is still the last message when the server ends a query. The SDK's `GAP` events, which mark a restart after a reconnect, are not passed on.

## Retries, timeouts and signals

### `.retry()`

The 3.0 SDK never sends a call twice, and has no retry settings of its own. surqlize now retries by itself.

- Without `.retry()`, a query or batch is sent once.
- `.retry()` with no options used to take the 2.x connection's retry settings. It now has surqlize's own defaults: up to 5 retries, waiting 100 ms at first and doubling the wait up to 2000 ms.
- The options are `attempts`, `retryDelay`, `retryDelayMultiplier`, `retryDelayMax` and `retryable`. `retryable` defaults to the SDK's `isTransactionConflict`, which reads the structured conflict that SurrealDB 3.1.0 and later report.
- `RetryOptions` and `RetryValue` are now surqlize's types. Import them from `surqlize`, not `surrealdb`.

Before:

```ts
import type { RetryValue } from "surrealdb";

const retry: RetryValue = { attempts: 3 };
await db.update("counter", "visits").set({ n: { "+=": 1 } }).retry(); // the connection's settings
await db.batch(a, b).retry(retry);
```

After:

```ts
import type { RetryValue } from "surqlize";

const retry: RetryValue = { attempts: 3 };
await db.update("counter", "visits").set({ n: { "+=": 1 } }).retry(); // 5 retries, 100 ms doubling to 2 s
await db.batch(a, b).retry(retry);
```

### `.requestTimeout()`

`.requestTimeout(ms)` still gives up with an error named `TimeoutError`, and `0` still waits without limit. The error is now a `DOMException` named `TimeoutError`. Its `cause` is the SDK's `SurrealTimeoutError`, which says whether the call was sent. A call that runs out of the client's own `requestTimeout`, where `.requestTimeout()` was not called, rejects with `SurrealTimeoutError` itself.

Before:

```ts
try {
  await db.select("report").requestTimeout(5_000);
} catch (error) {
  if ((error as Error).name === "TimeoutError") showSlow();
}
```

After:

```ts
import { SurrealTimeoutError } from "surrealdb";

try {
  await db.select("report").requestTimeout(5_000);
} catch (error) {
  if (error instanceof DOMException && error.name === "TimeoutError") showSlow();
  if (error instanceof SurrealTimeoutError) showSlow(); // the client's own limit
}
```

### Signals

`.signal()` and `db.withSignal()` work as before: the request is abandoned when the signal aborts, and the promise rejects with the signal's reason. Several signals still combine.

What changed is what `withSignal()` holds. In 2.x, `withSignal()` came from the SDK, and `orm()` accepted the scope that `surreal.withSignal()` returned. 3.0 has no `withSignal()`: every call takes `{ signal }`. `db.withSignal(signal)` now keeps the signal in the ORM and passes it to each call, and `db.withSignal(signal).surreal` is the same client as `db.surreal`.

Before:

```ts
const scoped = orm(surreal.withSignal(request.signal), user);
await scoped.select("user");
```

After:

```ts
const scoped = db.withSignal(request.signal);
await scoped.select("user");

// A call on the SDK itself takes the signal in its options
await surreal.query("RETURN 1", { signal: request.signal });
```

A live subscription made through `db.withSignal(signal)` ends when the signal aborts.

## The transaction callback

`db.transaction()` keeps both forms. Both now run on the SDK's `withTransaction()`, which commits when its body resolves and cancels when it rejects.

In the callback form, the callback decides: the transaction commits when it resolves and is cancelled when it rejects. `tx.commit()` and `tx.cancel()` inside the callback now reject with an `OrmError`. To cancel, throw.

Before:

```ts
await db.transaction(async (tx) => {
  const user = await tx.create("user").only().set({ name: "Alice", age: 17 });
  if (user.age < 18) {
    await tx.cancel(); // reached the 2.x SDK's cancel()
    return;
  }
  await tx.update(user.id).set({ status: "adult" });
});
```

After:

```ts
await db.transaction(async (tx) => {
  const user = await tx.create("user").only().set({ name: "Alice", age: 17 });
  if (user.age < 18) throw new Error("not an adult"); // cancels the transaction
  await tx.update(user.id).set({ status: "adult" });
}); // commits when the callback resolves
```

The manual form is unchanged in use: `const tx = await db.transaction()`, then `await tx.commit()` or `await tx.cancel()`. The transaction stays open until one of them is called, and each waits for the server's answer.

`tx.transaction()` now throws an `OrmError`, as transactions cannot be nested.

If you used the SDK's own transactions beside surqlize, `beginTransaction()` is gone. Use `withTransaction()`, and pass a prepared query's decoder to type its answer:

Before:

```ts
const tx = await surreal.beginTransaction();
const [users] = await tx.query(db.select("user").prepare());
await tx.commit();
```

After:

```ts
const prepared = db.select("user").prepare();
const [users] = await surreal.withTransaction((tx) =>
  tx.query(prepared, { decoder: prepared.decoder }),
);
```

## A table's linked class: `attachedModel`

`TableSchema.model` was the class given to `table(tb, fields, Class)`. It is now
`TableSchema.attachedModel`, and `model()` is a method: it gives the base class
of a model, whose instances query through the ORM that read them (see the
README's "Model helpers"). `table(tb, fields, Class)` works as before.

## An empty batch

`db.batch()` with no queries still resolves to `[]`. In 0.1 it passed an empty list to the 2.x SDK's `transaction()`, which answered `[]`. The 3.0 SDK refuses an empty request, so surqlize now sends nothing and resolves to `[]` itself. An aborted signal still rejects an empty batch with the signal's reason, as it would a batch with something to send.

Before:

```ts
const results = await db.batch(); // [] from the SDK's transaction([])
```

After:

```ts
const results = await db.batch(); // [], nothing is sent

await db.batch().signal(AbortSignal.abort(reason)); // rejects with `reason`
```

## Computed fields under the migrator

The migrator and `generateSchema()` define a table's computed fields with its other fields, each as `DEFINE FIELD … COMPUTED`. In 0.1 the migrator defined a computed field as an ordinary field of its type, and `db.defineComputed()` had to run after it to make it computed. A field an earlier migration defined that way is redefined as computed by the next `migrate`, which `plan` shows as a `field.modify`. `.computed()` also takes raw SurrealQL, `expr("…")`, for an expression the query builder cannot write.

Before:

```ts
await migrate(surreal, [user, post]); // DEFINE FIELD fullName … TYPE string
await db.defineComputed(); // DEFINE FIELD OVERWRITE fullName … COMPUTED (…)
```

After:

```ts
await migrate(surreal, [user, post]); // DEFINE FIELD fullName … COMPUTED (…)
```

`db.defineComputed()` still defines computed fields on their own.
