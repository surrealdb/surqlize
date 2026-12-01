/**
 * The README's advice for connecting to a namespace and database that may not
 * exist yet, run against the server, beside the reconnect message of the SDK's
 * client it works around. When the SDK changes that, its test below fails.
 *
 * Whether a query on a namespace and database given to `connect` that do not
 * exist is refused depends on how the server is set up, so no test pins it.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database, Namespace } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { orm, t, table } from "../../src";
import { rootCredentials, surrealUrl } from "../helpers/db";
import { serverDescribe } from "./setup";

const RESTORED_MESSAGE = "a session was restored unauthenticated";

/** A namespace and database name that no other test uses. */
function freshNames() {
	const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
	return { namespace: `connect_${suffix}`, database: `db_${suffix}` };
}

/** Everything written to the console while `run` runs, as one string each. */
async function consoleDuring(run: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	const spies = (["log", "info", "warn", "error", "debug"] as const).map(
		(level) =>
			spyOn(console, level).mockImplementation((...args: unknown[]) => {
				lines.push(args.map((arg) => String(arg)).join(" "));
			}),
	);
	try {
		await run();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return lines;
}

/** Long enough for the client's report of its first connection to arrive. */
const settle = () => Bun.sleep(200);

const removals: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const remove of removals.splice(0)) await remove();
});

serverDescribe("a server's address, its users and its sign-in")(
	"connecting to a new namespace and database",
	() => {
		test("the README's advice: connect with auth, define them, use() them", async () => {
			const { namespace, database } = freshNames();
			let restored = -1;
			let rows: unknown;

			const lines = await consoleDuring(async () => {
				const surreal = await SurrealClient.connect(surrealUrl(), {
					auth: rootCredentials,
				});
				removals.push(async () => {
					await surreal.query(`REMOVE NAMESPACE IF EXISTS ${namespace};`);
					await surreal.close();
				});

				await surreal.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
				await surreal.use({ namespace: Namespace(namespace) });
				await surreal.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
				await surreal.use({
					namespace: Namespace(namespace),
					database: Database(database),
				});

				const db = orm(surreal, table("note", { text: t.string() }));
				await db.create("note").set({ text: "hello" });
				rows = await db.select("note").return((note) => ({ text: note.text }));

				await settle();
				restored = (await surreal.restored()).length;
			});

			expect(rows).toEqual([{ text: "hello" }]);
			expect(restored).toBe(0);
			expect(lines.filter((line) => line.includes(RESTORED_MESSAGE))).toEqual(
				[],
			);
		});

		test("the SDK: a client that signs in after connect reports no restore on its first connection", async () => {
			let restored = -1;

			const lines = await consoleDuring(async () => {
				const surreal = await SurrealClient.connect(surrealUrl());
				removals.push(() => surreal.close());
				await surreal.signin(rootCredentials());

				await settle();
				restored = (await surreal.restored()).length;
			});

			// The SDK's 3.0.0-alpha.3 no longer reports the first handshake as a restore.
			expect(restored).toBe(0);
			expect(
				lines.filter((line) => line.includes(RESTORED_MESSAGE)).length,
			).toBe(0);
		});
	},
);
