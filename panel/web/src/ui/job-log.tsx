import { memo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, errorText, getJobLog, getJobs, type JobView, stopJob } from "../api";
import { addLog, EMPTY_LOG, lastLine, logText } from "../lib/ansi";
import { hasNotes, jobEnd } from "../lib/job-result";
import { useToast } from "../toast";
import { Notice, Pill, Spinner, Tick } from "./controls";
import { CopyButton } from "./copy";
import { useUnlock } from "./dialog";

const EVERY_MS = 1_000;
const RETRY_MS = 3_000;
const EXEC_KEPT_MS = 24 * 3_600_000;

/** Logs of ended jobs that may contain notes. They no longer change, so each is read once per page load. */
const ended = new Map<string, Promise<string>>();
function endedLog(job: JobView): Promise<string> {
  const known = ended.get(job.id);
  if (known) return known;
  const log = getJobLog(job, 0).then(({ text }) => text);
  ended.set(job.id, log);
  log.catch(() => ended.delete(job.id));
  return log;
}

/** Keadaan satu pekerjaan untuk daftar. */
export function JobPill({ job }: { job: JobView }) {
  const [log, setLog] = useState<string | undefined>();
  const noted = hasNotes(job);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for a job that has ended
  useEffect(() => {
    if (!noted) return;
    let alive = true;
    endedLog(job).then(
      (text) => alive && setLog(text),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [job.id, noted]);
  const { status, state } =
    job.status === "running" ? { status: "off" as const, state: "Berjalan" } : jobEnd(job, log);
  return (
    <span className="job-pill">
      <Pill status={status}>{state}</Pill>
    </span>
  );
}

/**
 * Kotak log yang dapat digulir. Tetap menampilkan bagian terbawah setiap `content` berganti, kecuali pengguna sedang
 * menggulir ke atas.
 */
export function LogBox({
  label,
  content,
  children,
}: {
  label: string;
  content: unknown;
  children: ReactNode;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: dijalankan ulang tiap isinya bertambah
  useLayoutEffect(() => {
    if (ref.current && stick.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [content]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: <pre> menjaga spasi dan baris log
    <pre
      ref={ref}
      className="log log-wrap"
      role="region"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: kotak yang dapat digulir harus dapat dicapai keyboard
      tabIndex={0}
      onScroll={({ currentTarget: box }) => {
        stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      }}
    >
      {children}
    </pre>
  );
}

/** Elemen sendiri per bagian log: saat log bertambah, peramban hanya menata ulang bagian yang berubah. */
const LogPart = memo(({ text }: { text: string }) => <span className="log-part">{text}</span>);

/**
 * Log satu pekerjaan, diikuti sampai selesai, dengan keadaan dan hasilnya. Pasang `key={job.id}`. Hasil perintah
 * aplikasi yang terkunci meminta kode 2FA di sini; yang sudah terbaca tetap tampil. `onEnd` dipanggil sekali.
 */
export function JobLog({ job, onEnd }: { job: JobView; onEnd?: (job: JobView) => void }) {
  const [current, setCurrent] = useState(job);
  const [log, setLog] = useState(EMPTY_LOG);
  const [finished, setFinished] = useState(false);
  /** Catatannya sudah tidak ada di server, jadi hasilnya tidak akan pernah diketahui. */
  const [gone, setGone] = useState(false);
  /** Catatannya dihapus; hasilnya mungkin sudah diketahui dari daftar. */
  const [missing, setMissing] = useState(false);
  const [locked, setLocked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const { unlocked, ask } = useUnlock(job.target ?? "");
  const toast = useToast();
  const offset = useRef(0);
  const ended = useRef(false);
  const latest = useRef(job);
  const state = useRef<HTMLDivElement>(null);
  const stopFocused = useRef(false);
  const onEndRef = useRef(onEnd);
  useEffect(() => {
    onEndRef.current = onEnd;
  });
  const wait = locked && !unlocked;

  // biome-ignore lint/correctness/useExhaustiveDependencies: satu pekerjaan selama komponen hidup (key)
  useEffect(() => {
    if (wait || finished) return;
    let alive = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (last: JobView) => {
      if (last.status === "running" || ended.current) return;
      ended.current = true;
      onEndRef.current?.(last);
    };
    const show = (next: JobView) => {
      latest.current = next;
      setCurrent(next);
      end(next);
    };
    const vanished = () => {
      setMissing(true);
      if (latest.current.status !== "running") return;
      setGone(true);
      show({ ...latest.current, status: "lost" });
    };
    const refused = async (error: unknown): Promise<number | null> => {
      if (error instanceof ApiError && error.status === 401) return null;
      if (error instanceof ApiError && error.locked) {
        // Isinya terkunci, tetapi keadaannya tetap ada di daftar pekerjaan.
        const found = await getJobs().then(
          (jobs) => jobs.find(({ id }) => id === job.id) ?? null,
          () => undefined,
        );
        if (!alive) return null;
        if (found) show(found);
        else if (found === null) vanished();
        setLocked(true);
        return null;
      }
      if (/tidak ditemukan/.test(errorText(error))) {
        setProblem(null);
        vanished();
        setFinished(true);
        return null;
      }
      setProblem(errorText(error));
      return RETRY_MS;
    };
    const read = async () => {
      if (document.hidden || reading) return;
      reading = true;
      let next: number | null;
      try {
        const chunk = await getJobLog(job, offset.current);
        if (!alive) return;
        offset.current = chunk.offset;
        setProblem(null);
        setLocked(false);
        setLog((old) => addLog(old, chunk.text, { truncated: chunk.truncated }));
        show(chunk.job);
        const over = chunk.job.status !== "running";
        if (over && chunk.text === "") setFinished(true);
        // Satu jawaban paling banyak 64 KB: selama masih ada sisanya, langsung lanjut.
        next = over ? (chunk.text === "" ? null : 0) : chunk.text.length > 16_000 ? 0 : EVERY_MS;
      } catch (error) {
        if (!alive) return;
        next = await refused(error);
      } finally {
        reading = false;
      }
      if (alive && next !== null) timer = setTimeout(read, next);
    };
    const visible = () => {
      clearTimeout(timer);
      void read();
    };
    void read();
    document.addEventListener("visibilitychange", visible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [wait, finished]);

  const tail = lastLine(log);
  const count = log.blocks.reduce((sum, part) => sum + part.lines.length, tail === "" ? 0 : 1);
  const running = current.status === "running";
  const exec = current.type === "app-exec";
  const result = gone
    ? {
        status: "off" as const,
        state: "Hasilnya tidak diketahui",
        description: "Catatan proses ini sudah tidak ada di server.",
      }
    : jobEnd(current, logText(log));

  // Tombol Hentikan hilang saat proses berakhir; fokusnya pindah ke hasilnya, bukan ke awal halaman.
  useLayoutEffect(() => {
    if (running || !stopFocused.current) return;
    stopFocused.current = false;
    state.current?.focus();
  }, [running]);

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await stopJob(job.id);
    } catch (error) {
      setStopping(false);
      toast.show({
        tone: "bad",
        title: "Perintah tidak dapat dihentikan",
        description: errorText(error),
      });
    }
  };

  const old = Date.now() - Date.parse(current.startedAt) > EXEC_KEPT_MS;
  let empty: ReactNode = running ? "Menunggu keluaran…" : "Membaca keluaran…";
  if (wait) empty = "Keluaran terkunci.";
  else if (missing)
    empty = gone
      ? "Keluarannya tidak lagi tersedia."
      : "Catatan proses ini sudah tidak ada di server.";
  else if (finished)
    empty =
      exec && old
        ? "Keluaran perintah hanya disimpan selama 24 jam dan sudah dihapus."
        : "Tidak ada keluaran.";

  return (
    <>
      <div className="tools">
        <div className="job-state" role="status" ref={state} tabIndex={-1}>
          {running ? (
            <>
              <Spinner />
              <strong>{stopping ? "Menghentikan…" : "Berjalan…"}</strong>
            </>
          ) : (
            <>
              <Tick status={result.status} />
              <div>
                <strong>{result.state}.</strong>
                {result.description && <p className="dim sm-t">{result.description}</p>}
              </div>
            </>
          )}
        </div>
        <div className="acts">
          {running && exec && (
            <button
              type="button"
              className="btn sm"
              aria-disabled={stopping}
              onClick={stop}
              onFocus={() => {
                stopFocused.current = true;
              }}
              onBlur={() => {
                stopFocused.current = false;
              }}
            >
              Hentikan
            </button>
          )}
          {count > 0 && (
            <CopyButton
              what={log.dropped ? "Bagian akhir keluaran" : "Keluaran"}
              value={() => logText(log)}
            />
          )}
        </div>
      </div>
      {wait && (
        <Notice
          status="off"
          title="Keluaran perintah terkunci"
          action={
            <button type="button" className="btn sm" onClick={() => void ask()}>
              Masukkan kode 2FA
            </button>
          }
        >
          Hasil perintah dapat berisi rahasia, jadi hanya terbaca selama akses aplikasi terbuka.
        </Notice>
      )}
      {problem && (
        <Notice status="warn" title="Log tidak dapat dibaca">
          {problem} {!finished && "Mencoba lagi…"}
        </Notice>
      )}
      {log.dropped && (
        <p className="job-cut dim">
          Log ini terlalu panjang. Yang ditampilkan dan disalin hanya{" "}
          {count.toLocaleString("id-ID")} baris terakhir.
        </p>
      )}
      <LogBox label="Keluaran" content={log}>
        {log.blocks.map((part) => (
          <LogPart key={part.id} text={part.text} />
        ))}
        {tail !== "" && <LogPart text={tail} />}
        {count === 0 && <span className="dim">{empty}</span>}
      </LogBox>
    </>
  );
}
