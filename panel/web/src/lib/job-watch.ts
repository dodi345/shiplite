import type { JobView } from "../api";

// Mengikuti pekerjaan yang sedang berjalan di server (hanya satu pada satu waktu). Tanpa React, supaya dapat diuji.

const EVERY_MS = 2_000;
/** Tab yang tidak terlihat; wake() memeriksa seketika saat terlihat lagi. */
const HIDDEN_EVERY_MS = 15_000;
/** Pekerjaan yang baru diminta dapat menunggu kunci engine sampai 30 detik sebelum tercatat. */
const LOOK_MS = 40_000;

export function watchJobs(deps: {
  list: () => Promise<JobView[]>;
  /** Satu pekerjaan yang tidak lagi ada di daftar; null = memang sudah tidak ada. */
  find: (job: JobView) => Promise<JobView | null>;
  hidden: () => boolean;
  /** Pekerjaan yang sekarang berjalan, atau null. */
  shown: (job: JobView | null) => void;
  finished: (job: JobView) => void;
}) {
  let running: JobView | null = null;
  let onDone: ((job: JobView) => void) | undefined;
  /** Menunggu sesuatu: jawaban pertama setelah halaman dibuka, pekerjaan yang dicari, atau pekerjaan selesai. */
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** Sampai kapan pekerjaan yang belum terlihat tetap dicari. */
  let lookUntil = 0;
  /** Jawaban pemeriksaan yang bukan giliran terakhir diabaikan. */
  let turn = 0;

  const wait = () => {
    clearTimeout(timer);
    if (active) timer = setTimeout(check, deps.hidden() ? HIDDEN_EVERY_MS : EVERY_MS);
  };

  async function check(): Promise<void> {
    clearTimeout(timer);
    turn += 1;
    const mine = turn;
    const job = running;
    let found: JobView | null;
    try {
      const jobs = await deps.list();
      found = job
        ? (jobs.find(({ id }) => id === job.id) ?? (await deps.find(job)))
        : (jobs.find(({ status }) => status === "running") ?? null);
    } catch {
      // Koneksi putus, misalnya panel dimulai ulang oleh pekerjaan ini. Coba lagi.
      if (mine === turn) wait();
      return;
    }
    if (mine !== turn) return;
    if (found?.status === "running") {
      if (!job) {
        lookUntil = 0;
        running = found;
        deps.shown(found);
      }
      wait();
      return;
    }
    const done = onDone;
    running = null;
    onDone = undefined;
    active = Date.now() < lookUntil;
    wait();
    if (!job) return;
    deps.shown(null);
    if (!found) return;
    deps.finished(found);
    done?.(found);
  }

  void check();
  return {
    follow(job: JobView, done?: (job: JobView) => void) {
      if (stopped) return;
      turn += 1;
      running = job;
      onDone = done;
      lookUntil = 0;
      active = true;
      deps.shown(job);
      wait();
    },
    /** Tab terlihat lagi: periksa sekali, karena pekerjaan dapat dimulai dari tempat lain. */
    wake() {
      if (stopped) return;
      active = true;
      void check();
    },
    /** Ada, atau mungkin ada, pekerjaan di server yang belum terlihat di sini. */
    look() {
      if (stopped) return;
      lookUntil = Date.now() + LOOK_MS;
      active = true;
      void check();
    },
    stop() {
      stopped = true;
      turn += 1;
      active = false;
      clearTimeout(timer);
    },
  };
}
