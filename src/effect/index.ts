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
import { Effect, Layer, type Scope, Stream } from "effect";
import {
	BoundQuery,
	type CallFailure,
	type Capability,
	type LiveEvent,
	type Queryable,
	Surreal,
	type SurrealDecodeError,
	type SurrealLiveClosedError,
	type Transaction,
	type TransactionBody,
	type TransactionFailure,
	type TransactionOptions,
} from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { OrmError, ValidationError } from "../error";
import type { BatchResult } from "../query/batch";
import {
	type AnyQuery,
	build,
	executeBatch,
	executeQuery,
	executeTransaction,
	type OrmFailure,
	onSurreal,
	type PlainOrmError,
	type TransactionRegion,
} from "../query/core";
import { type LiveQuery, registerLive } from "../query/live";
import type { AnyConnection } from "../query/request";
import {
	type AnyTable,
	type MappedTables,
	type ModelRegistry,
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

export type { AnyQuery, OrmFailure, PlainOrmError, TransactionRegion };

/** Any live query Surqlize builds, whatever its ORM, table and type. */
// biome-ignore lint/suspicious/noExplicitAny: a live query of any ORM and table
export type AnyLiveQuery = LiveQuery<any, any, any, any, any>;

/**
 * The type of the values of a live query's events: what it decodes a value to.
 * Read from `decodeValue` rather than inferred from `LiveQuery`'s parameters,
 * since inferring its ORM checks that ORM against `Orm` itself, which
 * TypeScript 7 reports as infinitely circular (TS5114).
 */
export type LiveValue<Q extends AnyLiveQuery> = ReturnType<Q["decodeValue"]>;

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
		runEffect: refuse("runEffect"),
	};
})();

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
	/**
	 * The class bound to a table, its static queries built on this ORM's
	 * builders. See {@link Orm.model}. Its queries, and those of the records it
	 * reads, run with {@link EffectOrm.execute}.
	 */
	readonly model: ModelRegistry<T>["model"];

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
		this.model = builders.model.bind(builders) as ModelRegistry<T>["model"];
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
		const request = query.requestOptions;
		return on === undefined
			? onSurreal((port) => executeQuery(query, port, request))
			: executeQuery(
					query,
					{
						query: (text, bindings) => on.query(new BoundQuery(text, bindings)),
					},
					request,
				);
	}

	/**
	 * Run several queries as one request, wrapped in `BEGIN` and `COMMIT`: the
	 * answer of each, decoded by its type. Works over HTTP.
	 */
	batch<Q extends AnyQuery[]>(
		...queries: Q
	): Effect.Effect<BatchResult<Q>, QueryFailure, Surreal> {
		// The tuple `BatchResult<Q>` names: one answer per query, in order.
		return onSurreal((port) =>
			executeBatch(queries, port, {}),
		) as Effect.Effect<BatchResult<Q>, QueryFailure, Surreal>;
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
		return executeTransaction(body, options);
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
				const plan = yield* build(() => query.plan());
				const live = yield* registerLive(
					plan,
					(raw): LiveValue<Q> => query.decodeValue(raw),
				);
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
): Stream.Stream<StoreSnapshot<T>> => query.changes;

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
			Effect.andThen(
				Effect.sync(() => store.dispose()),
				Effect.promise(() => client.close()),
			),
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
