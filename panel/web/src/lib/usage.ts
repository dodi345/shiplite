import type { Session } from "../api";
import type { Status } from "../ui/controls";

// The use of a space against its quota. RAM is a real limit; disk is measured and refuses new work from 100%.

const NEAR = 0.9;

export type QuotaWords = { status: Status; title: string | null; text: string | null };
const FINE: QuotaWords = { status: "ok", title: null, text: null };

/** Nothing is said below 90%. `limit` null = no quota; `used` null = not measured yet. */
export function quotaWords(
  kind: "memory" | "disk",
  used: number | null,
  limit: number | null,
  role: Session["role"],
): QuotaWords {
  if (used === null || limit === null || used < limit * NEAR) return FINE;
  const over = used >= limit;
  const more =
    role === "manager"
      ? "tambah jatahnya di halaman Ruang"
      : "minta pengelola server menambah jatahnya";
  const text =
    kind === "memory"
      ? `${over ? "Sistem" : "Jika jatahnya habis, sistem"} menghentikan aplikasi terbesar, lalu memulainya ulang. Kurangi pemakaian RAM aplikasi Anda, atau ${more}.`
      : `${
          over
            ? "Deployment, pemulihan, impor, serta aplikasi dan database baru ditolak. Aplikasi yang sudah berjalan tidak dihentikan."
            : "Jika jatahnya habis, deployment, pemulihan, impor, serta aplikasi dan database baru ditolak."
        } Hapus berkas yang tidak diperlukan, atau ${more}.`;
  const name = kind === "memory" ? "RAM" : "disk";
  return over
    ? { status: "bad", title: `Jatah ${name} habis`, text }
    : { status: "warn", title: `${kind === "memory" ? name : "Disk"} hampir mencapai jatah`, text };
}

/** What `pendingRestart` means for those apps; every space has them after an update that starts apps in another way. */
export const restartEffect = (quota: boolean, shared: boolean): string =>
  `${quota ? "belum masuk jatah atau " : ""}belum dipisahkan dari ${shared ? "ruang" : "aplikasi"} lain sampai dimulai ulang.`;

export type CpuSample = { cpuUsec: number | null; at: number };

/** Share of one CPU between two measurements (`at` in ms); null = not known. */
export function cpuShare(before: CpuSample | null, now: CpuSample): number | null {
  if (before === null || before.cpuUsec === null || now.cpuUsec === null) return null;
  const used = now.cpuUsec - before.cpuUsec;
  const passed = (now.at - before.at) * 1000;
  // The counter starts again when all apps of the space have stopped.
  return used < 0 || passed <= 0 ? null : used / passed;
}
