import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation } from "react-router";
import {
  ApiError,
  errorText,
  findJob,
  getJobLog,
  getJobs,
  type JobStarted,
  type JobView,
} from "../api";
import { jobTitle } from "../format";
import { ActionProblem } from "../lib/action-problem";
import { hasNotes, jobResult } from "../lib/job-result";
import { startProblem } from "../lib/job-start";
import { watchJobs } from "../lib/job-watch";
import { followsSetup } from "../lib/repo-setup";
import { useOverview } from "../overview";
import { useToast } from "../toast";
import { Spinner } from "./controls";

// Pekerjaan panjang berjalan di server, bukan di halaman ini. Penanda di pojok mengikuti pekerjaan yang sedang
// berjalan, termasuk setelah halaman dimuat ulang; log-nya ada di Aktivitas › Proses.

export const JOBS_PATH = "/activity/jobs";
/** Alamat log satu pekerjaan. */
export const jobPath = (id: string) => `${JOBS_PATH}?job=${id}`;

type JobApi = {
  /**
   * Tunggu pekerjaan yang baru diminta dimulai, lalu ikuti. `onDone` dipanggil saat selesai dengan hasil apa pun;
   * periksa `job.status`. Tidak dipanggil jika catatan pekerjaannya sudah tidak ada di server. Kembalikan `true` jika
   * hasilnya sudah tampil di halaman yang sedang dibuka: notifikasinya tidak ditampilkan.
   * Melempar jika tidak dimulai atau belum pasti: dialog menampilkannya sendiri, halaman memakai `problemText`.
   */
  begin: (request: Promise<JobStarted>, onDone?: (job: JobView) => unknown) => Promise<JobView>;
  /** Seperti `begin`, untuk tombol tanpa tempat pesan: kegagalannya menjadi notifikasi. */
  start: (request: Promise<JobStarted>, onDone?: (job: JobView) => unknown) => void;
  running: JobView | null;
};
const JobContext = createContext<JobApi | null>(null);

export function JobProvider({ children }: { children: ReactNode }) {
  const [running, setRunning] = useState<JobView | null>(null);
  const watch = useRef<ReturnType<typeof watchJobs> | null>(null);
  /** Yang meminta pekerjaan terakhir dari halaman ini. */
  const asked = useRef<{ id: string; onDone?: (job: JobView) => unknown } | null>(null);
  const toast = useToast();
  const { reload } = useOverview();
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });

  useEffect(() => {
    /** Some jobs end well with something left to do, which is only in their log. */
    const announce = async (job: JobView) => {
      const log = hasNotes(job) ? await getJobLog(job, 0).catch(() => null) : null;
      toast.show(jobResult(job, log?.text));
    };
    const jobs = watchJobs({
      list: getJobs,
      find: findJob,
      hidden: () => document.hidden,
      shown: setRunning,
      finished: (job) => {
        const seen = asked.current?.id === job.id && asked.current.onDone?.(job) === true;
        asked.current = null;
        if (!seen && !followsSetup(job, window.location)) void announce(job);
        reloadRef.current();
      },
    });
    watch.current = jobs;
    const visible = () => {
      if (!document.hidden) jobs.wake();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      jobs.stop();
    };
  }, [toast]);

  const begin = useCallback<JobApi["begin"]>(async (request, onDone) => {
    try {
      const { job } = await request;
      asked.current = { id: job.id, onDone };
      watch.current?.follow(job);
      return job;
    } catch (error) {
      const problem = startProblem(error);
      if (problem === null) throw error;
      watch.current?.look();
      throw problem;
    }
  }, []);
  const start = useCallback<JobApi["start"]>(
    (request, onDone) => {
      begin(request, onDone).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) return;
        const unsure = error instanceof ActionProblem && error.unsure;
        toast.show({
          tone: unsure ? "warn" : "bad",
          title: unsure ? "Jawaban server tidak diterima" : "Proses tidak dapat dimulai",
          description: errorText(error),
        });
      });
    },
    [begin, toast],
  );

  const value = useMemo(() => ({ begin, start, running }), [begin, start, running]);
  return (
    <JobContext.Provider value={value}>
      {children}
      <JobMark job={running} />
    </JobContext.Provider>
  );
}

/** Pesan kegagalan, dengan tautan ke daftar proses jika jawabannya ada di sana. */
export function problemText(error: unknown): ReactNode {
  if (!(error instanceof ActionProblem && error.jobs)) return errorText(error);
  return (
    <>
      {error.message} <Link to={JOBS_PATH}>Lihat proses</Link>
    </>
  );
}

function JobMark({ job }: { job: JobView | null }) {
  const page = useLocation();
  return (
    <div className="job" role="status">
      {job && page.pathname !== JOBS_PATH && !followsSetup(job, page) && (
        <>
          <Spinner />
          <span className="cut">{jobTitle(job)}</span>
          <Link className="btn sm" to={jobPath(job.id)}>
            Lihat log
          </Link>
        </>
      )}
    </div>
  );
}

export function useJob(): JobApi {
  const jobs = useContext(JobContext);
  if (!jobs) throw new Error("useJob di luar JobProvider");
  return jobs;
}

/** Jalankan `run` setiap kali sebuah proses berakhir selama halaman ini terbuka, bukan saat halamannya dibuka. */
export function useJobsEnded(run: () => void) {
  const id = useJob().running?.id;
  const seen = useRef(id);
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    const ended = seen.current !== undefined && seen.current !== id;
    seen.current = id;
    if (ended) latest.current();
  }, [id]);
}

/**
 * Tombol yang langsung memulai satu pekerjaan, tanpa konfirmasi. Server menjalankan satu pekerjaan pada satu waktu,
 * jadi tombolnya menunggu selama ada yang berjalan.
 */
export function JobButton({
  type,
  target = null,
  start: request,
  onDone,
  go,
  what,
  children,
}: {
  type: JobView["type"];
  /** `target` pekerjaannya, untuk membedakan tombol sejenis di satu halaman. */
  target?: string | null;
  start: () => Promise<JobStarted>;
  /** Lihat `start` di useJob. */
  onDone?: (job: JobView) => unknown;
  go?: boolean;
  /** Tambahan nama untuk pembaca layar, jika teks tombolnya sama di beberapa baris. */
  what?: string;
  children: ReactNode;
}) {
  const { start, running } = useJob();
  const [sending, setSending] = useState(false);
  /** Klik kedua dapat tiba sebelum React sempat memasang `sending`. */
  const sent = useRef(false);
  const mine = running?.type === type && running.target === target;
  const click = () => {
    if (sent.current || running) return;
    const started = request();
    const answered = () => {
      sent.current = false;
      setSending(false);
    };
    sent.current = true;
    setSending(true);
    started.then(answered, answered);
    start(started, onDone);
  };
  return (
    <button
      type="button"
      className={go ? "btn go" : "btn sm"}
      aria-disabled={sending || running !== null}
      onClick={click}
    >
      {(sending || mine) && <Spinner />}
      {children}
      {what && <span className="sr-only"> {what}</span>}
    </button>
  );
}
