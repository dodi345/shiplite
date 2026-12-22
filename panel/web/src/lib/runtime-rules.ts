import type { Runtime } from "../api";

// Aturan yang sama dengan updateRuntime dan removeRuntime di engine, supaya tombol yang pasti ditolak tidak tampil.

const SYSTEM_PYTHON = "3.12";

/** "blog (sebelumnya)": hanya dipakai versi sebelumnya, yang dibutuhkan untuk mengembalikan versi. */
const appText = (name: string) =>
  name.replace(/^(.+) \(sebelumnya\)$/, (_, app: string) => `versi sebelumnya dari ${app}`);

export function joinWords(words: string[]): string {
  if (words.length < 3) return words.join(" dan ");
  return `${words.slice(0, -1).join(", ")}, dan ${words.at(-1)}`;
}

export const appsText = (apps: string[]): string =>
  apps.length === 0 ? "tidak digunakan" : `digunakan oleh ${joinWords(apps.map(appText))}`;

/** `update` = versi lengkap yang ditawarkan; `notes` = alasan sebuah tombol tidak ada. */
export function runtimeActions({ lang, version, full, apps, latest }: Runtime): {
  update: string | null;
  remove: boolean;
  notes: string[];
} {
  const notes: string[] = [];
  const updatable = lang === "node" || lang === "php";
  if (lang === "python") notes.push("Diperbarui bersama sistem operasi: sudo apt upgrade.");
  if (lang === "go")
    notes.push("Program Go berjalan tanpa runtime di server, jadi tidak ada yang diperbarui.");
  const system = lang === "python" && version === SYSTEM_PYTHON;
  if (system) notes.push("Python ini bawaan Ubuntu dan tidak dapat dihapus.");
  else if (apps.length > 0) notes.push("Tidak dapat dihapus selama masih digunakan.");
  return {
    update: updatable && full !== null && latest !== null && latest !== full ? latest : null,
    remove: !system && apps.length === 0,
    notes,
  };
}
