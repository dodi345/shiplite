// Tipe bagian engine (JavaScript) yang dipakai tes di folder ini untuk mencocokkan kode peramban dengan aslinya.

declare module "*/engine/lib/backup-crypto.js" {
  export function generateBackupKeys(): { publicKey: string; privateKey: string };
  export function parsePublic(text: string): object;
  export function parsePrivateKey(text: string): { publicKey: string };
  export function encryptFile(src: string, dst: string, publicKeyText: string): Promise<void>;
  export function decryptFileWithKey(src: string, dst: string, fileKey: Buffer): Promise<void>;
}

declare module "*/engine/lib/manifest.js" {
  type Parsed = { name: string; type: string; domains: string[]; [field: string]: unknown };
  export const NAME_RE: RegExp;
  export const DOMAIN_RE: RegExp;
  export class ManifestError extends Error {
    problems: string[];
  }
  export function parseManifest(value: unknown): Parsed;
  export function conflicts(manifest: Parsed, others: Parsed[]): string[];
}

declare module "*/engine/lib/backup.js" {
  export function normalizeEndpoint(input: string): string;
}

declare module "*/engine/lib/envfile.js" {
  export function setEnvValue(text: string, key: string, value: string): string;
}

declare module "*/engine/lib/app-admin.js" {
  export function callerWorkflow(branch: string): string;
}
declare module "*/engine/lib/detect.js" {
  type Files = { path: string; size: number }[];
  export function filesToRead(tree: Files): string[];
  export function detect(input: {
    tree: Files;
    files: Record<string, string>;
    catalog: Record<string, string[]>;
  }): Omit<import("../../web/src/api").Inspection, "repo" | "branch" | "commit">;
}
