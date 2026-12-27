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
declare module "*/engine/lib/repo-files.js" {
  export function repoFiles(
    name: string,
    separate: boolean,
  ): { manifest: string; workflowName: string };
  export function appWorkflow(branch: string, name: string, folders: string[]): string;
}
declare module "*/engine/lib/detect-apps.js" {
  type Files = { path: string; size: number }[];
  type Input = {
    tree: Files;
    files: Record<string, string>;
    catalog: Record<string, string[]>;
  };
  export function appFolders(tree: Files): { folders: string[]; more: string[] };
  export function inTree(tree: Files, folder: string): Files;
  export function foundApps(input: {
    root: Input;
    folders: { folder: string; input: Input }[];
    repo?: string;
  }): import("../../web/src/api").FoundApp[];
  export function servedFolder(apps: import("../../web/src/api").FoundApp[]): string | null;
}
declare module "*/engine/lib/detect.js" {
  type Files = { path: string; size: number }[];
  export function filesToRead(tree: Files): string[];
  export function detect(input: {
    tree: Files;
    files: Record<string, string>;
    catalog: Record<string, string[]>;
  }): Omit<
    import("../../web/src/api").Inspection,
    "repo" | "branch" | "commit" | "apps" | "more" | "servedBy" | "files"
  >;
}
