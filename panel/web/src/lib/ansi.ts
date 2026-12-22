// Keluaran terminal menjadi teks biasa, dan log yang datang sepotong-sepotong menjadi sejumlah baris terakhir.

/** Baris yang disimpan dan ditampilkan paling banyak. */
const MAX_LINES = 5_000;
/** Seluruh teksnya; kira-kira sebanyak yang disimpan engine untuk satu pekerjaan. */
export const MAX_CHARS = 1_000_000;
/** Satu baris yang belum selesai (misalnya keluaran biner) tidak boleh membuat halaman macet. */
const MAX_LINE = 20_000;
/** Satu bagian ditampilkan sebagai satu elemen: cukup kecil untuk ditata cepat, dan yang sudah penuh tidak disentuh lagi. */
const BLOCK_LINES = 200;
const BLOCK_CHARS = 32_000;

const LINE_CUT = "[awal baris dipotong] ";
const GAP = "[Sebagian keluaran terlewat di sini]";
const HEAD_CUT = "[Bagian awal log tidak disertakan]";

// Urutan: judul dan tautan terminal (OSC), warna dan gerak kursor (CSI), pilihan huruf, lalu yang lain.
const ESCAPES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: justru karakter kendali yang dibuang
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[()*+][0-9A-Za-z]|[@-Z\\^_=>78])/g;
/** Karakter kendali selain tab, baris baru, dan \r. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: justru karakter kendali yang dibuang
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** \r mengembalikan kursor ke awal baris: yang terlihat di terminal hanya tulisan terakhirnya. */
function lastWritten(line: string): string {
  const text = line.replace(/\r+$/, "");
  return text.slice(text.lastIndexOf("\r") + 1);
}

export function stripAnsi(text: string): string {
  return text.replace(ESCAPES, "").replace(CONTROLS, "").split("\n").map(lastWritten).join("\n");
}

/** `text` = semua barisnya, masing-masing diakhiri baris baru. `id` tetap selama bagiannya masih ada. */
type LogBlock = { readonly id: number; readonly lines: readonly string[]; readonly text: string };
export type LogText = {
  /** Baris yang sudah selesai, tanpa kode terminal. */
  readonly blocks: readonly LogBlock[];
  /** Baris terakhir yang mungkin belum selesai, masih mentah: kode warna dapat terpotong di antara dua potongan. */
  readonly tail: string;
  /** Awal `tail` sudah dibuang. */
  readonly tailCut: boolean;
  /** Bagian awal log sudah dibuang supaya muat. */
  readonly dropped: boolean;
};
export const EMPTY_LOG: LogText = { blocks: [], tail: "", tailCut: false, dropped: false };

const block = (id: number, lines: readonly string[]): LogBlock => ({
  id,
  lines,
  text: `${lines.join("\n")}\n`,
});

/** Baris untuk ditampilkan; baris yang awalnya dibuang menyebutkannya sendiri, juga setelah disalin. */
function readable(raw: string, cut: boolean): string {
  const line = stripAnsi(raw);
  // Yang ditimpa \r memang tidak terlihat di terminal, jadi tidak ada yang hilang.
  const lost = cut && !/\r[^\r]/.test(raw);
  return lost || line.length > MAX_LINE ? LINE_CUT + line.slice(-MAX_LINE) : line;
}

/** Isi dulu bagian terakhir sampai penuh, lalu buat bagian baru. */
function append(blocks: LogBlock[], lines: readonly string[]): void {
  let id = blocks.at(-1)?.id ?? 0;
  let at = 0;
  while (at < lines.length) {
    const last = blocks.at(-1);
    const open = last && last.lines.length < BLOCK_LINES && last.text.length < BLOCK_CHARS;
    const filled = open ? [...last.lines] : [];
    let size = open ? last.text.length : 0;
    while (at < lines.length && filled.length < BLOCK_LINES && size < BLOCK_CHARS) {
      const line = lines[at] ?? "";
      filled.push(line);
      size += line.length + 1;
      at += 1;
    }
    if (open) blocks.pop();
    else id += 1;
    blocks.push(block(id, filled));
  }
}

/** Buang baris terlama sampai jumlah baris dan karakternya muat; true jika ada yang dibuang. */
function trim(blocks: LogBlock[], maxLines: number, maxChars: number): boolean {
  let lines = blocks.reduce((sum, part) => sum + part.lines.length, 0) - maxLines;
  let chars = blocks.reduce((sum, part) => sum + part.text.length, 0) - maxChars;
  const dropped = lines > 0 || chars > 0;
  while (lines > 0 || chars > 0) {
    const first = blocks.shift();
    if (!first) break;
    let count = 0;
    while (count < first.lines.length && (lines > 0 || chars > 0)) {
      chars -= (first.lines[count] ?? "").length + 1;
      lines -= 1;
      count += 1;
    }
    if (count < first.lines.length) blocks.unshift(block(first.id, first.lines.slice(count)));
  }
  return dropped;
}

/**
 * Sambung satu potongan. `truncated` = potongan ini tidak menyambung dengan yang terakhir: di antaranya sudah dibuang
 * server, jadi baris yang terpotong di kedua sisinya dibuang.
 */
export function addLog(
  log: LogText,
  chunk: string,
  {
    truncated = false,
    maxLines = MAX_LINES,
  }: { truncated?: boolean; maxLines?: number | undefined } = {},
): LogText {
  if (chunk === "" && !truncated) return log;
  const blocks = [...log.blocks];
  let { tail, tailCut, dropped } = log;
  let text = chunk;
  if (truncated) {
    if (blocks.length > 0 || tail !== "") append(blocks, [GAP]);
    else dropped = true;
    tail = "";
    const end = chunk.indexOf("\n");
    // Tanpa baris baru, seluruh potongan adalah bagian dari satu baris panjang.
    tailCut = end === -1 && chunk !== "";
    text = chunk.slice(end + 1);
  }
  const parts = (tail + text).split("\n");
  tail = parts.pop() ?? "";
  if (parts.length > 0) {
    append(
      blocks,
      parts.map((line, index) => readable(line, index === 0 && tailCut)),
    );
    tailCut = false;
  }
  if (tail.length > MAX_LINE) {
    tail = tail.slice(-MAX_LINE);
    tailCut = true;
  }
  if (trim(blocks, tail === "" ? maxLines : maxLines - 1, MAX_CHARS - tail.length)) dropped = true;
  return { blocks, tail, tailCut, dropped };
}

/** Baris yang belum selesai, untuk ditampilkan; "" jika tidak ada. */
export const lastLine = ({ tail, tailCut }: LogText): string =>
  tail === "" ? "" : readable(tail, tailCut);

export function logLines(log: LogText): string[] {
  const lines = log.blocks.flatMap((part) => part.lines);
  return log.tail === "" ? lines : [...lines, lastLine(log)];
}

/** Untuk disalin: juga menyebutkan jika bagian awalnya tidak ada. */
export const logText = (log: LogText): string =>
  (log.dropped ? [HEAD_CUT, ...logLines(log)] : logLines(log)).join("\n");
