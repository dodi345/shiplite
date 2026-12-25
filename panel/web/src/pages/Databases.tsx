import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import {
  type DatabaseView,
  getDatabaseOverview,
  getDatabases,
  getSpaces,
  type ManagedDatabase,
} from "../api";
import { ago, bytes, sentence } from "../format";
import {
  appsOf,
  backupWords,
  isUsable,
  missingVersion,
  placeOf,
  unreadableSpaces,
} from "../lib/database-words";
import { useSession } from "../session";
import { Card, Empty, Notice, PageHead, Pill } from "../ui/controls";
import { useJobsEnded } from "../ui/jobs";
import { type Column, RowLink, Table } from "../ui/table";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";
import { NoStorageNotice, useStored } from "./databases/BackupNote";
import { ConnectDialog } from "./databases/Connect";
import { CreateDialog } from "./databases/Create";
import { databasePage } from "./databases/LinkApp";
import { NewerTools } from "./databases/NewerTools";
import { capital, ENGINE_LABELS } from "./databases/parts";
import { ServicesCard } from "./databases/Services";

const EVERY_MS = 30_000;
const sizeOf = ({ bytes: size }: ManagedDatabase) => (
  <span className="one-line">{size === null ? "Tidak diketahui" : bytes(size)}</span>
);

/** Below the name of a database that had to go and is still there. */
function Marked({ removalProblem }: Pick<ManagedDatabase, "removalProblem">) {
  if (isUsable({ removalProblem })) return null;
  return (
    <div className="db-marked">
      <Pill status="bad">Gagal dihapus</Pill>
      <p className="dim">{sentence(capital(removalProblem ?? null))}</p>
    </div>
  );
}

/** What went well is only a time. */
function LastBackup({
  database,
  stored,
}: {
  database: Pick<ManagedDatabase, "backup" | "lastBackup">;
  stored: boolean | null;
}) {
  const { status, label, at } = backupWords(database, stored);
  if (status === "ok") return <span className="one-line">{ago(at)}</span>;
  if (status === "off") return <span className="dim">{label}</span>;
  return (
    <div className="backup-result">
      <Pill status={status}>{label}</Pill>
      {at !== null && <p className="dim sm-t one-line">{ago(at)}</p>}
    </div>
  );
}

const columnsFor = (stored: boolean | null): Column<DatabaseView>[] => [
  {
    label: "Nama",
    cell: (database) => (
      <>
        <RowLink to={databasePage(database.id)}>{database.name}</RowLink>
        <Marked {...database} />
      </>
    ),
  },
  { label: "Jenis", cell: ({ engine }) => ENGINE_LABELS[engine] },
  { label: "Letak", cell: placeOf },
  { label: "Ukuran", kind: "num", cell: sizeOf },
  {
    label: "Aplikasi",
    cell: (database) => (
      <span className={database.links.length === 0 ? "dim" : undefined}>{appsOf(database)}</span>
    ),
  },
  {
    label: "Cadangan terakhir",
    cell: (database) => <LastBackup database={database} stored={stored} />,
  },
];

export function DatabasesPage() {
  const { session, space } = useSession();
  const navigate = useNavigate();
  const manager = session.role === "manager";
  const { data, error, loading, reload } = useLive(getDatabases, EVERY_MS);
  const stored = useStored();
  const all = useLive(
    useCallback(
      () =>
        manager
          ? Promise.all([getDatabaseOverview(), session.shared ? getSpaces() : null])
          : Promise.resolve(null),
      [manager, session.shared],
    ),
    null,
  );
  const refresh = () => {
    reload();
    all.reload();
  };
  useJobsEnded(refresh);
  const [open, setOpen] = useState<"create" | "connect" | null>(null);
  const close = () => setOpen(null);
  const [overview, spaces] = all.data ?? [null, null];
  const names = new Map(spaces?.spaces.map(({ id, name }) => [id, name]));
  // With one space the list above says it already.
  const unreadable = spaces && unreadableSpaces(overview?.unreadable, names);
  const databases = data?.databases ?? [];
  const frozen = space?.frozen === true;
  const missing = new Set(
    databases.flatMap(({ lastBackup }) => missingVersion(lastBackup?.error) ?? []),
  );
  const actions = data && (
    <>
      <button type="button" className="btn" disabled={frozen} onClick={() => setOpen("connect")}>
        Pakai yang sudah ada
      </button>
      <button type="button" className="btn go" disabled={frozen} onClick={() => setOpen("create")}>
        Buat database
      </button>
    </>
  );

  return (
    <>
      <PageHead
        title="Database"
        text="PostgreSQL dan MySQL untuk aplikasi Anda."
        actions={databases.length > 0 && actions}
      />
      {error !== null && (
        <RetryNotice title="Daftar database tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && loading && <p className="page-state">Memuat…</p>}
      {databases.length > 0 && (
        <>
          {stored === false && <NoStorageNotice title="Isi database belum dicadangkan" />}
          {[...missing].map((version) => (
            <NewerTools key={version} version={version} />
          ))}
          <Card>
            <Table
              label="Database"
              columns={columnsFor(stored)}
              rows={databases}
              rowKey={({ id }) => id}
            />
          </Card>
        </>
      )}
      {data && databases.length === 0 && (
        <Card>
          <Empty title="Belum ada database" action={<div className="acts db-first">{actions}</div>}>
            SQLite sudah cukup untuk satu aplikasi dengan data yang tidak besar, dan ikut
            dicadangkan bersama aplikasinya. Buat database jika aplikasi memerlukan PostgreSQL atau
            MySQL, atau jika beberapa aplikasi memakai data yang sama.
          </Empty>
        </Card>
      )}
      {all.error !== null && !all.data && (
        <RetryNotice
          title="Layanan database tidak dapat dibaca"
          reason={all.error}
          onRetry={all.reload}
        />
      )}
      {overview && spaces && <AllSpaces databases={overview.databases} names={names} />}
      {unreadable !== null && (
        <div className="app-stale">
          <Notice status="warn">{unreadable}</Notice>
        </div>
      )}
      {overview && <ServicesCard services={overview.services} onChanged={refresh} />}
      {open === "create" && data && (
        <CreateDialog
          services={data.services}
          onChanged={refresh}
          onCreated={({ id }) => navigate(databasePage(id), { state: { created: true } })}
          onClose={close}
        />
      )}
      {open === "connect" && (
        <ConnectDialog
          onChanged={refresh}
          onConnected={({ id }) => navigate(databasePage(id))}
          onClose={close}
        />
      )}
    </>
  );
}

/** For managers of a shared server: what there is, without any address. */
function AllSpaces({
  databases,
  names,
}: {
  databases: (ManagedDatabase & { space: string })[];
  names: Map<string, string>;
}) {
  if (databases.length === 0) return null;
  const columns: Column<ManagedDatabase & { space: string }>[] = [
    {
      label: "Nama",
      cell: (database) => (
        <>
          <span className="n">{database.name}</span>
          <Marked {...database} />
        </>
      ),
    },
    { label: "Ruang", cell: ({ space }) => names.get(space) ?? space },
    { label: "Jenis", cell: ({ engine }) => ENGINE_LABELS[engine] },
    { label: "Ukuran", kind: "num", cell: sizeOf },
    { label: "Aplikasi", cell: appsOf },
    // Whether another space has a storage is not known here.
    {
      label: "Cadangan terakhir",
      cell: (database) => <LastBackup database={database} stored={null} />,
    },
  ];
  return (
    <Card
      title="Database di semua ruang"
      text="Alamat dan isinya hanya dapat dibuka oleh anggota ruangnya."
    >
      <Table
        label="Database di semua ruang"
        columns={columns}
        rows={databases}
        rowKey={({ id, space }) => `${space} ${id}`}
      />
    </Card>
  );
}
