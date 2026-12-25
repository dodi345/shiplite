import { joinWords } from "./runtime-rules";

/**
 * The folders with data that the backup of an app leaves out, as the engine sees them (engine/lib/data-folders.js: no
 * caches, logs or temporary files), and what to do about it. null = nothing to say.
 */
export function leftOut({
  name,
  unlisted = [],
}: {
  name?: string;
  unlisted?: string[];
}): string | null {
  // SQL files that wait for an import, for a day at most (src/http/uploads.ts).
  const folders = name === "panel" ? unlisted.filter((folder) => folder !== "uploads") : unlisted;
  if (folders.length === 0) return null;
  return `Folder ${joinWords(folders)} tidak ikut dicadangkan. Tambahkan ke backup di deploy.json, lalu lakukan deployment.`;
}
