# interface-redis-scheduler

The AntelopeJS interface for scheduling tasks on Redis, published as `@antelopejs/interface-redis-scheduler`. The whole contract lives in `src/index.ts`. Unlike a proxied interface, every exported function runs in the consumer's module and reaches Redis through `GetClient()` from `@antelopejs/interface-redis`; a Redis implementation such as `@antelopejs/redis` (its own repository) must be loaded in the app.

## Versioning

`@antelopejs/interface-core` and `@antelopejs/interface-redis` are peer dependencies whose range stops below the next minor (`>=0.5.1 <0.6.0`). The devDependency on each uses the same range. The `dependency:ranges` step of `pnpm run checks` rejects any `@antelopejs/*` range on 0.x that does not stop below the next minor, and any range on 1.x that does not use `~`. When you raise a minimum, raise the peer range, the devDependency, and the compatibility table in `README.md` together; the docs check compares that table with `peerDependencies` through its `docs-compat` marker.

The Redis key `{SchedulerUtil.Tasks}:project:<name>`, where `<name>` is the `name` of the `package.json` in the project's root folder, the `SchedulerUtil` pub/sub channel and the `<handler>:<info>` member format with its `RETRY-<n>:` prefix on re-queued retries are shared by every running instance of a project. Versions up to 0.2.0 queue the tasks of every project under `SchedulerUtil.Tasks`, which listeners still read. Changing any of them is a breaking change for deployed apps with queued tasks.

## Tests

- `pnpm test` builds `dist`, then runs `ajs module test .`. `src/antelope.test.ts` (`antelopeJs.test` in `package.json`) describes the test project: it installs `@antelopejs/redis` 1.3.0 from npm, connects it to the Redis at `REDIS_URL` when that variable is set, else to `ioredis-mock`, which needs no Redis server, and runs the compiled suites in `dist/tests`. The suites are written in `src/tests` and pass on both.
- `pnpm run test:redis` runs the suite on the Redis of `.github/compose.yml` at `redis://localhost:6379`. CI starts that service and runs `test:redis` through `extra-commands` on its Linux legs; the Windows legs start no services and skip it.
- `pnpm run checks` does not run the documentation check. CI runs it through the `docs-files` input in `.github/workflows/ci.yml`. To run it locally, clone `AntelopeJS/tooling-configs` at `v0.0.9` (the ref ci-node pins), run `npm ci --prefix actions/docs --omit=dev`, then run `node <clone>/actions/docs/check.mjs --files "$(printf 'README.md\ndocs')"` from this repository.

## Shipped files

`docs/` and `skills/` ship in the npm package. `docs/` holds the guides the package `homepage` (interfaces.antelopejs.com/docs/redis-scheduler) points to. `skills/` reaches users through `antelopeJs.skills`; when the contract changes, update `skills/redis-scheduler-interface/SKILL.md`.

<!-- antelopejs-guardrails:start -->
<!-- Managed by @antelopejs/tooling-configs. `antelopejs-sync` rewrites everything between these markers; write repository-specific guidance outside them. -->

## Guardrails

CI runs `pnpm run checks` in full on every pull request and reports what failed. The commit hook formats and lints the staged files. Locally, check only what you touched, one test file and not the suite, as the [`verify-changes`](.agents/skills/verify-changes/SKILL.md) skill says.

### Comments

Say it in code: a constraint in a type, a lint rule or a test, a public item's contract in TSDoc. Other comments are lint directives naming their rules, `@ts-expect-error <reason>`, `SAFETY: <reason>` above a type assertion, and license or tool directives. A reason states what the code does now.

### Tests

Each test names the wrong implementation it fails on, or is deleted. Drive behaviour through the public interface. An invariant over many files is a lint rule.

### Review

No tool checks these:

- A type guard checks the nested elements and values it claims.
- A no-upward import rule rejects same-tier peers; probe it with an import.
- A finding only an evasion or a patched internal can trigger goes under Attention and never blocks.

### Public surface

Never remove a public option, export, prop, route or feature that works because none of our repos uses it. Only a true duplicate or something with no effect may go, at a breaking version with an upgrade note.

### Suppressions

`guardrails.suppressions.json` caps lint directives, `@ts-expect-error`, `SAFETY:` comments and rules a lint config turns off. Over a cap, fix the code or remove another suppression of that kind; only the operator raises a number. After removing suppressions, run `pnpm run suppressions:update` and commit the file.

<!-- antelopejs-guardrails:end -->
