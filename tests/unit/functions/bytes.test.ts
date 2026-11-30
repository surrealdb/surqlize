import { describe, expect, test } from "bun:test";
import { __display, bytes, displayContext, orm, t, table } from "../../../src";
import { testClient } from "../client";

const client = await testClient();

describe("Bytes functions", () => {
	const user = table("user", {
		age: t.number(),
		email: t.string(),
		created: t.date(),
	});

	const db = orm(client, user);

	test("bytes.len() generates bytes::len", () => {
		const query = db.select("user").return((user) => ({
			size: bytes.len(user.email),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("bytes::len");
	});
});
