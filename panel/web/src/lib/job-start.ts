import { jobTitle } from "../format";
import { ActionProblem } from "./action-problem";
import { answerLost } from "./backup-outcome";

// Engine menolak pekerjaan yang tidak boleh berjalan bersama yang lain dengan teks (engine/lib/jobs.js);
// tests/web/job-start.test.ts memastikan teks yang dikenali di sini memang ditulis engine.

const RUNNING = /^Pekerjaan lain sedang berjalan: (\S+)(?: (.+))?$/;
/** A job the user may not see: of another space, or of the server. */
const HIDDEN = "Server sedang mengerjakan hal lain; coba lagi nanti";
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
  if (text === HIDDEN)
    return new ActionProblem("Server sedang mengerjakan hal lain. Coba lagi nanti.");
  if (text === STARTING)
    return new ActionProblem("Proses lain baru saja dimulai. Coba lagi setelah selesai.", {
      jobs: true,
    });
  return null;
}
