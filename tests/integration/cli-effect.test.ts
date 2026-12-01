import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { Surreal } from "surrealdb";
import type { CliConfig } from "../../src/cli/config";
import { connection, main } from "../../src/cli/index";
import { ENGINE_LACKS, serverDescribe } from "./setup";

/**
 * The CLI as an Effect program, in process.
 *
 * `cli.test.ts` drives the built binary and checks its exits and messages.
 * These check what it is built from: `main` is an Effect that succeeds with
 * the exit code, and the connection is a scoped layer, closed when the
 * program it was provided to ends.
 */

const URL_ = process.env.SURREAL_URL ?? "ws://localhost:8000";

const config = (overrides: Partial<CliConfig> = {}): CliConfig => ({
	schema: "./schema.ts",
	url: URL_,
	namespace: `cli_effect_${Date.now()}`,
	database: "test",
	username: "root",
	password: "root",
	...overrides,
});

serverDescribe(ENGINE_LACKS.cli)("The CLI as an Effect program", () => {
	test("the connection is a layer whose scope closes it", async () => {
		const surreal = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const services = yield* Layer.build(connection(config()));
					const surreal = Context.get(services, Surreal);
					// Open, signed in and pointed at the namespace and database
					const [answer] = yield* surreal.query("RETURN session::ns();");
					expect(String(answer)).toStartWith("cli_effect_");
					return surreal;
				}),
			),
		);

		// The scope has closed, and the connection with it
		const after = await Effect.runPromise(
			surreal.query("RETURN 1;").pipe(Effect.flip),
		);
		expect(after._tag).toBe("SurrealConnectionUnavailableError");
	});

	test("a refused connection fails the layer with the address", async () => {
		const failure = await Effect.runPromise(
			Effect.scoped(
				Layer.build(connection(config({ url: "ws://127.0.0.1:1" }))),
			).pipe(Effect.flip),
		);
		expect(String((failure as Error).message)).toContain("127.0.0.1:1");
	});

	test("main succeeds with the exit code, whatever the command did", async () => {
		expect(await Effect.runPromise(main(["--help"]))).toBe(0);
		expect(await Effect.runPromise(main(["frobnicate"]))).toBe(1);
		expect(await Effect.runPromise(main([]))).toBe(1);
		expect(await Effect.runPromise(main(["--nope"]))).toBe(1);
	});
});

describe("main", () => {
	test("is an Effect that needs nothing and cannot fail", () => {
		const program: Effect.Effect<number, never, never> = main(["--help"]);
		expect(Effect.isEffect(program)).toBe(true);
	});
});
