import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Artifacts made from the fictional fixture blog (tests/fixtures/make_artifact_fixture.py),
// handed to the tests as base64, since tests run inside workerd without the file system.
function fixtureArtifacts() {
  const root = join(import.meta.dirname, "../../tests/fixtures/artifacts");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  return readdirSync(root)
    .sort()
    .map((id) => ({
      id,
      files: Object.fromEntries(
        walk(join(root, id)).map((p) => [relative(join(root, id), p), readFileSync(p).toString("base64")]),
      ),
    }));
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, FIXTURE_ARTIFACTS: fixtureArtifacts(), AUTH_MODE: "local", LLM_PROVIDER: "fake" },
        },
      }),
    ],
    // e2e/ holds the browser tests (Playwright, `npm run e2e`)
    test: { setupFiles: ["./test/setup.ts"], include: ["test/**/*.test.ts"] },
  };
});
