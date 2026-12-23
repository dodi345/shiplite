import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { ApiError, api, errorText, onSessionEnded, type Session } from "./api";
import { githubReturn, RETURN_PATH, takeFromAddress } from "./lib/github-return";
import * as unlocks from "./lib/unlock";
import { OverviewProvider } from "./overview";
import { ActivityPage } from "./pages/Activity";
import { AppBackupsPage } from "./pages/AppBackups";
import { AppDetailPage } from "./pages/AppDetail";
import { AppsPage } from "./pages/Apps";
import { BackupStoragePage } from "./pages/BackupStorage";
import { BackupsPage } from "./pages/Backups";
import { ConnectionsPage } from "./pages/Connections";
import { CloudflarePage } from "./pages/connections/Cloudflare";
import { GithubPage } from "./pages/connections/Github";
import { DomainsPage } from "./pages/Domains";
import { GithubReturnPage } from "./pages/GithubReturn";
import { GuidePage, GuideTopicPage } from "./pages/Guide";
import { LoginPage } from "./pages/Login";
import { MorePage } from "./pages/More";
import { NewAppPage } from "./pages/NewApp";
import { NotFoundPage } from "./pages/NotFound";
import { askToLeave } from "./pages/new-app/key-guard";
import { RuntimesPage } from "./pages/Runtimes";
import { ServerPage } from "./pages/Server";
import { SettingsPage } from "./pages/Settings";
import { SetupPage } from "./pages/Setup";
import { UnreachablePage } from "./pages/Unreachable";
import { ToastProvider } from "./toast";
import { ConfirmProvider } from "./ui/dialog";
import { JobProvider } from "./ui/jobs";
import { Shell } from "./ui/shell";
import "./styles.css";

// Before anything is shown: code and state from GitHub must not stay in the address or history.
githubReturn.capture(takeFromAddress(window.location, window.history));

/** Bagian halaman aplikasi di alamat 0.3 (?tab=…) dan alamatnya sekarang. */
const OLD_TABS: Record<string, string> = { env: "/env", log: "/logs", deploy: "/deployments" };

function AppRoute() {
  const { name } = useParams();
  const [search] = useSearchParams();
  const tab = search.get("tab");
  if (tab === null) return <AppDetailPage />;
  return <Navigate to={`/apps/${name}${OLD_TABS[tab] ?? ""}`} replace />;
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  /** Panel tidak menjawab saat halaman dibuka; bukan berarti belum masuk. */
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [firstAdmin, setFirstAdmin] = useState(false);
  /** Alasan sesi berakhir, ditampilkan di halaman masuk. */
  const [ended, setEnded] = useState<string | null>(null);
  const { pathname } = useLocation();
  const navigate = useNavigate();

  // Sesi lengkap (termasuk entry dan doorWarning) selalu dari GET /api/session: saat halaman dibuka, setelah
  // login, dan setelah setup. Jawaban POST /api/login dan /api/setup/finish tidak memuat peringatan pintu.
  const load = useCallback(async () => {
    try {
      setSession(await api<Session>("GET", "/api/session"));
      setFirstAdmin(false);
      setEnded(null);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        setUnreachable(errorText(error));
        return;
      }
      const status = await api<{ firstAdmin: boolean }>("GET", "/api/setup/status").catch(
        () => null,
      );
      setFirstAdmin(status?.firstAdmin === true);
      setSession(null);
    }
    setUnreachable(null);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // Setelah aksi pintu: perbarui peringatan pintu; gagal memuat tidak mengeluarkan user dari dashboard.
  const refreshSession = useCallback(() => {
    api<Session>("GET", "/api/session")
      .then(setSession)
      .catch(() => {});
  }, []);

  const signedIn = Boolean(session);
  useEffect(() => {
    if (!signedIn) return;
    onSessionEnded((message) => {
      setEnded(message);
      setSession(null);
    });
    return () => {
      onSessionEnded(null);
      unlocks.clear();
    };
  }, [signedIn]);

  // Back from GitHub without a session: `state` belongs to the ended one, so connecting starts again after login.
  useEffect(() => {
    if (session !== null || firstAdmin || pathname !== RETURN_PATH) return;
    if (!githubReturn.drop() && ended === null) return;
    setEnded(
      "Sesi Anda berakhir sebelum GitHub terhubung. Masuk, lalu hubungkan GitHub sekali lagi.",
    );
    navigate("/connections/github", { replace: true });
  }, [session, firstAdmin, pathname, ended, navigate]);

  if (unreachable !== null) return <UnreachablePage reason={unreachable} onRetry={load} />;
  if (session === undefined) return <p className="page-state">Memuat…</p>;
  if (session === null) {
    if (pathname === "/setup" || firstAdmin) return <SetupPage onDone={load} />;
    return <LoginPage onLogin={load} notice={ended} />;
  }

  const logout = async () => {
    await api("POST", "/api/logout", {}).catch(() => {});
    setEnded(null);
    setSession(null);
  };
  const askLogout = () => askToLeave(logout);

  return (
    <OverviewProvider>
      <JobProvider>
        <ConfirmProvider>
          <Shell session={session} onLogout={askLogout}>
            <Routes>
              <Route path="/" element={<AppsPage />} />
              <Route path="/apps/new" element={<NewAppPage />} />
              <Route path="/apps/:name/:tab?" element={<AppRoute />} />
              <Route path="/domains" element={<DomainsPage />} />
              <Route path="/backups" element={<BackupsPage />} />
              <Route path="/backups/:name" element={<AppBackupsPage />} />
              <Route path="/activity/:tab?" element={<ActivityPage />} />
              <Route
                path="/connections/:tab?"
                element={<ConnectionsPage onSaved={refreshSession} />}
              />
              <Route path="/connections/github" element={<GithubPage />} />
              <Route path="/connections/cloudflare" element={<CloudflarePage />} />
              <Route path="/connections/storage" element={<BackupStoragePage />} />
              <Route path={RETURN_PATH} element={<GithubReturnPage />} />
              <Route path="/server" element={<ServerPage />} />
              <Route path="/runtimes" element={<RuntimesPage />} />
              <Route
                path="/settings/:tab?"
                element={
                  <SettingsPage
                    session={session}
                    onDoorsChanged={refreshSession}
                    onLogout={askLogout}
                  />
                }
              />
              <Route path="/more" element={<MorePage session={session} onLogout={askLogout} />} />
              <Route path="/guide" element={<GuidePage />} />
              <Route path="/guide/:topic" element={<GuideTopicPage />} />
              <Route path="/docs" element={<Navigate to="/guide" replace />} />
              {/* Alamat 0.3: masih ada di pesan notifikasi lama dan bookmark. */}
              <Route path="/alerts" element={<Navigate to="/activity" replace />} />
              <Route path="/audit" element={<Navigate to="/activity/history" replace />} />
              <Route path="/settings/doors" element={<Navigate to="/settings/access" replace />} />
              {/* Addresses of 0.4, before the Sambungan page. */}
              <Route
                path="/backups/storage"
                element={<Navigate to="/connections/storage" replace />}
              />
              <Route
                path="/settings/notifications"
                element={<Navigate to="/connections/notifications" replace />}
              />
              {/* Setelah penyiapan selesai: dari /setup langsung ke Aplikasi. */}
              <Route path="/setup" element={<Navigate to="/" replace />} />
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Shell>
        </ConfirmProvider>
      </JobProvider>
    </OverviewProvider>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <BrowserRouter>
        <ToastProvider>
          <App />
        </ToastProvider>
      </BrowserRouter>
    </StrictMode>,
  );
}
