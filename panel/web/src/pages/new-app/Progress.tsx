import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  type AppDetail,
  type Deployment,
  type Failure,
  getJobs,
  getProgress,
  type RepoRef,
  type SetupProgress,
} from "../../api";
import { followed } from "../../format";
import { openFailure } from "../../lib/deployments";
import type { DomainDns } from "../../lib/dns-words";
import { githubBlocked, rateLimited } from "../../lib/github-problem";
import { latestSetup, type Stage, stagesOf, waitedMs } from "../../lib/repo-setup";
import { useOverview } from "../../overview";
import { Card, Empty, Notice, Pill } from "../../ui/controls";
import { Explanation } from "../../ui/explanation";
import { RowLink } from "../../ui/table";
import { appStatus, isRunning } from "../app/status";
import { useBuildWatch } from "../app/use-build-watch";
import { useLive } from "../app/use-live";
import { Outside } from "../connections/Guide";
import { NewDomain, Success } from "./DeployStep";
import { setupPath, waitingSince } from "./draft";
import { GithubBlocked } from "./Inspected";
import { siteOf } from "./neighbours";
import { StepRow } from "./Steps";
import type { InspectionState } from "./use-inspection";

const EVERY_MS = 5_000;
/** The server asks no more often than this after a rate limit. */
const LIMITED_MS = 60_000;
/** GitHub starts a run within seconds; after this it is no longer a matter of waiting. */
const LATE_MS = 3 * 60_000;

/**
 * From the pull request to the running app, asked from GitHub every 5 seconds while the page is visible. `detail` is
 * the app itself, refreshed by the page around this step. Nothing here depends on the browser that did the setup.
 */
export function Progress({
  app,
  repo,
  dns,
  detail,
  failed,
  error,
  repository,
  next = null,
}: {
  app: string;
  repo: RepoRef;
  dns: DomainDns[];
  detail: AppDetail | null;
  /** The deployment on the server that failed after this setup. */
  failed: Deployment | null;
  /** Why `detail` could not be refreshed. */
  error: string | null;
  repository: InspectionState;
  /** Chosen from the same repository, and not added yet. */
  next?: { name: string; to: string } | null;
}) {
  const running = detail?.current != null;
  const opened = useRef<string | null>(null);
  const [every, setEvery] = useState<number | null>(EVERY_MS);
  const progress = useLive(
    useCallback(() => {
      // Opened or reloaded, often right after a step at GitHub: not the answer another tab got before it.
      const fresh = opened.current !== app;
      opened.current = app;
      return getProgress(app, fresh);
    }, [app]),
    running ? null : every,
  );
  const stopped = githubBlocked(progress.error);
  const limited = rateLimited(progress.error);
  useEffect(() => setEvery(stopped ? null : limited ? LIMITED_MS : EVERY_MS), [stopped, limited]);
  const { data: jobs } = useLive(getJobs, null);
  // The server looks at the log of a failed build when it is asked, so ask when the build ends.
  const watched = useBuildWatch(running ? null : detail, false, progress.data?.run?.status);

  const { data } = progress;
  const { inspection, forget } = repository;
  // The files are on the default branch since the merge; what was read before it would still offer to edit them.
  const merged = data?.pull?.state === "merged" ? data.pull.url : null;
  const read = useRef<string | null>(null);
  const old =
    inspection !== null &&
    !(inspection.existing.deployJson !== null && inspection.existing.workflow);
  useEffect(() => {
    if (merged === null || !old || read.current === merged) return;
    read.current = merged;
    forget();
  }, [merged, old, forget]);

  /** Kept here too, for a browser that stores nothing. */
  const wait = useRef<{ of: string; since: number } | null>(null);
  if (merged !== null && data?.run === null && wait.current?.of !== merged)
    wait.current = { of: merged, since: waitingSince(app, merged, Date.now()) };
  const late =
    data?.pull != null &&
    wait.current?.of === merged &&
    waitedMs({
      mergedAt: data.pull.mergedAt,
      now: data.now,
      seen: wait.current.since,
      clock: Date.now(),
    }) > LATE_MS;

  const manual = dns
    .filter(({ mode }) => mode === "manual")
    .map(({ domain }) => (
      <NewDomain key={`${domain} ${running}`} domain={domain} deployed={running} />
    ));
  const others = (
    <>
      {next && (
        <div className="new-gap">
          <Notice
            status="warn"
            title={`${next.name} belum ditambahkan`}
            action={
              <Link className="btn sm go" to={next.to}>
                Lanjut ke {next.name}
              </Link>
            }
          >
            Tambahkan sebelum menggabungkan pull request, agar semuanya masuk sekaligus.
          </Notice>
        </div>
      )}
      <Partners app={app} repo={repo.id} />
    </>
  );
  if (running)
    return (
      <>
        <Success app={detail} branch="utama" />
        {others}
        {manual}
      </>
    );

  const setup = jobs && latestSetup(jobs, app);
  if (stopped && progress.error !== null)
    return (
      <>
        <div className="new-gap">
          <GithubBlocked error={progress.error} onReturn={progress.reload} />
        </div>
        <Leave app={app} />
      </>
    );
  if (data?.pull === null && data.run === null && jobs !== null && setup?.status !== "ok")
    return (
      <Card>
        <Empty
          title="Repositori belum selesai disiapkan"
          action={
            <Link className="btn go" to={setupPath(app, "setup")}>
              Lanjutkan penyiapan
            </Link>
          }
        >
          Belum ada pull request dari Shiplite di {repo.fullName}. Penyiapan aman diulang: yang
          sudah selesai tidak digandakan.
        </Empty>
      </Card>
    );
  // Without a run nothing says which commit failed, so only a failure after the latest setup counts.
  const mine =
    failed && (data?.run || !setup || Date.parse(failed.at) > Date.parse(setup.startedAt));
  const problem = progress.error ?? error;
  // Of this build only: an older one may still be known.
  const isLatest = ({ sha }: Failure) =>
    data?.run
      ? data.run.status === "failed" && !data.run.cancelled && data.run.commit === sha
      : Boolean(mine);
  const failure =
    [watched?.failure, detail && openFailure(detail)].find((known) => known && isLatest(known)) ??
    null;
  return (
    <>
      {next && others}
      <Card
        title="Menuju deployment pertama"
        text={
          <>
            <Outside href={`https://github.com/${repo.fullName}`}>{repo.fullName}</Outside>. Halaman
            ini diperbarui otomatis.
          </>
        }
      >
        {data ? (
          <ul className="list new-stages" aria-label="Kemajuan deployment" aria-live="polite">
            {stagesOf(data, {
              running: false,
              failure: mine ? failed : null,
              foreign: inspection?.warnings.some(({ code }) => code === "workflow-other") === true,
              late,
            })
              .map((stage) => (failure ? explainedBelow(stage) : stage))
              .map((stage) => (
                <StepRow key={stage.id} {...stage}>
                  {stage.next && (
                    <Next stage={stage} app={app} repo={repo} progress={data} onSetup={forget} />
                  )}
                </StepRow>
              ))}
          </ul>
        ) : (
          problem === null && <p className="page-state">Memuat…</p>
        )}
        {problem !== null && (
          <div className="pad new-result">
            <Notice status="warn" title="Keadaan terbaru belum dapat dibaca">
              {followed(problem, "Mencoba lagi…")}
            </Notice>
          </div>
        )}
      </Card>
      {failure && detail && (
        <Explanation failure={failure} app={detail} served={isRunning(detail)} />
      )}
      {!next && others}
      {manual}
      <Leave app={app} />
    </>
  );
}

/** How far the other apps from this repository are. */
function Partners({ app, repo }: { app: string; repo: number }) {
  const { data } = useOverview();
  const partners = (data?.apps ?? []).filter(
    ({ name, repo: own }) => name !== app && own?.id === repo,
  );
  if (partners.length === 0) return null;
  return (
    <Card title="Aplikasi lain dari repositori ini">
      <ul className="list" aria-label="Aplikasi lain dari repositori ini">
        {partners.map((partner) => {
          const { status, label } = appStatus(partner);
          return (
            <li key={partner.name}>
              <div className="new-app-name">
                <RowLink to={partner.current ? `/apps/${partner.name}` : setupPath(partner.name)}>
                  {partner.name}
                </RowLink>
                <span className="dim sm-t">{siteOf(partner) ?? "Belum ada domain"}</span>
              </div>
              <Pill status={status}>{label}</Pill>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** The card says why and what to do, so the step only says where it stopped. */
const explainedBelow = (stage: Stage): Stage =>
  stage.state === "failed" && stage.id !== "pull"
    ? { ...stage, text: "Penyebab dan langkah perbaikannya ada di bawah ini.", next: undefined }
    : stage;

const Leave = ({ app }: { app: string }) => (
  <div className="acts new-end">
    <p className="dim">
      Anda dapat meninggalkan halaman ini dan melanjutkannya dari halaman aplikasi.
    </p>
    <Link className="btn" to={setupPath(app, "setup")}>
      Kembali
    </Link>
  </div>
);

/** The way on from one stage. It stands out only while the user has to act. */
function Next({
  stage: { state, waiting, next },
  app,
  repo,
  progress: { pull, run },
  onSetup,
}: {
  stage: Stage;
  app: string;
  repo: RepoRef;
  progress: SetupProgress;
  /** Before the setup is opened again: the repository may have changed since it was read. */
  onSetup: () => void;
}): ReactNode {
  const style = state === "failed" || waiting ? "btn sm go" : "btn sm";
  switch (next) {
    case "pull":
      return (
        pull && (
          <Outside className="btn go" href={pull.url}>
            Buka pull request di GitHub
          </Outside>
        )
      );
    case "setup":
      return (
        <>
          {pull?.state === "closed" && (
            <Outside className="btn sm" href={pull.url}>
              Buka pull request di GitHub
            </Outside>
          )}
          <Link className={style} to={setupPath(app, "setup")} onClick={onSetup}>
            {pull?.state === "closed" ? "Buat pull request baru" : "Buka penyiapan"}
          </Link>
        </>
      );
    case "run":
      return (
        run && (
          <Outside className={style} href={run.url}>
            Lihat di GitHub
          </Outside>
        )
      );
    case "actions":
      return (
        <Outside className={style} href={`https://github.com/${repo.fullName}/actions`}>
          Buka tab Actions
        </Outside>
      );
    case "deployments":
      return (
        <Link className={style} to={`/apps/${app}/deployments`}>
          Lihat deployment
        </Link>
      );
    default:
      return null;
  }
}
