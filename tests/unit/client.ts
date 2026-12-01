/**
 * A client for unit tests, which compile queries and never send one.
 *
 * In 2.x a test could construct `new Surreal()` without connecting it. A 3.0
 * client exists only once `SurrealClient.connect` has resolved, so this one is
 * connected to the SDK's scripted test transport instead of a server: it is a
 * real `SurrealClient`, and needs no network.
 */
import { Effect, Layer } from "effect";
import { type Capability, Surreal } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { layer as testTransport } from "surrealdb/testing";

/**
 * The client and every capability, and nothing else: the test transport also
 * provides its own services, which would show in the client's type and make it
 * other than the `SurrealClient<Capability.All>` a WebSocket address gives.
 */
const layer = Layer.effectContext(
	Effect.context<Surreal | Capability.All>(),
).pipe(Layer.provide(Layer.provideMerge(Surreal.layer(), testTransport())));

/** Connect a client over the scripted test transport. */
export function testClient(): Promise<SurrealClient<Capability.All>> {
	return SurrealClient.connect(layer);
}
