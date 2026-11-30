import { describe, expect, test } from "bun:test";
import { __display, count, displayContext, orm, t, table } from "../../../src";
import { testClient } from "../client";

const client = await testClient();

describe("Count functions", () => {
	const user = table("user", {
		age: t.number(),
		email: t.string(),
		created: t.date(),
	});

	const db = orm(client, user);

	test("count(row) counts rows as count(true)", () => {
		// A bare count() is named `count` when used as a VALUE, so a single
		// aggregate in a GROUP ALL returns { count: n } instead of n. count(true)
		// counts the same rows and returns the number.
		const query = db.select("user").return((user) => ({
			total: count(user),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("count(true)");
		expect(result).not.toContain("count()");
	});

	test("count(value) generates count(", () => {
		const query = db.select("user").return((user) => ({
			total: count(user, user.age),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("count(");
	});
});
