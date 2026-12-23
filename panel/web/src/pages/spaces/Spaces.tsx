import { Link } from "react-router";
import type { SpaceLimits, SpaceView } from "../../api";
import { bytes } from "../../format";
import { spaceState } from "../../lib/space-words";
import { quotaWords } from "../../lib/usage";
import { Card, Meter, PageHead, Pill } from "../../ui/controls";
import { type Column, RowLink, Table } from "../../ui/table";
import { RetryNotice } from "../Backups";
import { useSpaces } from "./use-spaces";

const MB = 1024 ** 2;

/** What a space uses of one kind, against its quota. */
function Use({ kind, space }: { kind: "memory" | "disk"; space: SpaceView }) {
  if (space.usage === null)
    return <span className="dim">{kind === "memory" ? "Pemakaian belum dapat dibaca" : "-"}</span>;
  const key = kind === "memory" ? "memoryMb" : "diskMb";
  const used = space.usage[key];
  const limit = space.limits?.[key] ?? null;
  if (used === null) return <span className="dim">Belum diukur</span>;
  return (
    <div className="space-use num">
      {bytes(used * MB)} {limit !== null && <span className="dim">dari {bytes(limit * MB)}</span>}
      {limit !== null && (
        <Meter
          value={used}
          max={limit}
          label={kind === "memory" ? "RAM" : "Disk"}
          status={quotaWords(kind, used, limit, "manager").status}
          tone={kind === "memory" ? "ram" : "disk"}
        />
      )}
    </div>
  );
}

const columnsWith = (server: SpaceLimits | null): Column<SpaceView>[] => [
  {
    label: "Ruang",
    cell: ({ id, name, members }) => (
      <>
        <RowLink to={`/spaces/${id}`}>{name}</RowLink>
        <p className="dim sm-t">
          {members.length === 0
            ? "Belum ada anggota"
            : members.map(({ username }) => username).join(", ")}
        </p>
      </>
    ),
  },
  {
    label: "Status",
    cell: (space) => {
      const { status, label } = spaceState(space, server);
      return <Pill status={status}>{label}</Pill>;
    },
  },
  { label: "RAM", cell: (space) => <Use kind="memory" space={space} /> },
  { label: "Disk", cell: (space) => <Use kind="disk" space={space} /> },
  { label: "Aplikasi", kind: "num", cell: ({ apps }) => apps.length },
];

/** Who shares this server, side by side. */
export function SpacesPage() {
  const { data, error, reload } = useSpaces();
  return (
    <>
      <PageHead
        title="Ruang"
        text="Di ruang yang bukan milik Anda, yang terlihat hanya nama, status, domain, dan pemakaian aplikasinya."
        actions={
          <Link className="btn go" to="/spaces/share">
            Tambah ruang
          </Link>
        }
      />
      {error !== null && (
        <RetryNotice title="Daftar ruang tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {data && (
        <Card>
          <Table
            label="Ruang"
            className="spaces"
            columns={columnsWith(data.server)}
            rows={data.spaces}
            rowKey={({ id }) => id}
          />
        </Card>
      )}
      {data && data.withoutSpace.length > 0 && (
        <Card
          title="Pengguna tanpa ruang"
          text="Akunnya masih ada, tetapi tidak dapat membuka aplikasi apa pun."
          actions={
            <Link className="btn sm" to="/settings/users">
              Kelola pengguna
            </Link>
          }
        >
          <ul className="list">
            {data.withoutSpace.map(({ id, username }) => (
              <li key={id}>
                <strong>{username}</strong>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
