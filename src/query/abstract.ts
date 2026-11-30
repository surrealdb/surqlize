import { BoundQuery } from "surrealdb";
import { bindModelContexts } from "../schema/model";
import type { StandardSchemaV1 } from "../standard-schema";
import type { AbstractType, ArrayType } from "../types";
import {
	__ctx,
	__display,
	__type,
	type DisplayContext,
	displayContext,
	type Workable,
	type WorkableContext,
} from "../utils";
import { type Actionable, actionable } from "../utils/actionable";
import { executeQuery } from "./core";
import { runFacade } from "./facade";
import {
	addSignal,
	mergeRequest,
	type RequestOptions,
	type RetryValue,
} from "./request";
import { type QueryStatement, queryStatement } from "./statement";
import { parseWritten } from "./write-result";

export type QueryResult<
	E extends AbstractType,
	Only extends boolean,
> = Only extends true ? E : ArrayType<E>;

/**
 * Abstract base class for all query types. Implements `Workable` so queries can
 * be composed as subqueries, and is Promise-like so queries can be directly
 * awaited to execute against SurrealDB.
 *
 * @typeParam C - The workable context (carries the ORM reference).
 * @typeParam T - The result type of the query.
 */
export abstract class Query<
	C extends WorkableContext = WorkableContext,
	T extends AbstractType = AbstractType,
> implements Workable<C, T>
{
	abstract [__ctx]: C;
	abstract [__display](ctx: DisplayContext): string;
	abstract [__type]: T;

	type = undefined as unknown as T["infer"];
	/** When true, result parsing is skipped (used by RETURN DIFF). */
	protected _skipParse = false;
	/**
	 * When true, the result of a partial write is parsed leniently: a field the
	 * write did not set is not an error, since the record need not have it. See
	 * `parseWritten`.
	 */
	protected _lenient = false;
	/** Client-side options applied when the query is sent. */
	protected _request: RequestOptions = {};
	/** Per-query override of the ORM's input validation; `undefined` defers to the ORM. */
	protected _validate?: boolean;

	/**
	 * Check the data this query writes against the table schema before it is
	 * sent, throwing a {@link ValidationError} that lists every failing field.
	 * `.validated()` turns it on for this query and `.validated(false)` off; by
	 * default it follows the ORM (see `Orm.validated()`), which is off.
	 */
	validated(enabled = true): this {
		return this.derive((next) => {
			next._validate = enabled;
		});
	}

	/**
	 * Validate the data this query writes, if input validation is on for it.
	 * Called before the query is sent (and before a batch sends it).
	 *
	 * @throws {ValidationError} If the data does not match the table schema.
	 */
	assertInput(): void {
		if (this._validate ?? this[__ctx].orm.validation) this.validateInput();
	}

	/** Overridden by the write queries to check the data they carry. */
	protected validateInput(): void {}

	/** Type-guard that checks whether a value matches this query's result type. */
	validate(value: unknown): value is T["infer"] {
		return this[__type].validate(value);
	}

	/** Parse and validate a raw query result against this query's result type. */
	parse(value: unknown): T["infer"] {
		const parsed = this[__type].parse(value);
		bindModelContexts(parsed, this[__type], this[__ctx].orm);
		return parsed;
	}

	/**
	 * Normalize a raw query result into the public return value for this query.
	 * Most queries parse through the runtime schema, while a few modes such as
	 * `RETURN DIFF` intentionally bypass parse.
	 */
	parseResult(value: unknown): T["infer"] {
		if (this._skipParse) return value as T["infer"];
		if (this._lenient) {
			const parsed = parseWritten(this[__type], value) as T["infer"];
			bindModelContexts(parsed, this[__type], this[__ctx].orm);
			return parsed;
		}
		return this.parse(value);
	}

	/** Create a shallow clone of this query. */
	clone(): this {
		return Object.assign(Object.create(Object.getPrototypeOf(this)), this);
	}

	/**
	 * Return a shallow {@link clone} of this query with `mutate` applied to it.
	 *
	 * This is the basis of the immutable builder API: every chaining method
	 * (`.where()`, `.limit()`, …) derives a *new* query rather than mutating
	 * `this`, so a partially-built query can be safely reused as the base for
	 * several divergent queries without their state leaking into one another.
	 *
	 * Because the clone is shallow, `mutate` must replace mutable fields
	 * wholesale (e.g. `next._orderBy = [...next._orderBy ?? [], entry]`) instead
	 * of mutating them in place — an in-place `push`/property write would also
	 * affect the original query, which shares the same array/object references.
	 */
	protected derive(mutate: (draft: this) => void): this {
		const next = this.clone();
		mutate(next);
		return next;
	}

	/**
	 * Abandon the query when `signal` aborts: the returned promise rejects with
	 * the signal's reason instead of waiting for the server. Calling this more
	 * than once combines the signals.
	 *
	 * Aborting means "stop waiting", and nothing more. The server may carry on,
	 * so **a write that was already sent may or may not have been applied**.
	 * To tie every query of a request handler to the request's signal, use
	 * `orm.withSignal()` instead.
	 *
	 * ```ts
	 * await db.select("report").signal(AbortSignal.timeout(2000));
	 * ```
	 */
	signal(signal: AbortSignal | undefined): this {
		return this.derive((next) => {
			next._request = addSignal(next._request, signal);
		});
	}

	/**
	 * Give up on the query with a `TimeoutError` if the server has not answered
	 * within `milliseconds`, overriding the connection's `requestTimeout`. Pass
	 * `0` to wait without limit.
	 *
	 * The query then rejects with a `DOMException` named `TimeoutError`, as one
	 * bounded by `AbortSignal.timeout()` does. Its `cause` is the SDK's
	 * `SurrealTimeoutError`, whose `sent` says whether the request had reached
	 * the server.
	 *
	 * This is a limit on the *client*. It is not the `TIMEOUT` clause that
	 * `.timeout()` adds to the statement and the server enforces. The server is
	 * not told the client has given up, so a write that timed out may or may not
	 * have been applied.
	 */
	requestTimeout(milliseconds: number): this {
		return this.derive((next) => {
			next._request = { ...next._request, requestTimeout: milliseconds };
		});
	}

	/**
	 * Re-send the query, with exponential backoff, when it fails because of a
	 * transaction conflict with a concurrent write. Without it a query is sent
	 * once, as the SDK never sends a call twice; pass options to tune the
	 * retries, or `false` to turn them off.
	 *
	 * The whole query is re-sent, which is safe for a single statement. Do not use
	 * it inside an interactive transaction, where a conflict has already failed
	 * the transaction. To retry several statements together, use `orm.batch()`,
	 * which is atomic and can be retried as a unit.
	 *
	 * Conflicts are recognised from the structured `TransactionConflict` error
	 * that SurrealDB 3.1.0 and later report. For earlier servers, pass a
	 * `retryable` predicate.
	 */
	retry(options: RetryValue = true): this {
		return this.derive((next) => {
			next._request = { ...next._request, retry: options };
		});
	}

	/** Render the query as a SurrealQL string. */
	toString(): string {
		const ctx = displayContext();
		return this[__display]({
			...ctx,
			contextId: this[__ctx].id,
		});
	}

	[Symbol.toStringTag] = "Query";

	catch<TResult = never>(
		onRejected?:
			| ((reason: unknown) => TResult | PromiseLike<TResult>)
			| null
			| undefined,
	): Promise<this["type"] | TResult> {
		return this.then(undefined, onRejected);
	}

	finally(onFinally?: (() => void) | null | undefined): Promise<this["type"]> {
		return this.then(
			(value) => {
				onFinally?.();
				return value;
			},
			(reason) => {
				onFinally?.();
				throw reason;
			},
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: entire point of the class
	get then(): Then<this> & ThenAccessors<this> {
		const fn = <TResult1 = this["type"], TResult2 = never>(
			onFulfilled?:
				| ((value: this["type"]) => TResult1 | PromiseLike<TResult1>)
				| undefined
				| null,
			onRejected?:
				| ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
				| undefined
				| null,
		): Promise<TResult1 | TResult2> => {
			return this.execute().then(onFulfilled, onRejected);
		};

		// Convenience accessors that execute the query and index into the
		// resolved result array client-side. All queries return arrays, so these
		// extract a single record. See README "Accessing Single Records".
		const val = (): Promise<ResultElement<this["type"]> | undefined> =>
			this.execute().then(
				(result) =>
					(Array.isArray(result) ? result.at(0) : result) as
						| ResultElement<this["type"]>
						| undefined,
			);

		const at = (
			index: number,
		): Promise<ResultElement<this["type"]> | undefined> =>
			this.execute().then(
				(result) =>
					(Array.isArray(result) ? result.at(index) : undefined) as
						| ResultElement<this["type"]>
						| undefined,
			);

		return Object.assign(fn, { val, at }) as Then<this> & ThenAccessors<this>;
	}

	wrap(): Actionable<C, T> {
		const query = this;
		return actionable({
			[__ctx]: this[__ctx],
			[__type]: this[__type],
			[__display](ctx) {
				return `(${query[__display](ctx)})`;
			},
		});
	}

	/**
	 * How this query is sent: the options of `.signal()`, `.requestTimeout()`
	 * and `.retry()`.
	 */
	get requestOptions(): RequestOptions {
		return this._request;
	}

	/**
	 * Execute the query against SurrealDB and return the parsed result: the
	 * core's Effect of it, run on the ORM's client or session.
	 */
	execute(): Promise<this["type"]> {
		const { surreal, request } = this[__ctx].orm;
		const options = mergeRequest(request, this._request);
		return runFacade(surreal, options, (port) =>
			executeQuery(this, port, options),
		);
	}

	/**
	 * Compile this query into a SurrealDB {@link BoundQuery} — the query string
	 * plus its bindings — that can be handed straight to the SDK's
	 * `surreal.query(...)`, including inside `withTransaction`. Its `decoder`
	 * runs this query's {@link parseResult} on the answer, so passing it types
	 * the result from the ORM's inferred schema:
	 *
	 * ```ts
	 * const prepared = orm
	 *   .select("user")
	 *   .return((user) => ({ fullName: user.name, email: user.email }))
	 *   .prepare();
	 *
	 * const [users] = await db.query(prepared, { decoder: prepared.decoder });
	 * ```
	 *
	 * Without the decoder the SDK answers `unknown` for each statement, and the
	 * caller owns decoding.
	 *
	 * Options set with `.signal()`, `.requestTimeout()` and `.retry()` are not
	 * carried over: they configure how this query is sent, and a prepared query
	 * is sent by the caller. Pass the SDK's `{ signal, requestTimeout }` instead.
	 */
	prepare(): PreparedQuery<this["type"]> {
		this.assertInput();
		const ctx = displayContext();
		const query = this[__display](ctx);
		return new PreparedQuery<this["type"]>(query, ctx.variables, (value) =>
			this.parseResult(value),
		);
	}

	/**
	 * Compile this query into a statement of the SDK's protocol, version 1:
	 * the value with `"~surrealdb/statement": 1`, `text`, `bind`, `decode` and
	 * `classify`. The SDK's `execute` runs it, and so does
	 * {@link Orm.execute}, and it answers with this query's own result type:
	 *
	 * ```ts
	 * const adults = db.select("user").where((u) => u.age.gte(18)).statement();
	 *
	 * const users = await surreal.execute(adults, []); // the SDK's Promise client
	 * const same = await db.execute(adults);           // the ORM
	 * ```
	 *
	 * The values of the query are bound when it is built, so the statement
	 * takes no arguments. Its `decode` parses the answer as `await query`
	 * does, and fails with a {@link QueryDecodeError} that holds what the
	 * parse threw. Its `classify` keeps the server's errors as they are, as
	 * `await query` does, but for the one a duplicated `surrealdb` install
	 * causes, which is a {@link DuplicateSurrealError}.
	 *
	 * As with {@link prepare}, options set with `.signal()`,
	 * `.requestTimeout()` and `.retry()` are not carried over: they configure
	 * how this query is sent, and a statement is sent by its caller.
	 */
	statement(): QueryStatement<this["type"]> {
		return this.prepare().statement();
	}
}

/**
 * A compiled query: a {@link BoundQuery} with a {@link decoder} that parses
 * the SDK's answer, one entry per statement, into `[T]`.
 */
/**
 * The SDK's `BoundQuery` constructor, by its form for a text that is not a
 * literal: a class cannot extend a constructor whose signature is generic.
 */
const BoundQueryBase: new (
	query: string,
	bindings?: Record<string, unknown>,
) => BoundQuery = BoundQuery;

export class PreparedQuery<T> extends BoundQueryBase {
	/** A Standard Schema for the answer of `surreal.query(this)`. */
	readonly decoder: StandardSchemaV1<unknown, readonly [T]>;

	readonly #parse: (value: unknown) => T;

	constructor(
		query: string,
		bindings: Record<string, unknown>,
		parse: (value: unknown) => T,
	) {
		super(query, bindings);
		this.#parse = parse;
		this.decoder = decoderOf((value) => {
			if (!Array.isArray(value) || value.length !== 1) {
				throw new Error(
					`Expected one statement's answer, got ${Array.isArray(value) ? value.length : typeof value}`,
				);
			}
			return [parse(value[0])] as const;
		});
	}

	/**
	 * This query as a statement of the SDK's protocol, version 1, for the
	 * SDK's `execute`. See {@link Query.statement}.
	 */
	statement(): QueryStatement<T> {
		return queryStatement(this.query, this.bindings, this.#parse);
	}
}

/**
 * A Standard Schema whose output is what `parse` makes of a value, and whose
 * one issue is what `parse` threw. The SDK takes it as a call's `decoder`, and
 * fails the call with its `SurrealDecodeError` when `parse` throws.
 */
export function decoderOf<T>(
	parse: (value: unknown) => T,
): StandardSchemaV1<unknown, T> {
	return {
		"~standard": {
			version: 1,
			vendor: "surqlize",
			validate(value) {
				try {
					return { value: parse(value) };
				} catch (error) {
					return {
						issues: [
							{
								message: error instanceof Error ? error.message : String(error),
							},
						],
					};
				}
			},
		},
	};
}

type Then<Q extends { type: unknown }> = <
	TResult1 = Q["type"],
	TResult2 = never,
>(
	onFulfilled?:
		| ((value: Q["type"]) => TResult1 | PromiseLike<TResult1>)
		| undefined
		| null,
	onRejected?:
		| ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
		| undefined
		| null,
) => Promise<TResult1 | TResult2>;

/** The element type of an array result, or the result itself if not an array. */
type ResultElement<T> = T extends readonly (infer E)[] ? E : T;

/**
 * Convenience accessors hung off {@link Query.then} for reaching into a query's
 * result array without first awaiting it into a variable.
 */
type ThenAccessors<Q extends { type: unknown }> = {
	/** Execute the query and resolve to the first result, or `undefined`. */
	val(): Promise<ResultElement<Q["type"]> | undefined>;
	/**
	 * Execute the query and resolve to the result at `index`, or `undefined`.
	 * Negative indexes count from the end (e.g. `-1` is the last result).
	 */
	at(index: number): Promise<ResultElement<Q["type"]> | undefined>;
};
