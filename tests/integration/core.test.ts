/**
 * The Promise ORM over the core: each of its operations runs the core's
 * Effect with the client's `runEffect`, and the core's retries and request
 * timeout apply in `surqlize/effect` as they do in the Promise API.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { SurrealTimeoutError } from "surrealdb";
import { fn, orm, sleep, t, table } from "../../src";
import { orm as effectOrm } from "../../src/effect";
import { withTestDb } from "./setup";

const user = table("user", { name: t.string(), age: t.number() });
const slow = table("slow", { delay: t.string() });
const double = fn("double", [t.number()], t.number());

describe("the core under the Promise ORM", () => {
	const getTestDb = withTestDb({
		perTest: true,
		setup: async ({ surreal }) => {
			await surreal.query(
				"DEFINE TABLE user SCHEMALESS; DEFINE FUNCTION fn::double($n: number) { RETURN $n * 2; }; CREATE slow:1 SET delay = 600ms;",
			);
		},
	});

	test("each operation runs the core's Effect with the client's runEffect", async () => {
		const { surreal } = getTestDb();
		let runs = 0;
		const counted = new Proxy(surreal, {
			get(target, key) {
				if (key === "runEffect") {
					return (...args: Parameters<typeof target.runEffect>) => {
						runs += 1;
						return target.runEffect(...args);
					};
				}
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const db = orm(counted, user);

		await db.create("user", "ada").content({ name: "Ada", age: 36 });
		expect(runs).toBe(1);
		expect((await db.select("user")).map((row) => row.name)).toEqual(["Ada"]);
		expect(runs).toBe(2);
		const [rows] = await db.batch(db.select("user"));
		expect(rows).toHaveLength(1);
		expect(runs).toBe(3);
		expect(await db.execute(db.select("user").statement())).toHaveLength(1);
		expect(runs).toBe(4);
		expect(await db.run(double, [21])).toBe(42);
		expect(runs).toBe(5);

		// A transaction is one Effect of the core: its queries run inside it.
		const names = await db.transaction(async (tx) => {
			await tx.create("user", "grace").content({ name: "Grace", age: 45 });
			return (await tx.select("user")).map((row) => row.name).sort();
		});
		expect(names).toEqual(["Ada", "Grace"]);
		expect(runs).toBe(6);
		const tx = await db.transaction();
		await tx.create("user", "alan").content({ name: "Alan", age: 41 });
		await tx.commit();
		expect(runs).toBe(7);
		expect(await db.select("user")).toHaveLength(3);
		const cancelled = await db.transaction();
		await cancelled.create("user", "eve").content({ name: "Eve", age: 1 });
		await cancelled.cancel();
		// Seven, the select after the commit, and the cancelled transaction.
		expect(runs).toBe(9);
		expect(await db.select("user")).toHaveLength(3);
	});

	test("an aborted signal interrupts a query between its retries", async () => {
		const { surreal } = getTestDb();
		const db = orm(surreal, user);
		await db.create("user", "dup").content({ name: "Dup", age: 1 });
		let failures = 0;
		const controller = new AbortController();
		const reason = new Error("stop");
		const pending = db
			.create("user", "dup")
			.content({ name: "Dup", age: 1 })
			.retry({
				attempts: 1_000,
				retryDelay: 20,
				retryDelayMultiplier: 1,
				retryable: () => {
					failures += 1;
					return true;
				},
			})
			.signal(controller.signal)
			.execute();
		await Bun.sleep(100);
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		const after = failures;
		expect(after).toBeGreaterThan(0);
		await Bun.sleep(150);
		expect(failures).toBe(after);
	});
});

describe("the core under surqlize/effect", () => {
	const getTestDb = withTestDb({
		perTest: true,
		setup: async ({ surreal }) => {
			await surreal.query(
				"DEFINE TABLE user SCHEMALESS; CREATE slow:1 SET delay = 600ms;",
			);
		},
	});

	test(".retry() re-sends a query by its Schedule", async () => {
		const { surreal } = getTestDb();
		const db = effectOrm(user);
		await surreal.query("CREATE user:dup SET name = 'Dup', age = 1");
		let failures = 0;
		const exit = await surreal.runEffect(
			Effect.exit(
				db.execute(
					db
						.create("user", "dup")
						.content({ name: "Dup", age: 1 })
						.retry({
							attempts: 2,
							retryDelay: 1,
							retryable: () => {
								failures += 1;
								return true;
							},
						}),
				),
			),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		expect(failures).toBeGreaterThanOrEqual(2);
	});

	test(".requestTimeout() bounds a query with the SDK's deadline", async () => {
		const { surreal } = getTestDb();
		const db = effectOrm(slow);
		const exit = await surreal.runEffect(
			Effect.exit(
				db.execute(
					db
						.select("slow")
						.where((row) => sleep(row.delay))
						.requestTimeout(50),
				),
			),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		const error = Exit.isFailure(exit)
			? exit.cause.reasons.find((r) => r._tag === "Fail")
			: undefined;
		expect(error && "error" in error ? error.error : undefined).toBeInstanceOf(
			SurrealTimeoutError,
		);
	}, 15_000);
});
