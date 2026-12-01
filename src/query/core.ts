/**
 * The core of Surqlize: what a query, a batch, a function call, a statement
 * and `defineComputed` send, and how their answers are decoded, as Effects.
 *
 * Each operation is written once here, over a {@link Port}: the calls of the
 * SDK's `Surreal` service, or of a transaction's handle. `surqlize/effect`
 * runs them with the service its program was provided; the Promise ORM runs
 * them with the `runEffect` of the client or session it was given (see
 * `./facade.ts`). Retries are a `Schedule`, the request timeout is the SDK's
 * `Surreal.withRequestTimeout`, and an interruption stops the operation where
 * it stands, its wait between retries included.
 *
 * @module
 */
import { Duration, Effect, Schedule } from "effect";
import {
	BoundQuery,
	type Capability,
	type Classifier,
	type Statement,
	Surreal,
	SurrealDecodeError,
	type Transaction,
	type TransactionBody,
	type TransactionFailure,
	type TransactionHandle,
	type TransactionOptions,
} from "surrealdb";
import { OrmError, ValidationError } from "../error";
import type { AbstractType } from "../types";
import { type DisplayContext, displayContext } from "../utils/display.ts";
import { __display } from "../utils/workable.ts";
import type { Query } from "./abstract.ts";
import { type RequestOptions, retryOptions } from "./request.ts";

/** Any query Surqlize builds, whatever its ORM and type. */
// biome-ignore lint/suspicious/noExplicitAny: a query of any context and type
export type AnyQuery = Query<any, any>;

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
 * Where the core sends: the SDK's calls it uses, as Effects that fail with
 * `E` and need `R`. {@link surrealPort} makes it of the SDK's `Surreal`
 * service; the Promise facade makes it of a handle without `runEffect`.
 */
export interface Port<E, R> {
	/** Run SurrealQL with its bindings: one answer per statement. */
	readonly query: (
		text: string,
		bindings: Record<string, unknown> | undefined,
	) => Effect.Effect<readonly unknown[], E, R>;
	/** Run statements as one request, wrapped in `BEGIN` and `COMMIT`. */
	readonly batch: (
		query: BoundQuery,
	) => Effect.Effect<readonly unknown[], E, R>;
	/** Run a function by its name. */
	readonly run: (
		name: string,
		args: readonly unknown[] | undefined,
	) => Effect.Effect<unknown, E, R>;
	/** Invoke a custom API endpoint of the database, by `api::invoke`. */
	readonly api: (
		path: string,
		request: ApiRequest,
	) => Effect.Effect<ApiAnswer, E, R>;
	/** Run a statement of the SDK's protocol, version 1. */
	readonly execute: <A>(
		statement: AnyStatement<A>,
		args: readonly unknown[],
	) => Effect.Effect<A, E, R>;
}

/** What a call of a custom API endpoint sends. */
export interface ApiRequest {
	readonly method: "get" | "post" | "put" | "patch" | "delete" | "trace";
	readonly body?: unknown;
}

/** What a custom API endpoint answers, its body not yet decoded. */
export interface ApiAnswer {
	readonly ok: boolean;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: unknown;
}

/** A statement of the SDK's protocol whose hooks need no service. */
// biome-ignore lint/suspicious/noExplicitAny: a statement of any arguments, work and classifier
export type AnyStatement<A> = Statement<any, any, any, Classifier> & {
	readonly "~type"?: A;
};

/**
 * The port of the SDK's `Surreal` service: each call goes to its session, and
 * fails with the SDK's tagged errors.
 */
export const surrealPort = (db: Surreal["Service"]) =>
	({
		query: (text, bindings) => db.query(new BoundQuery(text, bindings)),
		batch: (query) => db.transaction([query]),
		run: (name, args) => db.run(name, args),
		api: (path, request) => db.api().invoke(path, request),
		execute: (statement, args) =>
			// The SDK's `execute` types its answer from the statement's own hooks,
			// which a port names only as `A`.
			db.execute(statement, ...args) as Effect.Effect<never, never, never>,
	}) satisfies Port<unknown, unknown> as Port<
		import("surrealdb").CallFailure,
		never
	>;

/** Run `operation` on the session of the `Surreal` service it is provided. */
export const onSurreal = <A, E, R>(
	operation: (
		port: Port<import("surrealdb").CallFailure, never>,
	) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Surreal> =>
	Surreal.use((db) => operation(surrealPort(db)));

/**
 * The core's own wrappers of what a build or a decode threw. The Promise
 * facade rejects with what was thrown, as alpha.1 did; `surqlize/effect`
 * fails with the wrapper, which is tagged.
 */
const wrapped = new WeakSet<object>();

/**
 * What a Promise of the caller rejected with, carried through an Effect's
 * error channel until the facade rejects with it again.
 */
export const wrap = (thrown: unknown): unknown => {
	const carrier = { cause: thrown };
	wrapped.add(carrier);
	return carrier;
};

/** What the core wrapped, unwrapped; anything else as it is. */
export const unwrapped = (error: unknown): unknown =>
	typeof error === "object" && error !== null && wrapped.has(error)
		? (error as { readonly cause?: unknown }).cause
		: error;

const isPlainOrmError = (error: unknown): error is PlainOrmError =>
	error instanceof OrmError && error._tag === "OrmError";

/** A new {@link PlainOrmError}. */
export const plainOrmError = (
	message: string,
	cause?: unknown,
): PlainOrmError =>
	new OrmError(message, cause === undefined ? undefined : { cause });

/**
 * Surqlize's own failure for what building a query threw: the error itself
 * when it is a `ValidationError` or a plain `OrmError`, and an `OrmError`
 * that holds it as its `cause` otherwise.
 */
const ormFailure = (error: unknown): OrmFailure => {
	if (error instanceof ValidationError || isPlainOrmError(error)) return error;
	const failure = plainOrmError(
		error instanceof Error ? error.message : String(error),
		error,
	);
	wrapped.add(failure);
	return failure;
};

/** Run what building a query does, failing with Surqlize's own error. */
export const build = <A>(make: () => A): Effect.Effect<A, OrmFailure> =>
	Effect.try({ try: make, catch: ormFailure });

/** Decode the answer of statement `statement`, failing with the SDK's `SurrealDecodeError`. */
export const decode = <A>(
	statement: number,
	parse: () => A,
): Effect.Effect<A, SurrealDecodeError> =>
	Effect.try({
		try: parse,
		catch: (cause) => {
			const failure = new SurrealDecodeError({ statement, cause });
			wrapped.add(failure);
			return failure;
		},
	});

/**
 * The `Schedule` of {@link RetryOptions}: exponential backoff from
 * `retryDelay`, by `retryDelayMultiplier`, each wait at most `retryDelayMax`.
 */
export const retrySchedule = (base: number, factor: number, max: number) =>
	Schedule.exponential(Duration.millis(base), factor).pipe(
		Schedule.modifyDelay(({ duration }) =>
			Effect.succeed(Duration.min(duration, Duration.millis(max))),
		),
	);

/**
 * `send` as `request` asks: within its request timeout, which replaces the
 * client's own for each call, and sent again by its retry `Schedule` while it
 * fails in a way that is retryable. The SDK never sends a call twice, so
 * Surqlize does it.
 */
export const sent = <A, E, R>(
	send: Effect.Effect<A, E, R>,
	request: RequestOptions,
): Effect.Effect<A, E, R> => {
	const limit = request.requestTimeout;
	const timed =
		limit === undefined
			? send
			: Surreal.withRequestTimeout(limit === 0 ? "none" : limit)(send);
	const retry = retryOptions(request.retry);
	if (retry === undefined) return timed;
	return Effect.retry(timed, {
		schedule: retrySchedule(
			retry.retryDelay,
			retry.retryDelayMultiplier,
			retry.retryDelayMax,
		),
		times: retry.attempts,
		while: (error) => retry.retryable(error),
	});
};

/** A query's text and bindings, its input checked first. */
export const compile = (
	query: AnyQuery,
): Effect.Effect<
	{ text: string; bindings: Record<string, unknown> },
	OrmFailure
> =>
	build(() => {
		query.assertInput();
		const ctx = displayContext();
		const text = query[__display](ctx);
		return { text, bindings: ctx.variables };
	});

/**
 * Run `query` through `port`, with `request`'s timeout and retries, and decode
 * its one answer by the query's type.
 */
export const executeQuery = <Q extends AnyQuery, E, R>(
	query: Q,
	port: Pick<Port<E, R>, "query">,
	request: RequestOptions,
): Effect.Effect<Q["type"], E | SurrealDecodeError | OrmFailure, R> =>
	Effect.flatMap(compile(query), ({ text, bindings }) =>
		Effect.flatMap(sent(port.query(text, bindings), request), ([value]) =>
			decode(0, (): Q["type"] => query.parseResult(value)),
		),
	);

/** A batch as one request: the statements, and how each answer is parsed. */
export interface BatchPlan {
	readonly query: BoundQuery | undefined;
	readonly parse: (index: number, value: unknown) => unknown;
	readonly size: number;
}

/** The statement of `query` in a batch, without the parentheses a subquery has. */
const batchStatement = (query: AnyQuery, ctx: DisplayContext) => {
	const sql = query[__display](ctx);
	return sql.startsWith("(") && sql.endsWith(")") ? sql.slice(1, -1) : sql;
};

/** The statements of `queries` as one request, each one's input checked first. */
export const planBatch = (queries: readonly AnyQuery[]): BatchPlan => {
	for (const q of queries) q.assertInput();
	const ctx = displayContext();
	const statements = queries.map((q) => batchStatement(q, ctx));
	return {
		query:
			statements.length === 0
				? undefined
				: new BoundQuery(statements.join("; "), ctx.variables),
		parse: (index, value) => queries[index]?.parseResult(value),
		size: statements.length,
	};
};

/** The SurrealQL of a batch: its statements wrapped in `BEGIN` and `COMMIT`. */
export const batchText = (
	queries: readonly AnyQuery[],
	ctx: DisplayContext,
): string =>
	`BEGIN TRANSACTION; ${queries.map((q) => batchStatement(q, ctx)).join("; ")}; COMMIT TRANSACTION;`;

/**
 * Run `queries` as one request through `port`, wrapped in `BEGIN` and
 * `COMMIT`: the answer of each, decoded by its type. An empty batch sends
 * nothing.
 */
export const executeBatch = <E, R>(
	queries: readonly AnyQuery[],
	port: Pick<Port<E, R>, "batch">,
	request: RequestOptions,
): Effect.Effect<readonly unknown[], E | SurrealDecodeError | OrmFailure, R> =>
	Effect.flatMap(
		build(() => planBatch(queries)),
		(plan) =>
			plan.query === undefined
				? Effect.succeed([])
				: Effect.flatMap(sent(port.batch(plan.query), request), (results) =>
						Effect.forEach(results, (value, statement) =>
							decode(statement, () => plan.parse(statement, value)),
						),
					),
	);

/**
 * Run the function `fn::${name}` through `port` and parse its answer by
 * `returns`. `check` validates the arguments first, when validation is on.
 */
export const runFunction = <R extends AbstractType, E, Rq>(
	name: string,
	args: readonly unknown[] | undefined,
	returns: R,
	check: () => void,
	port: Pick<Port<E, Rq>, "run">,
	request: RequestOptions,
): Effect.Effect<R["infer"], E | SurrealDecodeError | OrmFailure, Rq> =>
	Effect.flatMap(build(check), () =>
		Effect.flatMap(sent(port.run(`fn::${name}`, args), request), (result) =>
			decode(0, (): R["infer"] => returns.parse(result)),
		),
	);

/** Run a statement of the SDK's protocol through `port`. */
export const executeStatement = <A, E, R>(
	statement: AnyStatement<A>,
	args: readonly unknown[],
	port: Pick<Port<E, R>, "execute">,
	request: RequestOptions,
): Effect.Effect<A, E, R> => sent(port.execute(statement, args), request);

/** Run SurrealQL that answers nothing Surqlize reads, such as `DEFINE` statements. */
export const executeText = <E, R>(
	text: string,
	port: Pick<Port<E, R>, "query">,
	request: RequestOptions,
): Effect.Effect<void, E, R> =>
	Effect.asVoid(sent(port.query(text, undefined), request));

/**
 * Invoke the custom API endpoint `path` through `port`: `check` validates the
 * request first, when validation is on. The answer's body is not decoded.
 */
export const invokeApi = <E, R>(
	path: string,
	method: ApiRequest["method"],
	body: unknown,
	check: () => void,
	port: Pick<Port<E, R>, "api">,
	request: RequestOptions,
): Effect.Effect<ApiAnswer, E | OrmFailure, R> =>
	Effect.flatMap(build(check), () =>
		sent(
			port.api(path, body === undefined ? { method } : { method, body }),
			request,
		),
	);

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
 * Run `body` in an interactive transaction of the `Surreal` service's
 * session: it commits when the body succeeds and is cancelled when it fails.
 * Each query of the body runs on the handle it is given, and needs the
 * transaction, so none can run outside it.
 */
export const executeTransaction = <A, E, R>(
	body: TransactionBody<A, E, R>,
	options?: TransactionOptions,
): Effect.Effect<
	A,
	E | TransactionFailure,
	Exclude<R, Transaction<TransactionRegion>> | Capability.Transactions | Surreal
> => Surreal.use((db) => db.withTransaction(body, options));
