import { useEffect, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { type AccountKind, getConnections } from "../api";
import {
  CONNECTION_TABS,
  type ConnectionTab,
  connectionTab,
  tabsNeedingAttention,
} from "../lib/connection-tabs";
import { connectionWords } from "../lib/connection-words";
import { seesAccess } from "../lib/space-channels";
import { useSession } from "../session";
import { Card, NavTabs, PageHead } from "../ui/controls";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";
import { ACCOUNT, RemoveButton, TestButton, useAccounts } from "./connections/account";
import { ConnectionRow } from "./connections/Row";
import { NotificationsTab } from "./connections/SpaceChannels";

type AccountTab = Exclude<ConnectionTab, "notifications">;
const CARDS: Record<AccountTab, { title: string; text: string; kind: AccountKind }> = {
  repositories: {
    title: "Repositori",
    text: "Tempat kode aplikasi Anda disimpan dan dibangun.",
    kind: "github",
  },
  domains: {
    title: "Domain dan akses",
    text: "Catatan DNS domain Anda, dan lapisan masuk tambahan untuk panel.",
    kind: "cloudflare",
  },
  backups: {
    title: "Cadangan",
    text: "Tempat salinan data aplikasi dan database disimpan, di luar server ini.",
    kind: "storage",
  },
};

/** Cloudflare Access protects the panel, so it is a matter of the server. */
const DOMAINS_ONLY = { ...CARDS.domains, title: "Domain", text: "Catatan DNS domain Anda." };

/** All outside accounts, one kind per tab. `onSaved`: the notice in the shell depends on the notification channels. */
export function ConnectionsPage({ onSaved }: { onSaved: () => void }) {
  const tab = connectionTab(useParams().tab);
  const { session, space } = useSession();
  const access = space !== null && seesAccess(session, space.id);
  const { data, error, loading, reload } = useLive(getConnections, 60_000);
  const { test, remove, ended, reasonOf } = useAccounts(reload);
  const [saving, setSaving] = useState(false);
  /** The panel restarts to save a channel; SaveState explains it until this list has been read again. */
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (saving) setRestarting(true);
    else if (!loading) setRestarting(false);
  }, [saving, loading]);
  if (tab === null) return <Navigate to="/connections" replace />;

  const card =
    tab === "notifications" ? null : tab === "domains" && !access ? DOMAINS_ONLY : CARDS[tab];
  const attention = data ? tabsNeedingAttention(data) : [];
  const account = (kind: AccountKind) => {
    if (!data) return null;
    const row = data[kind];
    const to = `/connections/${kind}`;
    return (
      <ConnectionRow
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
  };

  return (
    <>
      <PageHead
        title="Sambungan"
        text={
          session.shared && space
            ? `Akun di layanan lain untuk ruang ${space.name}. Semuanya opsional, dan tidak digunakan oleh ruang lain.`
            : "Akun Anda di layanan lain. Semuanya opsional dan hanya digunakan oleh server ini."
        }
      />
      <NavTabs
        label="Jenis sambungan"
        tabs={CONNECTION_TABS.map((entry) => [entry.to, entry.label])}
        attention={CONNECTION_TABS.filter((entry) => attention.includes(entry.tab)).map(
          ({ to }) => to,
        )}
      />
      {ended}
      {error !== null && !restarting && (
        <RetryNotice title="Sambungan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {tab !== "notifications" && !data && error === null && <p className="page-state">Memuat…</p>}
      {card && data && (
        <Card
          key={tab}
          title={card.title}
          text={card.text}
          footer={<span>Token dan kunci yang tersimpan tidak pernah ditampilkan lagi.</span>}
        >
          <ul className="list">
            {account(card.kind)}
            {tab === "domains" && access && (
              <ConnectionRow
                mark="access"
                name="Cloudflare Access"
                words={connectionWords("access", data.access)}
              >
                <Link className="btn sm" to="/settings/access">
                  Buka Akses panel
                </Link>
              </ConnectionRow>
            )}
          </ul>
        </Card>
      )}
      {/* Kept while a channel is being saved: the panel restarts, and only this component knows when that is over. */}
      {(tab === "notifications" || saving) && (
        <div className="tab-content" hidden={tab !== "notifications"}>
          <NotificationsTab
            connections={data}
            onTested={reload}
            onSaved={onSaved}
            onSaving={setSaving}
          />
        </div>
      )}
    </>
  );
}
