import type { GithubStatus } from "../api";

// Failures of GitHub that waiting does not solve. The engine only sends text; tests/web/new-app.test.ts makes sure that
// the texts recognised here are written by engine/lib/github.js and github-admin.js.

const BLOCKED = [
  /GitHub belum dihubungkan/i,
  /belum dipasang; pasang/i,
  /GitHub App sudah dihapus/i,
  /GitHub App tidak lagi terpasang/i,
  /GitHub App ditangguhkan/i,
  /GitHub App belum mendapat semua izin/i,
  /repositori tidak ada, atau belum diizinkan/i,
  /rusak; putuskan lalu hubungkan/i,
];

/** GitHub allows no more questions for now; the server waits a minute before it asks again. */
export const rateLimited = (error: string | null): boolean =>
  error !== null && /batas permintaan ke GitHub tercapai/i.test(error);

/** Whether the server can work with GitHub; null = not known, for example because GitHub does not answer. */
export function githubReady(status: Pick<GithubStatus, "state" | "problem"> | null) {
  if (status === null) return null;
  if (status.state === "broken") return githubBlocked(status.problem) ? false : null;
  return status.state === "ok";
}

/** true = the connection or its access must be repaired first; false = GitHub or the server is only out of reach. */
export const githubBlocked = (error: string | null): boolean =>
  error !== null && BLOCKED.some((text) => text.test(error));
