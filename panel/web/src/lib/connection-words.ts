import type { AccountKind, Connections, LastTest } from "../api";
import { ago, sentence } from "../format";
import type { Status } from "../ui/controls";

// The state of every connection in words, for the Sambungan page.

export type Words = { status: Status; label: string; text: string };

/** What it is for, and what happens without it. */
const PURPOSE: Record<AccountKind | "access", string> = {
  github:
    "Mengisi secret dan membuat pull request di repositori Anda. Tanpa GitHub, keduanya disalin sendiri.",
  cloudflare:
    "Membuat catatan DNS setiap domain. Tanpa Cloudflare, catatan tersebut dibuat sendiri.",
  storage:
    "Menyimpan salinan data aplikasi dan database di luar server ini. Tanpa penyimpanan, data tidak dicadangkan.",
  access:
    "Lapisan masuk tambahan untuk panel. Tanpa Access, panel dilindungi kata sandi dan kode 2FA.",
};

/** `reason` = why a test that just ran on this page failed; the server keeps only its time and result. */
export function testText(lastTest: LastTest, reason: string | null = null): string {
  if (lastTest === null) return "Belum pernah dites.";
  if (lastTest.ok) return `Tes terakhir berhasil ${ago(lastTest.at)}.`;
  return sentence(
    `Tes terakhir gagal ${ago(lastTest.at)}${reason === null ? "" : `: ${reason.trim()}`}`,
  );
}

function githubText({ app, repos }: Connections["github"]): string {
  const who = app?.owner ? `Akun ${app.owner}, ` : "";
  const count =
    repos === 0 ? "belum ada repositori yang diizinkan." : `${repos} repositori dapat digunakan.`;
  const text = who + count;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type Row = Connections[AccountKind | "access"];

/**
 * "ok" from GitHub means that GitHub itself has just answered. For Cloudflare and storage it only means that the
 * credential is stored, so "Terhubung" waits for a test that passed.
 */
export function connectionWords(
  kind: AccountKind | "access",
  row: Row,
  reason: string | null = null,
): Words {
  const { state, problem, lastTest } = row;
  if (state === "none") return { status: "off", label: "Belum terhubung", text: PURPOSE[kind] };
  if (state === "broken") return { status: "bad", label: "Bermasalah", text: sentence(problem) };
  if (state === "not-installed")
    return {
      status: "warn",
      label: "Belum selesai",
      text: "GitHub App sudah dibuat, tetapi belum dipasang di akun GitHub Anda.",
    };
  if (kind === "github" && "repos" in row)
    return {
      status: row.repos === 0 ? "warn" : "ok",
      label: "Terhubung",
      // An old failed test no longer counts: GitHub has just answered.
      text: [githubText(row), lastTest?.ok && testText(lastTest)].filter(Boolean).join(" "),
    };
  if (kind === "access")
    return {
      status: "ok",
      label: "Aktif",
      text: "Pengunjung panel masuk melalui Cloudflare lebih dahulu.",
    };
  if (lastTest === null) return { status: "off", label: "Tersimpan", text: testText(null) };
  return lastTest.ok
    ? { status: "ok", label: "Terhubung", text: testText(lastTest) }
    : { status: "bad", label: "Tes gagal", text: testText(lastTest, reason) };
}
