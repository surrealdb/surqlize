import { describe, expect, test } from "bun:test";
import { seedTestData } from "../helpers/db";
import { withTestDb } from "./setup";

/**
 * ORDER BY with a field-path callback must render a bare idiom, which SurrealDB
 * accepts. `$this.first` is rejected by the server for any field.
 */
describe("orderBy with a field-path callback", () => {
	const getTestDb = withTestDb({
		setup: async ({ surreal }) => {
			await seedTestData(surreal);
		},
	});

	// Seeded users: Alice Smith (30), Bob Jones (25), Charlie Brown (35).
	const lastNames = (rows: { name: { last: string } }[]) =>
		rows.map((r) => r.name.last);

	test("a top-level field callback sorts like the string form", async () => {
		const { db } = getTestDb();
		const byCallback = await db
			.select("user")
			.orderBy((u) => u.age, "DESC")
			.execute();
		const byString = await db.select("user").orderBy("age", "DESC").execute();

		expect(byCallback.map((r) => r.age)).toEqual([35, 30, 25]);
		expect(byCallback.map((r) => r.age)).toEqual(byString.map((r) => r.age));
	});

	test("a nested field callback sorts by the nested field", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy((u) => u.name.last, "ASC")
			.execute();

		expect(lastNames(rows)).toEqual(["Brown", "Jones", "Smith"]);
	});

	test("the README form (user => user.name.last) sorts on the server", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy((user) => user.name.last, "DESC")
			.execute();

		expect(lastNames(rows)).toEqual(["Smith", "Jones", "Brown"]);
	});

	test("the object form still sorts on the nested field", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy({ name: { last: "asc" } })
			.execute();

		expect(lastNames(rows)).toEqual(["Brown", "Jones", "Smith"]);
	});

	test("a field callback combines with a second sort key", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy((u) => u.name.first, "ASC")
			.orderBy((u) => u.age, "DESC")
			.execute();

		expect(rows.map((r) => r.name.first)).toEqual(["Alice", "Bob", "Charlie"]);
	});
});

/**
 * A sorted query that returns an object selects each sort key under an alias
 * and omits it again: SurrealDB 3.0.x refuses ORDER BY on `SELECT VALUE { … }`,
 * and 3.0 to 3.2 refuse a field list that does not select the sort key.
 */
describe("orderBy beside a returned object", () => {
	const getTestDb = withTestDb({
		setup: async ({ surreal }) => {
			await seedTestData(surreal);
		},
	});

	test("sorts by a field the object selects", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.where((u) => u.age.gt(0))
			.orderBy("age")
			.return((u) => ({ email: u.email, age: u.age }));

		expect(rows.map((r) => r.age)).toEqual([25, 30, 35]);
		expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["age", "email"]);
	});

	test("sorts by a field the object does not select, and returns only the object", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy((u) => u.name.last, "DESC")
			.return((u) => ({ email: u.email }));

		expect(rows).toEqual([
			{ email: "alice@example.com" },
			{ email: "bob@example.com" },
			{ email: "charlie@example.com" },
		]);
	});

	test("sorts by the stored field when the object renames it", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.return((u) => ({ years: u.age }))
			.orderByNumeric("age", "DESC")
			.limit(2);

		expect(rows).toEqual([{ years: 35 }, { years: 30 }]);
	});

	test("sorts by an expression", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("user")
			.orderBy((u) => u.email.len(), "DESC")
			.return((u) => ({ first: u.name.first }));

		expect(rows.map((r) => r.first)).toEqual(["Charlie", "Alice", "Bob"]);
	});

	test("sorts what it fetches", async () => {
		const { db } = getTestDb();
		const rows = await db
			.select("post")
			.fetch("author")
			.orderBy("title", "DESC")
			.return((p) => ({ title: p.title, author: p.author }));

		expect(rows.map((r) => [r.title, r.author.name.first])).toEqual([
			["Second Post", "Bob"],
			["First Post", "Alice"],
		]);
	});
});
