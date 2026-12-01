import { describe, expect, test } from "bun:test";
import {
	type Bindings,
	err,
	ok,
	RecordId,
	SurrealAlreadyExistsError,
	statement,
} from "surrealdb";
import { QueryDecodeError, TypeParseError } from "../../src";
import { withTestDb } from "./setup";

const alice = {
	name: { first: "Alice", last: "Smith" },
	age: 30,
	email: "alice@example.com",
	created: new Date("2024-01-01T00:00:00Z"),
	updated: new Date("2024-01-01T00:00:00Z"),
};

const bob = {
	...alice,
	name: { first: "Bob", last: "Jones" },
	age: 17,
	email: "bob@example.com",
};

/** What a promise rejected with. */
async function rejection(promise: PromiseLike<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

describe("a query as a statement of the SDK's protocol", () => {
	const getTestDb = withTestDb({
		perTest: true,
		setup: async ({ db }) => {
			await db.create("user", "alice").content(alice);
			await db.create("user", "bob").content(bob);
		},
	});

	test("a select runs through the SDK's execute and answers as `await` does", async () => {
		const { db, surreal } = getTestDb();
		const query = db.select("user").orderBy("age", "DESC");
		const stmt = query.statement();

		expect(stmt["~surrealdb/statement"]).toBe(1);
		const viaSdk = await surreal.execute(stmt, []);
		const viaOrm = await db.execute(stmt);
		const viaAwait = await query;

		expect(viaSdk).toEqual(viaAwait);
		expect(viaOrm).toEqual(viaAwait);
		expect(viaSdk.map((u) => u.name.first)).toEqual(["Alice", "Bob"]);
		expect(viaSdk[0]!.id).toEqual(new RecordId("user", "alice"));
		expect(viaSdk[0]!.created).toBeInstanceOf(Date);
	});

	test("a write runs through the SDK's execute and is applied", async () => {
		const { db, surreal } = getTestDb();
		const stmt = db
			.create("user", "carol")
			.content({ ...alice, name: { first: "Carol", last: "Ng" } })
			.statement();

		const [created] = await surreal.execute(stmt, []);
		expect(created!.id).toEqual(new RecordId("user", "carol"));
		expect(created!.name.first).toBe("Carol");

		const updated = await db.execute(
			db.update("user", "carol").set({ age: 41 }).statement(),
		);
		expect(updated[0]!.age).toBe(41);
		expect((await db.select("user", "carol"))[0]?.age).toBe(41);
	});

	test("a query with bindings binds its values, and so does a prepared one", async () => {
		const { db, surreal } = getTestDb();
		const query = db.select("user").where((u) => u.age.gte(18));
		const stmt = query.statement();

		const bound = stmt.bind();
		expect(bound.ok).toBe(true);
		expect(Object.values(bound.value)).toContain(18);

		const adults = await surreal.execute(stmt, []);
		expect(adults.map((u) => u.name.first)).toEqual(["Alice"]);

		const prepared = query.prepare().statement();
		expect(prepared.text).toBe(stmt.text);
		expect(await db.execute(prepared)).toEqual(adults);
	});

	test("a server failure is classified as `await` reports it", async () => {
		const { db, surreal } = getTestDb();
		const write = db.create("user", "alice").content(alice);

		const viaAwait = await rejection(write);
		const viaSdk = await rejection(surreal.execute(write.statement(), []));
		const viaOrm = await rejection(db.execute(write.statement()));

		expect(viaAwait).toBeInstanceOf(SurrealAlreadyExistsError);
		expect(viaSdk).toBeInstanceOf(SurrealAlreadyExistsError);
		expect(viaOrm).toBeInstanceOf(SurrealAlreadyExistsError);
		expect((viaSdk as Error).message).toBe((viaAwait as Error).message);
	});

	test("an answer that does not fit the query's type fails to decode", async () => {
		const { db, surreal } = getTestDb();
		await surreal.query(
			"CREATE user:odd SET name = { first: 'Odd', last: 'One' }, age = 'old', email = 'odd@example.com', created = time::now(), updated = time::now()",
		);
		const query = db.select("user", "odd");

		const viaAwait = await rejection(query);
		const viaSdk = await rejection(surreal.execute(query.statement(), []));

		expect(viaAwait).toBeInstanceOf(TypeParseError);
		expect(viaSdk).toBeInstanceOf(QueryDecodeError);
		expect((viaSdk as QueryDecodeError)._tag).toBe("QueryDecodeError");
		expect((viaSdk as QueryDecodeError).cause).toBeInstanceOf(TypeParseError);
	});

	test("it composes with another producer's statement", async () => {
		const { db } = getTestDb();
		const countOver = statement({
			text: "RETURN count(SELECT * FROM user WHERE age >= $min)",
			bind: (min: number) => ok<Bindings>({ min }),
			decode: (results) =>
				typeof results[0] === "number"
					? ok(results[0])
					: err({ _tag: "NotANumber" as const }),
			classify: false,
		});

		const count: number = await db.execute(countOver, 18);
		const adults = await db.execute(
			db
				.select("user")
				.where((u) => u.age.gte(18))
				.statement(),
		);
		expect(count).toBe(adults.length);
	});

	test("it runs beside another producer's statement in one transaction", async () => {
		const { db } = getTestDb();
		const rename = statement({
			text: "UPDATE $id SET name.first = $first RETURN VALUE name.first",
			bind: (id: RecordId, first: string) => ok<Bindings>({ id, first }),
			decode: (results) => ok(results[0] as readonly string[]),
			classify: false,
		});

		const failure = await rejection(
			db.transaction(async (tx) => {
				await tx.execute(
					db.update("user", "alice").set({ age: 99 }).statement(),
				);
				await tx.execute(rename, new RecordId("user", "alice"), "Alicia");
				throw new Error("roll back");
			}),
		);
		expect((failure as Error).message).toBe("roll back");
		const [kept] = await db.select("user", "alice");
		expect([kept!.age, kept!.name.first]).toEqual([30, "Alice"]);

		const first = await db.transaction(async (tx) => {
			await tx.execute(db.update("user", "alice").set({ age: 31 }).statement());
			return tx.execute(rename, new RecordId("user", "alice"), "Alicia");
		});
		expect(first).toEqual(["Alicia"]);
		const [changed] = await db.select("user", "alice");
		expect([changed!.age, changed!.name.first]).toEqual([31, "Alicia"]);
	});
});
