import { NodeEngine } from "@surrealdb/node";
import { Effect, Layer, Redacted } from "effect";
import {
	Auth,
	type Capability,
	Database,
	isWebSocketUrl,
	Namespace,
	Surreal,
	type WebSocketUrl,
} from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { edge, orm, t, table } from "../../src";

export type TestDb = Awaited<ReturnType<typeof setupTestDb>>;

/**
 * What the integration suite runs against, from `SURQLIZE_TARGET`:
 * `websocket` (the default), a server at `SURREAL_URL`; or `engine`, the
 * embedded engine of `@surrealdb/node` in memory, with no server.
 */
export type TestTarget = "websocket" | "engine";

export const testTarget: TestTarget = (() => {
	const target = process.env.SURQLIZE_TARGET || "websocket";
	if (target !== "websocket" && target !== "engine") {
		throw new Error(
			`SURQLIZE_TARGET must be "websocket" or "engine": ${target}`,
		);
	}
	return target;
})();

/**
 * Whether the suite runs on the embedded engine. Each in-memory engine is a
 * database of its own, with no root user, no HTTP endpoints and no address:
 * a test that needs one of those is skipped on it, with the reason in its
 * name.
 */
export const onEngine = testTarget === "engine";

/**
 * A client of the test target, as `SurrealClient.connect` gives it. Typed as
 * the WebSocket client, which has every capability; the engine's client lacks
 * `Capability.Endpoints`, and the tests that need it are skipped there.
 */
export type TestSurreal = SurrealClient<Capability.All>;

/** The test server's address, `SURREAL_URL` or `ws://localhost:8000`. */
export function surrealUrl(): WebSocketUrl {
	const url = process.env.SURREAL_URL || "ws://localhost:8000";
	if (!isWebSocketUrl(url)) {
		throw new Error(`SURREAL_URL must be a ws:// or wss:// address: ${url}`);
	}
	return url;
}

/** The root user the integration tests sign in as. */
export const rootCredentials = () => ({
	username: "root",
	password: Redacted.make("root"),
});

/**
 * A client of a fresh embedded engine in memory, with `namespace` and
 * `database` selected when they are given. An engine has no users: the client
 * has every right without signing in.
 */
export function connectEngine(
	options: { namespace?: string; database?: string } = {},
) {
	return SurrealClient.connect(
		Surreal.layer({
			...(options.namespace !== undefined && {
				namespace: Namespace(options.namespace),
			}),
			...(options.database !== undefined && {
				database: Database(options.database),
			}),
		}).pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" }))),
	);
}

/**
 * The capabilities both targets provide: the engine's, which are every one but
 * `Capability.Endpoints`.
 */
export type TestCapability = Exclude<Capability.All, Capability.Endpoints>;

/**
 * The SDK's `Surreal` service of the test target, as a layer, on `namespace`
 * and `database`. On a server it is a client over WebSocket that signs in as
 * the root user; the namespace and database must already exist there. On the
 * engine it is a client of a fresh embedded engine in memory, a database of
 * its own.
 */
export function surrealLayer(options: {
	namespace: string;
	database: string;
}): Layer.Layer<Surreal | TestCapability, unknown> {
	const selection = {
		namespace: Namespace(options.namespace),
		database: Database(options.database),
	};
	if (onEngine) {
		return Surreal.layer(selection).pipe(
			Layer.provideMerge(NodeEngine.layer({ storage: "memory" })),
		);
	}
	return Surreal.layerWebSocket(surrealUrl(), {
		...selection,
		auth: Auth.provider(Effect.succeed(rootCredentials())),
	});
}

/**
 * Connect to the test target, and select `namespace` and `database` when they
 * are given. On a server (or at `url`, such as a proxy's) the client signs in
 * as the root user, and again by itself after a reconnect. On the engine it
 * is a fresh database of its own, which a second call does not share; `url`
 * has no meaning there and is refused.
 */
export async function connectSurreal(
	options: { url?: WebSocketUrl; namespace?: string; database?: string } = {},
): Promise<TestSurreal> {
	if (onEngine) {
		if (options.url !== undefined) {
			throw new Error("The embedded engine has no address to connect to");
		}
		// The engine's client lacks `Capability.Endpoints` only (`TestSurreal`).
		return (await connectEngine(options)) as unknown as TestSurreal;
	}
	return SurrealClient.connect(options.url ?? surrealUrl(), {
		auth: rootCredentials,
		...(options.namespace !== undefined && {
			namespace: Namespace(options.namespace),
		}),
		...(options.database !== undefined && {
			database: Database(options.database),
		}),
	});
}

/**
 * The version of the SurrealDB server the integration tests run against, as
 * `[major, minor, patch]`. Lets a test whose behaviour depends on the server
 * (for example, structured transaction-conflict errors from 3.1.0) say so.
 */
export async function serverVersion(): Promise<[number, number, number]> {
	const surreal = await connectSurreal();
	try {
		const version = await surreal.version();
		const [, major, minor, patch] = /(\d+)\.(\d+)\.(\d+)/.exec(version) ?? [];
		return [Number(major), Number(minor), Number(patch)];
	} finally {
		await surreal.close();
	}
}

/** Whether `version` is at least `major.minor`. */
export function atLeast(
	version: readonly [number, number, number],
	major: number,
	minor: number,
): boolean {
	return version[0] > major || (version[0] === major && version[1] >= minor);
}

/**
 * Define a fresh namespace and database on `surreal` and select them. Returns
 * their names.
 */
export async function useFreshDatabase(
	surreal: TestSurreal,
	prefix = "test",
): Promise<{ namespace: string; database: string }> {
	// Using both unique namespace and database ensures complete isolation
	const timestamp = Date.now();
	const random = Math.random().toString(36).substring(7);
	const namespace = `${prefix}_${timestamp}_${random}`;
	const database = `db_${timestamp}_${random}`;

	// The namespace must exist before the session can select it
	await surreal.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}`);
	await surreal.use({ namespace: Namespace(namespace) });
	await surreal.query(`DEFINE DATABASE IF NOT EXISTS ${database}`);
	await surreal.use({
		namespace: Namespace(namespace),
		database: Database(database),
	});
	return { namespace, database };
}

export async function setupTestDb() {
	const surreal = await connectSurreal();
	const { namespace } = await useFreshDatabase(surreal);

	// Pass the connected surreal instance to the ORM
	const db = orm(surreal, ...createTestSchema());

	const cleanup = async () => {
		try {
			// Delete the namespace to clean up all data
			await surreal.query(`REMOVE NAMESPACE ${namespace}`);
		} catch (error) {
			console.error("Cleanup error:", error);
		} finally {
			await surreal.close();
		}
	};

	return { db, surreal, cleanup };
}

function createTestSchema() {
	const user = table("user", {
		name: t.object({
			first: t.string(),
			last: t.string(),
		}),
		age: t.number(),
		email: t.string(),
		created: t.date(),
		updated: t.date(),
	});

	const post = table("post", {
		title: t.string(),
		body: t.string(),
		author: t.record("user"),
		created: t.date(),
		updated: t.date(),
	});

	const authored = edge("user", "authored", "post", {
		created: t.date(),
		updated: t.date(),
	});

	return [user, post, authored] as const;
}

export async function seedTestData(surreal: TestSurreal) {
	// Create some test users
	await surreal.query(`
		CREATE user:alice SET
			name = { first: "Alice", last: "Smith" },
			age = 30,
			email = "alice@example.com",
			created = time::now(),
			updated = time::now();

		CREATE user:bob SET
			name = { first: "Bob", last: "Jones" },
			age = 25,
			email = "bob@example.com",
			created = time::now(),
			updated = time::now();

		CREATE user:charlie SET
			name = { first: "Charlie", last: "Brown" },
			age = 35,
			email = "charlie@example.com",
			created = time::now(),
			updated = time::now();
	`);

	// Create some test posts
	await surreal.query(`
		CREATE post:post1 SET
			title = "First Post",
			body = "This is the first post",
			author = user:alice,
			created = time::now(),
			updated = time::now();

		CREATE post:post2 SET
			title = "Second Post",
			body = "This is the second post",
			author = user:bob,
			created = time::now(),
			updated = time::now();
	`);

	// Create some relationships
	await surreal.query(`
		RELATE user:alice->authored->post:post1 SET
			created = time::now(),
			updated = time::now();

		RELATE user:bob->authored->post:post2 SET
			created = time::now(),
			updated = time::now();
	`);
}
