// @ts-check
// Teks perintah → argumen, tanpa shell: spasi memisahkan, '…', "…", dan \ berlaku seperti di sh. Variabel, glob, pipa,
// dan ";" tidak punya arti khusus (untuk itu: sh -c "…").
import { DeployError } from "./errors.js";

/**
 * @param {string} text
 * @returns {string[]} minimal satu, dan yang pertama tidak kosong
 */
export function splitCommand(text) {
  if (text.includes("\0")) throw new DeployError("perintah tidak boleh memuat karakter NUL");
  /** @type {string[]} */
  const words = [];
  /** Kata yang sedang disusun; null = di antara dua kata. @type {string | null} */
  let word = null;
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null && ch === quote) {
      quote = null;
    } else if (ch === "\\" && quote !== "'") {
      i += 1;
      if (i >= text.length) throw new DeployError('perintah tidak boleh diakhiri "\\"');
      const next = text.charAt(i);
      if (next === "\n") continue; // "\" di akhir baris: perintahnya bersambung
      word = (word ?? "") + (quote === '"' && !'\\"$`'.includes(next) ? `\\${next}` : next);
    } else if (quote !== null) {
      word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + ch;
    }
  }
  if (quote !== null) throw new DeployError(`tanda kutip ${quote} tidak ditutup`);
  if (word !== null) words.push(word);
  if (!words[0]) throw new DeployError("perintah wajib diisi");
  return words;
}
