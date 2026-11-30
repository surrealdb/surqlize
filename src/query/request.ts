import {
	type Capability,
	isTransactionConflict,
	SurrealAlreadyExistsError,
	SurrealConfigurationError,
	SurrealNotAllowedError,
	SurrealNotFoundError,
	SurrealQueryError,
	SurrealSerializationError,
	SurrealServerConnectionError,
	SurrealServerInternalError,
	SurrealThrownError,
	SurrealTimeoutError,
	SurrealValidationError,
} from "surrealdb";
import type {
	CallOptions,
	PromiseQueryable,
	PromiseSession,
	PromiseSessionHandle,
	SurrealClient,
} from "surrealdb/promise";
import { DuplicateSurrealError, OrmError } from "../error";

/**
 * The SDK handle Surqlize sends its queries through: a client from
 * `SurrealClient.connect`, or a session that its `newSession()` or a session's
 * `fork()` gives. Both come from `surrealdb/promise`.
 *
 * `S` is what the client's layer provided: the capabilities of its transport,
 * and any other service. A client over WebSocket has every capability; one
 * over HTTP has neither live queries, sessions nor interactive transactions.
 */
export type SurrealConnection<S = Capability.All> =
	| SurrealClient<S>
	| PromiseSession<S>;

/**
 * In place of a connection that lacks capabilities an entry needs. Nothing
 * fits it, so the call does not compile, and the message names what is
 * missing.
 */
export interface MissingCapability<C> {
	readonly "~surqlize/missing capability": C;
}

/** Nothing when `S` holds every capability of `C`, and what is missing otherwise. */
export type Needs<S, C> = [C] extends [S]
	? unknown
	: MissingCapability<Exclude<C, S>>;

/**
 * What an {@link Orm} needs of its connection: live queries, and interactive
 * transactions for `transaction()`. A client over WebSocket has them, and so
 * does a session of one; a client over HTTP does not.
 */
export type OrmCapability = Capability.Live | Capability.Transactions;

/**
 * A connection whatever its layer provided, as Surqlize keeps it once an entry
 * has checked what it needs, and as the migrator takes it: it sends only
 * `query`, which every connection has. The SDK's `S` is invariant, so a client
 * whose layer provided more than the capabilities, such as one over a test
 * transport, is not a `SurrealConnection` of fewer: `any` is the one argument
 * that every `S` fits. A session's handle is named too, as the compiler relates
 * it to a session of `any` only through its own type.
 */
export type AnyConnection =
	// biome-ignore lint/suspicious/noExplicitAny: every client's `S` fits; each entry checks what it needs with `Needs`
	SurrealConnection<any> | PromiseSessionHandle<any>;

/**
 * The handle `withTransaction` gives its body: the queries of a session, run
 * inside the transaction. A {@link Transaction} sends its queries through it.
 */
// biome-ignore lint/suspicious/noExplicitAny: the queries of any connection's transaction; see `AnyConnection`
export type SurrealTransactionHandle = PromiseQueryable<any>;

/** What an {@link Orm} sends through: a connection, or a transaction's handle. */
export type SurrealHandle = AnyConnection | SurrealTransactionHandle;

/**
 * The connection behind `handle`, for what only a session can do: batches,
 * transactions and live queries. A transaction's handle cannot do them.
 */
export function sessionOf(handle: SurrealHandle, what: string): AnyConnection {
	if ("withTransaction" in handle) return handle;
	throw new OrmError(
		`${what} cannot be used inside a transaction. Run it on the ORM instead.`,
	);
}

/** Request options of `outer`, such as an ORM's signal, with those of `inner`. */
export function mergeRequest(
	outer: RequestOptions,
	inner: RequestOptions,
): RequestOptions {
	if (!outer.signals?.length) return inner;
	return {
		...inner,
		signals: [...outer.signals, ...(inner.signals ?? [])],
	};
}

/**
 * How {@link Query.retry} re-sends a query that failed because of a
 * transaction conflict. The SDK never sends a call twice, so Surqlize does it.
 */
export type RetryOptions = {
	/** How many times to send the query again. Defaults to 5. */
	readonly attempts?: number;
	/** The wait before the first retry, in milliseconds. Defaults to 100. */
	readonly retryDelay?: number;
	/** What each wait is multiplied by for the next. Defaults to 2. */
	readonly retryDelayMultiplier?: number;
	/** The longest wait, in milliseconds. Defaults to 2000. */
	readonly retryDelayMax?: number;
	/**
	 * Whether `error` is worth retrying. Defaults to the SDK's
	 * `isTransactionConflict`, which reads the structured conflict SurrealDB
	 * 3.1.0 and later report.
	 */
	readonly retryable?: (error: unknown) => boolean;
};

/** `true` for the default {@link RetryOptions}, `false` for none. */
export type RetryValue = boolean | RetryOptions;

/**
 * Client-side options that the SDK applies when it sends a query. They concern
 * how long and how hard the client waits for the answer, not what the server
 * executes — unlike the `TIMEOUT` clause that `.timeout()` renders.
 */
export type RequestOptions = {
	readonly signals?: readonly AbortSignal[];
	readonly requestTimeout?: number;
	readonly retry?: RetryValue;
};

/**
 * Add a signal to `options`. Signals combine: the request is abandoned when any
 * of them aborts. A missing signal changes nothing, as in the SDK.
 */
export function addSignal(
	options: RequestOptions,
	signal: AbortSignal | undefined,
): RequestOptions {
	if (!signal) return options;
	return { ...options, signals: [...(options.signals ?? []), signal] };
}

/**
 * The SDK's call options for `options`: one signal that aborts when any of
 * them does, and the request timeout, where `0` waits without limit.
 */
export function callOptions(options: RequestOptions): CallOptions {
	const signals = options.signals ?? [];
	const signal =
		signals.length === 0
			? undefined
			: signals.length === 1
				? signals[0]
				: AbortSignal.any([...signals]);
	const requestTimeout =
		options.requestTimeout === undefined
			? undefined
			: options.requestTimeout === 0
				? "none"
				: options.requestTimeout;
	return {
		...(signal ? { signal } : {}),
		...(requestTimeout !== undefined ? { requestTimeout } : {}),
	};
}

const RETRY_DEFAULTS = {
	attempts: 5,
	retryDelay: 100,
	retryDelayMultiplier: 2,
	retryDelayMax: 2000,
	retryable: isTransactionConflict,
} satisfies Required<RetryOptions>;

/** The retry options `value` stands for, or `undefined` for none. */
export function retryOptions(
	value: RetryValue | undefined,
): Required<RetryOptions> | undefined {
	if (value === undefined || value === false) return undefined;
	if (value === true) return RETRY_DEFAULTS;
	return { ...RETRY_DEFAULTS, ...value };
}

function wait(milliseconds: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, milliseconds);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Run `send` with the SDK's call options for `options`, and send it again
 * with backoff while it fails in a way `options.retry` says is retryable.
 */
export async function sendWith<T>(
	options: RequestOptions,
	send: (call: CallOptions) => PromiseLike<T>,
): Promise<T> {
	const call = callOptions(options);
	const retry = retryOptions(options.retry);
	let delay = retry?.retryDelay ?? 0;
	for (let attempt = 0; ; attempt++) {
		try {
			return await send(call);
		} catch (failure) {
			const error = timedOut(call, failure);
			if (!retry || attempt >= retry.attempts || !retry.retryable(error)) {
				throw error;
			}
			await wait(delay, call.signal);
			delay = Math.min(delay * retry.retryDelayMultiplier, retry.retryDelayMax);
		}
	}
}

/**
 * The failure of a call that ran out of the limit `requestTimeout()` gave it,
 * as the `TimeoutError` Surqlize gives up with: a `DOMException` of that name,
 * as the SDK's own `timeout` of a call rejects with. The SDK's
 * `SurrealTimeoutError`, which says whether the call was sent, is its `cause`.
 * Any other failure comes back as it was, and so does a timeout of the
 * connection's own limit, which `requestTimeout()` did not set.
 */
function timedOut(call: CallOptions, failure: unknown): unknown {
	const limit = call.requestTimeout;
	if (
		!(failure instanceof SurrealTimeoutError) ||
		limit === undefined ||
		limit === "none"
	)
		return failure;
	const error = new DOMException(
		`The server did not answer within ${typeof limit === "number" ? `${limit}ms` : String(limit)}.`,
		"TimeoutError",
	);
	Object.defineProperty(error, "cause", {
		value: failure,
		configurable: true,
		writable: true,
	});
	return error;
}

/** The server's ten kinds of failure: the request reached it and it refused. */
const SERVER_FAILURES = [
	SurrealValidationError,
	SurrealConfigurationError,
	SurrealThrownError,
	SurrealQueryError,
	SurrealSerializationError,
	SurrealNotAllowedError,
	SurrealNotFoundError,
	SurrealAlreadyExistsError,
	SurrealServerConnectionError,
	SurrealServerInternalError,
];

export const isServerFailure = (error: unknown): boolean =>
	SERVER_FAILURES.some((failure) => error instanceof failure);

/**
 * What the server says when a subject was encoded as an empty object, which is
 * what an SDK does with a `Table` it does not recognise.
 */
const EMPTY_SUBJECT = /Cannot execute \w+ statement using value:\s*\{\s*\}/;

/**
 * Turn the failure a duplicated `surrealdb` install causes into a
 * {@link DuplicateSurrealError} that names the cause. Any other error comes
 * back as it was. The server's message alone is not enough to blame
 * duplication, so it is paired with the error not being one of the classes of
 * the `surrealdb` Surqlize imports: a connection made by another copy fails
 * with that copy's classes.
 */
export function diagnoseSdkError(
	_connection: SurrealHandle,
	error: unknown,
): unknown {
	if (
		error instanceof Error &&
		EMPTY_SUBJECT.test(error.message) &&
		!isServerFailure(error)
	) {
		return new DuplicateSurrealError({ cause: error });
	}
	return error;
}

/** Await `run`, translating a duplicate-install failure with {@link diagnoseSdkError}. */
export async function withSdkDiagnosis<T>(
	connection: SurrealHandle,
	run: () => PromiseLike<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		throw diagnoseSdkError(connection, error);
	}
}
