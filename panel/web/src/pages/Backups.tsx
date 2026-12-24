import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import {
  type AppInfo,
  type BackupResult,
  type BackupStatus,
  backupDatabase,
  backupNow,
  errorText,
  getBackup,
} from "../api";
import { ago, bytes, dateTime } from "../format";
import { leftOut } from "../lib/backup-scope";
import { failedFirst, isFailed } from "../lib/database-words";
import { blocking, findRunning } from "../lib/job-watch";
import { joinWords } from "../lib/runtime-rules";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { Card, Empty, LangMark, Notice, PageHead, Pill, Segmented, Spinner } from "../ui/controls";
import { JobButton, useJob } from "../ui/jobs";
import { type Column, RowLink, Table } from "../ui/table";
import { ENGINE_LABELS } from "./databases/parts";

export type Configured = Extract<BackupStatus, { configured: true }>;
type AppBackup = Configured["apps"][number];

/** Pengaturan dan hasil cadangan; dimuat ulang setiap kali sebuah proses di server mulai atau selesai. */
export function useBackupStatus() {
  const { jobs } = useJob();
  const working = jobs.map(({ id }) => id).join();
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Hanya jawaban atas permintaan terakhir yang dipakai. */
  const latest = useRef(0);
  /** null = tidak dapat dibaca; alasannya ada di `error`. */
  const reload = useCallback(async (): Promise<BackupStatus | null> => {
    latest.current += 1;
    const turn = latest.current;
    try {
      const result = await getBackup();
      if (turn === latest.current) {
        setStatus(result);
        setError(null);
      }
      return result;
    } catch (problem) {
      if (turn === latest.current) setError(errorText(problem));
      return null;
    }
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: working = tanda untuk memuat ulang
  useEffect(() => {
    void reload();
  }, [working, reload]);
  return { status, error, reload };
}

export function RetryNotice({
  title,
  reason,
  onRetry,
}: {
  title: string;
  reason: string;
  onRetry: () => void;
}) {
  return (
    <Notice
      status="bad"
      title={title}
      action={
        <button type="button" className="btn sm" onClick={onRetry}>
          Coba lagi
        </button>
      }
    >
      {reason}
    </Notice>
  );
}

/** `children` = what is only on this server, on a page about one thing. */
export const NotConfigured = ({ children }: { children?: ReactNode }) => (
  <Card>
    <Empty
      title="Cadangan belum diatur"
      action={
        <Link className="btn go" to="/connections/storage">
          Atur penyimpanan
        </Link>
      }
    >
      {children ??
        "Saat ini data aplikasi dan database hanya ada di server ini. Hubungkan penyimpanan agar salinannya dikirim otomatis setiap hari."}
    </Empty>
  </Card>
);

/**
 * Tombol yang memulai satu pekerjaan di server. Server hanya menjalankan satu pekerjaan pada satu waktu, jadi tombolnya
 * menunggu selama ada yang berjalan.
 */
export function BackupNow({
  app,
  small,
  children,
}: {
  /** Tanpa `app` = semua aplikasi dan database. */
  app?: string;
  small?: boolean;
  children: ReactNode;
}) {
  const { start, jobs } = useJob();
  const [sending, setSending] = useState(false);
  /** Klik kedua dapat tiba sebelum React sempat memasang `sending`. */
  const sent = useRef(false);
  const mine = findRunning(jobs, "backup-now", app ?? null) !== null;
  const blocked = blocking(jobs, useSession().session.shared).length > 0;

  const click = () => {
    if (sent.current || blocked) return;
    const request = backupNow(app);
    const answered = () => {
      sent.current = false;
      setSending(false);
    };
    sent.current = true;
    setSending(true);
    request.then(answered, answered);
    start(request);
  };
  return (
    <button
      type="button"
      className={small ? "btn sm" : "btn go"}
      aria-disabled={sending || blocked}
      aria-label={small ? `${children} ${app}` : undefined}
      onClick={click}
    >
      {(sending || mine) && <Spinner />}
      {children}
    </button>
  );
}

/** Nama layanan yang dikenal dari alamatnya; selain itu alamatnya sendiri. */
function storageName(host: string): string {
  if (host.endsWith(".r2.cloudflarestorage.com")) return "Cloudflare R2";
  if (host.endsWith(".backblazeb2.com")) return "Backblaze B2";
  if (host.endsWith(".amazonaws.com")) return "AWS S3";
  return host;
}

/** Alasan aplikasi tidak ikut dicadangkan, dan jalan keluarnya. */
export function whyExcluded(
  { reason }: Pick<AppBackup, "reason">,
  app: AppInfo | undefined,
): string {
  if (reason === "static") return "Situs statis: seluruh isinya sudah ada di GitHub.";
  if (app && app.current === null)
    return "Menunggu deployment pertama. Setelah itu aplikasi ikut dicadangkan jika memiliki data.";
  return "Tidak ada data yang dipilih. Isi kolom backup di deploy.json, lalu lakukan deployment.";
}

export function LastResult({ backup, app }: { backup: AppBackup; app: AppInfo | undefined }) {
  const { planned, last } = backup;
  if (!planned)
    return (
      <div className="backup-result">
        <Pill status="off">Tidak dicadangkan</Pill>
        <p className="dim sm-t">{whyExcluded(backup, app)}</p>
      </div>
    );
  const missing = leftOut(backup);
  return <Outcome last={last} scope={missing !== null && <p className="sm-t">{missing}</p>} />;
}

/** How the last backup went, of an app or of a database. */
function Outcome({ last, scope }: { last: BackupResult | null; scope?: ReactNode }) {
  if (!last)
    return (
      <div className="backup-result">
        <Pill status="off">Belum pernah</Pill>
        {scope}
        <p className="dim sm-t">Ikut pencadangan berikutnya.</p>
      </div>
    );
  if (!last.ok)
    return (
      <div className="backup-result">
        <Pill status="bad">Gagal</Pill>
        <p className="sm-t">{last.error ?? "Alasannya ada di log pencadangan."}</p>
        <p className="dim sm-t">
          {ago(last.at)}.{" "}
          {last.lastSuccessAt
            ? `Terakhir berhasil ${ago(last.lastSuccessAt)}.`
            : "Belum pernah berhasil."}
        </p>
      </div>
    );
  const { warnings } = last;
  return (
    <div className="backup-result">
      <Pill status={warnings.length > 0 ? "warn" : "ok"}>
        {warnings.length > 0 ? "Berhasil, ada catatan" : "Berhasil"}
      </Pill>
      {warnings.map((warning) => (
        <p key={warning} className="sm-t">
          {warning}
        </p>
      ))}
      {scope}
      <p className="dim sm-t one-line">{ago(last.at)}</p>
    </div>
  );
}

function Stats({ status }: { status: Configured }) {
  const { lastRun, nextRunAt, endpointHost, bucket } = status;
  const name = storageName(endpointHost);
  return (
    <section className="card stats three backup-stats">
      <div>
        <span>Pencadangan terakhir</span>
        <strong>{!lastRun ? "Belum pernah" : lastRun.ok ? "Berhasil" : "Ada yang gagal"}</strong>
        <span>{lastRun ? ago(lastRun.at) : "Mulai dengan Cadangkan sekarang"}</span>
      </div>
      <div>
        <span>Pencadangan berikutnya</span>
        <strong>{nextRunAt ? dateTime(nextRunAt) : "Tidak diketahui"}</strong>
        <span>{nextRunAt ? "Otomatis setiap hari" : "Jadwal di server tidak terbaca"}</span>
      </div>
      <div>
        <span>Penyimpanan</span>
        <strong>{name}</strong>
        <span>
          Bucket {bucket}
          {name !== endpointHost && ` di ${endpointHost}`}
        </span>
      </div>
    </section>
  );
}

type Group = "apps" | "databases" | "removed";
const GROUPS: Group[] = ["apps", "databases", "removed"];
const LABELS: Record<Group, string> = {
  apps: "Aplikasi",
  databases: "Database",
  removed: "Dihapus",
};
const TITLES: Record<Group, string> = {
  apps: "Cadangan aplikasi",
  databases: "Cadangan database",
  removed: "Database yang dihapus",
};
/** Rows shown at once; what failed is always among them. */
const FIRST = 6;
/** The order only changes when something is left out. */
const shorten = <Row extends Parameters<typeof isFailed>[0]>(rows: Row[], limit: number): Row[] =>
  rows.length > limit ? failedFirst(rows).slice(0, limit) : rows;

type DatabaseBackup = NonNullable<Configured["databases"]>[number];
const DATABASE_COLUMNS: Column<DatabaseBackup>[] = [
  {
    label: "Database",
    cell: ({ id, name }) => <RowLink to={`/databases/${id}/backups`}>{name}</RowLink>,
  },
  {
    label: "Cadangan terakhir",
    cell: ({ planned, last }) =>
      planned || last ? <Outcome last={last} /> : <Pill status="off">Tidak dicadangkan</Pill>,
  },
  {
    label: "Ukuran",
    kind: "num",
    cell: ({ last }) =>
      last?.ok ? (
        <span className="one-line">{bytes(last.bytes)}</span>
      ) : (
        <span className="dim">-</span>
      ),
  },
  {
    label: "Aksi",
    kind: "actions",
    cell: ({ id, name, planned }) => (
      <>
        {planned && (
          <JobButton type="db-backup" target={name} start={() => backupDatabase(id)} what={name}>
            Cadangkan
          </JobButton>
        )}
        <Link
          className="btn sm"
          to={`/databases/${id}/backups`}
          aria-label={`Lihat cadangan ${name}`}
        >
          Lihat cadangan
        </Link>
      </>
    ),
  },
];

type RemovedDatabase = NonNullable<Configured["removed"]>[number];
const REMOVED_COLUMNS: Column<RemovedDatabase>[] = [
  {
    label: "Database",
    cell: ({ id, name }) => <RowLink to={`/backups/databases/${id}`}>{name}</RowLink>,
  },
  { label: "Jenis", cell: ({ engine }) => ENGINE_LABELS[engine] },
  { label: "Dihapus", cell: ({ removedAt }) => <span className="one-line">{ago(removedAt)}</span> },
  {
    label: "Aksi",
    kind: "actions",
    cell: ({ id, name }) => (
      <Link className="btn sm" to={`/backups/databases/${id}`}>
        Pulihkan sebagai database baru<span className="sr-only"> {name}</span>
      </Link>
    ),
  },
];

function Overview({ status }: { status: Configured }) {
  const frozen = useSession().space?.frozen === true;
  const infos = useOverview().data?.apps;
  const infoOf = (name: string) => infos?.find((app) => app.name === name);
  const { databases = [], removed = [] } = status;
  const failedApps = status.apps.filter(isFailed);
  const failedDatabases = databases.filter(isFailed);
  const failed = [...failedApps, ...failedDatabases];
  const [search, setSearch] = useSearchParams();
  // Chosen once: a backup that is repeated and works must not turn the page.
  const [wanted, setWanted] = useState<Group>(
    () =>
      GROUPS.find((name) => name === search.get("show")) ??
      (failedApps.length === 0 && failedDatabases.length > 0 ? "databases" : "apps"),
  );
  const [all, setAll] = useState(false);
  const counts = { apps: status.apps.length, databases: databases.length, removed: removed.length };
  const grouped = counts.databases + counts.removed > 0;
  // The last one of a group can go while the page is open.
  const group = counts[wanted] > 0 ? wanted : "apps";
  const groups = GROUPS.filter((name) => name === "apps" || counts[name] > 0).map(
    (name): [Group, string] => [name, `${LABELS[name]} (${counts[name]})`],
  );
  const total = counts[group];
  const failing = { apps: failedApps, databases: failedDatabases, removed: [] }[group].length;
  const limit = all ? total : Math.max(FIRST, failing);
  const choose = (next: Group) => {
    setWanted(next);
    setAll(false);
    setSearch(next === "apps" ? {} : { show: next }, { replace: true });
  };
  const { daily, weekly, monthly } = status.retention;

  const columns: Column<AppBackup>[] = [
    {
      label: "Aplikasi",
      cell: ({ name }) => (
        <div className="id">
          <LangMark type={infoOf(name)?.type ?? null} />
          <RowLink to={`/backups/${name}`}>{name}</RowLink>
        </div>
      ),
    },
    {
      label: "Cadangan terakhir",
      cell: (backup) => <LastResult backup={backup} app={infoOf(backup.name)} />,
    },
    {
      label: "Ukuran",
      kind: "num",
      cell: ({ last }) =>
        last?.ok ? (
          <span className="one-line">{bytes(last.bytes)}</span>
        ) : (
          <span className="dim">-</span>
        ),
    },
    {
      label: "Aksi",
      kind: "actions",
      cell: ({ name, planned }) => (
        <>
          {planned && (
            <BackupNow app={name} small>
              Cadangkan
            </BackupNow>
          )}
          <Link className="btn sm" to={`/backups/${name}`} aria-label={`Lihat cadangan ${name}`}>
            Lihat cadangan
          </Link>
        </>
      ),
    },
  ];

  return (
    <>
      {failed.length > 0 && (
        <Notice
          status="bad"
          title={
            failed.length > 3
              ? `${failed.length} cadangan gagal dibuat`
              : `${joinWords(failed.map(({ name }) => name))} gagal dicadangkan`
          }
        >
          Alasannya tercantum di tabel
          {failedDatabases.length > 0 && failedApps.length > 0 && " Aplikasi dan Database"}.
          Perbaiki penyebabnya, lalu pilih Cadangkan sekarang. Cadangan yang sudah ada tidak
          terpengaruh.
        </Notice>
      )}
      <Stats status={status} />
      <Card
        {...(grouped && {
          title: TITLES[group],
          text: group === "removed" && "Isinya masih ada di penyimpanan cadangan.",
          actions: <Segmented label="Tampilkan" value={group} options={groups} onChange={choose} />,
        })}
        footer={
          <>
            <span>
              Cadangan dienkripsi sebelum dikirim, dan hanya kunci privat Anda yang dapat
              membukanya. Yang disimpan: {daily} cadangan harian, {weekly} mingguan, dan {monthly}{" "}
              bulanan.
            </span>
            {total > limit && (
              <button type="button" className="btn sm" onClick={() => setAll(true)}>
                Tampilkan semua ({total})
              </button>
            )}
          </>
        }
      >
        {group === "databases" ? (
          <Table
            label="Cadangan per database"
            columns={DATABASE_COLUMNS}
            rows={shorten(databases, limit)}
            rowKey={({ id }) => id}
          />
        ) : group === "removed" ? (
          <Table
            label="Database yang dihapus"
            columns={REMOVED_COLUMNS}
            rows={removed.slice(0, limit)}
            rowKey={({ id }) => id}
          />
        ) : status.apps.length > 0 ? (
          <Table
            label="Cadangan per aplikasi"
            columns={columns}
            rows={shorten(status.apps, limit)}
            rowKey={({ name }) => name}
          />
        ) : (
          <Empty
            title="Belum ada aplikasi"
            action={
              !frozen && (
                <Link className="btn" to="/apps/new">
                  Tambah aplikasi
                </Link>
              )
            }
          >
            Aplikasi yang memiliki data ikut dicadangkan setelah deployment pertamanya.
          </Empty>
        )}
      </Card>
    </>
  );
}

export function BackupsPage() {
  const { status, error, reload } = useBackupStatus();
  const ready = status?.configured ? status : null;
  return (
    <>
      <PageHead
        title="Cadangan"
        text="Salinan data aplikasi dan database Anda, disimpan di luar server ini."
        actions={
          ready && (
            <>
              <Link className="btn" to="/connections/storage">
                Ubah penyimpanan
              </Link>
              {[...ready.apps, ...(ready.databases ?? [])].some(({ planned }) => planned) && (
                <BackupNow>Cadangkan sekarang</BackupNow>
              )}
            </>
          )
        }
      />
      {error !== null && (
        <RetryNotice title="Status cadangan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {status === null && error === null && <p className="page-state">Memuat…</p>}
      {status?.configured === false && <NotConfigured />}
      {ready && <Overview status={ready} />}
    </>
  );
}
