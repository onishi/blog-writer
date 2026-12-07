declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    ARTIFACTS: R2Bucket;
    AUTH_MODE: string;
    ACCESS_TEAM_DOMAIN: string;
    ACCESS_AUD: string;
    FIXTURE_ARTIFACTS: { id: string; files: Record<string, string> }[];
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
