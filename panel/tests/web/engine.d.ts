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
