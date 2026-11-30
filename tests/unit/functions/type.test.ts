import { describe, expect, test } from "bun:test";
import {
	__display,
	displayContext,
	orm,
	t,
	table,
	type_ as typeFn,
} from "../../../src";
import { testClient } from "../client";

const client = await testClient();

describe("Type functions", () => {
	const user = table("user", {
		age: t.number(),
		email: t.string(),
		created: t.date(),
		coordinates: t.array([t.number(), t.number()]),
	});

	const db = orm(client, user);

	test("type.isString() generates type::is_string", () => {
		const query = db.select("user").return((user) => ({
			check: typeFn.isString(user.email),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("type::is_string");
	});

	test("type.of() generates type::of", () => {
		const query = db.select("user").return((user) => ({
			typeOf: typeFn.of(user.email),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("type::of");
	});

	test("type_.point() generates type::point", () => {
		const query = db.select("user").return((user) => ({
			point: typeFn.point(user.coordinates),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("type::point($this.coordinates)");
	});
});
