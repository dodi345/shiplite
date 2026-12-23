import { Navigate, useParams } from "react-router";
import { useSession } from "../session";
import { NavTabs, PageHead } from "../ui/controls";
import { AccessTab } from "./settings/Access";
import { AccountTab } from "./settings/Account";
import { SummaryTab } from "./settings/Summary";
import { UsersTab } from "./settings/Users";
import { VersionTab } from "./settings/Version";

const TABS: [string, string][] = [
  ["/settings/account", "Akun"],
  ["/settings/access", "Akses panel"],
  ["/settings/summary", "Ringkasan harian"],
  ["/settings/users", "Pengguna"],
  ["/settings/version", "Versi"],
];

/** onDoorsChanged: perbarui peringatan akses di kerangka setelah akses panel berubah. */
export function SettingsPage({
  onDoorsChanged,
  onLogout,
}: {
  onDoorsChanged: () => void;
  onLogout: () => void;
}) {
  const { tab } = useParams();
  const { session } = useSession();
  // The rest is about the server.
  if (session.role === "member") {
    if (tab !== "account") return <Navigate to="/settings/account" replace />;
    return (
      <>
        <PageHead title="Akun" />
        <AccountTab session={session} onLogout={onLogout} />
      </>
    );
  }
  if (!TABS.some(([to]) => to === `/settings/${tab}`))
    return <Navigate to="/settings/account" replace />;
  return (
    <>
      <PageHead title="Pengaturan" />
      <NavTabs label="Bagian pengaturan" tabs={TABS} />
      {tab === "account" && <AccountTab session={session} onLogout={onLogout} />}
      {tab === "access" && <AccessTab onChanged={onDoorsChanged} />}
      {tab === "summary" && <SummaryTab />}
      {tab === "users" && <UsersTab me={session.username} />}
      {tab === "version" && <VersionTab />}
    </>
  );
}
