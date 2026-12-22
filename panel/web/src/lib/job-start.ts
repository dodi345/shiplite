import { jobTitle } from "../format";
import { ActionProblem } from "./action-problem";
import { answerLost } from "./backup-outcome";

// Engine menjalankan satu pekerjaan pada satu waktu dan menolak dengan teks (engine/lib/jobs.js);
// tests/web/job-start.test.ts memastikan teks yang dikenali di sini memang ditulis engine.

const RUNNING = /^Pekerjaan lain sedang berjalan: (\S+)(?: (.+))?$/;
const STARTING = "pekerjaan lain sedang dinyalakan; coba lagi";

/**
 * Alasan pekerjaan tidak dimulai, atau belum tentu dimulai, yang berarti ada proses di server yang belum terlihat di
 * halaman ini. null = penolakan biasa, tampilkan pesan server.
 */
export function startProblem(error: unknown): ActionProblem | null {
  if (answerLost(error))
    return new ActionProblem(
      "Belum diketahui apakah proses sudah dimulai. Periksa Aktivitas › Proses sebelum mencoba lagi.",
      { unsure: true, jobs: true },
    );
  const text = error instanceof Error ? error.message : "";
  const [, type, target = null] = RUNNING.exec(text) ?? [];
  if (type !== undefined)
    return new ActionProblem(
      `Proses lain sedang berjalan: ${jobTitle({ type, target })}. Coba lagi setelah selesai.`,
      { jobs: true },
    );
  if (text === STARTING)
    return new ActionProblem("Proses lain baru saja dimulai. Coba lagi setelah selesai.", {
      jobs: true,
    });
  return null;
}
