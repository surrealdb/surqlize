import type { Effect } from "effect";
import type { BoundQuery } from "surrealdb";
import type { DisplayContext } from "../utils/display.ts";
import { displayContext } from "../utils/display.ts";
import { __display } from "../utils/workable.ts";
import type { Query } from "./abstract.ts";
import { batchText, executeBatch, planBatch } from "./core.ts";
import { runFacade } from "./facade.ts";
import {
	addSignal,
	type RequestOptions,
	type RetryValue,
	type SurrealHandle,
} from "./request.ts";

/**
 * Maps a tuple of Query types to a tuple of their inferred result types.
 */
// biome-ignore lint/suspicious/noExplicitAny: required for generic constraint flexibility
export type BatchResult<Q extends Query<any, any>[]> = {
	[K in keyof Q]: Q[K] extends Query<infer _C, infer T> ? T["infer"] : never;
};

/**
 * A batch of queries that is sent to the server in a single request and applied
 * atomically: either every statement takes effect or none does. It is executed
 * with the SDK's stateless `transaction()`, so it also works over HTTP.
 *
 * Because it is a single request, a batch is safe to replay. Use
 * {@link BatchQuery.retry} to re-send it when it fails because of a conflict with
 * a concurrent transaction.
 */
// biome-ignore lint/suspicious/noExplicitAny: required for generic constraint flexibility
export class BatchQuery<Q extends Query<any, any>[]> {
	constructor(
		private readonly surreal: SurrealHandle,
		private readonly queries: Q,
		private readonly options: RequestOptions = {},
	) {}

	[__display](inp: DisplayContext): string {
		return batchText(this.queries, inp);
	}

	toString(): string {
		const ctx = displayContext();
		return this[__display](ctx);
	}

	[Symbol.toStringTag] = "BatchQuery";

	/** A copy of this batch with different request options. */
	private withOptions(options: RequestOptions): BatchQuery<Q> {
		return new BatchQuery(this.surreal, this.queries, options);
	}

	/**
	 * Abandon the batch when `signal` aborts. Calling this more than once
	 * combines the signals.
	 *
	 * Aborting means "stop waiting", and nothing more: the batch is a single
	 * request that the server may carry on to run, so **it may or may not have
	 * been committed**.
	 */
	signal(signal: AbortSignal | undefined): BatchQuery<Q> {
		return this.withOptions(addSignal(this.options, signal));
	}

	/**
	 * Give up on the batch with a `TimeoutError` if the server has not answered
	 * within `milliseconds` (per attempt, when retrying), overriding the
	 * connection's `requestTimeout`. Pass `0` to wait without limit. As for
	 * {@link BatchQuery.signal}, the batch may or may not have been committed.
	 *
	 * The batch then rejects with a `DOMException` named `TimeoutError`, whose
	 * `cause` is the SDK's `SurrealTimeoutError`, as a query does.
	 */
	requestTimeout(milliseconds: number): BatchQuery<Q> {
		return this.withOptions({ ...this.options, requestTimeout: milliseconds });
	}

	/**
	 * Re-send the whole batch when it fails because of a conflict with a
	 * concurrent transaction, with backoff. Without it a batch is sent once; pass
	 * options to tune the retries, or `false` to turn them off.
	 *
	 * Conflicts are recognised from the structured `TransactionConflict` error
	 * that SurrealDB 3.1.0 and later report. For earlier servers, pass a
	 * `retryable` predicate.
	 */
	retry(options: RetryValue = true): BatchQuery<Q> {
		return this.withOptions({ ...this.options, retry: options });
	}

	/**
	 * What the batch sends and how its answers are read, without sending it:
	 * the one query of its statements, or `undefined` for an empty batch, and
	 * the parser of each statement's answer. It checks the input of each query
	 * first, and throws as `execute` does. `surqlize/effect` sends it too.
	 */
	prepare(): {
		readonly query: BoundQuery | undefined;
		readonly parse: (index: number, value: unknown) => unknown;
		readonly size: number;
	} {
		return planBatch(this.queries);
	}

	/**
	 * Send the batch and return the answer of each query: the core's Effect of
	 * it, run on the ORM's client or session. The SDK wraps the statements in
	 * BEGIN/COMMIT itself and answers once per statement, and each query here
	 * is exactly one statement. An empty batch sends nothing.
	 */
	execute(): Promise<BatchResult<Q>> {
		return runFacade(
			this.surreal,
			this.options,
			(port) =>
				executeBatch(this.queries, port, this.options) as Effect.Effect<
					BatchResult<Q>,
					unknown
				>,
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: intentional for Promise-like behavior
	get then() {
		return <TResult1 = BatchResult<Q>, TResult2 = never>(
			onFulfilled?:
				| ((value: BatchResult<Q>) => TResult1 | PromiseLike<TResult1>)
				| undefined
				| null,
			onRejected?:
				| ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
				| undefined
				| null,
		): Promise<TResult1 | TResult2> => {
			return this.execute().then(onFulfilled, onRejected);
		};
	}

	catch<TResult = never>(
		onRejected?:
			| ((reason: unknown) => TResult | PromiseLike<TResult>)
			| null
			| undefined,
	): Promise<BatchResult<Q> | TResult> {
		return this.then(undefined, onRejected);
	}

	finally(
		onFinally?: (() => void) | null | undefined,
	): Promise<BatchResult<Q>> {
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
}
