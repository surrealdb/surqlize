/**
 * `surqlize/effect`: Surqlize on the Effect API of the `surrealdb` SDK.
 *
 * The builders are Surqlize's own, the same as the Promise API's: `db.select`,
 * `db.create`, `db.live` and the others build the same queries, rendered and
 * decoded by the same code. What differs is how a query is sent. Here it is an
 * `Effect` that needs the SDK's `Surreal` service, provided by one of its
 * layers, and fails with the SDK's tagged errors and Surqlize's own. A live
 * query is a `Stream`.
 *
 * @example
 * ```ts
 * import { Effect } from "effect";
 * import { Surreal } from "surrealdb";
 * import { orm } from "surqlize/effect";
 *
 * const db = orm(user);
 * const program = Effect.gen(function* () {
 *   return yield* db.execute(db.select("user").where(($) => $.age.gte(18)));
 * });
 * Effect.runPromise(program.pipe(Effect.provide(Surreal.layerWebSocket(url))));
 * ```
 *
 * @module
 */
import { Effect, Layer, Queue, type Scope, Stream } from "effect";
import {
	type CallFailure,
	type Capability,
	type LiveEvent,
	LiveQueryId,
	type Queryable,
	Surreal,
	SurrealDecodeError,
	type SurrealLiveClosedError,
	type Transaction,
	type TransactionBody,
	type TransactionFailure,
	type TransactionHandle,
	type TransactionOptions,
	Uuid,
} from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { OrmError, ValidationError } from "../error";
import { decoderOf, type Query } from "../query/abstract";
import { BatchQuery, type BatchResult } from "../query/batch";
import type { LiveQuery } from "../query/live";
import type { AnyConnection } from "../query/request";
import {
	type AnyTable,
	type MappedTables,
	Orm,
	ormOver,
	type SchemaMap,
	type SchemaMapTables,
} from "../schema/orm";
import {
	createStore,
	type QueryStore,
	type Store,
	type StoreOptions,
	type StoreSnapshot,
} from "../store";

/** Any query Surqlize builds, whatever its ORM and type. */
// biome-ignore lint/suspicious/noExplicitAny: a query of any context and type
export type AnyQuery = Query<any, any>;

/** Any live query Surqlize builds, whatever its ORM, table and type. */
// biome-ignore lint/suspicious/noExplicitAny: a live query of any ORM and table
export type AnyLiveQuery = LiveQuery<any, any, any, any, any>;

/** The type of the values of a live query's events. */
export type LiveValue<Q extends AnyLiveQuery> =
	Q extends LiveQuery<infer _O, infer _C, infer _T, infer _E, infer V>
		? V
		: never;

/**
 * An {@link OrmError} that is of no more particular kind: its `_tag` is
 * `"OrmError"`. Typed apart from its subclasses, so that a union of it and a
 * `ValidationError` keeps both, and `Effect.catchTag` tells them apart.
 */
export type PlainOrmError = OrmError & { readonly _tag: "OrmError" };

/**
 * Surqlize's own failures, tagged: `ValidationError` when the data a query
 * writes does not fit its table and validation is on, and `OrmError` when a
 * query cannot be built or run as asked.
 */
export type OrmFailure = ValidationError | PlainOrmError;

/**
 * What a query, a batch or a query of a transaction fails with: the SDK's
 * failures of a call, its `SurrealDecodeError` when an answer does not fit the
 * query's type, and Surqlize's own.
 */
export type QueryFailure = CallFailure | SurrealDecodeError | OrmFailure;

/**
 * What a live query's stream fails with: those of a query, and the SDK's
 * `SurrealLiveClosedError` when the server ends the live query or the
 * connection is lost.
 */
export type LiveFailure = QueryFailure | SurrealLiveClosedError;

const isPlainOrmError = (error: unknown): error is PlainOrmError =>
	error instanceof OrmError && error._tag === "OrmError";

/** A new {@link PlainOrmError}. */
const plainOrmError = (message: string, cause?: unknown): PlainOrmError =>
	Object.assign(
		new OrmError(message, cause === undefined ? undefined : { cause }),
		{ _tag: "OrmError" as const },
	);

/**
 * Surqlize's own failure for what building a query threw: the error itself
 * when it is a `ValidationError` or a plain `OrmError`, and an `OrmError`
 * that holds it as its `cause` otherwise.
 */
const ormFailure = (error: unknown): OrmFailure =>
	error instanceof ValidationError || isPlainOrmError(error)
		? error
		: plainOrmError(
				error instanceof Error ? error.message : String(error),
				error,
			);

/** Run what building a query does, failing with Surqlize's own error. */
const build = <A>(make: () => A): Effect.Effect<A, OrmFailure> =>
	Effect.try({ try: make, catch: ormFailure });

/**
 * Send `query` through `queryable`, a session or a transaction's handle, and
 * decode its one answer by the query's type.
 */
const executeOn = <Q extends AnyQuery, R>(
	queryable: Queryable<R>,
	query: Q,
): Effect.Effect<Q["type"], QueryFailure, R> =>
	Effect.flatMap(
		build(() => query.prepare()),
		(prepared) =>
			Effect.map(
				queryable.query(prepared, { decoder: prepared.decoder }),
				([value]): Q["type"] => value,
			),
	);

/**
 * The connection of the ORM's builders. A query of `surqlize/effect` is sent
 * by an `Effect` and never through it, so it refuses whatever a builder would
 * send through it: an awaited builder rejects with an {@link OrmError} that
 * says how to run it.
 */
const detached: AnyConnection = (() => {
	const refuse = (call: string) => (): never => {
		throw new OrmError(
			`A query of surqlize/effect is not awaited: run it with db.execute(query), or a live query with db.changes(query) (it called ${call}).`,
		);
	};
	// It stands for a session, so that a live query or a batch reaches the
	// refusal above, and not the one for a transaction's handle. It has no
	// status, so a store made over it watches no connection.
	return {
		query: refuse("query"),
		run: refuse("run"),
		execute: refuse("execute"),
		api: refuse("api"),
		live: refuse("live"),
		liveOf: refuse("liveOf"),
		transaction: refuse("transaction"),
		withTransaction: refuse("withTransaction"),
	};
})();

/**
 * The bound of a transaction's region in the SDK: a body's need for its own
 * transaction is `Transaction` of it, which `withTransaction` meets. The SDK
 * does not export it; its `TransactionBody` names it.
 */
export type TransactionRegion =
	TransactionBody<never, never, never> extends (
		tx: TransactionHandle<infer Region>,
	) => unknown
		? Region
		: never;

/**
 * The ORM of `surqlize/effect`. Its builders are the Promise API's
 * ({@link Orm}); its queries, batches and transactions are `Effect`s that need
 * the SDK's `Surreal` service, and its live queries are `Stream`s.
 *
 * Use the {@link orm} factory of `surqlize/effect` to create one.
 */
export class EffectOrm<T extends AnyTable[] = AnyTable[]> {
	/** The builders' ORM, shared with the Promise API. Its queries are not awaited. */
	readonly builders: Orm<T>;

	/** Build a `SELECT`. See {@link Orm.select}. */
	readonly select: Orm<T>["select"];
	/** Build a `LIVE SELECT`, to run with {@link EffectOrm.live}'s stream. See {@link Orm.live}. */
	readonly live: Orm<T>["live"];
	/** Build a `CREATE`. See {@link Orm.create}. */
	readonly create: Orm<T>["create"];
	/** Build an `INSERT`. See {@link Orm.insert}. */
	readonly insert: Orm<T>["insert"];
	/** Build an `UPDATE`. See {@link Orm.update}. */
	readonly update: Orm<T>["update"];
	/** Build an `UPSERT`. See {@link Orm.upsert}. */
	readonly upsert: Orm<T>["upsert"];
	/** Build a `DELETE`. See {@link Orm.delete}. */
	readonly delete: Orm<T>["delete"];
	/** Build a `RELATE`. See {@link Orm.relate}. */
	readonly relate: Orm<T>["relate"];
	/** Wrap a value as an expression. See {@link Orm.value}. */
	readonly value: Orm<T>["value"];

	constructor(builders: Orm<T>) {
		this.builders = builders;
		this.select = builders.select.bind(builders);
		this.live = builders.live.bind(builders);
		this.create = builders.create.bind(builders);
		this.insert = builders.insert.bind(builders);
		this.update = builders.update.bind(builders);
		this.upsert = builders.upsert.bind(builders);
		this.delete = builders.delete.bind(builders);
		this.relate = builders.relate.bind(builders);
		this.value = builders.value.bind(builders);
	}

	/** The registered tables, by name. */
	get tables(): MappedTables<T> {
		return this.builders.tables;
	}

	/**
	 * A view of this ORM whose queries check the data they write against the
	 * table schema, and fail with a `ValidationError` instead of sending it.
	 * See {@link Orm.validated}.
	 */
	validated(enabled = true): EffectOrm<T> {
		return new EffectOrm(this.builders.validated(enabled));
	}

	/**
	 * Run a query: its answer decoded by the query's type. It runs on the
	 * client's own session, or on `on`: a transaction's handle, as
	 * {@link EffectOrm.transaction} gives it, or another session.
	 *
	 * @example
	 * ```ts
	 * const adults = yield* db.execute(db.select("user").where(($) => $.age.gte(18)));
	 * ```
	 */
	execute<Q extends AnyQuery>(
		query: Q,
	): Effect.Effect<Q["type"], QueryFailure, Surreal>;
	execute<Q extends AnyQuery, R>(
		query: Q,
		on: Queryable<R>,
	): Effect.Effect<Q["type"], QueryFailure, R>;
	execute<Q extends AnyQuery, R>(
		query: Q,
		on?: Queryable<R>,
	): Effect.Effect<Q["type"], QueryFailure, R | Surreal> {
		return on === undefined
			? Surreal.use((db) => executeOn(db, query))
			: executeOn(on, query);
	}

	/**
	 * Run several queries as one request, wrapped in `BEGIN` and `COMMIT`: the
	 * answer of each, decoded by its type. Works over HTTP.
	 */
	batch<Q extends AnyQuery[]>(
		...queries: Q
	): Effect.Effect<BatchResult<Q>, QueryFailure, Surreal> {
		return Effect.gen(function* () {
			const plan = yield* build(() =>
				new BatchQuery(detached, queries).prepare(),
			);
			const query = plan.query;
			const results: readonly unknown[] =
				query === undefined
					? []
					: yield* Surreal.use((db) => db.transaction([query]));
			const decoded = yield* Effect.forEach(results, (value, statement) =>
				Effect.try({
					try: () => plan.parse(statement, value),
					catch: (cause) => new SurrealDecodeError({ statement, cause }),
				}),
			);
			// The tuple `BatchResult<Q>` names: one answer per query, in order.
			return decoded as BatchResult<Q>;
		});
	}

	/**
	 * Run `body` in an interactive transaction: it commits when the body
	 * succeeds and is cancelled when it fails. The body is given the SDK's
	 * handle of the transaction, and runs queries on it with
	 * `db.execute(query, tx)`: each of them needs the transaction, so none can
	 * be run outside it. It needs interactive transactions of the client's
	 * transport, which a WebSocket client has and an HTTP one does not.
	 *
	 * @example
	 * ```ts
	 * yield* db.transaction((tx) => db.execute(db.create("user").content(ada), tx));
	 * ```
	 */
	transaction<A, E, R>(
		body: TransactionBody<A, E, R>,
		options?: TransactionOptions,
	): Effect.Effect<
		A,
		E | TransactionFailure,
		| Exclude<R, Transaction<TransactionRegion>>
		| Capability.Transactions
		| Surreal
	> {
		return Surreal.use((db) => db.withTransaction(body, options));
	}

	/**
	 * The events of a live query, as a `Stream`. Running the stream registers
	 * the query; ending it, or interrupting it, kills it. Each event's value is
	 * decoded by the query's type. It needs live queries of the client's
	 * transport, which a WebSocket client has and an HTTP one does not.
	 *
	 * @example
	 * ```ts
	 * yield* db.changes(db.live("user")).pipe(Stream.take(1), Stream.runCollect);
	 * ```
	 */
	changes<Q extends AnyLiveQuery>(
		query: Q,
	): Stream.Stream<
		LiveEvent<LiveValue<Q>>,
		LiveFailure,
		Surreal | Capability.Live
	> {
		return Stream.unwrap(
			Effect.gen(function* () {
				const db = yield* Surreal;
				const plan = yield* build(() => query.plan());
				const decoder = decoderOf(
					(raw): LiveValue<Q> => query.decodeValue(raw),
				);
				if (plan.managed !== undefined) {
					const live = yield* db.live(plan.managed.resource, {
						...plan.managed.fields,
						decoder,
					});
					return live.events;
				}
				const [uuid] = yield* db.query(plan.query);
				if (!(uuid instanceof Uuid)) {
					return yield* Effect.fail(
						plainOrmError(
							`LIVE SELECT answered ${typeof uuid}, not the id of a live query`,
						),
					);
				}
				const live = yield* db.liveOf(LiveQueryId(uuid.toString()), {
					decoder,
				});
				return live.events;
			}),
		);
	}
}

/**
 * The changes of a store's query, as a `Stream`: its snapshot now, then each
 * new one. Running the stream subscribes to the query, which starts it;
 * ending or interrupting the stream unsubscribes, and the query stops once
 * nothing else holds it. The store is the Promise API's: its query comes from
 * a store that `createStore` made over an `orm()` of `surqlize`.
 *
 * @example
 * ```ts
 * const users = createStore(db).query("user");
 * yield* storeChanges(users).pipe(
 *   Stream.filter((snapshot) => snapshot.status === "success"),
 *   Stream.take(1),
 *   Stream.runCollect,
 * );
 * ```
 */
export const storeChanges = <T>(
	query: QueryStore<T>,
): Stream.Stream<StoreSnapshot<T>> =>
	Stream.callback<StoreSnapshot<T>>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const publish = () => {
					Queue.offerUnsafe(queue, query.getSnapshot());
				};
				const unsubscribe = query.subscribe(publish);
				publish();
				return unsubscribe;
			}),
			(unsubscribe) => Effect.sync(unsubscribe),
		),
	);

/** What a store needs of the client: live queries, and interactive transactions for its writes. */
export type StoreCapability = Capability.Live | Capability.Transactions;

/**
 * A reactive store over the ORM's tables, on the client the program was
 * provided: the same `Surreal` service, and so the same connection. The store
 * is the Promise API's, so it runs on the SDK's Promise facade made over that
 * service; leaving the scope disposes the store and lets go of the facade.
 * Give its queries to {@link storeChanges} to read them as `Stream`s.
 *
 * @example
 * ```ts
 * const users = yield* makeStore(db).pipe(Effect.map((store) => store.query("user")));
 * ```
 */
export const makeStore = <T extends AnyTable[]>(
	db: EffectOrm<T>,
	options?: StoreOptions,
): Effect.Effect<
	Store<Orm<T>>,
	never,
	Surreal | StoreCapability | Scope.Scope
> =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const context = yield* Effect.context<Surreal | StoreCapability>();
			const client = yield* Effect.promise(() =>
				SurrealClient.connect(Layer.succeedContext(context)),
			);
			const builders = db.builders;
			const promised = new Orm<T>(client, builders.tables, builders.lookup, {
				validate: builders.validation,
			});
			return { store: createStore(promised, options), client };
		}),
		({ store, client }) =>
			Effect.promise(async () => {
				store.dispose();
				await client.close();
			}),
	).pipe(Effect.map(({ store }) => store));

/**
 * Create the ORM of `surqlize/effect` over a set of table and edge schemas.
 * It holds no connection: each of its `Effect`s needs the SDK's `Surreal`
 * service, which a layer of the SDK provides.
 *
 * @example
 * ```ts
 * const db = orm(user, post);
 * const program = db.execute(db.select("user"));
 * program.pipe(Effect.provide(Surreal.layerWebSocket("ws://127.0.0.1:8000")));
 * ```
 */
export function orm<T extends AnyTable[]>(...tables: T): EffectOrm<T>;
export function orm<S extends SchemaMap>(
	schema: S,
): EffectOrm<SchemaMapTables<S>>;
// biome-ignore lint/suspicious/noExplicitAny: the implementation of both forms; callers see only the two above
export function orm(...args: AnyTable[] | [SchemaMap]): EffectOrm<any> {
	return new EffectOrm(ormOver(detached, args));
}

export { OrmError, ValidationError };
