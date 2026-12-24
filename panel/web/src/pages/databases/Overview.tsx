import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { DatabaseView } from "../../api";
import { ago, bytes } from "../../format";
import { isUsable, placeOf } from "../../lib/database-words";
import { useSession } from "../../session";
import { Card, Empty, Meter, Spinner } from "../../ui/controls";
import { LinkDialog, UnlinkDialog, useLinkableApps } from "./LinkApp";
import { TestResultView, type useDatabaseTest } from "./parts";

/** From here on few connections are left. */
const NEARLY_FULL = 0.8;

export function OverviewTab({
  database,
  test,
  fresh,
  reload,
}: {
  database: DatabaseView;
  test: ReturnType<typeof useDatabaseTest>;
  /** Just created: it is tested at once. */
  fresh: boolean;
  reload: () => void;
}) {
  const { id, connections, connectionLimit, origin } = database;
  const { result, testing, installing, error, run } = test;
  const asked = useRef(false);
  useEffect(() => {
    if (!fresh || asked.current) return;
    asked.current = true;
    void run({ id });
  }, [fresh, id, run]);
  const full =
    connections !== null &&
    connectionLimit !== null &&
    connections >= connectionLimit * NEARLY_FULL;

  return (
    <>
      <Card>
        <div className="stats three">
          <div>
            <span>Ukuran</span>
            <strong>{database.bytes === null ? "Tidak diketahui" : bytes(database.bytes)}</strong>
          </div>
          <div>
            <span>Koneksi</span>
            <strong>
              {connections ?? "Tidak diketahui"}{" "}
              {connections !== null && connectionLimit !== null && (
                <small>dari {connectionLimit}</small>
              )}
            </strong>
            {connections !== null && connectionLimit !== null && (
              <Meter
                value={connections}
                max={connectionLimit}
                label="Koneksi terpakai"
                status={full ? "warn" : "ok"}
              />
            )}
          </div>
          <div>
            <span>Letak</span>
            <strong className="cut" title={placeOf(database)}>
              {placeOf(database)}
            </strong>
            <span>
              {origin === "created" ? "Dibuat" : "Dihubungkan"} {ago(database.createdAt)}
            </span>
          </div>
        </div>
      </Card>
      <Apps database={database} reload={reload} />
      <Card
        title="Tes koneksi"
        text="Dijalankan dari server ini. Isi database tidak diubah."
        actions={
          <button
            type="button"
            className="btn sm"
            aria-disabled={testing}
            onClick={() => testing || void run({ id })}
          >
            {testing && <Spinner />}
            {result === null && error === null ? "Tes koneksi" : "Tes lagi"}
          </button>
        }
      >
        {(testing || error || result) && (
          <div className="pad">
            {testing && (
              <p className="dim" role="status">
                {installing ? "Memasang alat database di server…" : "Menguji koneksi…"}
              </p>
            )}
            {error && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            {result && <TestResultView result={result} />}
          </div>
        )}
      </Card>
    </>
  );
}

/** One that the server refused to drop is linked to nothing new; its apps can only be taken off. */
export function Apps({ database, reload }: { database: DatabaseView; reload: () => void }) {
  const frozen = useSession().space?.frozen === true;
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const free = useLinkableApps()
    .map(({ name }) => name)
    .filter((name) => !database.links.some(({ app }) => app === name));
  const link = (
    <button
      type="button"
      className="btn sm"
      disabled={free.length === 0 || frozen}
      onClick={() => setLinking(true)}
    >
      Hubungkan aplikasi
    </button>
  );
  return (
    <Card title="Aplikasi" actions={isUsable(database) && database.links.length > 0 && link}>
      {database.links.length === 0 ? (
        <Empty title="Belum dipakai" action={link}>
          {free.length === 0
            ? "Tidak ada aplikasi yang dapat memakai database."
            : "Belum ada aplikasi yang memakai database ini."}
        </Empty>
      ) : (
        <ul className="list">
          {database.links.map(({ app, variables }) => (
            <li key={app}>
              <div>
                <Link to={`/apps/${app}`}>
                  <strong>{app}</strong>
                </Link>
                <p className="dim db-vars">
                  <code>{variables.map(({ name }) => name).join(", ")}</code>
                </p>
              </div>
              <div className="acts">
                <button
                  type="button"
                  className="btn sm"
                  disabled={frozen}
                  onClick={() => setUnlinking(app)}
                >
                  Lepas<span className="sr-only"> {app}</span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {linking && (
        <LinkDialog
          databases={[database]}
          apps={free}
          onLinked={reload}
          onClose={() => setLinking(false)}
        />
      )}
      {unlinking !== null && (
        <UnlinkDialog
          database={database}
          app={unlinking}
          onUnlinked={reload}
          onClose={() => setUnlinking(null)}
        />
      )}
    </Card>
  );
}
