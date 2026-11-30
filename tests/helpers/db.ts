import { Redacted } from "effect";
import {
	Database,
	isWebSocketUrl,
	Namespace,
	type WebSocketUrl,
} from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { edge, orm, t, table } from "../../src";

export type TestDb = Awaited<ReturnType<typeof setupTestDb>>;

/** A client connected to the test server, as `SurrealClient.connect` gives it. */
export type TestSurreal = Awaited<ReturnType<typeof connectSurreal>>;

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
 * Connect to the test server (or to `url`, such as a proxy's) as the root
 * user, and select `namespace` and `database` when they are given. The client
 * signs in again by itself after a reconnect.
 */
export function connectSurreal(
	options: { url?: WebSocketUrl; namespace?: string; database?: string } = {},
) {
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
