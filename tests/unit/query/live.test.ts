import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Scope, Stream } from "effect";
import {
	type LiveHandle,
	LiveQueryId,
	RecordId,
	Surreal,
	SurrealLiveClosedError,
	SurrealNotFoundError,
	Table,
} from "surrealdb";
import {
	__display,
	and,
	displayContext,
	type LiveRegistration,
	LiveSubscription,
	OrmError,
	or,
	orm,
	type SurrealConnection,
	t,
	table,
} from "../../../src";

describe("LIVE SELECT queries", () => {
	const user = table("user", {
		name: t.object({
			first: t.string(),
			last: t.string(),
		}),
		age: t.number(),
		email: t.string(),
		tags: t.array(t.string()),
	});

	const post = table("post", {
		title: t.string(),
		body: t.string(),
		author: t.record("user"),
	});

	const db = orm({} as SurrealConnection, user, post);

	test("generates basic LIVE SELECT", () => {
		const query = db.live("user");
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT * FROM");
		expect(Object.values(ctx.variables)).toContainEqual(new Table("user"));
	});

	test("a record subject selects its table and filters by id", () => {
		const query = db.live(new RecordId("user", "n1"));
		const ctx = displayContext();
		const sql = query[__display](ctx);

		expect(sql).toMatch(/^LIVE SELECT \* FROM \$\w+ WHERE id = \$\w+$/);
		expect(Object.values(ctx.variables)).toContainEqual(new Table("user"));
		expect(Object.values(ctx.variables)).toContainEqual(
			new RecordId("user", "n1"),
		);
	});

	test("a record subject combined with a where() keeps both conditions", () => {
		const query = db.live("user", "n1").where(($this) => $this.age.gt(18));
		const sql = query[__display](displayContext());

		expect(sql).toMatch(/WHERE id = \$\w+ AND \(\$this\.age > \$\w+\)$/);
	});

	test("generates LIVE SELECT with WHERE", () => {
		const query = db.live("user").where(($this) => $this.age.gt(18));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT * FROM");
		expect(result).toContain("WHERE");
		expect(result).toContain(">");
	});

	test("generates LIVE SELECT DIFF", () => {
		const query = db.live("user").diff();
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT DIFF FROM");
	});

	test("generates LIVE SELECT with VALUE projection via return", () => {
		const query = db.live("user").return(($this) => ({
			name: $this.name,
			email: $this.email,
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT VALUE");
		expect(result).toContain("email");
	});

	test("generates LIVE SELECT with FETCH", () => {
		const query = db.live("post").fetch("author");
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT * FROM");
		expect(result).toContain("FETCH author");
	});

	test("combines WHERE and FETCH", () => {
		const query = db
			.live("post")
			.where(($this) => $this.title.contains("hello"))
			.fetch("author");
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("LIVE SELECT * FROM");
		expect(result).toContain("WHERE");
		expect(result).toContain("FETCH author");
	});

	test("does not emit clauses unsupported by LIVE SELECT", () => {
		const query = db.live("user").where(($this) => $this.age.gte(18));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).not.toContain("LIMIT");
		expect(result).not.toContain("START");
		expect(result).not.toContain("ORDER BY");
		expect(result).not.toContain("GROUP");
	});
});

describe("LIVE SELECT with a match or KNN predicate", () => {
	// SurrealDB accepts a match or KNN predicate in a LIVE SELECT filter, but at
	// the top of the filter it never causes a notification, alone or inside
	// and(), or() and not(). One inside a subquery did deliver on 3.2.3, the
	// only version it was seen on, so every position is refused rather than
	// relied on.
	const doc = table("doc", {
		title: t.string(),
		body: t.string(),
		embedding: t.array(t.number()),
		"a@@b": t.string(),
	});

	const db = orm({} as SurrealConnection, doc);

	test("a full-text match in the callback form is refused", () => {
		expect(() => db.live("doc").where((d) => d.body.search("rust"))).toThrow(
			OrmError,
		);
		expect(() => db.live("doc").where((d) => d.body.search("rust"))).toThrow(
			/live/i,
		);
	});

	test("a numbered full-text match is refused", () => {
		expect(() => db.live("doc").where((d) => d.body.search("rust", 1))).toThrow(
			OrmError,
		);
	});

	test("a full-text match in the object form is refused", () => {
		expect(() => db.live("doc").where({ body: { search: "rust" } })).toThrow(
			OrmError,
		);
	});

	test("a KNN predicate is refused, whichever form it takes", () => {
		expect(() =>
			db
				.live("doc")
				.where((d) => d.embedding.knn([1, 0, 0], 2, { metric: "COSINE" })),
		).toThrow(OrmError);
		expect(() =>
			db.live("doc").where((d) => d.embedding.knn([1, 0, 0], 2, { ef: 40 })),
		).toThrow(OrmError);
	});

	test("a predicate nested in and(), or() and not() is refused", () => {
		expect(() =>
			db.live("doc").where((d) => and(d.title.eq("x"), d.body.search("rust"))),
		).toThrow(OrmError);
		expect(() =>
			db.live("doc").where((d) => or(d.title.eq("x"), d.body.search("rust"))),
		).toThrow(OrmError);
		expect(() =>
			db.live("doc").where((d) => d.body.search("rust").not()),
		).toThrow(OrmError);
		expect(() =>
			db.live("doc").where({ not: { body: { search: "rust" } } }),
		).toThrow(OrmError);
	});

	test("a predicate inside a subquery is refused too", () => {
		expect(() =>
			db.live("doc").where((d) =>
				d.id.inside(
					db
						.select("doc")
						.where((o) => o.body.search("rust"))
						.return((o) => o.id),
				),
			),
		).toThrow(OrmError);
		expect(() =>
			db.live("doc").where((d) =>
				d.id.inside(
					db
						.select("doc")
						.where((o) => o.embedding.knn([1, 0, 0], 1, { ef: 40 }))
						.return((o) => o.id),
				),
			),
		).toThrow(OrmError);
	});

	test("the error says what is known about each position", () => {
		const refused = () => db.live("doc").where((d) => d.body.search("rust"));

		// At the top of the filter a predicate never causes a notification, alone
		// or inside and(), or() and not(). One inside a subquery did deliver on
		// 3.2.3, so the text may not claim that it never does.
		expect(refused).toThrow(
			/top of the filter, alone or inside and\(\), or\(\) and not\(\), it never causes a notification/,
		);
		expect(refused).toThrow(/subquery it did deliver on 3\.2\.3.*refused/);
	});

	test("a predicate added by a later where() is refused", () => {
		const base = db.live("doc").where((d) => d.title.eq("x"));

		expect(() => base.where((d) => d.body.search("rust"))).toThrow(OrmError);
	});

	test("a plain condition is still accepted", () => {
		expect(() => db.live("doc").where((d) => d.title.eq("x"))).not.toThrow();
		expect(() => db.live("doc").where({ title: "x" })).not.toThrow();
	});

	test("an operator's text inside a bound value or an escaped name is not a predicate", () => {
		expect(() =>
			db.live("doc").where((d) => d.body.eq("rust @@ typescript <|2,3|>")),
		).not.toThrow();
		expect(() => db.live("doc").where((d) => d["a@@b"].eq("x"))).not.toThrow();
	});

	test("a refused where() leaves the query it was called on unchanged", () => {
		const base = db.live("doc");

		expect(() => base.where((d) => d.body.search("rust"))).toThrow();
		expect(base[__display](displayContext())).not.toContain("WHERE");
	});
});

describe("LIVE SELECT registration", () => {
	const user = table("user", { name: t.string() });

	/**
	 * A session whose managed `live()` settles as given. The ORM runs the core
	 * through the session's `runEffect`, so it runs the program with a `Surreal`
	 * service whose `live` does that, and holds the query in the program's scope.
	 */
	function liveSession(outcome: () => Promise<unknown>) {
		const surreal = {
			live: () =>
				Effect.flatMap(
					Effect.tryPromise({ try: outcome, catch: (error) => error }),
					(opened) => {
						const { handle, scope } = opened as LiveRegistration;
						return Effect.as(
							Effect.addFinalizer(() => Scope.close(scope, Exit.void)),
							handle,
						);
					},
				),
		} as unknown as Surreal["Service"];
		return {
			live: () => Promise.reject(new Error("unused")),
			withTransaction: () => Promise.reject(new Error("unused")),
			runEffect: (program: Effect.Effect<unknown, unknown, Surreal>) =>
				Effect.runPromise(
					program.pipe(
						Effect.provideService(Surreal, surreal),
						Effect.catchCause((cause) => Effect.fail(Cause.squash(cause))),
					),
				),
		} as unknown as SurrealConnection;
	}

	/** A registered query as the core gives it, yielding `events` and then `end`. */
	function sdkSubscription(
		events: unknown[],
		end?: unknown,
		kill: () => Promise<void> = () => Promise.resolve(),
		stream?: Stream.Stream<never, unknown>,
	): LiveRegistration {
		const scope = Effect.runSync(Scope.make());
		Effect.runSync(
			Scope.addFinalizer(
				scope,
				Effect.promise(() => kill()),
			),
		);
		const id = LiveQueryId("q1");
		const handle = {
			id: { current: Effect.succeed(id), changes: Stream.make(id) },
			events:
				stream ??
				Stream.concat(
					Stream.fromIterable(events),
					end === undefined ? Stream.empty : Stream.fail(end),
				),
		} as unknown as LiveHandle<unknown, unknown>;
		return { handle, scope };
	}

	const notFound = () =>
		new SurrealNotFoundError({
			code: -32000,
			message: "The table 'user' does not exist",
			details: undefined,
			statement: undefined,
		});

	test("registers through the core on the session's runEffect, and kill() closes its scope", async () => {
		const steps: string[] = [];
		const id = LiveQueryId("q1");
		const surreal = {
			live: () =>
				Effect.acquireRelease(
					Effect.sync(() => {
						steps.push("registered");
						return {
							id: { current: Effect.succeed(id), changes: Stream.make(id) },
							events: Stream.never,
						};
					}),
					() => Effect.sync(() => steps.push("killed")),
				),
		} as unknown as Surreal["Service"];
		// A session with no Promise `live`: only the core can register the query.
		const session = {
			withTransaction: () => Promise.reject(new Error("unused")),
			runEffect: (program: Effect.Effect<unknown, unknown, Surreal>) =>
				Effect.runPromise(
					program.pipe(Effect.provideService(Surreal, surreal)),
				),
		} as unknown as SurrealConnection;

		const sub = await orm(session, user).live("user");
		expect(sub.id).toBe(id);
		expect(steps).toEqual(["registered"]);

		await sub.kill();
		expect(steps).toEqual(["registered", "killed"]);
		expect(sub.isAlive).toBe(false);
	});

	test("rejects with the server's error", async () => {
		const error = notFound();
		const db = orm(
			liveSession(() => Promise.reject(error)),
			user,
		);

		await expect(db.live("user").execute()).rejects.toBe(error);
	});

	test("surfaces the cause of a closed live query, not the SDK's wrapper", async () => {
		const cause = notFound();
		const db = orm(
			liveSession(() =>
				Promise.reject(new SurrealLiveClosedError({ reason: "killed", cause })),
			),
			user,
		);

		await expect(db.live("user").execute()).rejects.toBe(cause);
	});

	test("rethrows an error that is not a wrapped registration failure as it is", async () => {
		const error = new Error("something else");
		const db = orm(
			liveSession(() => Promise.reject(error)),
			user,
		);

		await expect(db.live("user").execute()).rejects.toBe(error);
	});

	test("a managed subscription has the id the SDK gives", async () => {
		const db = orm(
			liveSession(() => Promise.resolve(sdkSubscription([]))),
			user,
		);

		const sub = await db.live("user");
		expect(sub.id).toBe(LiveQueryId("q1"));
		expect(sub.isManaged).toBe(true);
		expect(sub.isAlive).toBe(true);
	});

	test("events become messages, and a restart's gap is skipped", async () => {
		const id = new RecordId("user", "a");
		const sub = new LiveSubscription(
			sdkSubscription([
				{ action: "CREATE", id, value: { name: "a" } },
				{ action: "GAP" },
				{ action: "DELETE", id, value: { name: "a" } },
			]),
			(value) => value,
			LiveQueryId("q1"),
			true,
		);
		const seen: unknown[] = [];
		for await (const message of sub) seen.push(message);

		expect(seen).toEqual([
			{ action: "CREATE", recordId: id, value: { name: "a" } },
			{ action: "DELETE", recordId: id, value: { name: "a" } },
		]);
		expect(sub.isAlive).toBe(false);
	});

	test("stop() does not leave an unhandled rejection when kill() fails", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const inner = sdkSubscription([], undefined, () =>
				Promise.reject(new Error("connection is gone")),
			);
			const db = orm(
				liveSession(() => Promise.resolve(inner)),
				user,
			);

			const stop = await db.live("user").subscribe(() => {});
			stop();
			// Let the rejected promise reach the runtime's unhandled-rejection check.
			await new Promise((resolve) => setTimeout(resolve, 25));

			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	/** A subscription the server killed: its loop ends with `SurrealLiveClosedError`. */
	const killed = () =>
		sdkSubscription(
			[],
			new SurrealLiveClosedError({ reason: "killed", cause: undefined }),
		);

	test("subscribe() on a killed subscription raises no unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const sub = new LiveSubscription(
				killed(),
				(value) => value,
				LiveQueryId("q1"),
				true,
			);
			const seen: unknown[] = [];
			sub.subscribe((message) => seen.push(message));
			await new Promise((resolve) => setTimeout(resolve, 25));

			expect(unhandled).toEqual([]);
			expect(seen).toEqual([{ action: "KILLED" }]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("a subscription the server killed ends with a KILLED message", async () => {
		const sub = new LiveSubscription(
			killed(),
			(value) => value,
			LiveQueryId("q1"),
			true,
		);
		const seen: unknown[] = [];
		for await (const message of sub) seen.push(message);

		expect(seen).toEqual([{ action: "KILLED" }]);
		expect(sub.isAlive).toBe(false);
		// Once it is over, nothing more is delivered.
		for await (const message of sub) seen.push(message);
		expect(seen).toHaveLength(1);
	});

	test("kill() with a handler still subscribed raises nothing", async () => {
		const scheduled: (() => void)[] = [];
		const original = globalThis.queueMicrotask;
		globalThis.queueMicrotask = (callback) => {
			scheduled.push(callback);
		};
		try {
			let interrupt: (error: unknown) => void = () => {};
			const inner = sdkSubscription(
				[],
				undefined,
				async () => interrupt(new Error("The call was interrupted.")),
				Stream.fromEffect(
					Effect.callback<never, unknown>((resume) => {
						interrupt = (error) => resume(Effect.fail(error));
					}),
				),
			);
			const sub = new LiveSubscription(
				inner,
				(value) => value,
				LiveQueryId("q1"),
				true,
			);
			sub.subscribe(() => {});
			await new Promise((resolve) => setTimeout(resolve, 5));
			await sub.kill();
			await new Promise((resolve) => setTimeout(resolve, 25));

			expect(scheduled).toEqual([]);
			expect(sub.isAlive).toBe(false);
		} finally {
			globalThis.queueMicrotask = original;
		}
	});

	test("a query that is not restarted ends quietly with its connection", async () => {
		const sub = new LiveSubscription(
			sdkSubscription(
				[],
				new SurrealLiveClosedError({
					reason: "disconnected",
					cause: undefined,
				}),
			),
			(value) => value,
			LiveQueryId("q1"),
			false,
		);
		const seen: unknown[] = [];
		for await (const message of sub) seen.push(message);

		expect(seen).toEqual([]);
		expect(sub.isAlive).toBe(false);
	});

	test("an error from a live stream is rethrown, not dropped", async () => {
		// Only a stream that ends or is killed is expected to fail quietly. A failure
		// while the subscription is alive is a real error, so it is rethrown as an
		// uncaught exception, as an EventEmitter 'error' is with no listener.
		const error = new Error("stream broke");
		// The rethrow is scheduled with queueMicrotask. Capture it, rather than letting
		// it fail this test as an uncaught exception, and check what it throws.
		const scheduled: (() => void)[] = [];
		const original = globalThis.queueMicrotask;
		globalThis.queueMicrotask = (callback) => {
			scheduled.push(callback);
		};
		try {
			new LiveSubscription(
				sdkSubscription([], error),
				(value) => value,
				LiveQueryId("q1"),
				true,
			).subscribe(() => {});
			await new Promise((resolve) => setTimeout(resolve, 25));

			expect(scheduled).toHaveLength(1);
			let thrown: unknown;
			try {
				scheduled[0]!();
			} catch (caught) {
				thrown = caught;
			}
			expect(thrown).toBe(error);
		} finally {
			globalThis.queueMicrotask = original;
		}
	});
});
