import { Cause, Effect, Stream, SubscriptionRef } from "effect";
import type { LiveMessage } from "../query/live";
import { setNow } from "./state";

/**
 * What a {@link QueryStore} holds. A new object is produced whenever it
 * changes and the same object is returned until then, as
 * `useSyncExternalStore` and similar bindings require.
 *
 * - `loading`: the first result has not arrived.
 * - `success`: `data` is the current result. `stale` is `true` while the
 *   connection is down, so `data` may be missing changes made in the meantime;
 *   it is refreshed when the connection returns.
 * - `error`: loading failed, or the live subscription was killed. Call
 *   {@link QueryStore.refetch} to try again.
 */
export type StoreSnapshot<T> =
	| { readonly status: "loading" }
	| {
			readonly status: "success";
			readonly data: readonly T[];
			readonly stale: boolean;
	  }
	| { readonly status: "error"; readonly error: unknown };

/** How a store learns what changed: apply each notification, or ask again. */
export type StoreMode = "direct" | "refetch";

/** The connection events a store reacts to. */
export type ConnectionSignal = "connected" | "disconnected";

export type QueryStoreDeps<T> = {
	/** The table the query reads, to know which writes concern it. */
	table?: string;
	/**
	 * `direct`: every notification carries the full record, so it is applied to
	 * the result as it is. Only valid when the result is every record of the
	 * table. `refetch`: the result may depend on a filter, an order or a
	 * projection, so any change to the table runs the query again.
	 *
	 * A live query with a `WHERE` sends nothing when an update makes a record
	 * stop matching, so a filtered result cannot be kept up to date from its
	 * notifications; the store subscribes to the whole table instead.
	 */
	mode: StoreMode;
	/** Run the query and return its rows. */
	fetch(): Promise<T[]>;
	/** Subscribe to every change of the table. Resolves to a function that stops. */
	live(handler: (message: LiveMessage<T>) => void): Promise<() => void>;
	/** The identity of a record, to apply a notification to the right row. */
	keyOf(row: T): string;
	/** The identity of the record a notification is about. */
	keyOfId(id: unknown): string;
	/** Order the rows of a `direct` result. Rows are otherwise in arrival order. */
	sort?: (a: T, b: T) => number;
	/** Tell the store when the connection drops and returns. */
	onConnection?(listener: (signal: ConnectionSignal) => void): () => void;
	/**
	 * Writes that have been made locally and not yet accepted. They are shown on
	 * top of what the database says, so a change appears at once.
	 */
	overlay?: {
		/**
		 * `rows` with the pending writes applied. `insert` is whether a pending
		 * create may add a row: not when the result is filtered, as the store
		 * cannot tell whether the new record would match.
		 */
		apply(rows: T[], insert: boolean): T[];
		/** Call `listener` when the pending writes change. */
		subscribe(listener: () => void): () => void;
	};
	/**
	 * Whether a whole record, as the database returned it, belongs to the result:
	 * `true`, `false`, or `undefined` when that cannot be told. Only for `refetch`
	 * queries that are a plain filter.
	 */
	membership?: (row: T) => boolean | undefined;
	/** Whether a record that comes back from a write may be added to a `refetch` result. */
	insertable?: boolean;
	/** Called once the store has no subscribers and has shut down. */
	onDispose?(): void;
	/**
	 * Called once, as the store is made, with a function that stops it at once,
	 * whether or not anything is still subscribed. For `Store.dispose()` only: a
	 * store otherwise stops itself when the last subscriber leaves.
	 */
	registerStop?(stop: () => void): void;
	/** How long to keep running after the last subscriber leaves. */
	idleMs: number;
	/** How long to wait for further changes before running a `refetch` query again. */
	debounceMs: number;
};

/**
 * How a {@link QueryStore} reads and watches its query, as Effects: the core's
 * form of {@link QueryStoreDeps}' `fetch` and `live`, which the store made by
 * {@link Store.query} gives.
 */
export type QueryStoreSources<T> = {
	/** Run the query: its rows. */
	readonly fetch: Effect.Effect<T[], unknown>;
	/** Subscribe to every change of the table: a function that stops. */
	live(
		handler: (message: LiveMessage<T>) => void,
	): Effect.Effect<() => void, unknown>;
};

/** What a {@link QueryStore} is given beside how it reads and watches its query. */
export type QueryStoreSettings<T> = Omit<QueryStoreDeps<T>, "fetch" | "live">;

/** The Effects of the Promise functions of `deps`. A Promise is what a caller gives. */
const sourcesOf = <T>(deps: QueryStoreDeps<T>): QueryStoreSources<T> => ({
	fetch: Effect.tryPromise({
		try: () => deps.fetch(),
		catch: (error) => error,
	}),
	live: (handler) =>
		Effect.tryPromise({
			try: () => deps.live(handler),
			catch: (error) => error,
		}),
});

const LOADING: StoreSnapshot<never> = Object.freeze({ status: "loading" });

/**
 * A live view of a query, shaped for `useSyncExternalStore`: `subscribe` and
 * `getSnapshot`. Created through {@link Store.query}, which shares one store
 * between everything that asks for the same query.
 *
 * It starts with its first subscriber and stops shortly after the last one
 * leaves, so a component that unmounts and mounts again straight away (React
 * StrictMode does this) does not tear down and set up the live query.
 */
export class QueryStore<T> {
	/** The snapshot: a new one is set whenever it changes. */
	readonly #state: SubscriptionRef.SubscriptionRef<StoreSnapshot<T>> =
		Effect.runSync(SubscriptionRef.make<StoreSnapshot<T>>(LOADING));
	readonly #listeners = new Set<() => void>();
	readonly #rows = new Map<string, T>();
	readonly #sources: QueryStoreSources<T>;

	#running = false;
	/** The live query could not be registered, so the store is not running. */
	#failedToStart = false;
	#stopLive: (() => void) | undefined;
	#stopConnection: (() => void) | undefined;
	#stopOverlay: (() => void) | undefined;
	/** The last result of a `refetch` query, before pending writes are applied. */
	#base: T[] = [];
	#idle: ReturnType<typeof setTimeout> | undefined;
	#debounce: ReturnType<typeof setTimeout> | undefined;

	/** Notifications received while a load is in flight, applied once it ends. */
	#buffer: LiveMessage<T>[] | undefined;
	#loading = false;
	#dirty = false;
	#stale = false;
	/** Distinguishes a load that was superseded by a restart. */
	#epoch = 0;

	readonly #deps: QueryStoreSettings<T>;

	/** A store over `deps`, whose `fetch` and `live` are Promises. */
	constructor(deps: QueryStoreDeps<T>);
	/** A store whose query is read and watched by the Effects of `sources`. */
	constructor(deps: QueryStoreSettings<T>, sources: QueryStoreSources<T>);
	constructor(
		deps: QueryStoreSettings<T> | QueryStoreDeps<T>,
		sources?: QueryStoreSources<T>,
	) {
		this.#deps = deps;
		this.#sources = sources ?? sourcesOf(deps as QueryStoreDeps<T>);
		deps.registerStop?.(() => this.#stop());
	}

	/** The table this query reads. */
	get table(): string | undefined {
		return this.#deps.table;
	}

	/** Subscribe to changes of the snapshot. Returns a function that unsubscribes. */
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		clearTimeout(this.#idle);
		this.#idle = undefined;
		if (!this.#running) Effect.runFork(this.#start());
		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) this.#scheduleStop();
		};
	};

	/** The current snapshot. The same object is returned until something changes. */
	getSnapshot = (): StoreSnapshot<T> => SubscriptionRef.getUnsafe(this.#state);

	/**
	 * The snapshots, as a `Stream`: the current one, then each new one. Running
	 * it subscribes, which starts the query; ending it unsubscribes, and the
	 * query stops once nothing else holds it.
	 */
	readonly changes: Stream.Stream<StoreSnapshot<T>> = Stream.unwrap(
		Effect.as(
			Effect.acquireRelease(
				Effect.sync(() => this.subscribe(() => {})),
				(unsubscribe) => Effect.sync(unsubscribe),
			),
			SubscriptionRef.changes(this.#state),
		),
	);

	/**
	 * Run the query again now and replace the result with what it returns. A
	 * query that failed to start has no live subscription yet, so it is started
	 * again instead.
	 */
	refetch(): Promise<void> {
		return Effect.runPromise(this.refetchEffect);
	}

	/** {@link refetch}, as an Effect. */
	get refetchEffect(): Effect.Effect<void> {
		return Effect.suspend(() =>
			this.#failedToStart ? this.#start() : this.#load(),
		);
	}

	#publish(next: StoreSnapshot<T>): void {
		setNow(this.#state, next);
		for (const listener of [...this.#listeners]) listener();
	}

	/** Publish the result, with the pending writes applied on top of it. */
	#publishView(): void {
		const direct = this.#deps.mode === "direct";
		let data = direct ? [...this.#rows.values()] : [...this.#base];
		if (this.#deps.overlay) data = this.#deps.overlay.apply(data, direct);
		if (direct && this.#deps.sort) data.sort(this.#deps.sort);
		this.#publish(
			Object.freeze({
				status: "success",
				data: Object.freeze(data),
				stale: this.#stale,
			}),
		);
	}

	/**
	 * The database accepted a write: record its result in the base, so that the
	 * view does not change when the write leaves the pending ones. The caller
	 * removes the write next, which publishes.
	 *
	 * The result is a whole table row. A `refetch` query that is not a plain
	 * filter may select or compute other columns, so a row it holds keeps its
	 * keys: the result updates the keys the row has and adds none.
	 */
	acknowledge(change: { key: string; row?: unknown }): void {
		if (change.row === undefined) {
			this.#rows.delete(change.key);
			this.#base = this.#base.filter((r) => this.#deps.keyOf(r) !== change.key);
			return;
		}
		const row = change.row as T;
		if (this.#deps.mode === "direct") {
			this.#rows.set(change.key, row);
			return;
		}
		// A filtered result: the row belongs in it only if it passes the filter.
		const member = this.#deps.membership?.(row);
		const present = this.#base.some((r) => this.#deps.keyOf(r) === change.key);
		if (member === false) {
			this.#base = this.#base.filter((r) => this.#deps.keyOf(r) !== change.key);
		} else if (present) {
			this.#base = this.#base.map((r) =>
				this.#deps.keyOf(r) === change.key ? this.#accepted(r, row) : r,
			);
		} else if (member === true && this.#deps.insertable) {
			this.#base = [...this.#base, row];
		}
	}

	/** The row `held` becomes when the database accepts a write that returned `row`. */
	#accepted(held: T, row: T): T {
		// The rows of a plain filter are whole table rows, so the result replaces them.
		if (this.#deps.membership) return row;
		const kept = Object.assign(
			Object.create(Object.getPrototypeOf(held)),
			held,
		);
		for (const key of Object.keys(row as object)) {
			if (Object.hasOwn(held as object, key)) {
				kept[key] = (row as Record<string, unknown>)[key];
			}
		}
		return kept;
	}

	#start(): Effect.Effect<void> {
		return Effect.suspend(() => {
			this.#running = true;
			this.#failedToStart = false;
			const epoch = ++this.#epoch;
			// Notifications that arrive before the first result are kept and applied on
			// top of it, so a change made while the query runs is not lost.
			this.#buffer = [];
			return this.#sources
				.live((message) => this.#onMessage(message))
				.pipe(
					Effect.flatMap((stop) => {
						if (!this.#running || epoch !== this.#epoch) {
							stop();
							return Effect.void;
						}
						this.#stopLive = stop;
						this.#stopConnection = this.#deps.onConnection?.((signal) =>
							this.#onConnection(signal),
						);
						this.#stopOverlay = this.#deps.overlay?.subscribe(() => {
							if (this.getSnapshot().status === "success") this.#publishView();
						});
						return this.#load();
					}),
					Effect.catchCause((cause) =>
						Effect.sync(() => {
							if (epoch !== this.#epoch) return;
							// Nothing was registered, so the store is not running: the next
							// subscriber, or refetch(), starts it over.
							this.#running = false;
							this.#failedToStart = true;
							this.#buffer = undefined;
							this.#publish(
								Object.freeze({ status: "error", error: Cause.squash(cause) }),
							);
						}),
					),
				);
		});
	}

	#load(): Effect.Effect<void> {
		return Effect.suspend(() => {
			if (this.#loading) {
				// A load is running; run once more when it ends so nothing is missed.
				this.#dirty = true;
				return Effect.void;
			}
			this.#loading = true;
			const epoch = this.#epoch;
			/** One read: whether to read again, for a change that came meanwhile. */
			const read = Effect.suspend(() => {
				this.#dirty = false;
				this.#buffer ??= [];
				return Effect.map(this.#sources.fetch, (rows) => {
					if (epoch !== this.#epoch || !this.#running) return false;
					this.#accept(rows);
					return this.#dirty && this.#running;
				});
			});
			const reads: Effect.Effect<void, unknown> = Effect.flatMap(
				read,
				(again) => (again ? reads : Effect.void),
			);
			return reads.pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() => {
						if (epoch === this.#epoch) this.#failLoad(Cause.squash(cause));
					}),
				),
				Effect.ensuring(
					Effect.sync(() => {
						this.#loading = false;
					}),
				),
			);
		});
	}

	/** Make `rows` the result, with the notifications that arrived while it was read on top. */
	#accept(rows: T[]): void {
		const buffered = this.#buffer ?? [];
		this.#buffer = undefined;
		this.#stale = false;
		if (this.#deps.mode === "refetch") {
			this.#base = rows;
			this.#publishView();
			return;
		}
		this.#rows.clear();
		for (const row of rows) this.#rows.set(this.#deps.keyOf(row), row);
		for (const message of buffered) this.#apply(message);
		this.#publishView();
	}

	#failLoad(error: unknown): void {
		this.#buffer = undefined;
		// A refresh that fails keeps the data it has; only a first load is an error.
		if (this.getSnapshot().status === "success") this.#publishStale(true);
		else this.#publish(Object.freeze({ status: "error", error }));
	}

	#publishStale(stale: boolean): void {
		this.#stale = stale;
		const snapshot = this.getSnapshot();
		if (snapshot.status !== "success") return;
		if (snapshot.stale === stale) return;
		this.#publish(Object.freeze({ ...snapshot, stale }));
	}

	#onMessage(message: LiveMessage<T>): void {
		if (message.action === "KILLED") {
			this.#publish(
				Object.freeze({
					status: "error",
					error: new Error("The live subscription was killed by the server"),
				}),
			);
			return;
		}
		if (this.#deps.mode === "refetch") {
			this.#scheduleRefetch();
		} else if (this.#buffer) {
			this.#buffer.push(message);
		} else {
			this.#apply(message);
			this.#publishView();
		}
	}

	#apply(message: LiveMessage<T>): void {
		if (message.action === "KILLED") return;
		const key = this.#deps.keyOfId(message.recordId);
		if (message.action === "DELETE") this.#rows.delete(key);
		else this.#rows.set(key, message.value);
	}

	#scheduleRefetch(): void {
		if (this.#loading) {
			this.#dirty = true;
			return;
		}
		clearTimeout(this.#debounce);
		this.#debounce = setTimeout(() => {
			this.#debounce = undefined;
			Effect.runFork(this.#load());
		}, this.#deps.debounceMs);
	}

	#onConnection(signal: ConnectionSignal): void {
		if (signal === "disconnected") {
			this.#publishStale(true);
		} else if (this.#stale) {
			// Changes made while the connection was down were not delivered, so the
			// result is read again rather than assumed to be current.
			this.#buffer = [];
			Effect.runFork(this.#load());
		}
	}

	#scheduleStop(): void {
		clearTimeout(this.#idle);
		this.#idle = setTimeout(() => this.#stop(), this.#deps.idleMs);
	}

	#stop(): void {
		clearTimeout(this.#idle);
		this.#idle = undefined;
		this.#running = false;
		this.#failedToStart = false;
		this.#epoch++;
		clearTimeout(this.#debounce);
		this.#debounce = undefined;
		this.#stopLive?.();
		this.#stopLive = undefined;
		this.#stopConnection?.();
		this.#stopConnection = undefined;
		this.#stopOverlay?.();
		this.#stopOverlay = undefined;
		this.#base = [];
		this.#rows.clear();
		this.#buffer = undefined;
		this.#loading = false;
		this.#dirty = false;
		this.#stale = false;
		setNow(this.#state, LOADING);
		this.#deps.onDispose?.();
	}
}
