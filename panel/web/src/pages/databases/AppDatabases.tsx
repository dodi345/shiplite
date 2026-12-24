import { useCallback, useState } from "react";
import { Link } from "react-router";
import { type DatabaseView, getDatabases } from "../../api";
import { isUsable, usedBy } from "../../lib/database-words";
import { Card, Empty } from "../../ui/controls";
import { useLive } from "../app/use-live";
import { DatabaseLink, LinkDialog } from "./LinkApp";
import { ENGINE_LABELS } from "./parts";

// What the pages of an app say about its databases.

/** The databases this app is linked to; null = not known yet, or not to be read now. */
export function useDatabasesOf(app: string) {
  const { data, error, reload } = useLive(getDatabases, null);
  return { data: data && usedBy(data.databases, app), all: data?.databases ?? null, error, reload };
}

type Named = Pick<DatabaseView, "name">[] | null;
const namesOf = (databases: NonNullable<Named>) => databases.map(({ name }) => name).join(", ");

/** For the removal of an app: its databases stay. `unreadable` = the list could not be read. */
export function keptDatabases(databases: Named, unreadable = false): string {
  if (databases !== null && databases.length > 0)
    return ` Database ${namesOf(databases)} tidak ikut dihapus dan tetap ada di menu Database.`;
  return databases === null && unreadable
    ? " Daftar database tidak dapat dibaca; database yang dipakai aplikasi ini tidak ikut dihapus."
    : "";
}

/** For the restore of an app; null = nothing to say. */
export function untouchedDatabases(databases: Named, unreadable: boolean): string | null {
  if (databases !== null && databases.length > 0)
    return `Isi database ${namesOf(databases)} tidak berubah: database tidak termasuk dalam cadangan aplikasi.`;
  return databases === null && unreadable
    ? "Daftar database aplikasi ini tidak dapat dibaca. Isi database tidak termasuk dalam cadangan aplikasi."
    : null;
}

export function AppDatabases({ app, frozen }: { app: string; frozen: boolean }) {
  const { data: own, all, error, reload } = useDatabasesOf(app);
  const [linking, setLinking] = useState(false);
  const close = useCallback(() => setLinking(false), []);
  const free = (all ?? []).filter(
    (database) => isUsable(database) && !own?.some(({ id }) => id === database.id),
  );
  const link = free.length > 0 && (
    <button type="button" className="btn sm" disabled={frozen} onClick={() => setLinking(true)}>
      Hubungkan database
    </button>
  );
  return (
    <Card title="Database" actions={own && own.length > 0 && link}>
      {error !== null && !own && (
        <p className="pad err" role="alert">
          {error}
        </p>
      )}
      {!own && error === null && <p className="page-state">Memuat…</p>}
      {own?.length === 0 && (
        <Empty
          title="Belum terhubung ke database"
          action={
            link || (
              <Link className="btn sm" to="/databases">
                Buka Database
              </Link>
            )
          }
        >
          {free.length > 0
            ? "Variabel database yang Anda isi sendiri tetap berlaku."
            : "Buat atau daftarkan database lebih dahulu, lalu hubungkan ke aplikasi ini."}
        </Empty>
      )}
      {own && own.length > 0 && (
        <ul className="list">
          {own.map((database) => (
            <li key={database.id}>
              <div>
                <strong>
                  <DatabaseLink {...database} />
                </strong>
                <p className="dim">{ENGINE_LABELS[database.engine]}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {linking && <LinkDialog databases={free} apps={[app]} onLinked={reload} onClose={close} />}
    </Card>
  );
}
