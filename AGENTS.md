# Rules for agents on this fork

This repository is a public fork of [`surrealdb/surqlize`](https://github.com/surrealdb/surqlize). Its branch `v1-effect` carries the alphas of surqlize 1.0, built on the 3.0 `surrealdb` SDK. It is a proposal: SurrealDB's maintainers have not reviewed or accepted it, and nothing here is a SurrealDB release.

## Hard rules

- **Public means public.** Every file, commit message and pull request here is public. Name no company, no AI model or tool, no private path and no account of how the work was organised.
- **Never touch upstream.** Do not open, comment on or edit an issue or pull request in `surrealdb/surqlize`, `surrealdb/surrealdb.js` or any other SurrealDB repository. Do not push to one.
- **Never publish.** No `npm publish`, no `jsr publish`, no release or deploy script.
- **Never force.** No force-push, no `git reset --hard` on a shared branch, no rebase of a pushed branch. Fix a conflict by merging. Only the fork's owner rewrites `v1-effect`.
- **Work reaches `v1-effect` by pull request** within this fork, squash-merged by the fork's owner. Each alpha is one commit on `v1-effect`, on top of `main`. Nobody pushes `v1-effect` directly.
- **Tests before done.** Run the commands below before calling work done, and report what failed.

## The SDK

surqlize 1.0 depends on `surrealdb` 3.0, which is not on npm. `package.json` names it by a package ref of [`benpsnyder/surrealdb.js`](https://github.com/benpsnyder/surrealdb.js): a tag whose commit holds only the built `surrealdb` package, which Bun and pnpm both install from git with no build step. To move the pin, change that one dependency to the next ref and run `bun install`.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Install dependencies; its `prepare` step builds `dist/`, as it does when a project installs surqlize from git |
| `bun run type-check` | TypeScript check |
| `bun run type-check:ts7` | The type tests and README examples with TypeScript 7, against the built package: run `bun run build` first |
| `bun run test:unit` | Unit tests, no server |
| `bun run test:integration` | Integration tests against a SurrealDB server at `SURREAL_URL` (default `ws://localhost:8000`, user and password `root`) |
| `bun run qc` / `bun run qa` | Biome check / fix |

## Commits

- Conventional summary (`feat:`, `fix:`, `chore:`, `ci:`, `docs:`), one line, then a short body that says what changed and why.
- No co-author trailer and no attribution to a tool.
- Never commit build output, `node_modules` or secrets.
