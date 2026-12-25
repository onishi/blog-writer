// Puts a fixture artifact (made from the fictional sample blog) into the service under test
// and makes it the active one, through the same API `bw deploy` and `bw remote activate` use.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { APIRequestContext } from "@playwright/test";

const ROOT = join(import.meta.dirname, "../../../tests/fixtures/artifacts");
export const ARTIFACT = "wm_d583ead7b6307b2d4893bacb";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
}

export async function activeArtifact(request: APIRequestContext): Promise<string> {
  const now = await request.get("/api/artifacts/active");
  if (now.ok()) return ((await now.json()) as { id: string }).id;
  const dir = join(ROOT, ARTIFACT);
  for (const path of files(dir)) {
    const rel = relative(dir, path);
    const r = await request.put(`/api/artifacts/${ARTIFACT}/files/${encodeURIComponent(rel)}`, { data: readFileSync(path) });
    if (!r.ok()) throw new Error(`upload ${rel}: ${r.status()} ${await r.text()}`);
  }
  for (const step of ["register", "activate"]) {
    const r = await request.post(`/api/artifacts/${ARTIFACT}/${step}`, { data: {} });
    if (!r.ok()) throw new Error(`${step}: ${r.status()} ${await r.text()}`);
  }
  return ARTIFACT;
}
