// Types for core.mjs.
export declare const SUPPORTED: Set<string>;
export declare const FILES: Record<string, string>;
export declare function schemaErrors(value: unknown, schema: unknown): string[];
export declare function artifactId(manifest: unknown): string;
export interface Verified {
  artifactId: string | null;
  errors: string[];
  data: Record<string, any[]>;
  manifest?: any;
}
export declare function verifyFiles(
  manifestRaw: Uint8Array,
  files: Record<string, Uint8Array>,
  schemas: Record<string, unknown>,
  name: string,
): Verified;
