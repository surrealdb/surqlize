import { Deferred, Effect, Exit, type Stream, SubscriptionRef } from "effect";
import { decode, encode } from "./codec";
import { setNow } from "./state";

/** One write waiting to be sent. */
export type OutboxOp = {
	table: string;
	/** The id part of the record id, such as `"a1"` in `task:a1`. */
	id: unknown;
	kind: "create" | "update" | "delete";
	/** The fields to write; none for a delete. */
	data?: Record<string, unknown>;
};

/** Where pending writes are kept, so that they survive a reload. */
export interface OutboxStorage {
	/** Every stored write, in any order. */
	load(): Promise<ReadonlyArray<{ seq: number; payload: string }>>;
	/** Store a write, or replace the one with this `seq`. */
	put(seq: number, payload: string): Promise<void>;
	remove(seq: number): Promise<void>;
}

/** Pending writes kept in memory only: lost with the page, but works everywhere. */
export function memoryStorage(): OutboxStorage {
	const entries = new Map<number, string>();
	return {
		load: () =>
			Promise.resolve([...entries].map(([seq, payload]) => ({ seq, payload }))),
		put: (seq, payload) => {
			entries.set(seq, payload);
			return Promise.resolve();
		},
		remove: (seq) => {
			entries.delete(seq);
			return Promise.resolve();
		},
	};
}

/**
 * Pending writes kept in IndexedDB, so they are still there after a reload and
 * are sent when the store next starts. Needs a browser (or a runtime with an
 * `indexedDB` global).
 */
export function indexedDbStorage(name = "surqlize-outbox"): OutboxStorage {
	const STORE = "ops";

	/** The result of an IndexedDB request, once it has one. */
	const result = <R>(request: () => IDBRequest<R>): Effect.Effect<R, unknown> =>
		Effect.callback<R, unknown>((resume) => {
			const sent = request();
			sent.onsuccess = () => resume(Effect.succeed(sent.result));
			sent.onerror = () => resume(Effect.fail(sent.error));
		});

	// The database is opened once, by the first call that needs it.
	const open = Effect.runSync(
		Effect.cached(
			result(() => {
				const request = indexedDB.open(name, 1);
				request.onupgradeneeded = () => request.result.createObjectStore(STORE);
				return request;
			}),
		),
	);

	const run = <R>(
		mode: IDBTransactionMode,
		work: (store: IDBObjectStore) => IDBRequest<R>,
	): Effect.Effect<R, unknown> =>
		Effect.flatMap(open, (db) =>
			result(() => work(db.transaction(STORE, mode).objectStore(STORE))),
		);

	const load = Effect.flatMap(open, (db) =>
		Effect.callback<{ seq: number; payload: string }[], unknown>((resume) => {
			const out: { seq: number; payload: string }[] = [];
			const request = db
				.transaction(STORE, "readonly")
				.objectStore(STORE)
				.openCursor();
			request.onsuccess = () => {
				const cursor = request.result;
				if (!cursor) return resume(Effect.succeed(out));
				out.push({ seq: Number(cursor.key), payload: String(cursor.value) });
				cursor.continue();
			};
			request.onerror = () => resume(Effect.fail(request.error));
		}),
	);

	return {
		load: () => Effect.runPromise(load),
		put: (seq, payload) =>
			Effect.runPromise(
				Effect.asVoid(run("readwrite", (s) => s.put(payload, seq))),
			),
		remove: (seq) =>
			Effect.runPromise(Effect.asVoid(run("readwrite", (s) => s.delete(seq)))),
	};
}

/** `storage`'s Promise, as an Effect that fails with what it rejects with. */
const stored = <A>(call: () => Promise<A>): Effect.Effect<A, unknown> =>
	Effect.tryPromise({ try: call, catch: (error) => error });

/** What {@link Outbox} needs from the store that owns it. */
export type OutboxDeps = {
	storage: OutboxStorage;
	/**
	 * Send a write to the database: the stored record, if there is one. An
	 * Effect, or a Promise that resolves to it.
	 */
	send(op: OutboxOp): Effect.Effect<unknown, unknown> | PromiseLike<unknown>;
	/** Called with the result of a write the database accepted, before it leaves the outbox. */
	acknowledge(op: OutboxOp, row: unknown): void;
	/** Whether an error means the write was refused, so that retrying cannot help. */
	isPermanent(error: unknown): boolean;
	/** Whether the connection is up. Without a signal, assumed to be. */
	isOnline(): boolean;
	/** Called once a write has been queued and stored, before it is sent. */
	onWrite?(): void;
	/** The first and the longest wait before sending again after a failed attempt. */
	retry: { minMs: number; maxMs: number };
};

type Entry = {
	seq: number;
	op: OutboxOp;
	inFlight: boolean;
	/** The callers waiting for the write to settle. */
	waiters: Deferred.Deferred<unknown, unknown>[];
};

/**
 * Writes that have been made locally and not yet accepted by the database, in
 * order. A write stays here until the database accepts or refuses it:
 * a connection problem keeps it queued to be sent again, a refusal removes it
 * and rejects it.
 *
 * Writes to the same record that have not been sent yet are merged into one,
 * so editing a field a hundred times offline sends one write.
 */
export class Outbox {
	#entries: Entry[] = [];
	#counter = 0;
	/** The writes waiting to be sent: a new array whenever they change. */
	readonly #state: SubscriptionRef.SubscriptionRef<readonly OutboxOp[]> =
		Effect.runSync(
			SubscriptionRef.make<readonly OutboxOp[]>(Object.freeze([])),
		);
	readonly #listeners = new Set<() => void>();
	#flushing = false;
	#disposed = false;
	#loaded = false;
	/** Done once the writes of an earlier session have been loaded, or that failed. */
	readonly #loading = Deferred.makeUnsafe<void, unknown>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#attempt = 0;
	/** Resolves once the writes of an earlier session have been loaded. */
	readonly ready: Promise<void>;

	constructor(private readonly deps: OutboxDeps) {
		this.ready = Effect.runPromise(Deferred.await(this.#loading));
		Effect.runFork(this.#load());
	}

	/** The writes waiting to be sent, oldest first. The same array until it changes. */
	getSnapshot = (): readonly OutboxOp[] =>
		SubscriptionRef.getUnsafe(this.#state);

	/** The writes waiting to be sent, as a `Stream`: those now, then each change. */
	get changes(): Stream.Stream<readonly OutboxOp[]> {
		return SubscriptionRef.changes(this.#state);
	}

	/** Subscribe to changes of the waiting writes. */
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	/** The pending writes to one table, in the order they were made. */
	forTable(table: string): OutboxOp[] {
		return this.#entries.filter((e) => e.op.table === table).map((e) => e.op);
	}

	/**
	 * Queue a write. Resolves with the stored record once the database accepted
	 * it, and rejects if it refused it, or if the write cannot be stored.
	 */
	enqueue(op: OutboxOp): Promise<unknown> {
		return Effect.runPromise(this.enqueueEffect(op));
	}

	/** {@link enqueue}, as an Effect. */
	enqueueEffect(op: OutboxOp): Effect.Effect<unknown, unknown> {
		// Once the earlier session's writes are loaded, a write is applied
		// synchronously, so it shows before the call returns.
		if (!this.#loaded) {
			return Effect.andThen(Deferred.await(this.#loading), () =>
				this.enqueueEffect(op),
			);
		}
		const waiter = Deferred.makeUnsafe<unknown, unknown>();
		const target = this.#mergeTarget(op);
		const previous = target?.op;
		const next: OutboxOp = target
			? { ...target.op, data: { ...target.op.data, ...op.data } }
			: { ...op };
		// Encoded before anything is queued: a write the codec cannot store throws
		// here, which rejects it with nothing shown and nothing left to be sent.
		let payload: string;
		try {
			payload = encode(next);
		} catch (error) {
			return Effect.fail(error);
		}
		let entry: Entry;
		if (target) {
			target.op = next;
			target.waiters.push(waiter);
			entry = target;
		} else {
			entry = {
				seq: ++this.#counter,
				op: next,
				inFlight: false,
				waiters: [waiter],
			};
			this.#entries.push(entry);
		}
		// The write is visible straight away; it is stored before it is sent.
		this.#changed();
		Effect.runFork(
			stored(() => this.deps.storage.put(entry.seq, payload)).pipe(
				Effect.match({
					onSuccess: () => {
						this.deps.onWrite?.();
						Effect.runFork(this.flushEffect);
					},
					onFailure: (error) => {
						if (previous) {
							entry.op = previous;
							entry.waiters = entry.waiters.filter((w) => w !== waiter);
						} else {
							this.#entries = this.#entries.filter((e) => e !== entry);
						}
						this.#changed();
						Deferred.doneUnsafe(waiter, Exit.fail(error));
					},
				}),
			),
		);
		return Deferred.await(waiter);
	}

	/**
	 * The unsent write an update can be folded into: the latest write to the same
	 * record, if it has not been sent and is not a delete. Writes to other
	 * records in between do not matter, as each record is written in order.
	 */
	#mergeTarget(op: OutboxOp): Entry | undefined {
		if (op.kind !== "update") return undefined;
		for (let i = this.#entries.length - 1; i >= 0; i--) {
			const entry = this.#entries[i] as Entry;
			if (entry.op.table !== op.table || !sameId(entry.op.id, op.id)) continue;
			return entry.inFlight || entry.op.kind === "delete" ? undefined : entry;
		}
		return undefined;
	}

	#load(): Effect.Effect<void> {
		return stored(() => this.deps.storage.load()).pipe(
			Effect.flatMap((stored) =>
				Effect.try({
					try: () => {
						const sorted = [...stored].sort((a, b) => a.seq - b.seq);
						this.#counter = sorted.at(-1)?.seq ?? 0;
						this.#entries = sorted.map(({ seq, payload }) => ({
							seq,
							op: decode(payload) as OutboxOp,
							inFlight: false,
							waiters: [],
						}));
						this.#loaded = true;
						this.#changed();
					},
					catch: (error) => error,
				}),
			),
			Effect.exit,
			Effect.flatMap((exit) =>
				Effect.sync(() => {
					// The loaded writes start on their way before a write that waited for
					// them is queued.
					if (Exit.isSuccess(exit)) Effect.runFork(this.flushEffect);
					Deferred.doneUnsafe(this.#loading, exit);
				}),
			),
		);
	}

	#changed(): void {
		setNow(this.#state, Object.freeze(this.#entries.map((e) => e.op)));
		for (const listener of [...this.#listeners]) listener();
	}

	/**
	 * Send the waiting writes, oldest first, until one cannot be sent for want of
	 * a connection. Safe to call at any time; only one run happens at once. Does
	 * nothing once the outbox is disposed.
	 */
	flush(): Promise<void> {
		return Effect.runPromise(this.flushEffect);
	}

	/** {@link flush}, as an Effect. */
	get flushEffect(): Effect.Effect<void> {
		return Effect.suspend(() => {
			if (this.#flushing || this.#disposed) return Effect.void;
			this.#flushing = true;
			clearTimeout(this.#timer);
			this.#timer = undefined;
			const sending: Effect.Effect<void> = Effect.suspend(() =>
				!this.#disposed && this.#entries.length > 0 && this.deps.isOnline()
					? Effect.flatMap(this.#sendFirst(), (more) =>
							more ? sending : Effect.void,
						)
					: Effect.void,
			);
			return Effect.ensuring(
				sending,
				Effect.sync(() => {
					this.#flushing = false;
				}),
			);
		});
	}

	/** Send the oldest write. Succeeds with whether to carry on with the next. */
	#sendFirst(): Effect.Effect<boolean> {
		return Effect.suspend(() => {
			const entry = this.#entries[0] as Entry;
			entry.inFlight = true;
			const send = Effect.suspend(() => {
				const sent = this.deps.send(entry.op);
				return Effect.isEffect(sent)
					? (sent as Effect.Effect<unknown, unknown>)
					: Effect.tryPromise({ try: () => sent, catch: (error) => error });
			});
			return send.pipe(
				Effect.flatMap((row) =>
					Effect.try({
						try: () => {
							this.deps.acknowledge(entry.op, row);
							return row;
						},
						catch: (error) => error,
					}),
				),
				Effect.matchEffect({
					onSuccess: (row) =>
						Effect.map(this.#finish(entry, Exit.succeed(row)), () => {
							this.#attempt = 0;
							return true;
						}),
					onFailure: (error) => {
						entry.inFlight = false;
						if (this.deps.isPermanent(error)) {
							return Effect.as(this.#finish(entry, Exit.fail(error)), true);
						}
						this.#scheduleRetry();
						return Effect.succeed(false);
					},
				}),
			);
		});
	}

	#finish(
		entry: Entry,
		outcome: Exit.Exit<unknown, unknown>,
	): Effect.Effect<void> {
		return Effect.suspend(() => {
			this.#entries = this.#entries.filter((e) => e !== entry);
			return Effect.map(
				Effect.ignore(stored(() => this.deps.storage.remove(entry.seq))),
				() => {
					this.#changed();
					for (const waiter of entry.waiters)
						Deferred.doneUnsafe(waiter, outcome);
				},
			);
		});
	}

	#scheduleRetry(): void {
		if (this.#disposed) return;
		const { minMs, maxMs } = this.deps.retry;
		const wait = Math.min(maxMs, minMs * 2 ** this.#attempt++);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			Effect.runFork(this.flushEffect);
		}, wait);
	}

	/**
	 * Stop sending, for good. A write that is on its way still ends as the
	 * database answers, but nothing is sent after it, and a failed one is not
	 * tried again. Writes stay in storage and are sent when a store starts again.
	 */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}

const sameId = (a: unknown, b: unknown): boolean => encode(a) === encode(b);
