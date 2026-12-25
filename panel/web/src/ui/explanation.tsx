import { useState } from "react";
import { Link } from "react-router";
import type { AppInfo, Failure } from "../api";
import { ago, dateTime } from "../format";
import { failureAction, failureReport, githubAddress } from "../lib/failure-action";
import { CommitCode } from "../pages/app/Commit";
import { visitorsText } from "../pages/app/status";
import { Outside } from "../pages/connections/Guide";
import { useSession } from "../session";
import { useToast } from "../toast";
import { Card, Tick } from "./controls";
import { Dialog } from "./dialog";

const OPEN_BUILD = "Buka build di GitHub";

type Props = {
  /** Without `evidence` if it comes from the list of apps. */
  failure: Omit<Failure, "evidence"> & Partial<Failure>;
  app: AppInfo;
  /** Visitors still get an answer from the version before. */
  served: boolean;
  /** Without its own card and heading, inside the row of the deployment. */
  compact?: boolean;
  /** Not the latest deployment any more: only what happened, nothing to do now. */
  past?: boolean;
};

/** Why a deployment failed, what to do now, and the proof. */
export function Explanation(props: Props) {
  const { failure, app, served, compact, past } = props;
  if (compact)
    return (
      <div className="why">
        <Reason {...props} />
        {!past && <p className="dim">{visitorsText(app, served)}</p>}
      </div>
    );
  return (
    <Card
      title={
        <span className="check-title">
          <Tick status="bad" />
          {app.current ? "Deployment gagal" : "Deployment pertama gagal"}
        </span>
      }
      text={
        <>
          <CommitCode version={{ sha: failure.sha, repository: app.repo?.fullName }} />{" "}
          {failure.commitTitle}
        </>
      }
      actions={
        <span className="dim sm-t">
          <time dateTime={failure.at} title={dateTime(failure.at)}>
            {ago(failure.at)}
          </time>
          {failure.count > 1 && `, sudah ${failure.count} kali`}
        </span>
      }
      footer={<span>{visitorsText(app, served)}</span>}
      pad
    >
      <div className="why">
        <Reason {...props} />
      </div>
    </Card>
  );
}

function Reason({ failure, app, past }: Props) {
  const manager = useSession().session.role === "manager";
  /** The text as it was when the dialog opened: what is read is what is copied. */
  const [report, setReport] = useState<string | null>(null);
  const { known, title, text, fix, step, evidence = [] } = failure;
  const run = githubAddress(failure.run?.url);
  const place = failureAction(failure.action, app, { manager, branch: failure.branch, run });
  /** The log page has nothing about it, so these lines are the log. */
  const isLog = !past && place === null && failure.action?.kind === "logs" && evidence.length > 0;
  const action = past
    ? null
    : (place ?? (run === null || isLog ? null : { label: OPEN_BUILD, href: run }));
  return (
    <>
      {/* The summary of a past one has the title already. */}
      {!past && <h3>{title}</h3>}
      <p>{text}</p>
      {!known && step && <p>Berhenti di langkah “{step}”.</p>}
      {!past && (
        <>
          <h4>Yang perlu dilakukan</h4>
          <p>{fix}</p>
          {action?.note && !fix.includes("pengelola server") && <p>{action.note}</p>}
        </>
      )}
      <div className="acts">
        {action?.to && (
          <Link className="btn sm go" to={action.to}>
            {action.label}
          </Link>
        )}
        {action?.href && (
          <Outside className="btn sm go" href={action.href}>
            {action.label}
          </Outside>
        )}
        <button
          type="button"
          className="btn sm"
          onClick={() => setReport(failureReport(failure, app))}
        >
          Salin laporan
        </button>
      </div>
      {evidence.length > 0 && (
        <details open={isLog}>
          <summary>Lihat bukti ({evidence.length} baris log)</summary>
          <pre className="log-wrap">{evidence.join("\n")}</pre>
        </details>
      )}
      {run !== null && action?.href !== run && (
        <p className="sm-t">
          <Outside href={run}>{OPEN_BUILD}</Outside>
        </p>
      )}
      {report !== null && <ReportDialog text={report} onClose={() => setReport(null)} />}
    </>
  );
}

export function ReportDialog({ text, onClose }: { text: string; onClose: () => void }) {
  const toast = useToast();
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return setFailed(true);
    }
    // Notifications wait until no dialog is open.
    toast.show({ tone: "ok", title: "Laporan telah disalin" });
    onClose();
  };
  return (
    <Dialog
      title="Salin laporan"
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Tutup
          </button>
          <button type="button" className="btn go" onClick={copy}>
            Salin
          </button>
        </>
      }
    >
      <p className="dim">
        Rahasia yang dikenal sudah ditutup. Baca isinya sebelum membagikannya kepada orang lain.
      </p>
      <pre className="log-wrap why-report">{text}</pre>
      <p className="err" role="alert">
        {failed && "Peramban menolak akses papan klip. Pilih teksnya, lalu salin secara manual."}
      </p>
    </Dialog>
  );
}
