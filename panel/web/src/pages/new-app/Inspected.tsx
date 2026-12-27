import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Inspection } from "../../api";
import { sentence } from "../../format";
import { githubBlocked } from "../../lib/github-problem";
import { blockedBy } from "../../lib/inspection";
import { fileProblem, repoFiles } from "../../lib/manifest";
import { Card, Notice } from "../../ui/controls";
import { useOnReturn } from "../app/use-return";
import { MANUAL_PATH } from "./draft";
import type { InspectionState } from "./use-inspection";

/** GitHub answers no more until the user repairs the connection: one way on, and asked again only when they return. */
export function GithubBlocked({ error, onReturn }: { error: string; onReturn: () => void }) {
  useOnReturn(true, onReturn);
  return (
    <Notice
      status="bad"
      title="Sambungan GitHub perlu diperbaiki"
      action={
        <Link className="btn sm go" to="/connections/github">
          Buka Sambungan › GitHub
        </Link>
      }
    >
      {sentence(error).replace(/^./, (first) => first.toUpperCase())}
    </Notice>
  );
}

/** Reads the repository, and stops where the setup would be refused anyway, with one next step. */
export function Inspected({
  state: { inspection, error, loading, reload },
  registered = false,
  children,
}: {
  state: InspectionState;
  /** The app exists already, so another repository or the way by hand is no longer offered. */
  registered?: boolean;
  children: (inspection: Inspection) => ReactNode;
}) {
  const again = (text: string) => (
    <button type="button" className="btn sm" disabled={loading} onClick={reload}>
      {text}
    </button>
  );
  const other = !registered && (
    <div className="acts new-end">
      <Link className="btn" to="/apps/new">
        Pilih repositori lain
      </Link>
      <Link className="btn" to={MANUAL_PATH}>
        Isi manual
      </Link>
    </div>
  );
  if (error !== null)
    return (
      <>
        <div className="new-gap">
          {githubBlocked(error) ? (
            <GithubBlocked error={error} onReturn={reload} />
          ) : (
            <Notice status="bad" title="Repositori tidak dapat dibaca" action={again("Coba lagi")}>
              {sentence(error)}
            </Notice>
          )}
        </div>
        {other}
      </>
    );
  if (!inspection)
    return (
      <p className="page-state" role="status">
        {registered ? "Membaca repositori…" : "Mengenali aplikasi di repositori…"}
      </p>
    );
  const blocked = blockedBy(inspection);
  if (blocked === null) return children(inspection);
  const { fullName } = inspection.repo;
  const { name = "", separate } = inspection.place ?? {};
  return (
    <>
      <Card
        title={
          blocked === "empty"
            ? `${fullName} masih kosong`
            : `${repoFiles(name, separate).manifest} di ${fullName} perlu diperbaiki`
        }
        footer={
          <>
            <span>
              {blocked === "empty"
                ? "Lakukan push kode aplikasi, lalu periksa ulang."
                : "Perbaiki berkasnya di repositori, lalu periksa ulang."}
            </span>
            {again("Periksa ulang")}
          </>
        }
        pad
      >
        {blocked === "empty" ? (
          <p>Shiplite mengenali aplikasi dari berkas di dalamnya, dan belum ada satu pun.</p>
        ) : (
          <>
            <p>Berkas itu dipakai apa adanya, dan deployment akan ditolak karena:</p>
            <ul className="new-advice">
              {inspection.existing.deployJsonProblems.map(fileProblem).map(({ plain, rule }) => (
                <li key={rule}>
                  {plain}
                  <code className="new-rule">{rule}</code>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
      {other}
    </>
  );
}
