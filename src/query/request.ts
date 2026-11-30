import {
	type ApiFailure,
	type ApiInvokeFields,
	type ApiOptions,
	type BatchOptions,
	type Bindings,
	type BoundQuery,
	type BufferKeysOf,
	type Capability,
	type Classifier,
	type Err,
	isTransactionConflict,
	type LiveOfOptions,
	type LiveOptions,
	type LiveQueryId,
	type NoIndexSignature,
	type Ok,
	type OnlyKeysOf,
	type QueryInput,
	type QueryOptions,
	type RecordId,
	type RunOptions,
	type Statement,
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
	type Table,
	type Tagged,
	type TransactionOptions,
	type WithoutDecoder,
} from "surrealdb";
import type {
	CallOptions,
	LiveSubscription,
	Only,
	PromiseApiAnswer,
	PromiseSession,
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
 * What the migrator sends through: SurrealQL with its bindings, and no
 * decoder, which every connection runs whatever its layer provided. A client
 * over WebSocket or over HTTP fits it, as do one with more services than the
 * capabilities, a session, and a transaction's handle.
 *
 * It restates the SDK's form of `query` without a decoder rather than naming
 * the SDK's `PromiseQueryCall`, which does not relate across `S` in either
 * direction, though the same form written out does.
 */
export interface QueryConnection {
	readonly query: <
		const O extends QueryOptions & CallOptions = QueryOptions & CallOptions,
	>(
		query: QueryInput,
		options?: WithoutDecoder &
			QueryOptions &
			CallOptions &
			O &
			NoIndexSignature<O> &
			OnlyKeysOf<O, QueryOptions & CallOptions>,
	) => PromiseLike<readonly unknown[]>;
}

/** The options of a call without a decoder: what `Options` allows, exactly. */
type Exactly<O, Options> = Options &
	CallOptions &
	O &
	NoIndexSignature<O> &
	OnlyKeysOf<O, Options & CallOptions>;

/** Work that needs no service: a value, or a tagged failure. */
type PlainWork<A> = Ok<A> | Err<Tagged>;

/**
 * The queries an {@link Orm} sends, on a connection or inside a transaction:
 * `query`, `run`, `execute` and `api`, without a decoder. Every client and
 * session fits it, whatever its layer provided, and so does a transaction's
 * handle.
 *
 * Each is written out rather than named from the SDK, whose forms check a
 * decoder's or a statement's services against the client's `S`, and so do not
 * relate across `S`. Written out without them, they do. `execute` takes a
 * statement whose binding and decoding need no service, as a surqlize query's
 * statement is: the ORM does not know what services its connection has.
 */
export interface SurrealTransactionHandle extends QueryConnection {
	readonly run: <
		const O extends RunOptions & CallOptions = RunOptions & CallOptions,
	>(
		name: string,
		args?: readonly unknown[],
		options?: WithoutDecoder & Exactly<O, RunOptions>,
	) => PromiseLike<unknown>;
	readonly execute: <Args extends readonly unknown[], A, F extends Classifier>(
		statement: Statement<Args, PlainWork<Bindings>, PlainWork<A>, F>,
		args: NoInfer<Args>,
		options?: CallOptions,
	) => PromiseLike<A>;
	readonly api: (
		options?: ApiOptions & { readonly endpoint?: false },
	) => OrmApi;
}

/** The custom API endpoints of a connection, as an {@link Orm} invokes them. */
export interface OrmApi {
	readonly invoke: <
		const O extends ApiInvokeFields & CallOptions = ApiInvokeFields,
	>(
		path: string,
		request?: ApiInvokeFields &
			CallOptions &
			WithoutDecoder &
			O &
			Only<O, ApiInvokeFields & CallOptions>,
	) => PromiseApiAnswer<O, unknown, never, ApiFailure>;
}

/**
 * A connection as an {@link Orm} keeps it: the queries of
 * {@link SurrealTransactionHandle}, and what only a session does, written out
 * as they are: live queries (`live`, `liveOf`), batches (`transaction`) and
 * interactive transactions (`withTransaction`).
 *
 * A client over WebSocket fits it, as do one on the embedded engine, one whose
 * layer provided more than the capabilities, and a session of any of them. A
 * client over HTTP does not: its `live` is the SDK's `MissingCapability`. So an
 * entry that takes it needs no `any` and no check of its own of the client's
 * `S`.
 */
export interface AnyConnection extends SurrealTransactionHandle {
	readonly live: <
		const O extends LiveOptions & CallOptions = LiveOptions & CallOptions,
	>(
		what: Table | RecordId,
		options?: WithoutDecoder & Exactly<O, LiveOptions> & BufferKeysOf<O>,
	) => PromiseLike<LiveSubscription<unknown>>;
	readonly liveOf: <
		const O extends LiveOfOptions & CallOptions = LiveOfOptions & CallOptions,
	>(
		id: LiveQueryId,
		options?: WithoutDecoder & Exactly<O, LiveOfOptions> & BufferKeysOf<O>,
	) => PromiseLike<LiveSubscription<unknown>>;
	readonly transaction: (
		queries: ReadonlyArray<string | BoundQuery>,
		options?: BatchOptions & CallOptions,
	) => PromiseLike<readonly unknown[]>;
	readonly withTransaction: <A>(
		body: (tx: SurrealTransactionHandle, signal: AbortSignal) => PromiseLike<A>,
		options?: TransactionOptions & CallOptions,
	) => PromiseLike<A>;
}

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
	/**
	 * How long to wait, in milliseconds, where `0` waits without limit. A call
	 * that runs out rejects with a `DOMException` named `TimeoutError`, whose
	 * `cause` is the SDK's `SurrealTimeoutError`.
	 */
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
	return duplicateInstall(error) ?? error;
}

/**
 * The {@link DuplicateSurrealError} for `error`, if it is the failure a
 * duplicated `surrealdb` install causes, and `undefined` otherwise.
 */
export function duplicateInstall(
	error: unknown,
): DuplicateSurrealError | undefined {
	if (
		error instanceof Error &&
		EMPTY_SUBJECT.test(error.message) &&
		!isServerFailure(error)
	) {
		return new DuplicateSurrealError({ cause: error });
	}
	return undefined;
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
