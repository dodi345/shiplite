import type { DatabaseEngine } from "../api";

// What the first bytes of a chosen file already tell, so that a file that cannot be imported is refused before it is sent.
// The engine of Shiplite decides: what is not recognised here is sent.

/** The same as MAX_UPLOAD_BYTES of the server (src/http/uploads.ts). */
export const MAX_UPLOAD = 100 * 1024 ** 2;
const HEAD_BYTES = 4096;

const starts = (bytes: Uint8Array, text: string) =>
  [...text].every((letter, i) => bytes[i] === letter.charCodeAt(0));

/** The beginning of what a gzip file holds; null = it cannot be read. */
async function unpacked(file: Blob): Promise<Uint8Array | null> {
  const stream = file.slice(0, 16 * HEAD_BYTES).stream();
  const reader = stream.pipeThrough(new DecompressionStream("gzip")).getReader();
  try {
    return (await reader.read()).value ?? null;
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

function familyIn(head: Uint8Array): "postgres" | "mysql" | null {
  if (starts(head, "PGDMP")) return "postgres";
  const text = new TextDecoder("latin1").decode(head.subarray(0, HEAD_BYTES));
  if (/^-- PostgreSQL database (?:cluster )?dump/m.test(text)) return "postgres";
  return /^-- (?:MySQL dump|MariaDB dump|phpMyAdmin SQL Dump)/m.test(text) ? "mysql" : null;
}

/** null = it can be sent; `text` null = too large, so only the terminal can import it. */
export async function sqlFileProblem(
  file: Blob,
  engine: DatabaseEngine,
): Promise<{ text: string | null } | null> {
  if (file.size === 0) return { text: "Berkas itu kosong." };
  if (file.size > MAX_UPLOAD) return { text: null };
  let head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  if (starts(head, "PK\x03\x04"))
    return {
      text: "Berkas .zip tidak dapat diimpor. Ekstrak dahulu, lalu pilih berkas .sql di dalamnya.",
    };
  if (starts(head, "SQLite format 3"))
    return {
      text: "Ini berkas database SQLite, bukan ekspor SQL dari PostgreSQL, MySQL, atau MariaDB.",
    };
  if (starts(head, "\x1f\x8b")) head = new Uint8Array((await unpacked(file)) ?? []);
  const family = familyIn(head);
  if (family === null || family === (engine === "postgres" ? "postgres" : "mysql")) return null;
  return {
    text:
      family === "postgres"
        ? "Berkas ini berasal dari PostgreSQL, sedangkan database ini MariaDB."
        : "Berkas ini berasal dari MySQL atau MariaDB, sedangkan database ini PostgreSQL.",
  };
}
