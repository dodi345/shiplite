import type { JobView } from "../api";

// Follows the jobs that run on the server. One at a time as a rule, but freezing a space waits for almost nothing, so it
// can run beside another (clashes in engine/lib/jobs.js). Without React, so that it can be tested.

const EVERY_MS = 2_000;
/** Tab yang tidak terlihat; wake() memeriksa seketika saat terlihat lagi. */
const HIDDEN_EVERY_MS = 15_000;
/** Pekerjaan yang baru diminta dapat menunggu kunci engine sampai 30 detik sebelum tercatat. */
const LOOK_MS = 40_000;

/** The running job of this kind for this target; null = there is none. */
export const findRunning = (
  jobs: JobView[],
  type: JobView["type"],
  target: string | null,
): JobView | null => jobs.find((job) => job.type === type && job.target === target) ?? null;

/**
 * The jobs a new job has to wait for. On a shared server a command runs beside other work (clashes in
 * engine/lib/jobs.js), except beside a change to its own app: `app` = the app that will be changed.
 */
export const blocking = (jobs: JobView[], shared: boolean, app?: string): JobView[] =>
  jobs.filter(
    ({ type, target }) => type !== "app-exec" || !shared || (app !== undefined && target === app),
  );

/** Must work on a database wait? It changes and restarts the apps that use it. */
export const databaseWaits = (
  jobs: JobView[],
  shared: boolean,
  links: { app: string }[],
): boolean =>
  blocking(jobs, shared).length > 0 ||
  links.some(({ app }) => blocking(jobs, shared, app).length > 0);

export function watchJobs(deps: {
  list: () => Promise<JobView[]>;
  /** Satu pekerjaan yang tidak lagi ada di daftar; null = memang sudah tidak ada. */
  find: (job: JobView) => Promise<JobView | null>;
  hidden: () => boolean;
  /** All jobs that run now, in the order in which they were found. */
  shown: (jobs: JobView[]) => void;
  finished: (job: JobView) => void;
}) {
  const running = new Map<string, { job: JobView; done?: (job: JobView) => void }>();
  /** Menunggu sesuatu: jawaban pertama setelah halaman dibuka, pekerjaan yang dicari, atau pekerjaan selesai. */
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** Sampai kapan pekerjaan yang belum terlihat tetap dicari. */
  let lookUntil = 0;
  /** Jawaban pemeriksaan yang bukan giliran terakhir diabaikan. */
  let turn = 0;

  const show = () => deps.shown([...running.values()].map(({ job }) => job));
  const wait = () => {
    clearTimeout(timer);
    if (active) timer = setTimeout(check, deps.hidden() ? HIDDEN_EVERY_MS : EVERY_MS);
  };

  async function check(): Promise<void> {
    clearTimeout(timer);
    turn += 1;
    const mine = turn;
    let jobs: JobView[];
    try {
      jobs = await deps.list();
    } catch {
      // Koneksi putus, misalnya panel dimulai ulang oleh pekerjaan ini. Coba lagi.
      if (mine === turn) wait();
      return;
    }
    // undefined = could not be asked now, so it is asked again; that must not hold back the end of another job.
    const answers = await Promise.all(
      [...running.values()].map(async ({ job }) => ({
        id: job.id,
        now: jobs.find(({ id }) => id === job.id) ?? (await deps.find(job).catch(() => undefined)),
      })),
    );
    if (mine !== turn) return;

    const found = jobs.filter(({ id, status }) => status === "running" && !running.has(id));
    const ended = answers.filter(({ now }) => now !== undefined && now?.status !== "running");
    const ends = ended.map(({ id, now }) => ({ now, done: running.get(id)?.done }));
    for (const { id } of ended) running.delete(id);
    for (const job of found) running.set(job.id, { job });
    if (found.length > 0) lookUntil = 0;
    active = running.size > 0 || Date.now() < lookUntil;
    wait();
    if (found.length > 0 || ended.length > 0) show();
    for (const { now, done } of ends) {
      if (!now) continue;
      deps.finished(now);
      done?.(now);
    }
  }

  void check();
  return {
    follow(job: JobView, done?: (job: JobView) => void) {
      if (stopped) return;
      turn += 1;
      running.set(job.id, { job, done });
      lookUntil = 0;
      active = true;
      show();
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
