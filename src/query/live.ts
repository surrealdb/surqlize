import { Cause, Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import {
	BoundQuery,
	type CallFailure,
	type Capability,
	type LiveAction,
	type LiveEvent,
	type LiveHandle,
	LiveQueryId,
	type RecordId,
	Surreal,
	SurrealCallTerminatedError,
	SurrealConnectionUnavailableError,
	type SurrealDecodeError,
	SurrealLiveClosedError,
	Table,
	Uuid,
} from "surrealdb";
import type { CallOptions } from "surrealdb/promise";
import { OrmError } from "../error.ts";
import type { Orm } from "../schema/orm.ts";
import { type AbstractType, ObjectType, type RecordType } from "../types";
import { type Actionable, actionable } from "../utils/actionable.ts";
import { type DisplayContext, displayContext } from "../utils/display.ts";
import {
	type Inheritable,
	type InheritableIntoType,
	inheritableIntoWorkable,
} from "../utils/inheritable.ts";
import {
	__ctx,
	__display,
	__type,
	isWorkable,
	sanitizeWorkable,
	type Workable,
	type WorkableContext,
} from "../utils/workable.ts";
import { decoderOf } from "./abstract.ts";
import type { JsonPatchOp } from "./modification-methods.ts";
import { type WhereObject, whereFromObject } from "./object-filter.ts";
import { callOptions, diagnoseSdkError, sessionOf } from "./request.ts";
import {
	type DefaultEntry,
	defaultFetchOf,
	type FetchedSchema,
	type FetchPaths,
	resolveFetchObject,
} from "./select.ts";
import { resolveSubjectSchema } from "./subject.ts";
import { andWhere, escapeIdiomPath } from "./utils.ts";

/**
 * A full-text match (`@@`, `@N@`, `@N,AND@`) or a KNN operator (`<|`) in a
 * rendered condition.
 */
const SEARCH_OPERATOR = /@\d*(?:,?(?:AND|OR))?@|<\|/;

/** A quoted run: a field name written as `$this["…"]`, or an escaped one. */
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|⟨[^⟩]*⟩/g;

/**
 * Refuse a live filter that holds a match or KNN predicate anywhere in it,
 * inside a subquery included.
 *
 * SurrealDB accepts such a `LIVE SELECT`, but a predicate at the top of the
 * filter never causes a notification. On its own, or under `and()` or `not()`,
 * nothing is delivered, and under `or()` only the other branches deliver. One
 * inside a subquery did deliver on 3.2.3, but that is the only version it was
 * seen on, so it is refused with the rest rather than relied on.
 *
 * The condition is rendered and the text checked, because a condition is only a
 * closure and `and()`, `or()`, `not()` and a subquery hide what is inside it.
 * Values are bound, so the only text that could pass for an operator is inside a
 * quoted field name, which is removed first.
 */
function refuseSearchPredicate(condition: Workable, contextId: symbol): void {
	const sql = condition[__display](displayContext({ contextId }));
	if (!SEARCH_OPERATOR.test(sql.replace(QUOTED, ""))) return;

	throw new OrmError(
		"A live query cannot filter by a full-text match or a KNN predicate, anywhere in the filter. SurrealDB accepts one, but at the top of the filter, alone or inside and(), or() and not(), it never causes a notification. Inside a subquery it did deliver on 3.2.3, but that is untested on other versions, so it is refused there too. Filter by a plain condition, or use select() and refetch when the table changes.",
	);
}

/**
 * A single live-query notification.
 *
 * A record change (`CREATE` / `UPDATE` / `DELETE`) carries the affected
 * `recordId` and its `value` (the record, parsed against the query's schema — or
 * a JSON Patch array when the query was created with `.diff()`).
 *
 * `KILLED` signals that the subscription was terminated server-side (for
 * example when its table is removed) and carries neither: there is no record.
 * It is the final message a subscription emits. Modelling this as a union means
 * a handler cannot read `recordId` or `value` on a `KILLED` message without
 * narrowing on `action` first, mirroring the `surrealdb` SDK.
 */
export type LiveMessage<T> =
	| {
			action: Exclude<LiveAction, "GAP">;
			recordId: RecordId;
			value: T;
	  }
	| {
			action: "KILLED";
			recordId?: undefined;
			value?: undefined;
	  };

/**
 * How a live query's stream that failed has ended:
 *
 * - `killed`: the server ended the query, for example because its table was
 *   removed. That is the final message.
 * - `quiet`: a query that is not restarted ended with its connection, or the
 *   client or the session closed under the stream: the SDK interrupts it, or
 *   ends a restart that was waiting for a connection as closed.
 * - `failed`: any other end.
 */
function endOf(cause: Cause.Cause<unknown>): "killed" | "quiet" | "failed" {
	if (Cause.hasInterruptsOnly(cause)) return "quiet";
	const error = Cause.squash(cause);
	if (error instanceof SurrealLiveClosedError) {
		if (error.reason === "killed") return "killed";
		if (error.reason === "disconnected") return "quiet";
		// A restart that was waiting for the connection, or for the answer to its
		// LIVE SELECT, when the client closed.
		if (
			(error.cause instanceof SurrealConnectionUnavailableError ||
				error.cause instanceof SurrealCallTerminatedError) &&
			error.cause.reason === "closed"
		)
			return "quiet";
	}
	if (error instanceof DOMException && error.name === "AbortError")
		return "quiet";
	return "failed";
}

/**
 * How a {@link LiveQuery} is registered (see {@link LiveQuery.plan}): through
 * the SDK's `live`, on a table with the fields it takes, or by sending its
 * `LIVE SELECT` and attaching to the id it answers.
 */
export type LivePlan =
	| {
			readonly managed: {
				readonly resource: Table;
				readonly fields: {
					readonly restart: true;
					readonly where?: BoundQuery;
					readonly fetch?: readonly [string, ...string[]];
					readonly select?: "diff";
				};
			};
			readonly query: undefined;
	  }
	| { readonly managed: undefined; readonly query: BoundQuery };

/** An {@link OrmError} of no more particular kind, typed by its tag. */
type LiveOrmError = OrmError & { readonly _tag: "OrmError" };

/** What registering a live query fails with. */
export type LiveRegisterFailure = CallFailure | LiveOrmError;

/**
 * Register the live query `plan` describes on the `Surreal` service, in the
 * scope: closing the scope kills it. A managed query is registered through the
 * SDK's `live`, which registers it again after a reconnect; another is sent as
 * its `LIVE SELECT`, and attached to by the id the server answers. With
 * `decode`, each event's value is decoded by it.
 */
export function registerLive(
	plan: LivePlan,
): Effect.Effect<
	LiveHandle<unknown>,
	LiveRegisterFailure,
	Surreal | Capability.Live | Scope.Scope
>;
export function registerLive<V>(
	plan: LivePlan,
	decode: (raw: unknown) => V,
): Effect.Effect<
	LiveHandle<V, SurrealDecodeError>,
	LiveRegisterFailure,
	Surreal | Capability.Live | Scope.Scope
>;
export function registerLive<V>(
	plan: LivePlan,
	decode?: (raw: unknown) => V,
): Effect.Effect<
	LiveHandle<unknown, SurrealDecodeError>,
	LiveRegisterFailure,
	Surreal | Capability.Live | Scope.Scope
> {
	return Effect.gen(function* () {
		const db = yield* Surreal;
		const decoder = decode === undefined ? undefined : decoderOf(decode);
		if (plan.managed !== undefined) {
			const { resource, fields } = plan.managed;
			return decoder === undefined
				? yield* db.live(resource, fields)
				: yield* db.live(resource, { ...fields, decoder });
		}
		const [uuid] = yield* db.query(plan.query);
		if (!(uuid instanceof Uuid)) {
			return yield* Effect.fail(
				new OrmError(
					`LIVE SELECT answered ${typeof uuid}, not the id of a live query`,
				) as LiveOrmError,
			);
		}
		const id = LiveQueryId(uuid.toString());
		return decoder === undefined
			? yield* db.liveOf(id)
			: yield* db.liveOf(id, { decoder });
	});
}

/** A live query registered for the Promise API: its handle, and the scope that holds it. */
export type LiveRegistration = {
	readonly handle: LiveHandle<unknown, unknown>;
	/** Closing it kills the query. */
	readonly scope: Scope.Closeable;
};

/**
 * Register `plan` in a scope of its own, which the Promise API's
 * {@link LiveSubscription} closes to kill it. A failure closes the scope, and
 * a registration the server refused fails with what the server said, rather
 * than the SDK's `SurrealLiveClosedError` around it.
 */
export const registerScoped = (
	plan: LivePlan,
): Effect.Effect<
	LiveRegistration & { readonly id: LiveQueryId },
	unknown,
	Surreal | Capability.Live
> =>
	Effect.gen(function* () {
		const scope = yield* Scope.make();
		const handle = yield* registerLive(plan).pipe(
			Scope.provide(scope),
			Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
		);
		const id = yield* handle.id.current;
		return { handle, scope, id };
	}).pipe(
		Effect.mapError((error: unknown) =>
			error instanceof SurrealLiveClosedError && error.cause !== undefined
				? error.cause
				: error,
		),
	);

/** What runs the core on a connection: the SDK's `runEffect` of a client or a session. */
type EffectRunner = {
	readonly runEffect: <A, E>(
		program: Effect.Effect<A, E, Surreal | Capability.Live>,
		options?: CallOptions,
	) => PromiseLike<A>;
};

/**
 * A typed wrapper around a SurrealDB live subscription. Obtain one by awaiting a
 * {@link LiveQuery} (e.g. `const sub = await db.live("user")`).
 *
 * It is the Promise API over the core's live query, a `Stream` of its events
 * held by a `Scope`: killing it closes the scope. Notification values are
 * mapped through the query's schema so handlers and iteration receive
 * fully-typed records.
 */
export class LiveSubscription<T> {
	#id: LiveQueryId;
	#alive = true;
	#killed: Promise<void> | undefined;
	#unlisten: (() => void) | undefined;
	readonly #registration: LiveRegistration;
	/** Completed by {@link kill}, which ends every stream over the subscription. */
	readonly #ended = Deferred.makeUnsafe<void>();
	readonly #followIds: Fiber.Fiber<void> | undefined;
	readonly #messages: Stream.Stream<LiveMessage<T>, unknown>;

	constructor(
		registration: LiveRegistration,
		mapValue: (raw: unknown) => T,
		id: LiveQueryId,
		private readonly managed: boolean,
		signal?: AbortSignal,
	) {
		this.#registration = registration;
		this.#id = id;
		this.#messages = this.#messagesOf(registration.handle, mapValue);
		// The SDK kills the query when the signal it was registered with aborts,
		// such as that of a scope made with `withSignal()`. Nothing may be
		// reading it to see the end, so the subscription ends here.
		if (signal?.aborted) void this.kill();
		else if (signal) {
			const onAbort = () => void this.kill();
			signal.addEventListener("abort", onAbort, { once: true });
			this.#unlisten = () => signal.removeEventListener("abort", onAbort);
		}
		// A managed subscription is registered again after a reconnect, under a
		// new id: follow it, so that `id` is the one the server knows now.
		this.#followIds = managed
			? Effect.runFork(
					Stream.runForEach(registration.handle.id.changes, (next) =>
						Effect.sync(() => {
							this.#id = next;
						}),
					).pipe(Effect.ignore),
				)
			: undefined;
	}

	/** The messages of `handle`'s events: no gap, and the end as the last message. */
	#messagesOf(
		handle: LiveHandle<unknown, unknown>,
		mapValue: (raw: unknown) => T,
	): Stream.Stream<LiveMessage<T>, unknown> {
		const changes = handle.events.pipe(
			// A gap is a restart after a reconnect, not a change of a record.
			Stream.filter(
				(event): event is Extract<LiveEvent<unknown>, { id: RecordId }> =>
					event.action !== "GAP",
			),
			Stream.mapEffect((event) =>
				Effect.try({
					try: (): LiveMessage<T> => ({
						action: event.action,
						recordId: event.id,
						value: mapValue(event.value),
					}),
					catch: (error) => error,
				}),
			),
		);
		const ended = Stream.unwrap(
			Effect.sync(() => {
				this.#end();
				return Stream.empty;
			}),
		);
		return Stream.concat(changes, ended).pipe(
			Stream.catchCause((cause) =>
				Stream.unwrap(
					Effect.sync((): Stream.Stream<LiveMessage<T>, unknown> => {
						// Killed here: the stream the SDK interrupted is over, and nothing failed.
						if (!this.#alive) return Stream.empty;
						this.#end();
						const end = endOf(cause);
						if (end === "killed") return Stream.succeed({ action: "KILLED" });
						if (end === "quiet") return Stream.empty;
						return Stream.fail(Cause.squash(cause));
					}),
				),
			),
			Stream.interruptWhen(Deferred.await(this.#ended)),
		);
	}

	/**
	 * The id of the underlying live subscription. A managed subscription is
	 * re-registered when the connection is re-established, which changes its id.
	 */
	get id(): LiveQueryId {
		return this.#id;
	}

	/**
	 * Whether the subscription is still delivering notifications. It turns
	 * `false` once the subscription is killed (by {@link kill}, by the server, or
	 * by an aborted signal) or its session goes away.
	 */
	get isAlive(): boolean {
		return this.#alive;
	}

	/**
	 * Whether the SDK re-registers this subscription after the connection drops
	 * and reconnects. An unmanaged subscription ends instead.
	 */
	get isManaged(): boolean {
		return this.managed;
	}

	/**
	 * The notifications, as a `Stream`: each change, and `KILLED` last when the
	 * server ends the query. It ends when the subscription does.
	 */
	get messages(): Stream.Stream<LiveMessage<T>, unknown> {
		return this.#alive ? this.#messages : Stream.empty;
	}

	/**
	 * Subscribe to notifications. Returns a function that unsubscribes this
	 * handler (it does not kill the subscription — use {@link kill} for that).
	 */
	subscribe(handler: (message: LiveMessage<T>) => void): () => void {
		if (!this.#alive) return () => {};

		let stopped = false;
		const fiber = Effect.runFork(
			Stream.runForEach(this.#messages, (message) =>
				Effect.sync(() => {
					if (!stopped) handler(message);
				}),
			),
		);
		fiber.addObserver((exit) => {
			// An error while the subscription is still wanted is a real failure (a
			// broken stream or a throwing handler), so it is rethrown rather than
			// dropped, but outside the fiber.
			if (stopped || Exit.isSuccess(exit)) return;
			if (Cause.hasInterruptsOnly(exit.cause)) return;
			const error = Cause.squash(exit.cause);
			queueMicrotask(() => {
				throw error;
			});
		});

		return () => {
			stopped = true;
			Effect.runFork(Fiber.interrupt(fiber));
		};
	}

	/** Async-iterate notifications: `for await (const msg of sub) { … }`. */
	[Symbol.asyncIterator](): AsyncIterator<LiveMessage<T>> {
		return Stream.toAsyncIterable(this.messages)[Symbol.asyncIterator]();
	}

	/** The subscription is over: it delivers nothing more. */
	#end(): void {
		if (!this.#alive) return;
		this.#alive = false;
		if (this.#followIds) Effect.runFork(Fiber.interrupt(this.#followIds));
		this.#unlisten?.();
		this.#unlisten = undefined;
	}

	/**
	 * Kill the live subscription and stop receiving updates. It never rejects:
	 * a query whose connection is gone has ended with it.
	 */
	kill(): Promise<void> {
		this.#end();
		Deferred.doneUnsafe(this.#ended, Exit.void);
		this.#killed ??= Effect.runPromise(
			Scope.close(this.#registration.scope, Exit.void).pipe(
				Effect.catchCause(() => Effect.void),
			),
		);
		return this.#killed;
	}
}

/**
 * A fluent `LIVE SELECT` query builder. Supports `WHERE`, `FETCH`, return
 * projections via `.return()`, and `.diff()`.
 *
 * Awaiting the builder runs the `LIVE SELECT` and resolves to a typed
 * {@link LiveSubscription}; alternatively call `.subscribe(handler)` to start
 * it and receive a stop function in one step.
 *
 * @remarks
 * `LIVE SELECT` does not support `ORDER BY` / `LIMIT` / `START` / `GROUP` /
 * `SPLIT`. Filtering or projecting (`.where()`, `.return()`, `.fetch()`) relies
 * on query parameters, which require **SurrealDB ≥ 3.0**; on older servers a
 * parameterized live query is accepted but never delivers notifications.
 *
 * A subscription to a table, with any of `.where()`, `.fetch()` and `.diff()`,
 * is **managed** by the SDK: it is registered again when the connection drops
 * and reconnects (its `id` changes), so notifications keep flowing. A
 * `.return()` projection cannot be expressed that way and is **unmanaged**: it
 * ends when the connection drops, and `isAlive` turns `false`. Check
 * {@link LiveSubscription.isManaged}.
 *
 * @typeParam E - The per-record entry type.
 * @typeParam V - The notification value type (defaults to `E["infer"]`; becomes
 *   `JsonPatchOp[]` after `.diff()`).
 */
export class LiveQuery<
	O extends Orm,
	C extends WorkableContext<O>,
	T extends keyof O["tables"] & string,
	E extends AbstractType = DefaultEntry<O, T>,
	V = E["infer"],
> {
	readonly [__ctx]: C;
	private _filter?: Workable<C>;
	private _entry?: Workable<C, E>;
	private _fetch?: string[];
	private _fetchResolvedType?: AbstractType;
	private _diff = false;
	private tb: T | readonly T[];
	private subject: T | RecordId<T> | Workable<C, RecordType<T>>;

	constructor(orm: O, subject: T | RecordId<T> | Workable<C, RecordType<T>>) {
		this[__ctx] = {
			orm,
			id: Symbol(),
		} as C;

		this.subject = subject;

		if (typeof subject === "string") {
			this.tb = subject;
		} else if (isWorkable(subject)) {
			// A polymorphic link (`t.record(["a", "b"])`) carries an array here.
			this.tb = (subject[__type] as RecordType<T>).tb;
		} else {
			this.tb = String((subject as RecordId<T>).table) as T;
		}

		// The relations the table fetches by default (`table.withFetch()`).
		const fetch = defaultFetchOf(orm, this.tb);
		if (fetch.length > 0) {
			this._fetch = fetch;
			this._fetchResolvedType = resolveFetchObject(
				resolveSubjectSchema(orm, this.tb),
				fetch,
				orm,
			);
		}
	}

	get entry(): E {
		// Mirrors SelectQuery.entry: a return projection defines the result shape
		// and takes precedence over the fetch-resolved schema.
		return (this._entry?.[__type] ??
			this._fetchResolvedType ??
			resolveSubjectSchema(this[__ctx].orm, this.tb)) as E;
	}

	get [__type](): E {
		return this.entry;
	}

	/** Create a shallow clone of this live query. */
	private clone(): this {
		return Object.assign(Object.create(Object.getPrototypeOf(this)), this);
	}

	/**
	 * Return a shallow {@link clone} with `mutate` applied. Mirrors
	 * `Query.derive`: chaining methods derive a new builder instead of mutating
	 * `this`, so a base live query can be safely reused. Mutations must replace
	 * mutable fields wholesale rather than mutating them in place.
	 */
	private derive(mutate: (draft: this) => void): this {
		const next = this.clone();
		mutate(next);
		return next;
	}

	return<
		P extends Inheritable<C>,
		R extends InheritableIntoType<C, P> = InheritableIntoType<C, P>,
	>(cb: (tb: Actionable<C, E>) => P): LiveQuery<O, C, T, R, R["infer"]> {
		const tb = actionable({
			[__ctx]: this[__ctx],
			[__type]: this.entry,
			[__display]: ({ contextId }) => {
				return contextId === this[__ctx].id ? "$this" : "$parent";
			},
		}) as Actionable<C, E>;

		const predicable = cb(tb);
		const workable = inheritableIntoWorkable<C, P>(
			predicable,
		) as unknown as Workable<C, R>;
		const entry = sanitizeWorkable(workable);

		return this.derive((next) => {
			(next as unknown as LiveQuery<O, C, T, R, R["infer"]>)._entry = entry;
		}) as unknown as LiveQuery<O, C, T, R, R["infer"]>;
	}

	where(cb: (tb: Actionable<C, O["tables"][T]["schema"]>) => Workable<C>): this;
	where(filter: WhereObject<C, O["tables"][T]["schema"]>): this;
	where(
		input:
			| ((tb: Actionable<C, O["tables"][T]["schema"]>) => Workable<C>)
			| WhereObject<C, O["tables"][T]["schema"]>,
	): this {
		const tb = actionable({
			[__ctx]: this[__ctx],
			[__type]: resolveSubjectSchema(this[__ctx].orm, this.tb),
			[__display]: ({ contextId }) => {
				return contextId === this[__ctx].id ? "$this" : "$parent";
			},
		}) as Actionable<C, O["tables"][T]["schema"]>;

		const condition =
			typeof input === "function"
				? input(tb)
				: whereFromObject(tb as unknown as Workable<C>, input);
		// An object filter that imposes no condition (such as `where({})`) adds
		// nothing, so the filter already on the query stays.
		if (!condition) return this;

		refuseSearchPredicate(condition as Workable<C>, this[__ctx].id);
		const filter = sanitizeWorkable(condition as Workable<C>);
		return this.derive((next) => {
			next._filter = andWhere(next._filter, filter);
		});
	}

	/** Remove every `.where()` condition set so far. */
	clearWhere(): this {
		return this.derive((next) => {
			next._filter = undefined;
		});
	}

	fetch<P extends FetchPaths<O, T>>(
		...fields: P[]
	): LiveQuery<
		O,
		C,
		T,
		FetchedSchema<O, E, P>,
		FetchedSchema<O, E, P>["infer"]
	> {
		// Reuse SelectQuery's resolved-schema logic so notification values are
		// validated as the resolved records instead of expecting RecordIds.
		// The paths add to those fetched already, the table's own included.
		const paths = [...new Set([...(this._fetch ?? []), ...fields])];
		const currentSchema =
			this._entry?.[__type] ?? resolveSubjectSchema(this[__ctx].orm, this.tb);
		const resolved =
			currentSchema instanceof ObjectType
				? resolveFetchObject(currentSchema, paths, this[__ctx].orm)
				: undefined;

		return this.derive((next) => {
			next._fetch = paths;
			if (resolved) next._fetchResolvedType = resolved;
		}) as unknown as LiveQuery<
			O,
			C,
			T,
			FetchedSchema<O, E, P>,
			FetchedSchema<O, E, P>["infer"]
		>;
	}

	/**
	 * Receive updates as JSON Patch arrays (`LIVE SELECT DIFF`) instead of full
	 * records. Mutually exclusive with a `.return()` projection.
	 */
	diff(): LiveQuery<O, C, T, E, JsonPatchOp[]> {
		return this.derive((next) => {
			next._diff = true;
		}) as unknown as LiveQuery<O, C, T, E, JsonPatchOp[]>;
	}

	/** Whether the subject is a single record rather than a table. */
	private get isRecordSubject(): boolean {
		return typeof this.subject !== "string";
	}

	/**
	 * The table a live query reads. SurrealDB rejects `LIVE SELECT ... FROM
	 * user:n1` ("Cannot execute LIVE statement using value"), so a record subject
	 * selects its table and is filtered by id instead (see {@link recordFilter}).
	 */
	private displaySubject(ctx: DisplayContext): string {
		if (typeof this.subject === "string")
			return ctx.var(new Table(this.subject));
		if (this.isRecordSubject && typeof this.tb === "string")
			return ctx.var(new Table(this.tb));
		if (isWorkable(this.subject)) return this.subject[__display](ctx);
		return ctx.var(this.subject);
	}

	/** The `id = …` condition that selects a record subject, if there is one. */
	private recordFilter(ctx: DisplayContext): string | undefined {
		if (!this.isRecordSubject || typeof this.tb !== "string") return undefined;
		const id = isWorkable(this.subject)
			? this.subject[__display](ctx)
			: ctx.var(this.subject);
		return `id = ${id}`;
	}

	[__display](inp: DisplayContext): string {
		const ctx = displayContext({
			...inp,
			contextId: this[__ctx].id,
		});

		const thing = this.displaySubject(ctx);
		const recordFilter = this.recordFilter(ctx);

		const projection = this._diff
			? "DIFF"
			: this._entry
				? /* surql */ `VALUE ${this._entry[__display](ctx)}`
				: "*";

		let query = /* surql */ `LIVE SELECT ${projection} FROM ${thing}`;

		if (recordFilter && this._filter)
			query += /* surql */ ` WHERE ${recordFilter} AND (${this._filter[__display](ctx)})`;
		else if (recordFilter) query += /* surql */ ` WHERE ${recordFilter}`;
		else if (this._filter)
			query += /* surql */ ` WHERE ${this._filter[__display](ctx)}`;

		if (this._fetch && this._fetch.length > 0)
			query += /* surql */ ` FETCH ${this._fetch.map(escapeIdiomPath).join(", ")}`;

		return query;
	}

	/** Render the query as a SurrealQL string. */
	toString(): string {
		const ctx = displayContext();
		return this[__display](ctx);
	}

	/**
	 * The table the SDK can subscribe to on our behalf, or `undefined` when this
	 * query needs the unmanaged path.
	 *
	 * The SDK composes a managed `LIVE SELECT` itself, from a table, an optional
	 * `WHERE`, `FETCH` and `DIFF`. It cannot carry a `.return()` projection (an
	 * arbitrary expression), and its resource is a table: a record id or a
	 * subquery as the subject stays on the unmanaged path.
	 */
	private get managedResource(): Table | undefined {
		if (this._entry || typeof this.subject !== "string") return undefined;
		return new Table(this.subject);
	}

	/** The filter as a query of its own, with the variables it defines. */
	private get managedFilter(): BoundQuery | undefined {
		const filter = this._filter;
		if (!filter) return undefined;
		const ctx = displayContext({ contextId: this[__ctx].id });
		const text = filter[__display](ctx);
		return new BoundQuery(text, ctx.variables);
	}

	/**
	 * How the live query is registered, without registering it: the table and
	 * the options the SDK's `live` takes, when the SDK can keep it alive across
	 * reconnects, and the `LIVE SELECT` to send by hand otherwise. The Promise
	 * API and `surqlize/effect` both register it from this.
	 */
	plan(): LivePlan {
		const resource = this.managedResource;
		if (!resource) {
			const ctx = displayContext();
			const text = this[__display](ctx);
			return { managed: undefined, query: new BoundQuery(text, ctx.variables) };
		}
		const filter = this.managedFilter;
		const [first, ...rest] = (this._fetch ?? []).map(escapeIdiomPath);
		return {
			managed: {
				resource,
				fields: {
					restart: true,
					...(filter ? { where: filter } : {}),
					...(first !== undefined ? { fetch: [first, ...rest] as const } : {}),
					...(this._diff ? { select: "diff" as const } : {}),
				},
			},
			query: undefined,
		};
	}

	/**
	 * A notification's value as the query's type. A `.diff()` query's JSON Patch
	 * arrays pass through unparsed. Throws a {@link TypeParseError} when the
	 * value does not fit.
	 */
	decodeValue(raw: unknown): V {
		if (this._diff) return raw as V;
		return this.entry.parse(raw) as V;
	}

	/**
	 * Start the live query and resolve to a typed {@link LiveSubscription}. The
	 * core registers it, on the ORM's own client or session through its
	 * `runEffect`.
	 */
	execute(): Promise<LiveSubscription<V>> {
		const { surreal, request } = this[__ctx].orm;
		const call = callOptions(request);
		const register = Effect.suspend(() => registerScoped(this.plan()));
		let runner: EffectRunner;
		try {
			runner = sessionOf(surreal, "live()") as unknown as EffectRunner;
		} catch (error) {
			return Promise.reject(error);
		}
		const managed = this.managedResource !== undefined;
		return Promise.resolve(runner.runEffect(register, call)).then(
			(registration) =>
				new LiveSubscription<V>(
					registration,
					(raw) => this.decodeValue(raw),
					registration.id,
					managed,
					call.signal,
				),
			(error: unknown) => {
				throw diagnoseSdkError(surreal, error);
			},
		);
	}

	/**
	 * Start the live query and subscribe `handler` in one step. Returns a stop
	 * function that unsubscribes the handler and kills the subscription.
	 */
	subscribe(handler: (message: LiveMessage<V>) => void): Promise<() => void> {
		return this.execute().then((sub) => {
			const off = sub.subscribe(handler);
			return () => {
				off();
				// The subscription is being discarded; killing it never rejects.
				void sub.kill();
			};
		});
	}

	// biome-ignore lint/suspicious/noThenProperty: makes the builder awaitable
	then<R1 = LiveSubscription<V>, R2 = never>(
		onFulfilled?:
			| ((value: LiveSubscription<V>) => R1 | PromiseLike<R1>)
			| undefined
			| null,
		onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | undefined | null,
	): Promise<R1 | R2> {
		return this.execute().then(onFulfilled, onRejected);
	}

	catch<R = never>(
		onRejected?: ((reason: unknown) => R | PromiseLike<R>) | undefined | null,
	): Promise<LiveSubscription<V> | R> {
		return this.execute().catch(onRejected);
	}

	finally(
		onFinally?: (() => void) | undefined | null,
	): Promise<LiveSubscription<V>> {
		return this.execute().finally(onFinally);
	}
}
