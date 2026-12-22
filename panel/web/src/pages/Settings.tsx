import { Navigate, useParams } from "react-router";
import type { Session } from "../api";
import { NavTabs, PageHead } from "../ui/controls";
import { AccessTab } from "./settings/Access";
import { NotificationsTab } from "./settings/Notifications";
import { UsersTab } from "./settings/Users";
import { VersionTab } from "./settings/Version";

const TABS: [string, string][] = [
  ["/settings/access", "Akses panel"],
  ["/settings/notifications", "Notifikasi"],
  ["/settings/users", "Pengguna"],
  ["/settings/version", "Versi"],
];

/** onDoorsChanged: perbarui peringatan akses di kerangka setelah akses panel berubah. */
export function SettingsPage({
  session,
  onDoorsChanged,
}: {
  session: Session;
  onDoorsChanged: () => void;
}) {
  const { tab } = useParams();
  if (!TABS.some(([to]) => to === `/settings/${tab}`))
    return <Navigate to="/settings/access" replace />;
  return (
    <>
      <PageHead title="Pengaturan" />
      <NavTabs label="Bagian pengaturan" tabs={TABS} />
      {tab === "access" && <AccessTab onChanged={onDoorsChanged} />}
      {tab === "notifications" && <NotificationsTab onSaved={onDoorsChanged} />}
      {tab === "users" && <UsersTab me={session.username} />}
      {tab === "version" && <VersionTab />}
    </>
  );
}
