import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { getDatabaseBackupHeader, restoreDatabase, verifyDatabaseBackup } from "../../api";
import { databaseChangeFailure } from "../../lib/backup-outcome";
import { databaseNameProblem, removedText } from "../../lib/database-words";
import { blocking } from "../../lib/job-watch";
import { useSession } from "../../session";
import { Card, Crumb, Empty, Field, Notice, PageHead } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { useJob } from "../../ui/jobs";
import { RestoreForm } from "../AppBackups";
import { type Configured, NotConfigured, RetryNotice, useBackupStatus } from "../Backups";
import { DatabaseCommands, Effects, nextStep, useDatabaseBackups } from "./Backups";
import { ENGINE_LABELS } from "./parts";

type Entry = NonNullable<Configured["removed"]>[number];

/** A database that was removed with a last backup: its content becomes a new database. */
export function RemovedDatabasePage() {
  const { id = "" } = useParams();
  return <Removed key={id} id={id} />;
}

function Removed({ id }: { id: string }) {
  const { status, error, reload } = useBackupStatus();
  const listed = status?.configured ? status.removed?.find((entry) => entry.id === id) : undefined;
  /** It leaves the list as soon as it is restored, while this page may still say how that went. */
  const [entry, setEntry] = useState<Entry | null>(null);
  useEffect(() => {
    if (listed) setEntry((known) => known ?? listed);
  }, [listed]);
  const shown = entry ?? listed ?? null;
  return (
    <>
      <Crumb to="/backups?show=removed" label="Cadangan" current={shown?.name ?? "Database"} />
      <PageHead
        title={shown === null ? "Database yang dihapus" : `Pulihkan ${shown.name}`}
        text={shown && `${ENGINE_LABELS[shown.engine]}. ${removedText(shown.removedAt)}.`}
      />
      {error !== null && (
        <RetryNotice title="Status cadangan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {status === null && error === null && <p className="page-state">Memuat…</p>}
      {status?.configured === false && <NotConfigured />}
      {status?.configured && shown === null && (
        <Card>
          <Empty
            title="Database tidak ditemukan"
            action={
              <Link className="btn" to="/backups">
                Buka Cadangan
              </Link>
            }
          >
            Database ini mungkin sudah dipulihkan, atau dihapus tanpa cadangan.
          </Empty>
        </Card>
      )}
      {status?.configured && shown !== null && <AsNew entry={shown} status={status} />}
    </>
  );
}

function AsNew({ entry: { id, name }, status }: { entry: Entry; status: Configured }) {
  const { data: files, error, reload } = useDatabaseBackups(id, status);
  const { session, space } = useSession();
  const { jobs } = useJob();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [typed, setTyped] = useState(name);
  const [problem, setProblem] = useState<string | null>(null);
  const frozen = space?.frozen === true;
  const wanted = typed.trim();
  if (files === null)
    return error === null ? (
      <p className="page-state">Memuat…</p>
    ) : (
      <RetryNotice title="Daftar cadangan tidak dapat dibaca" reason={error} onRetry={reload} />
    );
  if (files.length === 0)
    return (
      <Card>
        <Empty title="Belum ada cadangan">
          Cadangan database ini tidak ada lagi di penyimpanan.
        </Empty>
      </Card>
    );
  return (
    <RestoreForm
      name={name}
      files={files}
      publicKey={status.publicKey}
      blocked={blocking(jobs, session.shared).length > 0}
      header={(key) => getDatabaseBackupHeader(id, key)}
      verify={(body) => verifyDatabaseBackup(id, body)}
      risky={false}
      action="Pulihkan sebagai database baru"
      ready={() => {
        const found = databaseNameProblem(wanted);
        setProblem(found);
        return found === null;
      }}
      {...(!frozen && {
        restore: ({ key, fileKey, when }, send) =>
          confirm({
            title: `Buat ${wanted} dari cadangan?`,
            text: `Isi cadangan ${when} dipasang ke database baru.`,
            action: "Pulihkan database",
            code: true,
            run: ({ code }) =>
              send(restoreDatabase(id, { key, fileKey, as: wanted, code }), (done) => {
                if (done.status === "ok") navigate("/databases");
              }),
          }),
      })}
      effects={(_, when, title) => (
        <Effects
          title={title}
          lines={[
            `Isi cadangan ${when} dipasang ke database baru di server ini.`,
            "Database baru itu belum terhubung ke aplikasi. Hubungkan di halamannya setelah selesai.",
            `Setelah berhasil, cadangan lain dari ${name} tidak lagi tampil di panel. Berkasnya tetap ada di penyimpanan.`,
          ]}
        />
      )}
      before={(busy) => (
        <Card pad>
          <Field label="Nama database baru" hint="Pengguna dan kata sandinya dibuat otomatis.">
            <input
              value={typed}
              disabled={busy}
              onChange={(event) => {
                setTyped(event.target.value);
                setProblem(null);
              }}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={problem !== null}
            />
          </Field>
          <p className="err" role="alert">
            {problem}
          </p>
        </Card>
      )}
      commands={(file) => (
        <DatabaseCommands
          id={id}
          file={file}
          as={databaseNameProblem(name) === null ? name : "database_baru"}
        />
      )}
      failed={(_, failure) =>
        databaseChangeFailure(failure) === "unknown"
          ? {
              status: "bad",
              title: `Pemulihan ${name} terhenti`,
              text: "Database baru mungkin sudah dibuat. Periksa halaman Database dan baca log sebelum mencoba lagi.",
            }
          : {
              status: "bad",
              title: `Pemulihan ${name} tidak selesai`,
              text: (
                <>
                  Database baru tidak jadi dipakai; sisanya dibersihkan otomatis.{" "}
                  {nextStep(failure)}
                </>
              ),
            }
      }
      note={() =>
        frozen && (
          <Notice status="off">Database tidak dapat dipulihkan selama ruang dibekukan.</Notice>
        )
      }
    />
  );
}
