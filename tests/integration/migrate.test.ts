import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { expr, type Orm, t, table } from "../../src";
import { Migrator } from "../../src/migrate";
import {
	applied,
	checksum,
	migrate,
	plan,
	rollback,
} from "../../src/migrator/migrate";
import { access } from "../../src/schema/ddl/entities";
import { atLeast, serverVersion } from "../helpers/db";
import { SURREALDB_4_CHANGED, testUnless, withTestDb } from "./setup";

const surreal4 = atLeast(await serverVersion(), 4, 0);

/** The answer of `INFO FOR TABLE`, as far as these tests read it. */
const TableInfo = Schema.Tuple([
	Schema.Struct({ fields: Schema.Record(Schema.String, Schema.String) }),
]);

/** The answer of `INFO FOR DB`, as far as these tests read it. */
const DbAccesses = Schema.Tuple([
	Schema.Struct({ accesses: Schema.Record(Schema.String, Schema.String) }),
]);

/** The rows of `SELECT displayName FROM account`. */
const DisplayNames = Schema.Tuple([
	Schema.Array(Schema.Struct({ displayName: Schema.String })),
]);

/** The rows of `SELECT username FROM account`. */
const Usernames = Schema.Tuple([
	Schema.Array(Schema.Struct({ username: Schema.String })),
]);

describe("Applying and reversing migrations", () => {
	const db = withTestDb({ perTest: true });

	test("plan reports changes without making them", async () => {
		const user = table("user", { name: t.string() });

		const pending = await plan(db().surreal, [user]);
		expect(pending.hasChanges).toBe(true);

		// Nothing should have been applied
		const stillPending = await plan(db().surreal, [user]);
		expect(stillPending.up).toEqual(pending.up);
	});

	test("migrate applies the change and records it", async () => {
		const user = table("user", { name: t.string() });

		const applied1 = await migrate(db().surreal, [user]);
		expect(applied1).not.toBeNull();
		expect(applied1?.up.length).toBeGreaterThan(0);
		expect(applied1?.checksum).toBe(checksum(applied1?.up ?? []));

		const [info] = await db().surreal.query("INFO FOR TABLE user;", {
			decoder: TableInfo,
		});
		expect(Object.keys(info.fields)).toContain("name");
	});

	test("migrate is a no-op once the database matches", async () => {
		const user = table("user", { name: t.string() });

		await migrate(db().surreal, [user]);
		expect(await migrate(db().surreal, [user])).toBeNull();

		// And only one migration was recorded
		expect(await applied(db().surreal)).toHaveLength(1);
	});

	test("history is returned oldest first", async () => {
		await migrate(db().surreal, [table("a", { x: t.string() })]);
		await migrate(db().surreal, [
			table("a", { x: t.string() }),
			table("b", { y: t.string() }),
		]);

		const history = await applied(db().surreal);
		expect(history).toHaveLength(2);
		expect(
			history[0]?.appliedAt.localeCompare(history[1]?.appliedAt ?? ""),
		).toBeLessThanOrEqual(0);
	});

	test("the migrations table is not mistaken for schema drift", async () => {
		const user = table("user", { name: t.string() });
		await migrate(db().surreal, [user]);

		// _migrations exists but is excluded from introspection, so a schema that
		// does not declare it must not try to drop it.
		const pending = await plan(db().surreal, [user], { removeMissing: true });
		expect(pending.up).toEqual([]);
	});

	test("rollback undoes the last migration", async () => {
		await migrate(db().surreal, [table("user", { name: t.string() })]);
		await migrate(db().surreal, [
			table("user", { name: t.string(), age: t.int() }),
		]);

		const undone = await rollback(db().surreal);
		expect(undone).not.toBeNull();

		const [info] = await db().surreal.query("INFO FOR TABLE user;", {
			decoder: TableInfo,
		});
		expect(Object.keys(info.fields)).not.toContain("age");
		expect(await applied(db().surreal)).toHaveLength(1);
	});

	test("rollback restores a field the last migration changed", async () => {
		await migrate(db().surreal, [table("user", { age: t.int() })]);
		await migrate(db().surreal, [table("user", { age: t.int().default(0) })]);
		const age = async () => {
			const [info] = await db().surreal.query("INFO FOR TABLE user;", {
				decoder: TableInfo,
			});
			return info.fields.age;
		};
		expect(await age()).toContain("DEFAULT 0");

		expect(await rollback(db().surreal)).not.toBeNull();
		expect(await age()).toContain("TYPE int");
		expect(await age()).not.toContain("DEFAULT");
		expect(await applied(db().surreal)).toHaveLength(1);
		const pending = await plan(db().surreal, [table("user", { age: t.int() })]);
		expect(pending.up).toEqual([]);
	});

	test("rollback returns null when there is no history", async () => {
		expect(await rollback(db().surreal)).toBeNull();
	});

	test("rollback refuses a migration whose record was edited", async () => {
		await migrate(db().surreal, [table("user", { name: t.string() })]);

		// Tamper with the recorded statements, leaving the checksum behind
		const history = await applied(db().surreal);
		await db().surreal.query(
			`UPDATE $id SET up = ["DEFINE TABLE tampered SCHEMAFULL;"];`,
			{ bindings: { id: history[0]?.id } },
		);

		expect(rollback(db().surreal)).rejects.toThrow(
			/modified since it was applied/,
		);
	});

	testUnless(surreal4, SURREALDB_4_CHANGED.fieldChange)(
		"a rename round-trips through migrate and rollback",
		async () => {
			await migrate(db().surreal, [table("account", { username: t.string() })]);
			await db().surreal.query("CREATE account:1 SET username = 'alice';");

			await migrate(db().surreal, [
				table("account", { displayName: t.string().was("username") }),
			]);

			const [renamed] = await db().surreal.query(
				"SELECT displayName FROM account;",
				{ decoder: DisplayNames },
			);
			expect(renamed[0]?.displayName).toBe("alice");

			await rollback(db().surreal);

			const [restored] = await db().surreal.query(
				"SELECT username FROM account;",
				{ decoder: Usernames },
			);
			expect(restored[0]?.username).toBe("alice");
		},
	);
});

describe("Access keys", () => {
	const db = withTestDb({ perTest: true });

	const KEY = "integration-signing-key-4471";
	const keyed = access("jw", { type: "JWT", key: KEY, issuerKey: KEY });
	// Declared so that the migrator manages accesses at all
	const bearer = access("grants", { type: "BEARER", for: "USER" });

	test("a key reaches the database and never the plan output or the history", async () => {
		const pending = await plan(db().surreal, [keyed]);
		expect(pending.up.join("\n")).toContain(KEY);
		expect(pending.display.join("\n")).not.toContain(KEY);

		const result = await migrate(db().surreal, [keyed]);
		expect(JSON.stringify(result)).not.toContain(KEY);

		// The key is in force, and the server does not give it back. It reports
		// '[REDACTED]' in its place, and the refusal to roll back a removal below
		// rests on that text, so it is asserted here on every server in the
		// matrix: a server that said something else would fail here, by name.
		const [info] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		expect(info.accesses.jw).toContain("DEFINE ACCESS jw");
		expect(info.accesses.jw).not.toContain(KEY);
		expect(info.accesses.jw).toContain("[REDACTED]");

		const [rows] = await db().surreal.query("SELECT * FROM _migrations;");
		expect(JSON.stringify(rows)).not.toContain(KEY);

		// And a record of it that carries no key still rolls back
		await rollback(db().surreal);
		const [after] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		expect(after.accesses).toEqual({});
	});

	test("a rollback that would restore a removed access is refused, and changes nothing", async () => {
		await migrate(db().surreal, [keyed, bearer]);

		// Two migrations recorded in the same millisecond have no order in the
		// history, and the rollback below has to find the removal last
		await Bun.sleep(5);

		// What `--remove-missing` does to an access the schema stopped declaring
		await migrate(db().surreal, [bearer], { removeMissing: true });
		const [removed] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		expect(Object.keys(removed.accesses)).toEqual(["grants"]);

		const before = await applied(db().surreal);

		// The refusal itself, not a server error that happens to name the access
		await expect(rollback(db().surreal)).rejects.toThrow(
			/cannot be rolled back.*\bjw\b/,
		);

		// Nothing was replayed: the access is still gone, so no token can be
		// signed with the text the server shows in its place
		const [after] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		expect(Object.keys(after.accesses)).toEqual(["grants"]);
		expect(await applied(db().surreal)).toEqual(before);
	});

	test("a removal recorded before the keys were hidden is refused too", async () => {
		await migrate(db().surreal, [keyed, bearer]);

		// Rewrite the history as the older code wrote it for a removal: the stored
		// text, hidden keys and all, as the way back
		const [info] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		const up = ["REMOVE ACCESS jw ON DATABASE;"];
		await db().surreal.query("DELETE _migrations;");
		await db().surreal.query("CREATE _migrations CONTENT $row;", {
			bindings: {
				row: {
					appliedAt: new Date().toISOString(),
					up,
					down: [`${info.accesses.jw};`],
					checksum: checksum(up),
				},
			},
		});
		await db().surreal.query(up.join("\n"));

		await expect(rollback(db().surreal)).rejects.toThrow(
			/cannot be rolled back.*\bjw\b/,
		);

		const [after] = await db().surreal.query("INFO FOR DB;", {
			decoder: DbAccesses,
		});
		expect(Object.keys(after.accesses)).toEqual(["grants"]);
	});
});

describe("checksum", () => {
	test("is stable for the same statements", () => {
		expect(checksum(["a", "b"])).toBe(checksum(["a", "b"]));
	});

	test("changes when the statements do", () => {
		expect(checksum(["a", "b"])).not.toBe(checksum(["a", "c"]));
	});
});

describe("The migrator's Effects on a connection", () => {
	const db = withTestDb({ perTest: true });

	test("migrate, plan, applied and rollback run over the Surreal service", async () => {
		const user = table("user", { name: t.string() });

		const recorded = await db().surreal.runEffect(Migrator.migrate([user]));
		expect(recorded?.up.some((s) => s.startsWith("DEFINE TABLE user"))).toBe(
			true,
		);

		const pending = await db().surreal.runEffect(Migrator.plan([user]));
		expect(pending.hasChanges).toBe(false);

		// The Promise API reads the history the Effect wrote, and the other way
		expect(await applied(db().surreal)).toEqual(
			await db().surreal.runEffect(Migrator.applied()),
		);

		const undone = await db().surreal.runEffect(Migrator.rollback());
		expect(undone?.checksum).toBe(recorded?.checksum ?? "none");
		expect(await db().surreal.runEffect(Migrator.applied())).toEqual([]);

		const current = await db().surreal.runEffect(Migrator.introspect());
		expect(current.tables.user).toBeUndefined();
	});
});

describe("Computed fields under migration", () => {
	const db = withTestDb({ perTest: true });

	const post = table("post", { author: t.record("user") });
	const user = (permissions = "array::distinct($this.grants)") =>
		table("user", {
			first: t.string(),
			last: t.string(),
			grants: t.array(t.string()),
		})
			.computed("permissions", t.array(t.string()), expr(permissions))
			.computed("fullName", t.string(), (row) =>
				row.first.concat(" ", row.last),
			)
			.computed("postCount", t.number(), (row, db: Orm<[typeof post]>) =>
				db
					.select("post")
					.where((p) => p.author.eq(row.id))
					.return((p) => p.id)
					.wrap()
					.len(),
			);

	/** What SurrealDB computes for the one user. */
	const Computed = Schema.Tuple([
		Schema.Array(
			Schema.Struct({
				permissions: Schema.Array(Schema.String),
				fullName: Schema.String,
				postCount: Schema.Number,
			}),
		),
	]);

	test("are created, computed, converge, change and roll back", async () => {
		await migrate(db().surreal, [user(), post]);

		const [info] = await db().surreal.query("INFO FOR TABLE user;", {
			decoder: TableInfo,
		});
		for (const name of ["permissions", "fullName", "postCount"]) {
			expect(info.fields[name]).toContain("COMPUTED");
			expect(info.fields[name]).not.toContain("TYPE");
		}

		await db().surreal.query(
			"CREATE user:ada SET first = 'Ada', last = 'Lovelace', grants = ['b', 'a', 'b']; CREATE post SET author = user:ada; CREATE post SET author = user:ada;",
		);
		const read = () =>
			db().surreal.query("SELECT permissions, fullName, postCount FROM user;", {
				decoder: Computed,
			});
		expect((await read())[0]).toEqual([
			{ permissions: ["b", "a"], fullName: "Ada Lovelace", postCount: 2 },
		]);

		expect((await plan(db().surreal, [user(), post])).up).toEqual([]);

		const changed = await plan(db().surreal, [
			user("array::sort($this.grants)"),
			post,
		]);
		expect(changed.up).toEqual([
			"DEFINE FIELD OVERWRITE permissions ON TABLE user COMPUTED array::sort($this.grants);",
		]);
		await migrate(db().surreal, [user("array::sort($this.grants)"), post]);
		expect((await read())[0][0]?.permissions).toEqual(["a", "b", "b"]);

		await rollback(db().surreal);
		expect((await read())[0][0]?.permissions).toEqual(["b", "a"]);
		expect((await plan(db().surreal, [user(), post])).up).toEqual([]);
	});

	test("a field an earlier migration defined with a type becomes computed", async () => {
		await db().surreal.query(
			"DEFINE TABLE user SCHEMAFULL; DEFINE FIELD postCount ON TABLE user TYPE number;",
		);

		await migrate(db().surreal, [user(), post]);

		const [info] = await db().surreal.query("INFO FOR TABLE user;", {
			decoder: TableInfo,
		});
		expect(info.fields.postCount).toContain("COMPUTED");
		expect((await plan(db().surreal, [user(), post])).up).toEqual([]);
	});

	test("one the schema drops is removed only under removeMissing", async () => {
		await migrate(db().surreal, [user(), post]);
		const plain = table("user", {
			first: t.string(),
			last: t.string(),
			grants: t.array(t.string()),
		});

		expect((await plan(db().surreal, [plain, post])).up).toEqual([]);
		// In the order the database reports its fields.
		expect(
			(
				await plan(db().surreal, [plain, post], { removeMissing: true })
			).up.toSorted(),
		).toEqual([
			"REMOVE FIELD fullName ON TABLE user;",
			"REMOVE FIELD permissions ON TABLE user;",
			"REMOVE FIELD postCount ON TABLE user;",
		]);
		expect(
			(await plan(db().surreal, [user(), post], { removeMissing: true })).up,
		).toEqual([]);
	});

	test("the migrator's Effects define them as the Promise API does", async () => {
		const recorded = await db().surreal.runEffect(
			Migrator.migrate([user(), post]),
		);
		expect(recorded?.up.filter((s) => s.includes(" COMPUTED ")).length).toBe(3);
		expect(
			(await db().surreal.runEffect(Migrator.plan([user(), post]))).hasChanges,
		).toBe(false);
		expect((await plan(db().surreal, [user(), post])).up).toEqual([]);
	});
});
