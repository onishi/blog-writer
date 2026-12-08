export interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  AUTH_MODE: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /** "gemini" (default) or "fake" (tests, trying it locally) */
  LLM_PROVIDER?: string;
  GEMINI_MODEL?: string;
  /** a secret (`wrangler secret put GEMINI_API_KEY`), never a var */
  GEMINI_API_KEY?: string;
}
