// Starts the writing service for the screen tests: wrangler dev on a fresh local D1 and R2
// (.wrangler/e2e, emptied at each start, since Playwright may kill this without notice), login off (AUTH_MODE=local, localhost only) and the
// fake LLM, so nothing leaves this machine. The repository's .dev.vars is not read.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const port = process.env.E2E_PORT ?? "8798";
const state = join(import.meta.dirname, "../.wrangler/e2e");
rmSync(state, { recursive: true, force: true });
mkdirSync(state, { recursive: true });
const envFile = join(state, "e2e.env");
writeFileSync(envFile, "AUTH_MODE=local\nLLM_PROVIDER=fake\n");

const wrangler = (args, opts = {}) => ["npx", ["wrangler", ...args], { stdio: "inherit", ...opts }];
const migrate = spawnSync(...wrangler(["d1", "migrations", "apply", "DB", "--local", "--persist-to", state]));
if (migrate.status !== 0) process.exit(migrate.status ?? 1);

const dev = spawn(
  ...wrangler(["dev", "--port", port, "--ip", "127.0.0.1", "--persist-to", state, "--env-file", envFile, "--show-interactive-dev-session=false"]),
);
const stop = () => {
  dev.kill("SIGTERM");
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
dev.on("exit", (code) => process.exit(code ?? 0));
