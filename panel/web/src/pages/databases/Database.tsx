import { useCallback } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { getDatabase } from "../../api";
import { isMissingDatabase, isUsable } from "../../lib/database-words";
import { findRunning } from "../../lib/job-watch";
import { Card, Crumb, Empty, NavTabs, Notice, PageHead, Pill } from "../../ui/controls";
import { useJob, useJobsEnded } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { RetryNotice, useBackupStatus } from "../Backups";
import { NoStorageNotice } from "./BackupNote";
import { BackupsTab } from "./Backups";
import { ImportTab } from "./Import";
import { Apps, OverviewTab } from "./Overview";
import { ENGINE_LABELS, testPassed, useDatabaseTest } from "./parts";
import { FailedRemoval, SettingsTab } from "./Settings";

const EVERY_MS = 15_000;

export function DatabasePage() {
  const { id = "" } = useParams();
  // Another database = a new page: nothing typed, revealed, or tested is carried along.
  return <Detail key={id} id={id} />;
}

function Detail({ id }: { id: string }) {
  const { tab } = useParams();
  const { jobs } = useJob();
  const fresh = (useLocation().state as { created?: unknown } | null)?.created === true;
  const {
    data: database,
    error,
    reload,
  } = useLive(
    useCallback(() => getDatabase(id), [id]),
    EVERY_MS,
  );
  // A restore, a new password, or a backup that ended changes what is shown here.
  useJobsEnded(reload);
  const backup = useBackupStatus();
  const test = useDatabaseTest();
  const crumb = <Crumb to="/databases" label="Database" current={database?.name ?? "Database"} />;
  // The server does not show a database while it removes it.
  const removing = database !== null && findRunning(jobs, "db-remove", database.name) !== null;
  const missing = error !== null && !removing && isMissingDatabase(error);
  if (missing || !database)
    return (
      <>
        {crumb}
        <PageHead title={database?.name ?? "Database"} />
        {missing ? (
          <Card>
            <Empty
              title="Database tidak ditemukan"
              action={
                <Link className="btn" to="/databases">
                  Lihat daftar database
                </Link>
              }
            >
              Database mungkin telah dihapus.
            </Empty>
          </Card>
        ) : error !== null ? (
          <RetryNotice title="Database tidak dapat dimuat" reason={error} onRetry={reload} />
        ) : (
          <p className="page-state">Memuat…</p>
        )}
      </>
    );

  const base = `/databases/${id}`;
  if (tab !== undefined && tab !== "backups" && tab !== "import" && tab !== "settings")
    return <Navigate to={base} replace />;
  const usable = isUsable(database);
  if (!usable && tab !== undefined) return <Navigate to={base} replace />;
  const { status, label } = removing
    ? { status: "warn" as const, label: "Sedang dihapus" }
    : usable
      ? databaseStatus(database, test)
      : { status: "bad" as const, label: "Gagal dihapus" };
  const head = (
    <>
      {crumb}
      <div className="head">
        <div className="app-title">
          <h1>{database.name}</h1>
          <span className="db-state">
            <Pill status={status}>{label}</Pill>
            <span className="dim">{ENGINE_LABELS[database.engine]}</span>
          </span>
        </div>
      </div>
    </>
  );
  if (!usable)
    return (
      <>
        {head}
        <FailedRemoval database={database} busy={removing} />
        {database.links.length > 0 && <Apps database={database} reload={reload} />}
      </>
    );
  return (
    <>
      {head}
      <NavTabs
        label="Bagian database"
        tabs={[
          [base, "Ringkasan"],
          [`${base}/backups`, "Cadangan"],
          [`${base}/import`, "Impor"],
          [`${base}/settings`, "Pengaturan"],
        ]}
        attention={database.lastBackup?.ok === false ? [`${base}/backups`] : []}
      />
      {error !== null && !removing && (
        <div className="app-stale">
          <Notice status="warn" title="Data database gagal diperbarui">
            {error}
          </Notice>
        </div>
      )}
      {backup.status?.configured === false && tab !== "backups" && (
        <div className="app-stale">
          <NoStorageNotice title="Isi database ini belum dicadangkan" />
        </div>
      )}
      {tab === undefined ? (
        <OverviewTab database={database} test={test} fresh={fresh} reload={reload} />
      ) : tab === "backups" ? (
        <BackupsTab database={database} backup={backup} reload={reload} />
      ) : tab === "import" ? (
        <ImportTab database={database} reload={reload} />
      ) : (
        <SettingsTab database={database} busy={removing} reload={reload} />
      )}
    </>
  );
}

/** The last test on this page knows more than the figures; of a connected database only a test knows anything. */
function databaseStatus(
  { origin, connections }: { origin: "created" | "connected"; connections: number | null },
  { result, error }: Pick<ReturnType<typeof useDatabaseTest>, "result" | "error">,
) {
  if (result !== null)
    return testPassed(result)
      ? { status: "ok" as const, label: "Terhubung" }
      : { status: "bad" as const, label: "Tes gagal" };
  if (origin === "connected" || error !== null)
    return { status: "off" as const, label: "Belum dites" };
  return connections === null
    ? { status: "warn" as const, label: "Layanan tidak menjawab" }
    : { status: "ok" as const, label: "Berjalan" };
}
