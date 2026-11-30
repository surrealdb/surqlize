/**
 * The connections each entry takes, checked by the compiler: `bun run
 * type-check` fails when a form below stops compiling, or when one marked
 * `@ts-expect-error` starts to. Nothing here connects.
 */
import { describe, expect, test } from "bun:test";
import { Layer, Schema } from "effect";
import { type Capability, Surreal, type Transport } from "surrealdb";
import {
	type PromiseQueryable,
	type PromiseSessionHandle,
	SurrealClient,
} from "surrealdb/promise";
import * as TestTransport from "surrealdb/testing";
import { type AnyConnection, orm, t, table } from "../../../src";
import {
	applied,
	introspect,
	migrate,
	plan,
	rollback,
} from "../../../src/migrator";

const user = table("user", { name: t.string() });

/** The client a WebSocket address gives: every capability. */
type WebSocketClient = SurrealClient<Capability.All>;

/** The client an HTTP address gives: no live queries, sessions or transactions. */
type HttpClient = SurrealClient<Capability.Endpoints | Capability.Transfer>;

/** The client a layer on an embedded engine gives: every capability but HTTP endpoints. */
type EngineClient = SurrealClient<Transport.EngineCapabilities>;

/** A session of a WebSocket client, as `newSession()` and `fork()` give it. */
type Session = PromiseSessionHandle<Capability.All>;

/** A client whose layer provided more than the capabilities: the test transport's services. */
const extraClient = () =>
	SurrealClient.connect(
		Layer.provideMerge(Surreal.layer({}), TestTransport.layer()),
	);
type ExtraClient = Awaited<ReturnType<typeof extraClient>>;

/** Never called: the compiler checks each call. */
function orms(
	ws: WebSocketClient,
	extra: ExtraClient,
	session: Session,
	http: HttpClient,
	engine: EngineClient,
) {
	orm(ws, user);
	orm(ws, { user });
	orm(engine, user);
	orm(engine, { user });
	orm(extra, user);
	orm(extra, { user });
	orm(session, user);
	orm(session, { user });

	// @ts-expect-error an HTTP client has no live queries, which an ORM needs
	orm(http, user);
	// @ts-expect-error an HTTP client has no live queries, which an ORM needs
	orm(http, { user });
}

/**
 * Never called: `db.surreal` is the connection given to `orm()`, typed as it
 * was given, with every call of the SDK's that it has.
 */
async function surreals(
	ws: WebSocketClient,
	extra: ExtraClient,
	session: Session,
	engine: EngineClient,
) {
	const fromWs: WebSocketClient = orm(ws, user).surreal;
	const fromExtra: ExtraClient = orm(extra, { user }).surreal;
	const fromSession: Session = orm(session, user).validated().surreal;
	const fromEngine: EngineClient = orm(engine, user).withSignal(
		undefined,
	).surreal;
	await fromWs.close();
	await fromExtra.version();
	await fromSession.close();
	await fromEngine.close();
}

/**
 * Never called: the connection an ORM keeps is written out, so it is no
 * client of `any`, which an HTTP client would fit.
 */
function anyConnection(
	ws: WebSocketClient,
	extra: ExtraClient,
	session: Session,
	engine: EngineClient,
	http: HttpClient,
	tx: PromiseQueryable<Capability.All>,
) {
	const kept: AnyConnection[] = [ws, extra, session, engine];
	// @ts-expect-error an HTTP client has no live queries
	const refused: AnyConnection = http;
	// @ts-expect-error a transaction's handle has no live queries of its own
	const handle: AnyConnection = tx;
	return [kept, refused, handle];
}

/** Never called: the migrator sends only `query`, which every connection has. */
async function migrators(
	ws: WebSocketClient,
	extra: ExtraClient,
	session: Session,
	http: HttpClient,
	either: WebSocketClient | HttpClient,
	engine: EngineClient,
) {
	for (const surreal of [ws, extra, session, http, either, engine]) {
		await plan(surreal, [user]);
		await migrate(surreal, [user]);
		await rollback(surreal);
		await applied(surreal);
		await introspect(surreal);
	}
}

/** What the migrator takes, as its callers see it. */
type MigratorConnection = Parameters<typeof migrate>[0];

/**
 * Never called: the migrator's connection promises no more than every
 * connection has. A form of `any` would let each refused call below compile.
 */
async function migratorConnection(
	http: HttpClient,
	tx: PromiseQueryable<Capability.All>,
) {
	const surreal: MigratorConnection = http;
	await surreal.query("RETURN $x;", { bindings: { x: 1 }, requestTimeout: 5 });

	// A transaction's handle sends `query` too.
	await plan(tx, [user]);

	// @ts-expect-error an HTTP client has no live queries, so neither does what the migrator takes
	surreal.live;
	// @ts-expect-error nor a decoder, which may need a service the client lacks
	await surreal.query("RETURN 1;", { decoder: Schema.Number });
	// @ts-expect-error an option the SDK does not take
	await surreal.query("RETURN 1;", { bindngs: {} });
	const notAConnection = { query: (text: string) => Promise.resolve(text) };
	// @ts-expect-error a `query` that does not take the SDK's options
	await plan(notAConnection, [user]);
}

describe("connection types", () => {
	test("each entry takes the connections its capabilities allow", () => {
		expect(typeof orms).toBe("function");
		expect(typeof surreals).toBe("function");
		expect(typeof anyConnection).toBe("function");
		expect(typeof migrators).toBe("function");
		expect(typeof migratorConnection).toBe("function");
	});
});
