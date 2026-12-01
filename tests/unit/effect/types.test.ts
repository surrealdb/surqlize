/**
 * The requirements and the error channel of each entry of `surqlize/effect`,
 * held exactly by the compiler: `bun run type-check` fails when one of them
 * widens or narrows, or when a form marked `@ts-expect-error` starts to
 * compile. Nothing here connects; the functions are never called.
 */
import { describe, expect, test } from "bun:test";
import { Effect, type Scope, Stream } from "effect";
import {
	type CallFailure,
	type Capability,
	type LiveEvent,
	type RecordId,
	Surreal,
	type SurrealDecodeError,
	type SurrealLiveClosedError,
	type Transaction,
	type TransactionFailure,
} from "surrealdb";
import {
	type Orm,
	type QueryStore,
	type Store,
	type StoreSnapshot,
	t,
	table,
} from "../../../src";
import {
	type LiveFailure,
	makeStore,
	type OrmFailure,
	orm,
	type PlainOrmError,
	type QueryFailure,
	storeChanges,
} from "../../../src/effect";
import type { ValidationError } from "../../../src/error";

/** Invariant type equality: drift in either direction fails, and `any` equals nothing but `any`. */
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
type Expect<T extends true> = T;

const user = table("user", { name: t.string(), age: t.number() });
const db = orm(user);

type Row = { id: RecordId<"user">; name: string; age: number };

/** Surqlize's own failures, and those of a query. */
export type _OrmFailure = Expect<
	Equal<OrmFailure, ValidationError | PlainOrmError>
>;
export type _QueryFailure = Expect<
	Equal<QueryFailure, CallFailure | SurrealDecodeError | OrmFailure>
>;
export type _LiveFailure = Expect<
	Equal<LiveFailure, QueryFailure | SurrealLiveClosedError>
>;

/** A query needs the `Surreal` service and nothing else. */
const select = db.execute(db.select("user"));
export type _SelectA = Expect<Equal<Effect.Success<typeof select>, Row[]>>;
export type _SelectE = Expect<Equal<Effect.Error<typeof select>, QueryFailure>>;
export type _SelectR = Expect<Equal<Effect.Services<typeof select>, Surreal>>;

/** A batch is one request: `Surreal`, and its answers a tuple. */
const batch = db.batch(
	db.select("user"),
	db.create("user").content({ name: "a", age: 1 }),
);
type BatchAnswer = Effect.Success<typeof batch>;
export type _BatchA = Expect<Equal<BatchAnswer[0], Row[]>>;
export type _BatchB = Expect<Equal<BatchAnswer[1], Row[]>>;
export type _BatchLength = Expect<Equal<BatchAnswer["length"], 2>>;
export type _BatchE = Expect<Equal<Effect.Error<typeof batch>, QueryFailure>>;
export type _BatchR = Expect<Equal<Effect.Services<typeof batch>, Surreal>>;

/**
 * A transaction needs interactive transactions of the transport, and its
 * body's need for its own transaction is met: none is left over.
 */
const transaction = db.transaction((tx) =>
	Effect.gen(function* () {
		const rows = yield* db.execute(db.select("user"), tx);
		if (rows.length === 0) return yield* Effect.fail("empty" as const);
		return rows.length;
	}),
);
export type _TxA = Expect<Equal<Effect.Success<typeof transaction>, number>>;
export type _TxE = Expect<
	Equal<
		Effect.Error<typeof transaction>,
		QueryFailure | "empty" | TransactionFailure
	>
>;
export type _TxR = Expect<
	Equal<Effect.Services<typeof transaction>, Surreal | Capability.Transactions>
>;

/** A query run on a transaction's handle needs that transaction. */
function inTransaction<Region>(
	tx: import("surrealdb").TransactionHandle<Region>,
) {
	const run = db.execute(db.select("user"), tx);
	type _R = Expect<Equal<Effect.Services<typeof run>, Transaction<Region>>>;
	type _E = Expect<Equal<Effect.Error<typeof run>, QueryFailure>>;
	void (null as _R | _E | null);
	return run;
}

/** A live query is a Stream that needs live queries of the transport. */
const changes = db.changes(db.live("user"));
export type _LiveA = Expect<
	Equal<Stream.Success<typeof changes>, LiveEvent<Row>>
>;
export type _LiveE = Expect<Equal<Stream.Error<typeof changes>, LiveFailure>>;
export type _LiveR = Expect<
	Equal<Stream.Services<typeof changes>, Surreal | Capability.Live>
>;

/** A projection is the event's value. */
const names = db.changes(db.live("user").return(($) => $.name));
export type _NamesA = Expect<
	Equal<Stream.Success<typeof names>, LiveEvent<string>>
>;

/** Each tag of the error channel is handled by `catchTag`, and leaves the rest. */
const handled = select.pipe(
	Effect.catchTag("ValidationError", () => Effect.succeed([] as Row[])),
	Effect.catchTag("SurrealDecodeError", () => Effect.succeed([] as Row[])),
);
export type _Handled = Expect<
	Equal<Effect.Error<typeof handled>, CallFailure | PlainOrmError>
>;

/**
 * The SDK's capability gates: a WebSocket client meets every entry's needs;
 * an HTTP client meets those of a query and a batch, and refuses a live
 * query and a transaction, which then do not run.
 */
function gates() {
	const ws = Surreal.layerWebSocket("ws://127.0.0.1:8000");
	const http = Surreal.layerHttp("http://127.0.0.1:8000");

	Effect.runPromise(select.pipe(Effect.provide(ws)));
	Effect.runPromise(select.pipe(Effect.provide(http)));
	Effect.runPromise(batch.pipe(Effect.provide(http)));
	Effect.runPromise(transaction.pipe(Effect.provide(ws)));
	Effect.runPromise(Stream.runDrain(changes).pipe(Effect.provide(ws)));

	// @ts-expect-error an HTTP client has no live queries
	Effect.runPromise(Stream.runDrain(changes).pipe(Effect.provide(http)));
	// @ts-expect-error an HTTP client has no interactive transactions
	Effect.runPromise(transaction.pipe(Effect.provide(http)));

	// What is left over is exactly the missing capability.
	const liveOverHttp = Stream.runDrain(changes).pipe(Effect.provide(http));
	type _Left = Expect<
		Equal<Effect.Services<typeof liveOverHttp>, Capability.Live>
	>;
	const txOverHttp = transaction.pipe(Effect.provide(http));
	type _TxLeft = Expect<
		Equal<Effect.Services<typeof txOverHttp>, Capability.Transactions>
	>;
	void (null as _Left | _TxLeft | null);
}

/** A store query's changes are a Stream that needs nothing and cannot fail. */
function storeTypes(users: QueryStore<Row>) {
	const snapshots = storeChanges(users);
	type _A = Expect<Equal<Stream.Success<typeof snapshots>, StoreSnapshot<Row>>>;
	type _E = Expect<Equal<Stream.Error<typeof snapshots>, never>>;
	type _R = Expect<Equal<Stream.Services<typeof snapshots>, never>>;
	void (null as _A | _E | _R | null);
	return snapshots;
}

/**
 * A store on the program's client needs live queries and transactions of the
 * transport, and a scope, and cannot fail; over HTTP it does not run.
 */
const made = makeStore(db);
export type _StoreA = Expect<
	Equal<Effect.Success<typeof made>, Store<Orm<[typeof user]>>>
>;
export type _StoreE = Expect<Equal<Effect.Error<typeof made>, never>>;
export type _StoreR = Expect<
	Equal<
		Effect.Services<typeof made>,
		Surreal | Capability.Live | Capability.Transactions | Scope.Scope
	>
>;
function storeGates() {
	const ws = Surreal.layerWebSocket("ws://127.0.0.1:8000");
	const http = Surreal.layerHttp("http://127.0.0.1:8000");
	Effect.runPromise(Effect.scoped(made).pipe(Effect.provide(ws)));
	// @ts-expect-error an HTTP client has no live queries or transactions
	Effect.runPromise(Effect.scoped(made).pipe(Effect.provide(http)));
}

/** A query of a table the ORM does not have does not compile. */
function unknownTable() {
	// @ts-expect-error "post" is not a table of this ORM
	db.execute(db.select("post"));
}

describe("surqlize/effect types", () => {
	test("hold at compile time (bun run type-check)", () => {
		// The checks are the type aliases above; the functions are never called.
		expect([
			inTransaction,
			gates,
			unknownTable,
			storeTypes,
			storeGates,
		]).toHaveLength(5);
	});
});
