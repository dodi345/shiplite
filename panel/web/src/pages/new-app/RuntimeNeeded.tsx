import { type ReactNode, useEffect, useState } from "react";
import { changeRuntime, type JobView } from "../../api";
import { langLabel } from "../../format";
import { ActionProblem } from "../../lib/action-problem";
import { jobEnd } from "../../lib/job-result";
import { Notice, Spinner } from "../../ui/controls";
import { JobLog } from "../../ui/job-log";
import { problemText, useJob } from "../../ui/jobs";

/** Pemasangan yang dimulai dari halaman ini. */
export type Install = JobView;

/**
 * Runtime yang dipilih belum terpasang: tawarkan memasangnya di sini, lalu tampilkan kemajuannya. `install` disimpan
 * oleh formulir, supaya tetap ada saat berpindah bahasa.
 */
export function RuntimeNeeded({
  lang,
  version,
  install,
  onInstall,
  onInstalled,
}: {
  lang: string;
  version: string;
  install: Install | null;
  onInstall: (install: Install) => void;
  onInstalled: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<{ unsure: boolean; text: ReactNode } | null>(null);
  const { begin, running } = useJob();
  const name = langLabel({ type: lang, runtime: { lang, version } });

  const run = async () => {
    setStarting(true);
    setProblem(null);
    try {
      onInstall(await begin(changeRuntime("add", lang, version)));
    } catch (error) {
      const unsure = error instanceof ActionProblem && error.unsure;
      setProblem({ unsure, text: problemText(error) });
    }
    setStarting(false);
  };

  // Pemasangan yang sama tetapi tidak dimulai dari sini, atau jawabannya hilang: ikuti seperti milik sendiri.
  const same = running?.type === "runtime-add" && running.target === name ? running : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: sekali untuk tiap pekerjaan yang ditemukan
  useEffect(() => {
    if (same === null || same.id === install?.id) return;
    setProblem(null);
    onInstall(same);
  }, [same?.id]);

  if (install?.status === "running")
    return (
      <section className="new-runtime" aria-label={`Pemasangan ${name}`}>
        <p className="new-installing" role="status">
          <strong>Memasang {name}</strong>
          <span className="dim">Anda dapat terus mengisi formulir ini.</span>
        </p>
        <JobLog
          key={install.id}
          job={install}
          onEnd={(job) => {
            onInstall(job);
            if (job.status === "ok") onInstalled();
          }}
        />
      </section>
    );
  const other = install === null && running?.type.startsWith("runtime-");
  const ended = problem === null && install && install.status !== "ok" ? jobEnd(install) : null;
  const failure = problem?.text ?? (ended && (ended.description ?? `${ended.state}.`));
  /** Pemasangan yang terputus belum tentu gagal. */
  const failed = problem?.unsure
    ? `Belum pasti apakah ${name} sedang dipasang`
    : ended === null || ended.state === "Gagal"
      ? `${name} gagal dipasang`
      : `Pemasangan ${name} ${ended.state.toLowerCase()}`;
  return (
    <div className="new-gap">
      <Notice
        status={failure === null ? "warn" : "bad"}
        title={failure === null ? `${name} belum terpasang di server` : failed}
        action={
          !other && (
            <button type="button" className="btn sm" disabled={starting} onClick={run}>
              {starting && <Spinner />}
              {failure === null ? `Pasang ${name}` : "Coba lagi"}
            </button>
          )
        }
      >
        {failure ??
          (other
            ? "Runtime lain sedang dipasang atau diubah. Tunggu hingga selesai."
            : "Aplikasi memerlukannya untuk berjalan. Isian Anda tidak hilang selama pemasangan.")}
      </Notice>
    </div>
  );
}
