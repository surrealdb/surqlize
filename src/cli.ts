#!/usr/bin/env node
// The `surqlize` command.

import { Cause, Effect } from "effect";
import { main } from "./cli/index";

// Not top-level await: the CJS build cannot express it, and the CLI is built in
// both formats alongside the rest of the package.
Effect.runFork(
	main(process.argv.slice(2)).pipe(
		Effect.flatMap((code) =>
			Effect.sync(() => {
				process.exitCode = code;
			}),
		),
		// main() reports its own failures, so reaching here means a bug rather
		// than a bad command. Say so plainly instead of failing silently.
		Effect.catchCause((cause) =>
			Effect.sync(() => {
				const error = Cause.squash(cause);
				console.error(error instanceof Error ? error.stack : String(error));
				process.exitCode = 1;
			}),
		),
	),
);
