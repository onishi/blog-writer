declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    ARTIFACTS: R2Bucket;
    OAUTH_KV: KVNamespace;
    AUTH_MODE: string;
    WAGAYA_ISSUER?: string;
    WAGAYA_CLIENT_ID?: string;
    WAGAYA_CLIENT_SECRET?: string;
    SESSION_SECRET?: string;
    ALLOWED_SUBS?: string;
    SERVICE_TOKEN?: string;
    LLM_PROVIDER?: string;
    GEMINI_MODEL?: string;
    GEMINI_API_KEY?: string;
    HATENA_ID?: string;
    HATENA_BLOG_ID?: string;
    HATENA_API_KEY?: string;
    FIXTURE_ARTIFACTS: { id: string; files: Record<string, string> }[];
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
