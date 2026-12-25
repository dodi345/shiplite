import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { ApiError, type AppDetail, getJobs, type JobView, runCommand } from "../../api";
import { ago, dateTime, durationBetween } from "../../format";
import { ActionProblem } from "../../lib/action-problem";
import { findRunning } from "../../lib/job-watch";
import { Card, Empty, Field, Notice, Spinner } from "../../ui/controls";
import { useUnlock } from "../../ui/dialog";
import { JobLog, JobPill } from "../../ui/job-log";
import { JOBS_PATH, problemText, useJob } from "../../ui/jobs";
import { useLive } from "./use-live";

/** Kebanyakan perintah selesai dalam hitungan detik. */
function lasted(from: string, to: string): string {
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return seconds < 60 ? `${Math.max(1, seconds)} detik` : durationBetween(from, to);
}

const KEPT_MS = 24 * 3_600_000;
const MAX_LENGTH = 2_000;

export function CommandTab({ app }: { app: AppDetail }) {
  const { name } = app;
  const { unlocked, ask } = useUnlock(name);
  const { begin, jobs: runningJobs } = useJob();
  const [command, setCommand] = useState("");
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<{ unsure: boolean; text: ReactNode } | null>(null);
  const [selected, setSelected] = useState<JobView | null>(null);
  /** The last one that was seen running here without being chosen; its output stays when it ends. */
  const [followed, setFollowed] = useState<JobView | null>(null);
  /** Ids from before a start whose answer was lost: a list of a few seconds ago can still call one of them running. */
  const [earlier, setEarlier] = useState<string[]>([]);
  const {
    data: jobs,
    error,
    reload,
  } = useLive(
    useCallback(
      async () =>
        (await getJobs()).filter(({ type, target }) => type === "app-exec" && target === name),
      [name],
    ),
    null,
  );

  /** Perintah aplikasi ini yang sedang berjalan, juga yang dimulai dari tab lain atau yang jawabannya hilang. */
  const isNew = ({ id }: JobView) => !earlier.includes(id);
  const here = findRunning(runningJobs.filter(isNew), "app-exec", name);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sekali untuk tiap perintah yang ditemukan
  useEffect(() => {
    if (here) reload();
  }, [here?.id]);

  // Perintah yang masih berjalan langsung diikuti, juga setelah halaman dimuat ulang.
  const active = here ?? jobs?.find((job) => job.status === "running" && isNew(job)) ?? null;
  // The list may see its end before the log does. Its output stays, also if it was not started on this page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for every command that is found
  useEffect(() => {
    if (active) setFollowed(active);
  }, [active?.id]);

  if (!app.current)
    return (
      <Card>
        <Empty
          title="Belum ada versi yang berjalan"
          action={
            <Link className="btn" to={`/apps/${name}`}>
              Lihat Ringkasan
            </Link>
          }
        >
          Perintah dapat dijalankan setelah deployment pertama berhasil.
        </Empty>
      </Card>
    );

  const shown = selected ?? active ?? followed;
  const trouble = problem?.unsure && here ? null : problem;

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (starting) return;
    if (command.trim() === "")
      return setProblem({ unsure: false, text: "Isi perintah yang akan dijalankan." });
    setProblem(null);
    setStarting(true);
    try {
      // Bukaannya dapat habis di antara dua perintah: minta kode lagi, ketikannya tetap ada.
      let open = unlocked || (await ask());
      while (open) {
        try {
          setSelected(await begin(runCommand(name, command)));
          reload();
          break;
        } catch (err) {
          if (!(err instanceof ApiError && err.locked)) throw err;
          open = await ask();
        }
      }
    } catch (err) {
      const unsure = err instanceof ActionProblem && err.unsure;
      setProblem({ unsure, text: problemText(err) });
      // Jika ternyata berjalan, yang tampil adalah keluarannya, bukan perintah sebelumnya.
      if (unsure) {
        const known = [...(jobs ?? []), ...runningJobs, shown].flatMap((job) => job?.id ?? []);
        setEarlier(known);
        setSelected(null);
        setFollowed(null);
      }
      reload();
    }
    setStarting(false);
  };

  return (
    <>
      {!unlocked && !shown && command === "" ? (
        <Card>
          <Empty
            title={`Jalankan perintah di ${name}`}
            action={
              <button type="button" className="btn go" onClick={() => void ask()}>
                Masukkan kode 2FA
              </button>
            }
          >
            Digunakan untuk migrasi, seeder, dan tugas sejenis. Memerlukan kode 2FA yang berlaku
            selama 10 menit.
          </Empty>
        </Card>
      ) : (
        <Card>
          <form className="pad" onSubmit={run} noValidate>
            <Field
              label="Perintah"
              hint="Perintah dicatat di Riwayat. Jangan menuliskan kata sandi di sini."
            >
              <input
                className="mono"
                value={command}
                maxLength={MAX_LENGTH}
                onChange={(event) => setCommand(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={trouble !== null}
              />
            </Field>
            <p className="err" role="alert">
              {trouble?.text}
            </p>
            <div className="acts app-run">
              <button type="submit" className="btn go" aria-disabled={starting}>
                {starting && <Spinner />}
                Jalankan
              </button>
              <span className="dim sm-t">
                Dijalankan di folder versi aktif, paling lama 10 menit. Untuk pipa atau{" "}
                <code>&&</code>, gunakan <code>sh -c "…"</code>.
              </span>
            </div>
          </form>
          {shown && (
            <div className="app-output">
              <JobLog
                key={shown.id}
                job={shown}
                onEnd={(job) => {
                  // Tetap menampilkan perintah ini walau tidak lagi ada yang berjalan.
                  setSelected(job);
                  setProblem((old) => (old?.unsure ? null : old));
                  reload();
                }}
              />
            </div>
          )}
        </Card>
      )}
      {error && (
        <div className="app-stale">
          <Notice status="warn" title="Perintah sebelumnya tidak dapat dimuat">
            {error}
          </Notice>
        </div>
      )}
      {jobs && jobs.length > 0 && (
        <Card
          title="Perintah sebelumnya"
          text="Keluaran disimpan selama 24 jam. Isi perintahnya dapat dilihat di Aktivitas › Riwayat."
          footer={<Link to={JOBS_PATH}>Lihat semua proses</Link>}
        >
          <ul className="list">
            {jobs.map((job) => {
              const kept = Date.now() - Date.parse(job.finishedAt ?? job.startedAt) < KEPT_MS;
              return (
                <li key={job.id}>
                  <div className="app-entry">
                    <strong>
                      <time dateTime={job.startedAt} title={dateTime(job.startedAt)}>
                        {ago(job.startedAt)}
                      </time>
                    </strong>
                    <span className="dim sm-t">
                      Oleh {job.actor}
                      {job.finishedAt && `, selama ${lasted(job.startedAt, job.finishedAt)}`}
                    </span>
                  </div>
                  <JobPill job={job} />
                  <div className="acts">
                    {job.id === shown?.id ? (
                      <span className="dim sm-t">Ditampilkan di atas</span>
                    ) : kept ? (
                      <button type="button" className="btn sm" onClick={() => setSelected(job)}>
                        Lihat keluaran
                      </button>
                    ) : (
                      <span className="dim sm-t">Keluaran sudah dihapus</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </>
  );
}
