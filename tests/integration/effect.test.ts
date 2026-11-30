/**
 * `surqlize/effect` on the test target: queries, batches and transactions as
 * Effects, a live query as a Stream, and the failures each is typed with.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, ManagedRuntime, Stream } from "effect";
import { RecordId, type Surreal } from "surrealdb";
import { t, table } from "../../src";
import { makeStore, orm, storeChanges } from "../../src/effect";
import {
	connectSurreal,
	useFreshDatabase as freshDatabase,
	onEngine,
	surrealLayer,
	type TestCapability,
} from "../helpers/db";

const user = table("user", { name: t.string(), age: t.number() });
const db = orm(user);

/** A runtime of the test target's client, as the helpers choose it. */
const makeRuntime = (namespace: string, database: string) =>
	ManagedRuntime.make(surrealLayer({ namespace, database }));

let runtime: ReturnType<typeof makeRuntime>;
let cleanup: () => Promise<void>;

/** On a server, a fresh namespace and database, removed when the tests end. */
async function freshServerDatabase() {
	const admin = await connectSurreal();
	const { namespace, database } = await freshDatabase(admin, "effect");
	const remove = async () => {
		await admin.query(`REMOVE NAMESPACE ${namespace}`);
		await admin.close();
	};
	return { namespace, database, remove };
}

beforeAll(async () => {
	// The engine's layer is a database of its own, which no other client shares.
	const { namespace, database, remove } = onEngine
		? { namespace: "effect", database: "effect", remove: async () => {} }
		: await freshServerDatabase();
	runtime = makeRuntime(namespace, database);
	cleanup = async () => {
		await runtime.dispose();
		await remove();
	};
});

afterAll(() => cleanup());

const run = <A, E>(effect: Effect.Effect<A, E, Surreal | TestCapability>) =>
	runtime.runPromise(effect);
const exit = <A, E>(effect: Effect.Effect<A, E, Surreal | TestCapability>) =>
	runtime.runPromise(Effect.exit(effect));

describe("surqlize/effect", () => {
	test("a query is an Effect whose answer is decoded by its type", async () => {
		const created = await run(
			db.execute(db.create("user", "ada").content({ name: "Ada", age: 36 })),
		);
		expect(created).toEqual([
			{ id: new RecordId("user", "ada"), name: "Ada", age: 36 },
		]);
		const adults = await run(
			db.execute(db.select("user").where(($) => $.age.gte(18))),
		);
		expect(adults.map((row) => row.name)).toEqual(["Ada"]);
	});

	test("an awaited builder of the effect ORM is refused", async () => {
		await expect(Promise.resolve(db.select("user"))).rejects.toThrow(
			"db.execute(query)",
		);
	});

	// The record written in a batch or a transaction is read back from its
	// table: SurrealDB 3.0.5 answers `SELECT * FROM user:grace` without the
	// row's `id` when the record was written earlier in the same transaction.
	test("a batch is one request whose answers are each decoded", async () => {
		const [first, second] = await run(
			db.batch(
				db.create("user", "grace").content({ name: "Grace", age: 85 }),
				db.select("user").where(($) => $.name.eq("Grace")),
			),
		);
		expect(first[0]?.name).toBe("Grace");
		expect(second[0]?.age).toBe(85);
		expect(await run(db.batch())).toEqual([]);
	});

	test("a transaction commits when its body succeeds", async () => {
		const names = await run(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* db.execute(
						db.create("user", "linus").content({ name: "Linus", age: 20 }),
						tx,
					);
					return yield* db.execute(
						db.select("user").where(($) => $.name.eq("Linus")),
						tx,
					);
				}),
			),
		);
		expect(names[0]?.name).toBe("Linus");
		const after = await run(db.execute(db.select("user", "linus")));
		expect(after).toHaveLength(1);
	});

	// SurrealDB 3.0.x answers `SELECT * FROM user:hopper` without the row's `id`
	// when the record was written earlier in the same transaction.
	test("a record selected by its id where it was written keeps its id", async () => {
		const [, batched] = await run(
			db.batch(
				db.create("user", "hopper").content({ name: "Hopper", age: 85 }),
				db.select("user", "hopper"),
			),
		);
		expect(batched).toEqual([
			{ id: new RecordId("user", "hopper"), name: "Hopper", age: 85 },
		]);

		const inTransaction = await run(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* db.execute(db.update("user", "hopper").merge({ age: 86 }), tx);
					return yield* db.execute(db.select("user", "hopper").only(), tx);
				}),
			),
		);
		expect(inTransaction).toEqual({
			id: new RecordId("user", "hopper"),
			name: "Hopper",
			age: 86,
		});
	});

	test("a transaction is cancelled when its body fails", async () => {
		const result = await exit(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* db.execute(
						db.create("user", "ghost").content({ name: "Ghost", age: 1 }),
						tx,
					);
					return yield* Effect.fail("abandon" as const);
				}),
			),
		);
		expect(Exit.isFailure(result)).toBe(true);
		const after = await run(db.execute(db.select("user", "ghost")));
		expect(after).toEqual([]);
	});

	test("a validation failure is Surqlize's tagged error", async () => {
		const strict = db.validated();
		const tag = await run(
			strict
				.execute(
					strict
						.create("user")
						.content({ name: 1 as unknown as string, age: 1 }),
				)
				.pipe(
					Effect.map(() => "sent"),
					Effect.catchTag("ValidationError", (error) =>
						Effect.succeed(error._tag),
					),
				),
		);
		expect(tag).toBe("ValidationError");
	});

	test("a server failure is the SDK's tagged error", async () => {
		const tag = await run(
			db
				.execute(db.create("user", "ada").content({ name: "Ada", age: 36 }))
				.pipe(
					Effect.map(() => "created"),
					Effect.catchTag("SurrealAlreadyExistsError", (error) =>
						Effect.succeed(error._tag),
					),
				),
		);
		expect(tag).toBe("SurrealAlreadyExistsError");
	});

	test("an answer that does not fit the type is the SDK's SurrealDecodeError", async () => {
		const loose = table("user", { name: t.number(), age: t.number() });
		const other = orm(loose);
		const tag = await run(
			other.execute(other.select("user", "ada")).pipe(
				Effect.map(() => "decoded"),
				Effect.catchTag("SurrealDecodeError", (error) =>
					Effect.succeed(error._tag),
				),
			),
		);
		expect(tag).toBe("SurrealDecodeError");
	});

	test("a live query is a Stream of decoded events", async () => {
		const events = await run(
			Effect.gen(function* () {
				const fiber = yield* db
					.changes(db.live("user").where(($) => $.age.gte(100)))
					.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
				// Wait until the live query is registered before writing.
				yield* Effect.sleep("300 millis");
				yield* db.execute(
					db.create("user", "old").content({ name: "Old", age: 120 }),
				);
				return yield* Fiber.join(fiber);
			}),
		);
		const [event] = Array.from(events);
		expect(event?.action).toBe("CREATE");
		if (event?.action === "CREATE") {
			expect(event.value).toEqual({
				id: new RecordId("user", "old"),
				name: "Old",
				age: 120,
			});
		}
	});

	test("a live query with a projection runs by hand, and is a Stream too", async () => {
		const events = await run(
			Effect.gen(function* () {
				const fiber = yield* db
					.changes(db.live("user").return(($) => $.name))
					.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
				yield* Effect.sleep("300 millis");
				yield* db.execute(
					db.create("user", "proj").content({ name: "Proj", age: 5 }),
				);
				return yield* Fiber.join(fiber);
			}),
		);
		const [event] = Array.from(events);
		expect(event?.action === "CREATE" ? event.value : undefined).toBe("Proj");
	});

	test("a store on the program's client gives its changes as a Stream", async () => {
		const snapshots = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* makeStore(db);
					return yield* storeChanges(store.query("user")).pipe(
						Stream.filter((snapshot) => snapshot.status === "success"),
						Stream.take(1),
						Stream.runCollect,
					);
				}),
			),
		);
		const [snapshot] = Array.from(snapshots);
		const names =
			snapshot?.status === "success"
				? snapshot.data.map((row) => row.name)
				: [];
		expect(names).toContain("Ada");
		// Leaving the scope let go of the store, and not of the connection.
		const after = await run(db.execute(db.select("user", "ada")));
		expect(after).toHaveLength(1);
	});
});
