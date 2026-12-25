import { Link } from "react-router";
import { type AppDetail, getGithub } from "../../api";
import { ago, dateTime } from "../../format";
import {
  type DeploymentRow,
  deploymentRows,
  openFailure,
  runningBuild,
} from "../../lib/deployments";
import { githubReady } from "../../lib/github-problem";
import { repositoryOf } from "../../lib/inspection";
import { useSession } from "../../session";
import { Card, Empty, Pill, Spinner, type Status, Tick } from "../../ui/controls";
import { Explanation } from "../../ui/explanation";
import { LinkHint } from "../../ui/link-hint";
import { versionTitle } from "./actions";
import { BuildLink, buildWords } from "./Building";
import { CommitCode } from "./Commit";
import { isRunning } from "./status";
import { useLive } from "./use-live";

const RESULT: Record<string, { status: Status; text: string }> = {
  ok: { status: "ok", text: "" },
  failed: { status: "bad", text: "" },
  rollback: { status: "off", text: "Dikembalikan ke versi ini" },
};

export function DeploymentsTab({
  app,
  busy,
  onRollback,
}: {
  app: AppDetail;
  busy: boolean;
  onRollback: () => void;
}) {
  const frozen = useSession().space?.frozen === true;
  const entries = deploymentRows(app);
  const open = openFailure(app);
  const build = runningBuild(app, Date.now());
  const words = build && buildWords(build, Date.now());
  // An engine that knows builds, but not those of this app.
  const unknown = app.build !== undefined && !app.repo && app.name !== "panel" && !frozen;
  if (entries.length === 0 && build === null)
    return (
      <Card footer={unknown && <Unwatched app={app} />}>
        <Empty title="Belum ada deployment">
          Deployment akan ditampilkan di sini setelah push pertama ke branch main.
        </Empty>
      </Card>
    );
  /** Satu versi dapat muncul beberapa kali; penanda dan tombolnya hanya di baris terbarunya. */
  const newest = (release: string | undefined) =>
    entries.find((entry) => entry.release === release && entry.result !== "failed");
  const active = newest(app.current?.release);
  const previous = newest(app.previous?.release);
  const mark = (entry: DeploymentRow) => {
    if (entry.result === "failed") return <Pill status="bad">Gagal</Pill>;
    if (entry === active) return <Pill status="ok">Sedang digunakan</Pill>;
    if (entry !== previous) return null;
    return (
      <button type="button" className="btn sm" disabled={busy} onClick={onRollback}>
        Gunakan versi ini
      </button>
    );
  };
  return (
    <Card
      title="Riwayat deployment"
      text={`${
        app.name === "panel"
          ? "Panel diperbarui dari paket rilis Shiplite."
          : "Setiap push ke branch main menghasilkan versi baru."
      } 20 yang terakhir ditampilkan.`}
      footer={unknown && <Unwatched app={app} />}
    >
      <ul className="list app-deployments">
        {build && words && (
          <li>
            <span className="tick">
              <Spinner />
            </span>
            <div className="app-entry">
              <strong>{versionTitle({ sha: build.sha, title: build.title ?? undefined })}</strong>
              <span className="dim sm-t">
                <span role="status">{words.title}</span>, {words.since}
              </span>
            </div>
            <BuildLink build={build} />
          </li>
        )}
        {entries.map((entry) => {
          const { status, text } = RESULT[entry.result] ?? { status: "off", text: entry.result };
          const { failure } = entry;
          const count = failure && failure.count > 1 ? `. Sudah ${failure.count} kali` : "";
          return (
            <li key={entry.key}>
              <Tick status={status} />
              <div className="app-entry">
                <strong>{versionTitle(entry)}</strong>
                <span className="dim sm-t">
                  <CommitCode version={entry} />{" "}
                  <time dateTime={entry.at} title={dateTime(entry.at)}>
                    {ago(entry.at)}
                  </time>
                  {text && `. ${text}`}
                  {count}
                </span>
                {failure === null && entry.error && <span className="sm-t">{entry.error}</span>}
              </div>
              {mark(entry)}
              {failure && (
                <div className="app-why">
                  {failure.id === open?.id ? (
                    <Explanation
                      compact
                      failure={failure}
                      app={app}
                      served={isRunning(app, frozen)}
                    />
                  ) : (
                    <details>
                      <summary>{failure.title}</summary>
                      <Explanation compact past failure={failure} app={app} served />
                    </details>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Builds that fail at GitHub are not seen for this app: the one thing to do about it. */
function Unwatched({ app }: { app: AppDetail }) {
  const { role } = useSession().session;
  const { data: github } = useLive(getGithub, null);
  const connected = githubReady(github);
  if (connected === null) return null;
  const missing = "Build yang gagal di GitHub belum ditampilkan di sini.";
  if (!connected)
    return (
      <>
        <span>{missing}</span>
        <Link className="btn sm" to="/connections/github">
          Hubungkan GitHub
        </Link>
      </>
    );
  return (
    <LinkHint app={app.name} repo={repositoryOf(app)}>
      {`${missing} Untuk menghubungkan aplikasi ini dengan repositorinya, ${role === "manager" ? "jalankan di server:" : "minta pengelola server menjalankan:"}`}
    </LinkHint>
  );
}
