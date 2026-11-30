import { describe, expect, test } from "bun:test";
import { __display, displayContext, orm, sleep, t, table } from "../../../src";
import { testClient } from "../client";

const client = await testClient();

describe("Sleep function", () => {
	const user = table("user", {
		delay: t.string(),
	});

	const db = orm(client, user);

	test("sleep() generates sleep", () => {
		const query = db.select("user").return((user) => ({
			result: sleep(user.delay),
		}));
		const ctx = displayContext();
		const result = query[__display](ctx);

		expect(result).toContain("sleep(");
	});
});
