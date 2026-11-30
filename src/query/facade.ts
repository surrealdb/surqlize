/**
 * The edge of the Promise API: where an operation of the core (`./core.ts`)
 * becomes the Promise that `await query` settles.
 *
 * On a client or a session it runs with their `runEffect`, on that client's
 * own connection or that session: the SDK bounds it by the call's signal,
 * which interrupts it, and rejects with the instance it failed with. A
 * transaction's handle runs no Effect, so there the core sends through the
 * handle's own calls, and the operation runs on the default runtime, its
 * signal interrupting it as well. Either way the Promise rejects as alpha.1's
 * did: with what a build or a decode threw, a {@link DuplicateSurrealError}
 * for a duplicated `surrealdb` install, and a `TimeoutError` when the limit
 * `requestTimeout()` gave ran out.
 *
 * @module
 */
import { Cause, type Context, Deferred, Effect, Exit, Option } from "effect";
import {
	BoundQuery,
	type CallFailure,
	type Surreal,
	Surreal as SurrealService,
	type TransactionBody,
	type TransactionHandle,
	type TransactionOptions,
} from "surrealdb";
import type { CallOptions } from "surrealdb/promise";
import { OrmError } from "../error";
import {
	type AnyStatement,
	executeTransaction,
	onSurreal,
	type Port,
	unwrapped,
	wrap,
} from "./core.ts";
import {
	type AnyConnection,
	callOptions,
	duplicateInstall,
	type RequestOptions,
	type SurrealHandle,
	type SurrealTransactionHandle,
	sessionOf,
	timedOut,
} from "./request.ts";

/** A client or a session of `surrealdb/promise`: it runs an Effect on its own connection. */
interface RunsEffects {
	readonly runEffect: <A, E>(
		program: Effect.Effect<A, E, Surreal>,
		options?: CallOptions,
	) => PromiseLike<A>;
}

const runsEffects = (handle: object): handle is RunsEffects =>
	"runEffect" in handle && typeof handle.runEffect === "function";

/** A call of a Promise handle, as an Effect that fails with what it rejected with. */
const fromPromise = <A>(
	call: () => PromiseLike<A>,
): Effect.Effect<A, unknown> =>
	Effect.tryPromise({ try: () => Promise.resolve(call()), catch: (e) => e });

/**
 * The port of a handle that runs no Effect, such as a transaction's: each
 * call goes through the handle, with the call's signal and request timeout.
 */
const promisePort = (
	handle: SurrealHandle,
	call: CallOptions,
): Port<unknown, never> => ({
	query: (text, bindings) =>
		fromPromise(() =>
			handle.query(text, {
				...(bindings === undefined ? {} : { bindings }),
				...call,
			}),
		),
	batch: (query) =>
		Effect.flatMap(
			Effect.try({
				try: () => sessionOf(handle, "batch()"),
				catch: (e) => e,
			}),
			(session) => fromPromise(() => session.transaction([query], call)),
		),
	run: (name, args) => fromPromise(() => handle.run(name, args, call)),
	api: (path, request) =>
		fromPromise(() => handle.api().invoke(path, { ...call, ...request })),
	execute: <A>(statement: AnyStatement<A>, args: readonly unknown[]) =>
		fromPromise(
			// The handle's `execute` types its answer from the statement's own
			// hooks, which a port names only as `A`.
			() =>
				handle.execute(
					statement as never,
					args as never,
					call,
				) as PromiseLike<A>,
		),
});

/** The reason a Promise rejects with, read from how the operation ended. */
const rejection = (
	cause: Cause.Cause<unknown>,
	signal: AbortSignal | undefined,
): unknown => {
	const failure = Cause.findErrorOption(cause);
	if (Option.isSome(failure)) return failure.value;
	if (signal?.aborted === true) return signal.reason;
	for (const reason of cause.reasons) {
		if (Cause.isDieReason(reason)) return reason.defect;
	}
	return new DOMException("The call was interrupted.", "AbortError");
};

/** What the Promise API rejects with for `error`, as alpha.1 did. */
const facadeFailure = (error: unknown, call: CallOptions): unknown => {
	const failure = unwrapped(error);
	return timedOut(call, duplicateInstall(failure) ?? failure);
};

/**
 * Run `effect` in `context`, a transaction's, bounded by the call's signal,
 * request timeout and timeout, and settle a Promise from how it ended.
 */
const runIn = <A>(
	// biome-ignore lint/suspicious/noExplicitAny: the context of a transaction of any region
	context: Context.Context<any>,
	// biome-ignore lint/suspicious/noExplicitAny: the context provides what it needs
	effect: Effect.Effect<A, unknown, any>,
	call: CallOptions | undefined,
): Promise<A> => {
	const signal = call?.signal ?? undefined;
	const limit = call?.requestTimeout;
	const limited =
		limit === undefined
			? effect
			: SurrealService.withRequestTimeout(limit)(effect);
	const timeout = call?.timeout;
	const bounded =
		timeout === undefined
			? limited
			: Effect.timeoutOrElse(limited, {
					duration: timeout,
					orElse: () =>
						Effect.fail(
							new DOMException("The call timed out.", "TimeoutError"),
						),
				});
	return Effect.runPromiseExitWith(context)(
		bounded,
		signal === undefined ? undefined : { signal },
	).then((exit) =>
		Exit.isSuccess(exit)
			? exit.value
			: Promise.reject(rejection(exit.cause, signal)),
	);
};

/** The options of a call but its signal and its limits, for the SDK's Effect form. */
const withoutCall = <O extends object>(options: O | undefined) => {
	if (options === undefined) return {};
	const {
		signal: _signal,
		timeout: _timeout,
		requestTimeout: _limit,
		...rest
	} = options as O & CallOptions;
	return rest;
};

/** How each handle of a transaction run by the core runs an operation in it. */
const transactionRunners = new WeakMap<
	object,
	<A>(
		operation: (port: Port<unknown, never>) => Effect.Effect<A, unknown>,
		call: CallOptions,
	) => Promise<A>
>();

/**
 * The Promise handle of a transaction the core runs: each of its calls is the
 * SDK's call of `tx`, an Effect run in the transaction's context, so that it
 * goes to the transaction. It runs the core's operations there too.
 */
const transactionHandle = (
	// biome-ignore lint/suspicious/noExplicitAny: a transaction of any region
	tx: TransactionHandle<any>,
	// biome-ignore lint/suspicious/noExplicitAny: the context of a transaction of any region
	context: Context.Context<any>,
): SurrealTransactionHandle => {
	// The SDK's forms check their options' keys and decoders by type; these
	// pass them through as the Promise handle's own forms were given them.
	// biome-ignore lint/suspicious/noExplicitAny: see above
	const loose = tx as any;
	const handle: SurrealTransactionHandle = {
		query: (input, options) =>
			runIn(context, loose.query(input, withoutCall(options)), options),
		run: (name, args, options) =>
			runIn(
				context,
				loose.run(name, args ?? [], withoutCall(options)),
				options,
			),
		execute: (statement, args, options) =>
			runIn(context, loose.execute(statement, ...args), options),
		api: (options) => ({
			invoke: (path, request) =>
				runIn(
					context,
					loose.api(options).invoke(path, withoutCall(request)),
					request,
				) as never,
		}),
	};
	const port: Port<CallFailure, never> = {
		query: (text, bindings) => loose.query(new BoundQuery(text, bindings)),
		batch: () =>
			Effect.try({
				try: () => sessionOf(handle, "batch()") as never,
				catch: (e) => e as CallFailure,
			}),
		run: (name, args) => loose.run(name, args ?? []),
		api: (path, request) => loose.api().invoke(path, request),
		execute: (statement, args) => loose.execute(statement, ...args),
	};
	transactionRunners.set(handle, (operation, call) =>
		runIn(
			context,
			operation(port),
			call.signal === undefined ? undefined : { signal: call.signal },
		),
	);
	return handle;
};

/** What the body of a manual transaction fails with, so that it is cancelled. */
class CancelledTransaction extends Error {
	readonly _tag = "CancelledTransaction" as const;
	constructor() {
		super("The transaction was cancelled");
	}
}

/** A callback transaction ends with its callback: it has no commit or cancel. */
const callbackEnds = (what: "commit" | "cancel"): OrmError =>
	new OrmError(
		`${what}() cannot be called in the callback form of transaction(): the transaction commits when the callback resolves and is cancelled when it rejects.`,
	);

/** How the Promise ORM ends a transaction it was given. */
export interface TransactionControl {
	readonly commit: () => Promise<unknown>;
	readonly cancel: () => Promise<unknown>;
}

/**
 * Run a transaction of the Promise ORM on `session`: the core's
 * {@link executeTransaction}, run with the session's `runEffect`, whose body
 * runs the caller's callback with the transaction `make` gives over its
 * handle. Without a callback it is the manual form: the transaction is open
 * until the caller's `commit()` or `cancel()` ends it. A handle that runs no
 * Effect runs it with its own `withTransaction`.
 */
export function runTransaction<Tx, R>(
	session: AnyConnection,
	request: RequestOptions,
	make: (handle: SurrealTransactionHandle, control: TransactionControl) => Tx,
	callback: ((tx: Tx) => PromiseLike<R>) | undefined,
): Promise<Tx | R> {
	const call = callOptions(request);
	const runBody = <A>(
		body: (handle: SurrealTransactionHandle) => PromiseLike<A>,
	): Promise<A> => {
		if (!runsEffects(session)) {
			return Promise.resolve(session.withTransaction(body, call));
		}
		const effectBody = ((
			// biome-ignore lint/suspicious/noExplicitAny: a transaction of any region
			tx: TransactionHandle<any>,
		) =>
			// biome-ignore lint/suspicious/noExplicitAny: the context of the body, which holds its transaction
			Effect.flatMap(Effect.context<any>(), (context) =>
				Effect.tryPromise({
					try: () => Promise.resolve(body(transactionHandle(tx, context))),
					catch: wrap,
				}),
			)) as unknown as TransactionBody<A, unknown, never>;
		const options: TransactionOptions | undefined = undefined;
		return Promise.resolve(
			session.runEffect(
				executeTransaction(effectBody, options) as Effect.Effect<
					A,
					unknown,
					Surreal
				>,
				call.signal === undefined ? undefined : { signal: call.signal },
			),
		).then(undefined, (error: unknown) => {
			throw unwrapped(error);
		});
	};

	if (callback) {
		return runBody((handle) =>
			callback(
				make(handle, {
					commit: () => Promise.reject(callbackEnds("commit")),
					cancel: () => Promise.reject(callbackEnds("cancel")),
				}),
			),
		);
	}

	// The manual form: the transaction commits when its body succeeds and is
	// cancelled when it fails, so the body holds it open until `commit()` or
	// `cancel()` decides, and they wait for how it ended.
	const decision = Deferred.makeUnsafe<boolean>();
	const opened = Deferred.makeUnsafe<Tx>();
	const cancelled = new CancelledTransaction();
	const decide = (commit: boolean) =>
		Deferred.doneUnsafe(decision, Effect.succeed(commit));
	const outcome: Promise<void> = runBody((handle) => {
		Deferred.doneUnsafe(
			opened,
			Effect.succeed(
				make(handle, {
					commit: () => {
						decide(true);
						return outcome;
					},
					cancel: () => {
						decide(false);
						return outcome.catch((error: unknown) => {
							if (error !== cancelled) throw error;
						});
					},
				}),
			),
		);
		return Effect.runPromise(Deferred.await(decision)).then((commit) => {
			if (!commit) throw cancelled;
		});
	});
	return Promise.race([
		Effect.runPromise(Deferred.await(opened)),
		outcome.then((): never => {
			throw new OrmError("The transaction ended before it began");
		}),
	]);
}

/**
 * Run `operation`, an operation of the core, on `handle` as `request` asks:
 * the Promise API's one edge.
 */
export function runFacade<A>(
	handle: SurrealHandle,
	request: RequestOptions,
	operation: (port: Port<unknown, never>) => Effect.Effect<A, unknown>,
): Promise<A> {
	const call = callOptions(request);
	const fail = (error: unknown): never => {
		throw facadeFailure(error, call);
	};
	const inTransaction = transactionRunners.get(handle);
	if (inTransaction !== undefined) {
		return inTransaction(operation, call).then(undefined, fail);
	}
	if (runsEffects(handle)) {
		const { signal } = call;
		return Promise.resolve(
			handle.runEffect(
				onSurreal(operation),
				signal === undefined ? undefined : { signal },
			),
		).then(undefined, fail);
	}
	const { signal } = call;
	return Effect.runPromiseExit(
		operation(promisePort(handle, call)),
		signal === undefined ? undefined : { signal },
	).then((exit) =>
		Exit.isSuccess(exit) ? exit.value : fail(rejection(exit.cause, signal)),
	);
}
