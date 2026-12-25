import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import {
  ApiError,
  type DatabaseView,
  errorText,
  getJobLog,
  importDatabase,
  type JobView,
  uploadSql,
} from "../../api";
import { bytes } from "../../format";
import { answerLost } from "../../lib/backup-outcome";
import {
  importCommand,
  importEffects,
  importSummary,
  importWaits,
  KEEP_DAYS,
  missingVersion,
  newerVersion,
} from "../../lib/database-words";
import { databaseWaits, findRunning } from "../../lib/job-watch";
import { sqlFileProblem } from "../../lib/sql-file";
import { useSession } from "../../session";
import { Card, Empty, Meter, Notice } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { useConfirm } from "../../ui/dialog";
import { jobPath, useJob } from "../../ui/jobs";
import { changeResult, Effects } from "./Backups";
import { NewerTools, useMissingTools } from "./NewerTools";
import {
  connectionBody,
  ENGINE_LABELS,
  familyOf,
  TestedConnection,
  targetText,
  useTestedConnection,
} from "./parts";

const AGAIN = "Perbaiki penyebabnya, lalu coba lagi.";
export const importResult = (name: string, error: string | null) =>
  changeResult(`Impor ke ${name}`, error, AGAIN);

export function ImportTab({ database, reload }: { database: DatabaseView; reload: () => void }) {
  const { space } = useSession();
  if (database.origin === "connected")
    return (
      <Card>
        <Empty
          title="Impor tidak tersedia untuk database ini"
          action={
            <Link className="btn" to="/databases">
              Lihat daftar database
            </Link>
          }
        >
          Database ini dihubungkan, bukan dibuat oleh Shiplite, sehingga isinya tidak diganti dari
          sini. Impor datanya langsung di layanannya, atau buat database baru di Shiplite, lalu
          impor ke sana.
        </Empty>
      </Card>
    );
  if (space?.frozen === true)
    return (
      <div className="app-stale">
        <Notice status="off">Data tidak dapat diimpor selama ruang dibekukan.</Notice>
      </div>
    );
  return <ImportForm database={database} reload={reload} />;
}

/** A file that was chosen. It is sent at once; the import starts later, with a code. */
type Chosen = { name: string; size: number } & (
  | { state: "sending"; sent: number }
  | { state: "ready"; upload: string }
  | { state: "failed"; problem: string }
  | { state: "too-large" }
);

/** Sends one file at a time. Another choice, or leaving the page, stops what was being sent. */
function useSqlUpload({ id, engine }: DatabaseView) {
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const clear = () => {
    running.current?.abort();
    running.current = null;
    setChosen(null);
  };
  const choose = async (file: File) => {
    clear();
    const own = new AbortController();
    running.current = own;
    const { signal } = own;
    const about = { name: file.name, size: file.size };
    const show = (next: Chosen) => signal.aborted || setChosen(next);
    show({ ...about, state: "sending", sent: 0 });
    try {
      const problem = await sqlFileProblem(file, engine);
      if (signal.aborted) return;
      if (problem !== null)
        return show(
          problem.text === null
            ? { ...about, state: "too-large" }
            : { ...about, state: "failed", problem: problem.text },
        );
      const onSent = (sent: number) => show({ ...about, state: "sending", sent });
      const { upload } = await uploadSql(id, file, { onSent, signal });
      show({ ...about, state: "ready", upload });
    } catch (error) {
      show({ ...about, state: "failed", problem: errorText(error) });
    }
  };
  /** The file is no longer ours to send again: deleted after a refusal, or perhaps read by a job. */
  const lose = (problem: string) =>
    setChosen(
      (old) =>
        old && {
          name: old.name,
          size: old.size,
          state: "failed",
          problem,
        },
    );
  return { chosen, choose, clear, lose };
}

function ImportForm({ database, reload }: { database: DatabaseView; reload: () => void }) {
  const { id, name, engine, links } = database;
  const { session } = useSession();
  const { jobs, begin } = useJob();
  const confirm = useConfirm();
  const group = useId();
  const reason = useId();
  const [way, setWay] = useState<"file" | "copy">("file");
  const file = useSqlUpload(database);
  const source = useTestedConnection(engine, familyOf(engine), true);
  const [job, setJob] = useState<JobView | null>(null);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Also one that was started before this page was opened.
  const running = findRunning(jobs, "db-import", name);
  const shown = running ?? (job?.status === "running" ? null : job);
  const chosen = file.chosen?.state === "ready" ? file.chosen : null;
  const missing = useMissingTools(way === "copy" ? newerVersion(source.result) : null);
  const waits = importWaits({
    busy: databaseWaits(jobs, session.shared, links),
    way,
    file: file.chosen?.state ?? null,
    passed: source.passed,
    missing,
  });

  const start = () => {
    if (waits !== null) return;
    const from = way === "file" ? `berkas ${chosen?.name}` : targetText(source.draft);
    confirm({
      title: `Impor ke ${name}?`,
      text: `Isi ${name} yang sekarang digantikan dengan isi ${from}. Yang lama disimpan ${KEEP_DAYS} hari.${links.length > 0 ? " Aplikasinya dimulai ulang." : ""}`,
      action: "Impor",
      danger: true,
      code: true,
      run: async ({ code }) => {
        const what =
          chosen && way === "file"
            ? { upload: chosen.upload }
            : { connection: connectionBody(source.draft) };
        const asked = importDatabase(id, { ...what, code }).catch((error: unknown) => {
          // From the engine, so not about the code.
          if ("upload" in what && error instanceof ApiError && error.status === 424)
            file.lose(
              answerLost(error)
                ? "Berkas ini mungkin sedang diimpor. Jika ternyata tidak, pilih lagi berkasnya."
                : "Berkas ini sudah dihapus dari server. Pilih lagi berkasnya untuk mencoba kembali.",
            );
          throw error;
        });
        const started = await begin(asked, (done) => {
          if (!alive.current) return false;
          setJob(done);
          reload();
          return true;
        });
        setJob(started);
        // The server deletes the file after the job, and the address holds a password.
        file.clear();
        source.clear();
      },
    });
  };

  return (
    <>
      {shown && <ImportNotice job={shown} database={database} />}
      <div className="grid2">
        <div>
          <Card
            title="Pilih asal data"
            footer={
              <>
                <span id={reason}>{waits ?? "Memerlukan kode 2FA."}</span>
                <button
                  type="button"
                  className="btn go"
                  aria-disabled={waits !== null}
                  aria-describedby={reason}
                  onClick={start}
                >
                  Mulai impor
                </button>
              </>
            }
            pad
          >
            <fieldset className="db-choice db-ways">
              <legend className="sr-only">Asal data</legend>
              {(
                [
                  ["file", "Unggah berkas SQL", "Hasil ekspor, paling besar 100 MB"],
                  ["copy", "Salin dari database lain", "Langsung dari alamatnya"],
                ] as const
              ).map(([value, label, text]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={group}
                    checked={way === value}
                    onChange={() => setWay(value)}
                  />
                  <span>
                    {label}
                    <small>{text}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            {way === "file" ? (
              <FileChoice database={database} file={file} />
            ) : (
              <>
                <TestedConnection
                  form={source}
                  disabled={false}
                  hint="Isi database asal hanya dibaca."
                />
                {missing !== null &&
                  (session.role === "manager" ? (
                    <NewerTools version={missing} />
                  ) : (
                    <div className="app-stale">
                      <Notice status="warn" title={`Diperlukan alat PostgreSQL ${missing}`}>
                        Minta pengelola server memasangnya di halaman Database. Setelah itu, impor
                        dapat dimulai dari sini.
                      </Notice>
                    </div>
                  ))}
              </>
            )}
          </Card>
        </div>
        <Effects
          title="Yang akan terjadi"
          text="Belum ada yang berubah sampai Anda memilih Mulai impor."
          lines={importEffects(database)}
        />
      </div>
    </>
  );
}

/** For a screen reader: every quarter, not every percent. */
function progressText(chosen: Chosen | null): string {
  if (chosen?.state === "ready") return "Berkas sudah diunggah.";
  if (chosen?.state !== "sending") return "";
  return `Mengunggah, ${Math.floor((chosen.sent / Math.max(1, chosen.size)) * 4) * 25}%`;
}

function FileChoice({
  database: { id, engine },
  file: { chosen, choose, clear },
}: {
  database: DatabaseView;
  file: ReturnType<typeof useSqlUpload>;
}) {
  const { space } = useSession();
  const picker = useRef<HTMLInputElement>(null);
  const command = importCommand(id, space?.id ?? "main");
  const sending = chosen?.state === "sending";
  return (
    <div className="db-file">
      <input
        ref={picker}
        type="file"
        accept=".sql,.gz,.dump,.backup"
        hidden
        aria-label="Berkas SQL"
        onChange={(event) => {
          const [first] = event.target.files ?? [];
          if (first) void choose(first);
          event.target.value = "";
        }}
      />
      <p className="sr-only" role="status">
        {progressText(chosen)}
      </p>
      {chosen === null ? (
        <p className="dim">
          Berkas <code>.sql</code> atau <code>.sql.gz</code>
          {engine === "postgres"
            ? ", atau arsip dari pg_dump."
            : ` dari ${ENGINE_LABELS[engine]} atau MySQL.`}
        </p>
      ) : (
        <p className="db-file-name">
          <strong>{chosen.name}</strong>{" "}
          <span className="dim num one-line">{bytes(chosen.size)}</span>
        </p>
      )}
      {chosen?.state === "sending" && (
        <>
          <Meter value={chosen.sent} max={chosen.size} label="Terunggah" />
          <p className="dim num">
            {/* Everything is sent; the answer of the server is on its way. */}
            {chosen.sent >= chosen.size
              ? "Menyimpan di server…"
              : `Mengunggah, ${Math.floor((chosen.sent / chosen.size) * 100)}%`}
          </p>
        </>
      )}
      {chosen?.state === "ready" && (
        <p className="dim">Sudah diunggah. Disimpan paling lama 24 jam jika impor tidak dimulai.</p>
      )}
      {chosen?.state === "failed" && (
        <p className="err" role="alert">
          {chosen.problem}
        </p>
      )}
      {chosen?.state === "too-large" && (
        <>
          <p className="err" role="alert">
            Berkas ini lebih besar dari 100 MB, batas unggahan melalui panel.
          </p>
          <p className="dim">Salin berkasnya ke server, lalu jalankan di terminal server:</p>
          <div className="command">
            <code>{command}</code>
            <CopyButton what="Perintah" value={command} />
          </div>
        </>
      )}
      {/* One button in every state, so that the keyboard keeps its place. */}
      <button
        type="button"
        className="btn sm"
        onClick={() => (sending ? clear() : picker.current?.click())}
      >
        {sending ? "Batalkan" : chosen === null ? "Pilih berkas" : "Pilih berkas lain"}
      </button>
    </div>
  );
}

/** The import that runs, or how the last one of this page went. */
function ImportNotice({ job, database: { id, name } }: { job: JobView; database: DatabaseView }) {
  const [summary, setSummary] = useState<string | null>(null);
  const good = job.status === "ok";
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for a job that has ended
  useEffect(() => {
    if (!good) return;
    let alive = true;
    getJobLog(job, 0).then(
      ({ text }) => alive && setSummary(importSummary(text)),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [job.id, good]);
  const log = (
    <Link className="btn sm" to={jobPath(job.id)}>
      Lihat log
    </Link>
  );
  const notice = (status: "off" | "ok" | "bad", title: string, text: ReactNode) => (
    <div className="app-stale">
      <Notice status={status} title={title} action={log}>
        {text}
      </Notice>
    </div>
  );
  if (job.status === "running")
    return notice(
      "off",
      `Mengimpor ke ${name}`,
      "Proses berjalan di server. Anda boleh meninggalkan halaman ini.",
    );
  if (good)
    return notice(
      "ok",
      `Impor ke ${name} selesai`,
      <>
        {summary && <span className="new-line">{summary}</span>}
        <span className="new-line">
          Database sebelumnya, jika ada isinya, dapat dipakai kembali selama {KEEP_DAYS} hari di{" "}
          <Link to={`/databases/${id}/settings`}>Pengaturan</Link>.
        </span>
      </>,
    );
  const { status, title, text } = importResult(name, job.error);
  const missing = missingVersion(job.error);
  return (
    <>
      {notice(
        status,
        title,
        <>
          {text}
          <span className="backup-cause">
            Penyebab: {job.error ?? "proses berhenti tanpa hasil."}
          </span>
        </>,
      )}
      {missing !== null && <NewerTools version={missing} />}
    </>
  );
}
