#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSpec, EXIT } from "@antelopejs/tooling-configs/formal";

const dir = path.dirname(fileURLToPath(import.meta.url));

/** The findings of each configuration, with the states in TLC's shortest counterexample, in run order. */
const CONFIGS = {
  SchedulerDelivery: {
    ci: {},
    full: {},
  },
  TwoListeners: {
    ci: {},
    full: {},
  },
  Claim: {
    ci: {},
    full: {},
  },
};

const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--full")) {
  console.error("usage: node check.mjs [--full]");
  process.exit(EXIT.tool);
}

const mode = args.includes("--full") ? "full" : "ci";

for (const [config, findings] of Object.entries(CONFIGS)) {
  await checkSpec({
    dir,
    spec: "SchedulerDelivery",
    config: mode === "full" ? config : `${config}.ci`,
    findings: findings[mode],
  });
}

const splitTake = spawnSync(process.execPath, [path.join(dir, "split-take.mjs")], { encoding: "utf8" });
for (const line of `${splitTake.stdout}${splitTake.stderr}`.split("\n").filter(Boolean)) {
  console.log(/^(?:BROKEN|CHANGED|HOLDS) /.test(line) ? `${line} [split take]` : `split take: ${line}`);
}
process.exit(splitTake.status ?? EXIT.tool);
