import {
  StrictMode,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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
import {
  ApiError,
  api,
  errorText,
  onSessionEnded,
  onSpaceLost,
  requestSpace,
  type Session,
} from "./api";
import { githubReturn, RETURN_PATH, takeFromAddress } from "./lib/github-return";
import { type ExpectedLoss, ownLoss, spaceLeft, spaceMemory } from "./lib/space";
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
import { DatabasesPage } from "./pages/Databases";
import { DomainsPage } from "./pages/Domains";
import { DatabasePage } from "./pages/databases/Database";
import { RemovedDatabasePage } from "./pages/databases/Removed";
import { GithubReturnPage } from "./pages/GithubReturn";
import { GuidePage, GuideTopicPage } from "./pages/Guide";
import { ActiveSpacePages, ManagerPages, MenuPages, SpacePages } from "./pages/guards";
import { LoginPage } from "./pages/Login";
import { NewAppPage } from "./pages/NewApp";
import { NotFoundPage } from "./pages/NotFound";
import { askToLeave } from "./pages/new-app/key-guard";
import { RuntimesPage } from "./pages/Runtimes";
import { ServerPage } from "./pages/Server";
import { SettingsPage } from "./pages/Settings";
import { SetupPage } from "./pages/Setup";
import { ShareServerPage } from "./pages/spaces/ShareServer";
import { type Left, SpacePage } from "./pages/spaces/Space";
import { SpacesPage } from "./pages/spaces/Spaces";
import { UnreachablePage } from "./pages/Unreachable";
import { UsagePage } from "./pages/Usage";
import { SessionProvider } from "./session";
import { type ToastInput, ToastProvider, useToast } from "./toast";
import { ConfirmProvider } from "./ui/dialog";
import { JobProvider } from "./ui/jobs";
import { Shell } from "./ui/shell";
import "./styles.css";

// Before anything is shown: code and state from GitHub must not stay in the address or history.
githubReturn.capture(takeFromAddress(window.location, window.history));

const spaces = spaceMemory(
  () => window.sessionStorage,
  () => window.localStorage,
);
/** The role, the spaces, and what is frozen can be changed by someone else. */
const SESSION_EVERY_MS = 60_000;

/** Bagian halaman aplikasi di alamat 0.3 (?tab=…) dan alamatnya sekarang. */
const OLD_TABS: Record<string, string> = { env: "/env", log: "/logs", deploy: "/deployments" };

function AppRoute() {
  const { name } = useParams();
  const [search] = useSearchParams();
  const tab = search.get("tab");
  if (tab === null) return <AppDetailPage />;
  return <Navigate to={`/apps/${name}${OLD_TABS[tab] ?? ""}`} replace />;
}

/** Says why the page suddenly shows another space. */
function LeftSpace({ said, onSaid }: { said: ToastInput | null; onSaid: () => void }) {
  const toast = useToast();
  useEffect(() => {
    if (said === null) return;
    toast.show(said);
    onSaid();
  }, [said, onSaid, toast]);
  return null;
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  /** The space this tab shows; null = the user has none. */
  const [space, setSpace] = useState<string | null>(null);
  /** Panel tidak menjawab saat halaman dibuka; bukan berarti belum masuk. */
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [firstAdmin, setFirstAdmin] = useState(false);
  /** Alasan sesi berakhir, ditampilkan di halaman masuk. */
  const [ended, setEnded] = useState<string | null>(null);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  /** `navigate` is another function on every page, and `receive` must stay the same one. */
  const go = useRef(navigate);
  useEffect(() => {
    go.current = navigate;
  });

  /** The user is giving up the open space themselves: then their own words are used, once. */
  const expected = useRef<ExpectedLoss | null>(null);
  /** What is shown now; null = not signed in. */
  const shown = useRef<{ session: Session; space: string | null } | null>(null);
  useEffect(() => {
    shown.current = session ? { session, space } : null;
    if (session === null) expected.current = null;
  }, [session, space]);
  /** Why the page shows another space, until that has been said. */
  const [left, setLeft] = useState<ToastInput | null>(null);
  const expectLoss = useCallback((loss: ExpectedLoss | null) => {
    expected.current = loss;
  }, []);
  /** What is still to be done after someone was taken out of a space. */
  const [memberLeft, setMemberLeft] = useState<Left | null>(null);
  const leftSaid = useCallback(() => setLeft(null), []);
  const receive = useCallback((next: Session) => {
    const { session: before = null, space: active = null } = shown.current ?? {};
    const lost = spaceLeft(before, active, next);
    if (lost !== null) {
      const own = ownLoss(expected.current, next.username, active);
      expected.current = null;
      if (own === null)
        setLeft({ tone: "info", title: `Anda tidak lagi menjadi anggota ruang ${lost}` });
      else if (own.title !== null) {
        setLeft({ tone: "ok", title: own.title });
        // This can be known before the page hears that the removal has ended, and then that page is gone.
        if (window.location.pathname === `/spaces/${own.space}`)
          go.current(next.shared ? "/spaces" : "/settings/users");
      }
    }
    // The same answer again must not draw the whole page again.
    setSession((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    setSpace(spaces.choose(next.spaces));
  }, []);
  // Sesi lengkap (termasuk entry dan doorWarning) selalu dari GET /api/session: saat halaman dibuka, setelah
  // login, dan setelah setup. Jawaban POST /api/login dan /api/setup/finish tidak memuat peringatan pintu.
  const load = useCallback(async () => {
    try {
      receive(await api<Session>("GET", "/api/session"));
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
  }, [receive]);
  useEffect(() => {
    void load();
  }, [load]);
  // Setelah aksi pintu: perbarui peringatan pintu; gagal memuat tidak mengeluarkan user dari dashboard.
  const inSession = useRef(false);
  const refreshSession = useCallback(
    () =>
      api<Session>("GET", "/api/session")
        .then((next) => {
          // The answer may arrive after signing out.
          if (inSession.current) receive(next);
        })
        .catch(() => {}),
    [receive],
  );

  // Between taking the old view away and the first request of the new one: no request names the wrong space.
  useLayoutEffect(() => requestSpace(space), [space]);
  const switchSpace = useCallback((id: string) => {
    spaces.keep(id);
    // The page is drawn again, so nobody hears any more that the removal has ended; the process mark says it.
    expected.current = null;
    // Together with the change of address that may go with it.
    startTransition(() => setSpace(id));
  }, []);
  // A new space is like a new page: start at its top, also with the keyboard.
  const shownSpace = useRef<string | null>(null);
  useEffect(() => {
    const before = shownSpace.current;
    shownSpace.current = space;
    if (before === null || space === null || before === space) return;
    document.querySelector("main")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [space]);

  /** With one space nothing here can change, except for an account that has none yet. */
  const changing = Boolean(session && (session.shared || session.spaces.length === 0));
  useEffect(() => {
    if (!changing) return;
    const look = () => {
      if (!document.hidden) refreshSession();
    };
    const timer = setInterval(look, SESSION_EVERY_MS);
    document.addEventListener("visibilitychange", look);
    onSpaceLost(refreshSession);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
      onSpaceLost(null);
    };
  }, [changing, refreshSession]);

  const signedIn = Boolean(session);
  useEffect(() => {
    inSession.current = signedIn;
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
    return (
      <ToastProvider>
        {pathname === "/setup" || firstAdmin ? (
          <SetupPage onDone={load} />
        ) : (
          <LoginPage onLogin={load} notice={ended} />
        )}
      </ToastProvider>
    );
  }

  const logout = async () => {
    await api("POST", "/api/logout", {}).catch(() => {});
    setEnded(null);
    setSession(null);
  };
  const askLogout = () => askToLeave(logout);

  return (
    // Another space = everything new: data, dialogs, toasts, and requests of the old one are gone with it.
    <SessionProvider key={space} session={session} active={space} onSwitch={switchSpace}>
      <ToastProvider>
        <LeftSpace said={left} onSaid={leftSaid} />
        <OverviewProvider>
          <JobProvider>
            <ConfirmProvider>
              <Shell onLogout={askLogout}>
                <Routes>
                  <Route element={<SpacePages />}>
                    <Route path="/" element={<AppsPage />} />
                    <Route element={<ActiveSpacePages />}>
                      <Route path="/apps/new" element={<NewAppPage />} />
                    </Route>
                    <Route path="/apps/:name/:tab?" element={<AppRoute />} />
                    <Route path="/domains" element={<DomainsPage />} />
                    <Route path="/databases" element={<DatabasesPage />} />
                    <Route path="/databases/:id/:tab?" element={<DatabasePage />} />
                    <Route path="/backups" element={<BackupsPage />} />
                    <Route path="/backups/databases/:id" element={<RemovedDatabasePage />} />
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
                    <Route element={<MenuPages />}>
                      <Route path="/usage" element={<UsagePage />} />
                    </Route>
                  </Route>
                  <Route element={<ManagerPages />}>
                    <Route path="/server" element={<ServerPage />} />
                    <Route path="/runtimes" element={<RuntimesPage />} />
                    <Route element={<MenuPages />}>
                      <Route path="/spaces" element={<SpacesPage />} />
                    </Route>
                    <Route
                      path="/spaces/share"
                      element={<ShareServerPage onSpaces={refreshSession} />}
                    />
                    <Route
                      path="/spaces/:id"
                      element={
                        <SpacePage
                          onSpaces={refreshSession}
                          left={memberLeft}
                          onLeft={setMemberLeft}
                          onExpectLoss={expectLoss}
                        />
                      }
                    />
                  </Route>
                  <Route
                    path="/settings/:tab?"
                    element={<SettingsPage onDoorsChanged={refreshSession} onLogout={askLogout} />}
                  />
                  <Route path="/guide" element={<GuidePage />} />
                  <Route path="/guide/:topic" element={<GuideTopicPage />} />
                  <Route path="/docs" element={<Navigate to="/guide" replace />} />
                  {/* The page of a phone up to 0.9, before the drawer. */}
                  <Route path="/more" element={<Navigate to="/" replace />} />
                  {/* Alamat 0.3: masih ada di pesan notifikasi lama dan bookmark. */}
                  <Route path="/alerts" element={<Navigate to="/activity" replace />} />
                  <Route path="/audit" element={<Navigate to="/activity/history" replace />} />
                  <Route
                    path="/settings/doors"
                    element={<Navigate to="/settings/access" replace />}
                  />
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
      </ToastProvider>
    </SessionProvider>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}
