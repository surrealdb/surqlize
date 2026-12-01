import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeEngine, type NodeStorage } from "@surrealdb/node";
import { Layer } from "effect";
import { Database, Namespace, RecordId, Surreal } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { edge, orm, t, table } from "../../src";

/**
 * `orm()` over a client built on the embedded engine of `@surrealdb/node`, as
 * the README shows it. These tests open engines of their own, so they run on
 * every target, with or without a server.
 */

const user = table("user", { name: t.string(), age: t.number() });
const post = table("post", { title: t.string(), author: t.record("user") });
const authored = edge("user", "authored", "post", {});

/** A client on an engine with `storage`, its namespace and database selected. */
function connect(storage: NodeStorage) {
	return SurrealClient.connect(
		Surreal.layer({
			namespace: Namespace("app"),
			database: Database("main"),
		}).pipe(Layer.provideMerge(NodeEngine.layer({ storage }))),
	);
}

describe("orm() on the embedded engine", () => {
	test("in memory: writes, reads, relates and traverses", async () => {
		const surreal = await connect("memory");
		try {
			const db = orm(surreal, user, post, authored);
			const ada = new RecordId("user", "ada");
			const notes = new RecordId("post", "notes");

			await db.create("user", "ada").set({ name: "Ada", age: 36 });
			await db.create("user", "tim").set({ name: "Tim", age: 9 });
			await db.create("post", "notes").set({ title: "Notes", author: ada });
			await db.relate("authored", ada, notes);

			const adults = await db
				.select("user")
				.where(($) => $.age.gte(18))
				.return(($) => $.name);
			expect(adults).toEqual(["Ada"]);

			const written = await db.select("user", "ada").return(($) =>
				$.out("authored")
					.out("post")
					.select()
					.return((p) => p.title),
			);
			expect(written).toEqual([["Notes"]]);
		} finally {
			await surreal.close();
		}
	});

	test("in memory: each engine is a database of its own", async () => {
		const one = await connect("memory");
		const two = await connect("memory");
		try {
			await orm(one, user).create("user", "ada").set({ name: "Ada", age: 36 });
			await orm(two, user).create("user", "tim").set({ name: "Tim", age: 9 });
			const names = await orm(two, user)
				.select("user")
				.return(($) => $.name);
			expect(names).toEqual(["Tim"]);
		} finally {
			await one.close();
			await two.close();
		}
	});

	describe("on file storage", () => {
		const directories: string[] = [];
		afterAll(async () => {
			await Promise.all(
				directories.map((path) => rm(path, { recursive: true, force: true })),
			);
		});

		test("keeps what was written once the engine is closed and opened again", async () => {
			const directory = await mkdtemp(join(tmpdir(), "surqlize-engine-"));
			directories.push(directory);
			const storage: NodeStorage = `surrealkv://${join(directory, "data")}`;

			const writer = await connect(storage);
			try {
				await orm(writer, user).create("user").set({ name: "Grace", age: 85 });
			} finally {
				await writer.close();
			}

			const reader = await connect(storage);
			try {
				const users = await orm(reader, user).select("user");
				expect(users.map(({ name, age }) => ({ name, age }))).toEqual([
					{ name: "Grace", age: 85 },
				]);
			} finally {
				await reader.close();
			}
		});
	});
});
