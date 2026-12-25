import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router";
import {
  backupDatabase,
  type DatabaseView,
  errorText,
  getDatabaseBackupHeader,
  getDatabaseBackups,
  restoreDatabase,
  setDatabaseBackup,
  verifyDatabaseBackup,
} from "../../api";
import { ago, bytes, dateTime } from "../../format";
import {
  appsDown,
  databaseChangeFailure,
  unfinishedChange,
  verifyFailure,
} from "../../lib/backup-outcome";
import {
  appsOf,
  backupWords,
  KEEP_DAYS,
  missingVersion,
  restoreCommands,
  restoreEffects,
} from "../../lib/database-words";
import { databaseWaits } from "../../lib/job-watch";
import { joinWords } from "../../lib/runtime-rules";
import { useSession } from "../../session";
import { useToast } from "../../toast";
import { Card, Empty, Notice, Spinner } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { JobButton, useJob } from "../../ui/jobs";
import { OTHER_KEY, RestoreForm } from "../AppBackups";
import { useLive } from "../app/use-live";
import { type Configured, NotConfigured, RetryNotice, type useBackupStatus } from "../Backups";
import { NewerTools } from "./NewerTools";
import {
  connectionBody,
  familyOf,
  TestedConnection,
  targetText,
  useTestedConnection,
} from "./parts";

/** The backups of one database, also of a removed one. `status` = what changed when a job ended: read them again. */
export function useDatabaseBackups(id: string, status: Configured) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: status = the sign to read again
  const load = useCallback(() => getDatabaseBackups(id), [id, status]);
  return useLive(load, null);
}

export const Effects = ({
  title,
  text = "Yang terjadi saat dipulihkan:",
  lines,
}: {
  title: string;
  text?: string;
  lines: string[];
}) => (
  <Card title={title} text={text} pad>
    <ul className="backup-effects">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  </Card>
);

/** For a browser that cannot work with the key. */
export function DatabaseCommands({ id, file, as }: { id: string; file: string; as?: string }) {
  const { space } = useSession();
  const [verify, restore] = restoreCommands(id, file, space?.id ?? "main", as);
  return (
    <>
      <h3 className="backup-cmd-title">Periksa cadangan ini</h3>
      <pre className="backup-cmd">{verify}</pre>
      <h3 className="backup-cmd-title">Pulihkan dari cadangan ini</h3>
      <pre className="backup-cmd">{restore}</pre>
    </>
  );
}

/** Written by engine/lib/db-backup.js when loading into a connected MariaDB or MySQL failed. */
const TARGET_FILLED = "Database tujuan mungkin sudah terisi sebagian";

/** What is left to do after a failed restore; `cause` tells whether this backup can be used at all. */
export function nextStep(error: string | null): ReactNode {
  switch (verifyFailure(error)) {
    case "closed":
      return OTHER_KEY;
    case "damaged":
      return "Isi cadangan ini tidak utuh; pilih cadangan lain.";
    default:
      return error?.includes(TARGET_FILLED)
        ? "Kosongkan database tujuan, atasi penyebabnya, lalu coba lagi."
        : "Atasi penyebabnya, lalu coba lagi.";
  }
}

/** A failed job that would have put another database behind the apps. `what` = "Pemulihan toko". */
export function changeResult(what: string, error: string | null, next: ReactNode) {
  const down = appsDown(error ?? "");
  switch (databaseChangeFailure(error)) {
    case "same":
      return {
        status: "bad" as const,
        title: `${what} tidak selesai`,
        text: (
          <>
            Database yang dipakai tidak berubah
            {down.length > 0 && `, tetapi ${joinWords(down)} belum sehat`}. {next}
          </>
        ),
      };
    case "mixed":
      return {
        status: "bad" as const,
        title: `${what} belum selesai`,
        text: `Sebagian aplikasi mungkin memakai database baru. ${unfinishedChange(error ?? "")}`,
      };
    default:
      return {
        status: "bad" as const,
        title: `${what} terhenti`,
        text: "Database yang dipakai mungkin sudah diganti. Baca log dan periksa Pengaturan sebelum mencoba lagi.",
      };
  }
}

export const restoreResult = (name: string, error: string | null) =>
  changeResult(`Pemulihan ${name}`, error, nextStep(error));

export function BackupsTab({
  database,
  backup: { status, error, reload: readStatus },
  reload,
}: {
  database: DatabaseView;
  backup: ReturnType<typeof useBackupStatus>;
  reload: () => void;
}) {
  if (status === null)
    return error === null ? (
      <p className="page-state">Memuat…</p>
    ) : (
      <div className="app-stale">
        <RetryNotice
          title="Status cadangan tidak dapat dibaca"
          reason={error}
          onRetry={readStatus}
        />
      </div>
    );
  if (!status.configured)
    return (
      <NotConfigured>
        Isi database ini belum dicadangkan. Hubungkan penyimpanan agar salinannya dikirim otomatis
        setiap hari.
      </NotConfigured>
    );
  return (
    <>
      <Daily database={database} status={status} reload={reload} />
      <Files database={database} status={status} />
    </>
  );
}

function Daily({
  database,
  status,
  reload,
}: {
  database: DatabaseView;
  status: Configured;
  reload: () => void;
}) {
  const { id, name, backup, lastBackup } = database;
  // How the last one went, also when it is no longer in the daily backup.
  const { label, at } = backupWords({ backup: true, lastBackup }, true);
  const { nextRunAt } = status;
  const missing = missingVersion(lastBackup?.error);
  return (
    <>
      {lastBackup?.ok === false && (
        <div className="app-stale">
          <Notice status="bad" title={`Pencadangan terakhir gagal ${ago(lastBackup.at)}`}>
            {lastBackup.error ?? "Alasannya ada di log pencadangan."}
            <span className="new-line">
              {lastBackup.lastSuccessAt
                ? `Terakhir berhasil ${ago(lastBackup.lastSuccessAt)}.`
                : "Belum pernah berhasil."}
            </span>
          </Notice>
        </div>
      )}
      {missing !== null && <NewerTools version={missing} />}
      {lastBackup?.ok && lastBackup.warnings.length > 0 && (
        <div className="app-stale">
          <Notice status="warn" title="Cadangan terakhir memiliki catatan">
            {lastBackup.warnings.join("\n")}
          </Notice>
        </div>
      )}
      <Card
        title="Cadangan harian"
        text="Disimpan di luar server ini, terpisah dari cadangan aplikasi."
        actions={
          <JobButton type="db-backup" target={name} start={() => backupDatabase(id)} go>
            Cadangkan sekarang
          </JobButton>
        }
        footer={
          database.origin === "connected" && <DailyChoice database={database} reload={reload} />
        }
      >
        <div className="stats three backup-stats">
          <div>
            <span>Cadangan terakhir</span>
            <strong>{label}</strong>
            <span>{at === null ? "Mulai dengan Cadangkan sekarang" : ago(at)}</span>
          </div>
          <div>
            <span>Ukuran</span>
            <strong>{lastBackup?.ok ? bytes(lastBackup.bytes) : "-"}</strong>
            <span>{lastBackup?.ok ? "Terenkripsi" : "Tidak ada berkas"}</span>
          </div>
          <div>
            <span>Cadangan berikutnya</span>
            <strong>{!backup ? "Tidak dijadwalkan" : dateTime(nextRunAt)}</strong>
            <span>
              {!backup
                ? "Hanya jika Anda memintanya"
                : nextRunAt
                  ? "Otomatis setiap hari"
                  : "Jadwal di server tidak terbaca"}
            </span>
          </div>
        </div>
      </Card>
    </>
  );
}

/** Only for a database of somebody else: one made here is always in the daily backup. */
function DailyChoice({
  database: { id, name, backup },
  reload,
}: {
  database: DatabaseView;
  reload: () => void;
}) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const change = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await setDatabaseBackup(id, !backup);
      toast.show({
        tone: "ok",
        title: `${name} ${backup ? "tidak lagi dicadangkan" : "dicadangkan"} setiap hari`,
      });
      reload();
    } catch (failure) {
      toast.show({
        tone: "bad",
        title: "Pengaturan tidak tersimpan",
        description: errorText(failure),
      });
    }
    setSaving(false);
  };
  return (
    <>
      <span>
        {backup
          ? "Database ini ikut pencadangan harian."
          : "Database ini tidak ikut pencadangan harian."}
      </span>
      <button type="button" className="btn sm" aria-disabled={saving} onClick={change}>
        {saving && <Spinner />}
        {backup ? "Hentikan" : "Cadangkan setiap hari"}
      </button>
    </>
  );
}

function Files({ database, status }: { database: DatabaseView; status: Configured }) {
  const { id, name, origin, engine, links } = database;
  const { data: files, error, reload } = useDatabaseBackups(id, status);
  const { session, space } = useSession();
  const { jobs } = useJob();
  const confirm = useConfirm();
  const target = useTestedConnection(engine, familyOf(engine));
  const [untested, setUntested] = useState(false);
  const connected = origin === "connected";
  const frozen = space?.frozen === true;
  const apps = links.length === 0 ? "" : `, lalu ${appsOf(database)} memakainya dan dimulai ulang`;
  const unread = error !== null && (
    <div className="app-stale">
      <RetryNotice title="Daftar cadangan tidak dapat dibaca" reason={error} onRetry={reload} />
    </div>
  );
  if (files === null) return unread || <p className="page-state">Memuat…</p>;
  if (files.length === 0)
    return (
      <Card>
        <Empty title="Belum ada cadangan">
          {database.backup
            ? "Cadangan pertama dibuat pada jadwal berikutnya, atau sekarang jika Anda memilihnya."
            : "Pilih Cadangkan sekarang untuk membuat yang pertama."}
        </Empty>
      </Card>
    );
  return (
    <RestoreForm
      name={name}
      files={files}
      publicKey={status.publicKey}
      blocked={databaseWaits(jobs, session.shared, links)}
      header={(key) => getDatabaseBackupHeader(id, key)}
      verify={(body) => verifyDatabaseBackup(id, body)}
      ready={() => {
        const fits = !connected || target.passed;
        setUntested(!fits);
        return fits;
      }}
      {...(!frozen && {
        restore: ({ key, fileKey, when }, send) =>
          confirm({
            title: `Pulihkan ${name}?`,
            text: `Isi cadangan ${when} dipasang ke database ${connected ? targetText(target.draft) : "baru"}${apps}. ${
              connected
                ? "Database yang sekarang tidak diubah."
                : `Database yang sekarang disimpan ${KEEP_DAYS} hari.`
            }`,
            action: "Pulihkan database",
            danger: true,
            code: true,
            run: async ({ code }) => {
              const connection = connected && { connection: connectionBody(target.draft) };
              await send(restoreDatabase(id, { key, fileKey, ...connection, code }));
              // It holds a password, and the next restore needs another empty database.
              target.clear();
            },
          }),
      })}
      effects={(_, when, title) => <Effects title={title} lines={restoreEffects(database, when)} />}
      before={(busy) =>
        connected &&
        !frozen && (
          <Card
            title="Database tujuan"
            text="Siapkan database kosong di layanan Anda, lalu isi alamatnya di sini."
            pad
          >
            <TestedConnection
              form={target}
              disabled={busy}
              hint="Diperlukan sebelum memulihkan."
              problem={
                untested && !target.passed && !target.failed && !target.testing
                  ? "Tes koneksi harus berhasil dahulu."
                  : null
              }
            />
          </Card>
        )
      }
      commands={(file) => <DatabaseCommands id={id} file={file} />}
      restored={
        <>
          Database sebelumnya dapat dipakai kembali selama {KEEP_DAYS} hari di{" "}
          <Link to={`/databases/${id}/settings`}>Pengaturan</Link>.
        </>
      }
      failed={(_, failure) => restoreResult(name, failure)}
      note={() =>
        frozen && (
          <Notice status="off">Database tidak dapat dipulihkan selama ruang dibekukan.</Notice>
        )
      }
    />
  );
}
