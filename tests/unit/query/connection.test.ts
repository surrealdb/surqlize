/**
 * The connections each entry takes, checked by the compiler: `bun run
 * type-check` fails when a form below stops compiling, or when one marked
 * `@ts-expect-error` starts to. Nothing here connects.
 */
import { describe, expect, test } from "bun:test";
import { Layer } from "effect";
import { type Capability, Surreal } from "surrealdb";
import { type PromiseSessionHandle, SurrealClient } from "surrealdb/promise";
import * as TestTransport from "surrealdb/testing";
import { orm, t, table } from "../../../src";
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
) {
	orm(ws, user);
	orm(ws, { user });
	orm(extra, user);
	orm(extra, { user });
	orm(session, user);
	orm(session, { user });

	// @ts-expect-error an HTTP client has no live queries, which an ORM needs
	orm(http, user);
	// @ts-expect-error an HTTP client has no live queries, which an ORM needs
	orm(http, { user });
}

/** Never called: the migrator sends only `query`, which every connection has. */
async function migrators(
	ws: WebSocketClient,
	extra: ExtraClient,
	session: Session,
	http: HttpClient,
	either: WebSocketClient | HttpClient,
) {
	for (const surreal of [ws, extra, session, http, either]) {
		await plan(surreal, [user]);
		await migrate(surreal, [user]);
		await rollback(surreal);
		await applied(surreal);
		await introspect(surreal);
	}
}

describe("connection types", () => {
	test("each entry takes the connections its capabilities allow", () => {
		expect(typeof orms).toBe("function");
		expect(typeof migrators).toBe("function");
	});
});
