import { joinWords } from "./runtime-rules";

/**
 * The folders with data that the backup of an app leaves out, as the engine sees them (engine/lib/data-folders.js: no
 * caches, logs or temporary files), and what to do about it. null = nothing to say.
 */
export function leftOut({ unlisted = [] }: { unlisted?: string[] }): string | null {
  if (unlisted.length === 0) return null;
  return `Folder ${joinWords(unlisted)} tidak ikut dicadangkan. Tambahkan ke backup di deploy.json, lalu lakukan deployment.`;
}
