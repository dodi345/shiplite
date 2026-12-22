import { useEffect, useState } from "react";
import { Link } from "react-router";
import { type AccountKind, getConnections } from "../api";
import { connectionWords } from "../lib/connection-words";
import { Card, PageHead } from "../ui/controls";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";
import { ACCOUNT, RemoveButton, TestButton, useAccounts } from "./connections/account";
import { Channels } from "./connections/Notifications";
import { ConnectionRow } from "./connections/Row";

const KINDS: AccountKind[] = ["github", "cloudflare", "storage"];

/** All outside accounts in one place. `onSaved`: the notice in the shell depends on the notification channels. */
export function ConnectionsPage({ onSaved }: { onSaved: () => void }) {
  const { data, error, loading, reload } = useLive(getConnections, 60_000);
  const { test, remove, ended, reasonOf } = useAccounts(reload);
  const [saving, setSaving] = useState(false);
  /** The panel restarts to save a channel; SaveState explains it until this list has been read again. */
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (saving) setRestarting(true);
    else if (!loading) setRestarting(false);
  }, [saving, loading]);
  return (
    <>
      <PageHead
        title="Sambungan"
        text="Akun Anda di layanan lain. Semuanya opsional dan hanya digunakan oleh server ini."
      />
      {ended}
      {error !== null && !restarting && (
        <RetryNotice title="Sambungan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {data && (
        <Card
          title="Akun"
          text="Untuk repositori, domain, cadangan, dan akses panel."
          footer={<span>Token dan kunci yang tersimpan tidak pernah ditampilkan lagi.</span>}
        >
          <ul className="list">
            {KINDS.map((kind) => {
              const row = data[kind];
              const to = `/connections/${kind}`;
              return (
                <ConnectionRow
                  key={kind}
                  mark={kind}
                  name={ACCOUNT[kind]}
                  words={connectionWords(kind, row, reasonOf(kind, row.lastTest))}
                >
                  {row.state === "none" ? (
                    <Link className="btn sm" to={to} aria-label={`Hubungkan ${ACCOUNT[kind]}`}>
                      Hubungkan
                    </Link>
                  ) : (
                    <>
                      {row.state === "not-installed" ? (
                        <Link className="btn sm" to={to}>
                          Lanjutkan
                        </Link>
                      ) : (
                        <>
                          <TestButton kind={kind} onTest={test} />
                          <Link className="btn sm" to={to} aria-label={`Ubah ${ACCOUNT[kind]}`}>
                            Ubah
                          </Link>
                        </>
                      )}
                      <RemoveButton kind={kind} onRemove={remove} />
                    </>
                  )}
                </ConnectionRow>
              );
            })}
            <ConnectionRow
              mark="access"
              name="Cloudflare Access"
              words={connectionWords("access", data.access)}
            >
              <Link className="btn sm" to="/settings/access">
                Buka Akses panel
              </Link>
            </ConnectionRow>
          </ul>
        </Card>
      )}
      <Channels connections={data} onTested={reload} onSaved={onSaved} onSaving={setSaving} />
    </>
  );
}
