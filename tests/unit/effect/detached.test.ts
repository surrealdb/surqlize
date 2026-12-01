/**
 * The builders of `surqlize/effect` run as Effects: awaiting one is refused,
 * before anything is sent, with what to call instead.
 */
import { describe, expect, test } from "bun:test";
import { t, table } from "../../../src";
import { orm } from "../../../src/effect";

const user = table("user", { name: t.string() });
const db = orm(user);

describe("an awaited builder of surqlize/effect", () => {
	test("a query is refused, naming db.execute", async () => {
		await expect(Promise.resolve(db.select("user"))).rejects.toThrow(
			"db.execute(query)",
		);
	});

	test("a live query is refused, naming db.changes", async () => {
		await expect(Promise.resolve(db.live("user"))).rejects.toThrow(
			"db.changes(query)",
		);
	});

	test("a batch is refused, naming db.execute", async () => {
		await expect(
			Promise.resolve(db.builders.batch(db.select("user"))),
		).rejects.toThrow("db.execute(query)");
	});
});
