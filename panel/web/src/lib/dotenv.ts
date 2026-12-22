// Membaca isi .env yang ditempel, dengan aturan kutip yang sama dengan berkas .env di server (engine/lib/envfile.js):
// kutip tunggal apa adanya, kutip ganda dengan \" \\ \$ \`. Yang tidak didukung dilaporkan dengan nomor baris, tidak
// ditebak. Pesan tidak pernah memuat isi baris, karena baris itu bisa berisi rahasia.

export type DotenvProblem = { line: number; message: string };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Alasan nama variabel ini tidak dapat dipakai; null = sah. Aturannya sama dengan di panel/src/http/apps.ts. */
export function envNameProblem(name: string): string | null {
  if (!NAME.test(name))
    return "Nama variabel hanya boleh berisi huruf, angka, dan _, serta tidak boleh diawali angka.";
  return name === "prototype" || name in Object.prototype
    ? `Nama ${name} tidak dapat dipakai.`
    : null;
}

/** Baris yang jelas variabel baru. "abc==" bukan: itu akhir kunci base64. */
const NEXT_VARIABLE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?!=*\s*$)/;
/** `\n` di dalam kutip ganda yang tidak didahului garis miring yang di-escape. */
const hasNewlineEscape = (inside: string) => inside.replace(/\\[\\"$`]/g, "").includes("\\n");
const QUOTED = { "'": /^'([^']*)'(.*)$/, '"': /^"((?:[^"\\]|\\.)*)"(.*)$/ };

/** Nilai satu baris, atau alasan nilai itu tidak dapat dipakai. */
function readValue(
  raw: string,
): { value: string; newline?: boolean } | { problem: string; open?: "'" | '"' } {
  const text = raw.trim();
  const quote = text[0];
  if (quote === "`") return { problem: "Tanda kutip terbalik (`) tidak didukung." };
  // Komentar harus didahului spasi: A=#fff dan A=a#b adalah nilai.
  if (quote !== "'" && quote !== '"') return { value: raw.replace(/\s#.*$/, "").trim() };
  const [, inside, after = ""] = QUOTED[quote].exec(text) ?? [];
  if (inside === undefined)
    return {
      problem: "Tanda kutip tidak ditutup. Nilai yang terdiri dari beberapa baris tidak didukung.",
      open: quote,
    };
  if (!/^\s*(?:#.*)?$/.test(after)) return { problem: "Ada teks setelah tanda kutip penutup." };
  if (quote === "'") return { value: inside };
  return { value: inside.replace(/\\(["\\$`])/g, "$1"), newline: hasNewlineEscape(inside) };
}

/**
 * Jika `problems` tidak kosong, jangan kirim apa pun: `values` hanya berisi baris yang terbaca. `notes` bukan masalah,
 * tetapi perlu diketahui sebelum menyimpan.
 */
export function parseDotenv(text: string): {
  values: Record<string, string>;
  problems: DotenvProblem[];
  notes: DotenvProblem[];
} {
  const values: Record<string, string> = {};
  const problems: DotenvProblem[] = [];
  const notes: DotenvProblem[] = [];
  const seen = new Map<string, number>();
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = i + 1;
    const content = (lines[i] ?? "").trim();
    if (content === "" || content.startsWith("#")) continue;
    const refuse = (message: string) => problems.push({ line, message });

    const equals = content.indexOf("=");
    if (equals === -1) {
      refuse("Harus berbentuk NAMA=nilai.");
      continue;
    }
    const name = content
      .slice(0, equals)
      .replace(/^export\s+/, "")
      .trim();
    const problem = envNameProblem(name);
    if (problem !== null) refuse(problem);
    // Bukan nama sama sekali: isinya tidak perlu diperiksa.
    if (!NAME.test(name)) continue;
    const first = seen.get(name);
    if (problem === null && first === undefined) seen.set(name, line);
    else if (problem === null) refuse(`${name} sudah ditulis di baris ${first}.`);

    const result = readValue(content.slice(equals + 1));
    if ("value" in result) {
      if (seen.get(name) === line) values[name] = result.value;
      if (result.newline)
        notes.push({
          line,
          message: `${name}: \\n disimpan sebagai dua karakter, bukan sebagai baris baru.`,
        });
      continue;
    }
    refuse(result.problem);
    // Lewati sisa nilai beberapa baris, supaya setiap barisnya tidak dilaporkan sendiri-sendiri.
    while (result.open && i + 1 < lines.length && !NEXT_VARIABLE.test(lines[i + 1] ?? "")) {
      i += 1;
      if (lines[i]?.includes(result.open)) break;
    }
  }
  return { values, problems, notes };
}
