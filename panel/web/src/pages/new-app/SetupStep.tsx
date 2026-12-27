import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router";
import {
  getJobLog,
  getJobs,
  getProgress,
  type Inspection,
  type JobView,
  type RepoRef,
  setupRepo,
} from "../../api";
import { followed, sentence } from "../../format";
import { ActionProblem } from "../../lib/action-problem";
import { githubBlocked } from "../../lib/github-problem";
import { jobEnd } from "../../lib/job-result";
import { findRunning } from "../../lib/job-watch";
import {
  type AppForm,
  appWorkflowFor,
  buildManifest,
  manifestText,
  repoFiles,
  workflowFor,
} from "../../lib/manifest";
import { watchOf } from "../../lib/repo-apps";
import {
  latestSetup,
  type SetupPlan,
  secretsRefusal,
  setupPlan,
  setupSteps,
} from "../../lib/repo-setup";
import { Card, Notice, type Status } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { FormDialog } from "../../ui/form-dialog";
import { jobPath, useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { RepoFile } from "./ConnectStep";
import { readDraft, sameOwner, saveSent, setupPath } from "./draft";
import { GithubBlocked, Inspected } from "./Inspected";
import { StepRow } from "./Steps";
import type { InspectionState } from "./use-inspection";
import { BuildVariables } from "./VariablesStep";

type Words = { title: string; text: string; action: string };
const REUSED = "Penyiapan ini aman diulang.";
/** The question before each kind of setup, and the name of its button. */
const ASK: Record<SetupPlan, (repo: string) => Words> = {
  create: (repo) => ({
    title: "Buat pull request?",
    text: `Secret deployment disimpan di ${repo}, lalu berkasnya dikirim sebagai pull request. ${REUSED}`,
    action: "Buat pull request",
  }),
  secrets: (repo) => ({
    title: "Simpan secret deployment?",
    text: `Secret deployment disimpan di ${repo}. Kedua berkas sudah ada, jadi pull request tidak dibuat. ${REUSED}`,
    action: "Simpan secret",
  }),
  reopen: (repo) => ({
    title: "Buat pull request baru?",
    text: `Pull request baru dibuat di ${repo} dengan pengaturan yang tampil di halaman ini.`,
    action: "Buat pull request baru",
  }),
  update: (repo) => ({
    title: "Perbarui pull request?",
    text: `Berkas deployment di pull request yang masih terbuka di ${repo} diganti dengan yang tampil di halaman ini.`,
    action: "Perbarui pull request",
  }),
  unknown: (repo) => ASK.update(repo),
  retry: (repo) => ({
    title: "Ulangi penyiapan repositori?",
    text: `Secret deployment disimpan di ${repo}, lalu pull request dibuat. ${REUSED}`,
    action: "Ulangi penyiapan",
  }),
  merged: (repo) => ({
    title: "Ulangi penyiapan repositori?",
    text: `Secret deployment di ${repo} disimpan lagi. Kedua berkas di repositori tidak diubah.`,
    action: "Ulangi penyiapan",
  }),
  ready: (repo) => ASK.retry(repo),
};
/** Nothing to send: the progress comes first. */
const settled = (plan: SetupPlan) => plan === "ready" || plan === "merged";

/**
 * Stores the secrets and opens the pull request, as a job on the server. The state always comes from the server's
 * list of jobs, so a reload or another browser continues from what really happened.
 */
export function SetupStep({
  app,
  repo,
  bound,
  form,
  differs,
  repository,
  next,
  onEnded,
  onDone,
}: {
  app: string;
  repo: RepoRef;
  /** The server knows the repository of this app, so GitHub can be asked for its pull request. */
  bound: boolean;
  /** What would be sent; null = the inputs are not known in this browser and not yet in the repository. */
  form: AppForm | null;
  /** The file in the repository says something else than what was filled in here, which has to be read first. */
  differs: boolean;
  repository: InspectionState;
  /** The app that is added after this one, from the same repository. */
  next: string | null;
  /** The setup ended, with any result: what is known about the repository and the app is old. */
  onEnded: () => void;
  onDone: () => void;
}) {
  const { begin, jobs: runningJobs } = useJob();
  const { data: jobs, error, reload } = useLive(getJobs, null);
  /** Followed on this page, from its start until its end. */
  const [followed, setFollowed] = useState<JobView | null>(null);
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(() => readDraft(app)?.sent ?? null);
  /** A setup ended well on this page. What to do next depends on the repository, which is read again. */
  const [leaving, setLeaving] = useState(false);
  /** The merged pull request after which the repository was read again. */
  const [reread, setReread] = useState<string | null>(null);

  // Also a job whose start was not answered, or one started in another tab.
  const mine = findRunning(runningJobs, "github-setup", app);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for every job that is found
  useEffect(() => {
    if (mine === null) return;
    setFollowed((old) => (old?.id === mine.id ? old : mine));
    setAsking(false);
  }, [mine?.id]);
  const job = followed ?? (jobs && latestSetup(jobs, app));
  const busy = job?.status === "running";

  // The state of the pull request decides what repeating does. After a failed setup it does not matter.
  const known = jobs !== null || job !== null;
  const asked = known && (job === null ? bound : job.status === "ok");
  const about = `${job?.id} ${job?.status}`;
  const progress = useLive(
    useCallback(
      async () => (asked ? { about, pull: (await getProgress(app, true)).pull } : null),
      [asked, about, app],
    ),
    null,
  );
  const pull = progress.data?.about === about ? progress.data.pull : undefined;

  // Merged since the repository was read: what is known of it would offer to send settings that are no longer used.
  const { inspection, forget } = repository;
  const outdated =
    pull?.state === "merged" &&
    reread !== pull.url &&
    inspection !== null &&
    !(inspection.existing.deployJson && inspection.existing.workflow)
      ? pull.url
      : null;
  useEffect(() => {
    if (outdated === null) return;
    setReread(outdated);
    forget();
  }, [outdated, forget]);

  useEffect(() => {
    if (!leaving || inspection === null) return;
    setLeaving(false);
    if (!differs) onDone();
  }, [leaving, inspection, differs, onDone]);

  if (!known)
    return error === null ? (
      <p className="page-state">Memuat…</p>
    ) : (
      <Unread title="Keadaan penyiapan tidak dapat dibaca" error={error} onRetry={reload} />
    );

  const manifest = form && manifestText(form);
  const files = (inspection: Inspection) => {
    if (form === null || manifest === null)
      return <Navigate to={setupPath(app, "check")} replace />;
    if (asked && (pull === undefined || progress.error !== null))
      return progress.error === null ? (
        <p className="page-state" role="status">
          Memeriksa pull request…
        </p>
      ) : (
        <Unread
          title="Pull request tidak dapat dibaca"
          error={progress.error}
          onRetry={progress.reload}
        />
      );
    if (outdated !== null)
      return (
        <p className="page-state" role="status">
          Membaca repositori…
        </p>
      );
    const plan = setupPlan({ job, sent, manifest, pull: pull?.state ?? null, inspection });
    const { fullName } = repo;
    const forward = next === null ? "Lihat kemajuan" : `Lanjut ke ${next}`;
    const own = repo.separate
      ? { separate: true, watch: watchOf(inspection, form.directory) }
      : undefined;
    return (
      <>
        {!(plan === "merged" && differs) && (
          <PlanNotice
            plan={plan}
            branch={inspection.branch}
            file={repoFiles(app, repo.separate).manifest}
          />
        )}
        <Files
          plan={plan}
          repo={repo}
          app={app}
          form={form}
          inspection={inspection}
          checking={repository.loading}
          onCheck={repository.reload}
        />
        <div className="acts new-end">
          <Link className="btn" to={setupPath(app, "check")}>
            {plan === "merged" ? "Lihat pengaturan" : "Ubah pengaturan"}
          </Link>
          {settled(plan) ? (
            <>
              <button type="button" className="btn" onClick={() => setAsking(true)}>
                {ASK[plan](fullName).action}
              </button>
              <button type="button" className="btn go" onClick={onDone}>
                {forward}
              </button>
            </>
          ) : (
            // After a failure the button is beside its reason.
            plan !== "retry" && (
              <>
                {(plan === "update" || plan === "unknown") && (
                  <button type="button" className="btn" onClick={onDone}>
                    {forward}
                  </button>
                )}
                <button type="button" className="btn go" onClick={() => setAsking(true)}>
                  {ASK[plan](fullName).action}
                </button>
              </>
            )
          )}
        </div>
        {asking && (
          <FormDialog
            {...ASK[plan](fullName)}
            busyText="Memulai penyiapan…"
            code
            run={async ({ code }) => {
              const mine = sameOwner();
              if (pull?.state === "open") {
                // Merged while this page was open: a setup would only replace the key, without using the settings.
                const latest = await getProgress(app, true).catch(() => null);
                if (latest?.pull?.state === "merged") return progress.reload();
              }
              const body = { repo: repo.id, manifest: buildManifest(form), ...own, code };
              // Until the server names the job, it is not known what the pull request holds.
              mine(() => saveSent(app, null));
              try {
                const started = await begin(setupRepo(app, body));
                const latest = { job: started.id, manifest };
                mine(() => saveSent(app, latest));
                setSent(latest);
                setFollowed(started);
                setAsking(false);
              } catch (error) {
                if (error instanceof ActionProblem && error.unsure) {
                  setSent(null);
                  reload();
                } else mine(() => saveSent(app, sent));
                throw error;
              }
            }}
            onClose={() => setAsking(false)}
          />
        )}
      </>
    );
  };
  return (
    <>
      {job && (
        <Run
          key={job.id}
          job={job}
          onEnd={(ended, clean) => {
            setFollowed(ended);
            setLeaving(clean);
            onEnded();
          }}
          ready={repository.inspection !== null}
          onRetry={() => setAsking(true)}
        />
      )}
      {!busy && (
        <Inspected state={repository} registered>
          {files}
        </Inspected>
      )}
    </>
  );
}

function Unread({ title, error, onRetry }: { title: string; error: string; onRetry: () => void }) {
  return (
    <div className="new-gap">
      {githubBlocked(error) ? (
        <GithubBlocked error={error} onReturn={onRetry} />
      ) : (
        <Notice
          status="bad"
          title={title}
          action={
            <button type="button" className="btn sm" onClick={onRetry}>
              Coba lagi
            </button>
          }
        >
          {sentence(error)}
        </Notice>
      )}
    </div>
  );
}

/** Why the primary button is what it is, when the last setup alone does not tell. */
function PlanNotice({ plan, branch, file }: { plan: SetupPlan; branch: string; file: string }) {
  const notices: Partial<Record<SetupPlan, { status: Status; title: string; text: string }>> = {
    reopen: {
      status: "warn",
      title: "Pull request ditutup tanpa digabungkan",
      text: "Belum ada yang berubah di repositori. Buat pull request baru untuk melanjutkan.",
    },
    update: {
      status: "warn",
      title: "Perubahan Anda belum ada di pull request",
      text: "Pull request masih berisi pengaturan sebelumnya. Perbarui sebelum menggabungkannya.",
    },
    unknown: {
      status: "warn",
      title: "Isi pull request mungkin berbeda",
      text: "Penyiapan terakhir tidak dijalankan dari peramban ini. Perbarui pull request agar isinya sama dengan yang tampil di halaman ini.",
    },
    merged: {
      status: "ok",
      title: `Kedua berkas sudah ada di branch ${branch}`,
      text: `Mulai sekarang, pengaturan aplikasi diubah di ${file} pada repositori dan berlaku setelah push berikutnya.`,
    },
  };
  const notice = notices[plan];
  if (!notice) return null;
  return (
    <div className="new-gap">
      <Notice status={notice.status} title={notice.title}>
        {notice.text}
      </Notice>
    </div>
  );
}

function Files({
  plan,
  repo: { fullName: repo, separate },
  app,
  form,
  inspection,
  checking,
  onCheck,
}: {
  plan: SetupPlan;
  repo: RepoRef;
  app: string;
  form: AppForm;
  inspection: Inspection;
  checking: boolean;
  onCheck: () => void;
}) {
  const { branch, existing, envNames, warnings } = inspection;
  const files = repoFiles(app, separate);
  const present = "Sudah ada di repositori dan tidak diubah.";
  const foreign = warnings.find(({ code }) => code === "workflow-other");
  const store = (
    <>
      Shiplite menyimpan secret deployment di <strong>{repo}</strong>
    </>
  );
  const titles: Partial<Record<SetupPlan, string>> = {
    create: "Periksa, lalu buat pull request",
    secrets: "Periksa, lalu simpan secret",
    merged: "Berkas di repositori",
  };
  return (
    <Card
      title={titles[plan] ?? "Yang ditambahkan ke repositori"}
      text={
        plan === "merged" ? undefined : plan === "secrets" ? (
          <>{store}. Kedua berkas sudah ada, jadi pull request tidak diperlukan.</>
        ) : (
          <>
            {store}, lalu{" "}
            {separate
              ? "mengirim kedua berkas ini dalam satu pull request bersama aplikasi lain dari repositori ini"
              : "membuat satu pull request"}
            . Kode di branch {branch} baru berubah setelah Anda menggabungkannya.
          </>
        )
      }
    >
      {foreign && (
        <div className="pad app-key">
          <Notice
            status="warn"
            title="Perlu Anda perhatikan"
            action={
              <button type="button" className="btn sm" disabled={checking} onClick={onCheck}>
                Periksa ulang
              </button>
            }
          >
            {foreign.text}
          </Notice>
        </div>
      )}
      <RepoFile
        name={files.manifest}
        place={existing.deployJson ? present : "Cara membangun dan menjalankan aplikasi."}
        text={manifestText(form)}
      />
      {existing.workflow ? (
        <div className="sec">
          <div>
            <h3>{files.workflow}</h3>
            <span className="dim">{present}</span>
          </div>
        </div>
      ) : (
        <RepoFile
          name={files.workflow}
          place="Menjalankan build di GitHub, lalu mengirim hasilnya ke server."
          text={
            separate
              ? appWorkflowFor(branch, app, watchOf(inspection, form.directory))
              : workflowFor(branch)
          }
        />
      )}
      {form.type === "static" && (
        <BuildVariables
          names={envNames.flatMap(({ name, buildTime }) =>
            buildTime && form.buildEnv[name] === undefined ? [name] : [],
          )}
        />
      )}
    </Card>
  );
}

function Run({
  job,
  ready,
  onEnd,
  onRetry,
}: {
  job: JobView;
  /** The repository was read again, so the setup can be repeated. */
  ready: boolean;
  /** It ended while this page was open. `clean` = well, and without notes of the engine that have to be read. */
  onEnd: (job: JobView, clean: boolean) => void;
  onRetry: () => void;
}) {
  const [current, setCurrent] = useState(job);
  const busy = current.status === "running";
  // The whole log is a few lines, so it is read again instead of in parts.
  const { data, error } = useLive(
    useCallback(() => getJobLog({ id: job.id, target: job.target }, 0), [job.id, job.target]),
    busy ? 1_000 : null,
  );
  const log = data?.text ?? "";
  const { steps, notes, withoutPull } = setupSteps(log, current.status);
  const started = useRef(job.status === "running");
  const end = useRef(onEnd);
  useEffect(() => {
    end.current = onEnd;
  });
  useEffect(() => {
    const latest = data?.job;
    if (!latest) return;
    setCurrent(latest);
    if (latest.status === "running" || !started.current) return;
    started.current = false;
    const { notes } = setupSteps(data.text, latest.status);
    end.current(latest, latest.status === "ok" && notes.length === 0);
  }, [data]);

  const refusal = secretsRefusal(current.error);
  const ended = busy ? null : jobEnd(current);
  const title = busy
    ? "Menyiapkan repositori"
    : current.status === "ok"
      ? withoutPull
        ? "Repositori siap, tanpa pull request"
        : "Repositori siap"
      : "Penyiapan belum selesai";
  return (
    <Card
      title={title}
      text={busy ? "Biasanya selesai dalam beberapa detik. Halaman ini boleh ditutup." : undefined}
      footer={
        ended &&
        current.status !== "ok" && (
          <>
            <span>
              Yang sudah bertanda selesai tetap tersimpan.{" "}
              <Link to={jobPath(job.id)}>Lihat log</Link>
            </span>
            <button type="button" className="btn go" disabled={!ready} onClick={onRetry}>
              Ulangi penyiapan
            </button>
          </>
        )
      }
    >
      <ul className="list new-stages" aria-label="Kemajuan penyiapan">
        {steps.map(({ id, title, state }) => (
          <StepRow key={id} title={title} state={state} />
        ))}
      </ul>
      {(notes.length > 0 || error !== null || (ended && current.status !== "ok")) && (
        <div className="pad new-result">
          {error !== null && busy && (
            <Notice status="warn" title="Kemajuan belum dapat dibaca">
              {followed(error, "Mencoba lagi…")}
            </Notice>
          )}
          {notes.map((note) => (
            <Notice key={note} status="warn">
              {sentence(note)}
            </Notice>
          ))}
          {refusal ? (
            <Refused {...refusal} />
          ) : (
            ended &&
            current.status !== "ok" && (
              <Notice status="bad" title="Penyebab">
                {ended.description ?? `${ended.state}.`}
              </Notice>
            )
          )}
        </div>
      )}
    </Card>
  );
}

function Refused({ secrets, command }: { secrets: string; command: string }) {
  return (
    <>
      <Notice status="warn" title="Repositori ini sudah memiliki secret deployment">
        <code>{secrets}</code> tidak dibuat oleh Shiplite di server ini. Secret itu mungkin masih
        dipakai server lain, jadi hanya diganti atas izin Anda dari terminal.
      </Notice>
      <div>
        <p>Jika boleh diganti, jalankan perintah ini di server, lalu ulangi penyiapan:</p>
        <div className="command">
          <code>{command}</code>
          <CopyButton what="Perintah" value={command} />
        </div>
      </div>
    </>
  );
}
