import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useNavigationType, useSearchParams } from "react-router";
import {
  type AppInfo,
  type DeployKey,
  getApp,
  type Inspection,
  isMissingApp,
  type RepoRef,
  registerApp,
  setDomainModes,
} from "../api";
import { answerLost } from "../lib/backup-outcome";
import type { DomainDns, DomainMode } from "../lib/dns-words";
import { appOfFile, belongsElsewhere, linkCommand } from "../lib/inspection";
import { type AppForm, formFrom, NAME_RE, ownSettings, repoFiles } from "../lib/manifest";
import { candidates, inspectionFor, withServed } from "../lib/repo-apps";
import { useOverview } from "../overview";
import { useToast } from "../toast";
import { Card, Crumb, Empty, Notice, PageHead } from "../ui/controls";
import { FormDialog } from "../ui/form-dialog";
import { LinkHint } from "../ui/link-hint";
import { useAppSpace } from "./app/use-app-space";
import { useLive } from "./app/use-live";
import { ConnectStep } from "./new-app/ConnectStep";
import { DatabaseStep } from "./new-app/DatabaseStep";
import { DeployStep } from "./new-app/DeployStep";
import { EMPTY_MEMORY } from "./new-app/database-setup";
import { dnsAfterRetry, notStored, unsavedModes } from "./new-app/dns-choice";
import {
  type ChosenRepo,
  draftOfRepo,
  endDraft,
  isRepoStep,
  type RepoStepName,
  readDraft,
  recentFailure,
  repoPath,
  resumeStep,
  type Step,
  sameOwner,
  saveForm,
  saveRepo,
  saveStep,
  setBaseline,
  setupPath,
  startDraft,
  stepOf,
} from "./new-app/draft";
import { FolderChoice, FoundStep } from "./new-app/FoundStep";
import { itemPath, markRegistered, nextInGroup, placeInGroup, readGroup } from "./new-app/group";
import { InfoStep } from "./new-app/InfoStep";
import { Inspected } from "./new-app/Inspected";
import { useKeyGuard } from "./new-app/key-guard";
import { neighboursOf } from "./new-app/neighbours";
import { NotCompared, OwnSettings } from "./new-app/OwnSettings";
import { Progress } from "./new-app/Progress";
import { RepoStep } from "./new-app/RepoStep";
import { SetupStep } from "./new-app/SetupStep";
import { type InspectionState, useInspection } from "./new-app/use-inspection";
import { VariablesStep } from "./new-app/VariablesStep";

// Tambah aplikasi. Before the app is registered: /apps/new chooses a repository, ?repo=<id> checks what was recognised,
// (&folder=<folder> for one of several apps in it, "." = the root), ?manual=1 is the form by hand. After that ?app=<name>&step=<step>; without `step` it is chosen from the state of the app
// ("Lanjutkan penyiapan"). Kunci deployment hanya ada di state halaman ini.

const POLL_MS = 5_000;
type Place = "repo" | "found" | Step;
const MANUAL_STEPS: [Place, string][] = [
  [1, "Informasi aplikasi"],
  [2, "Hubungkan GitHub"],
  [3, "Variabel dan deployment"],
];
const REPO_STEPS: ["repo" | "found" | RepoStepName, string][] = [
  ["repo", "Repositori"],
  ["found", "Aplikasi"],
  ["check", "Pengaturan"],
  ["database", "Database"],
  ["variables", "Variabel"],
  ["setup", "Pull request"],
  ["progress", "Deployment"],
];

const TITLES: Record<Step, (app: string) => string> = {
  1: (app) => `Informasi ${app}`,
  2: (app) => `Hubungkan ${app} ke GitHub`,
  3: (app) => `Siapkan ${app}`,
  check: (app) => `Pengaturan ${app}`,
  database: (app) => `Database ${app}`,
  variables: (app) => `Variabel ${app}`,
  setup: (app) => `Siapkan repositori ${app}`,
  progress: (app) => `Deployment ${app}`,
};

/** A static site has no database and no variables on the server. */
const afterCheck = (form: AppForm) => (form.type === "static" ? "setup" : "database");

/**
 * What the first step hands over. `dns` = the modes of the domains in the form, as far as they are known here.
 * `repo` null = by hand.
 */
type Info = { form: AppForm; dns: DomainDns[]; repo: ChosenRepo | null };
const NOTHING = { form: null, dns: [], repo: null };

export function NewAppPage() {
  const [params] = useSearchParams();
  const app = params.get("app");
  useAppSpace(app);
  const step = stepOf(params.get("step"));
  const chosen = Number(params.get("repo"));
  const repoId = app === null && Number.isSafeInteger(chosen) && chosen > 0 ? chosen : null;
  /** One of several apps in it; "" = the root. */
  const folderText = repoId === null ? null : params.get("folder");
  const folder = folderText === "." ? "" : folderText;
  const manual = app === null && repoId === null && params.has("manual");
  const [key, setKey] = useState<DeployKey | null>(null);
  /** Isian terakhir di halaman ini; tetap dipakai walau penyimpanan peramban diblokir. */
  const [made, setMade] = useState<Info | null>(null);
  /** Isian yang menunggu kode 2FA untuk didaftarkan. */
  const [wanted, setWanted] = useState<(Info & { framework: Inspection["framework"] }) | null>(
    null,
  );
  /** Permintaan yang jawabannya berisi kunci sedang berjalan. */
  const [pending, setPending] = useState(false);
  /** Aplikasi yang kuncinya mungkin sudah diganti tanpa pernah tampil. */
  const [keyLost, setKeyLost] = useState<string | null>(null);
  /** The registration that was not answered on this page, with the DNS modes the server may have stored for it. */
  const unanswered = useRef<{ name: string; dns: DomainDns[] } | null>(null);
  const alive = useRef(false);
  const navigate = useNavigate();
  const toast = useToast();
  const { data: overview, reload } = useOverview();
  const leave = useKeyGuard(
    key?.privateKey !== undefined,
    pending,
    useCallback(() => setKey(null), []),
  );
  useStepFocus(`${app} ${step} ${repoId} ${folder} ${manual}`);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const { form, dns, repo } = useMemo(() => {
    if (made && made.form.name === app) return made;
    return (app === null ? null : readDraft(app)) ?? NOTHING;
  }, [made, app]);
  const receiveKey = (next: DeployKey) => {
    // Without a key there is nothing to show: the server stores it at GitHub.
    if (next.privateKey === undefined) return;
    if (alive.current) {
      setKeyLost(null);
      return setKey(next);
    }
    toast.show({
      tone: "warn",
      title: `Kunci ${next.name} tidak sempat ditampilkan`,
      description: "Buka halaman aplikasinya, lanjutkan penyiapan, lalu buat kunci baru.",
    });
  };
  const showRegistered = ({ form, dns, repo }: Info) => {
    if (repo?.folder !== undefined) markRegistered(repo.id, repo.folder, form.name);
    setMade({ form, dns, repo });
    // Tombol Kembali membuka informasi aplikasi yang sudah terdaftar, bukan formulir pendaftaran.
    navigate(setupPath(form.name, repo ? "check" : 1), { replace: true });
    navigate(setupPath(form.name, repo ? afterCheck(form) : 2));
  };

  const register = async (info: NonNullable<typeof wanted>, code: string) => {
    const { form, dns, repo, framework } = info;
    // Disimpan sebelum dikirim: jika jawabannya hilang, aplikasinya mungkin sudah terdaftar dan isiannya diperlukan.
    const mine = sameOwner();
    const undo = startDraft(form, dns, repo);
    setPending(true);
    try {
      const origin = { language: form.language, framework, ...(repo && { repo }) };
      const created = await registerApp({ name: form.name, port: form.port, dns, origin }, code);
      receiveKey(created);
      const made = { ...form, port: created.port ?? form.port };
      if (alive.current) {
        mine(() => saveForm(made, dns, repo));
        showRegistered({ form: made, dns, repo });
      }
    } catch (error) {
      const lost = answerLost(error);
      const first = unanswered.current?.name === form.name ? unanswered.current : null;
      if (first || !lost) undo();
      if (!first && !lost) throw error;
      // The registered one may be the first attempt: the reserved port comes from there, the inputs from the latest. Its
      // DNS modes are only certain if both attempts asked for the same.
      const known = first ? dnsAfterRetry(first.dns, dns) : dns;
      if (first) mine(() => saveForm(form, known, repo));
      unanswered.current = { name: form.name, dns: known };
      const exists = await getApp(form.name).then(
        () => true,
        () => false,
      );
      if (!exists) {
        if (!lost) throw error;
        throw new Error(
          "Jawaban server tidak diterima. Aplikasi mungkin sudah dibuat. Periksa koneksi Anda, lalu coba lagi dengan kode 2FA yang baru.",
        );
      }
      if (!alive.current) return;
      if (!repo) setKeyLost(form.name);
      mine(() => saveForm(form, known, repo));
      showRegistered({ form, dns: known, repo });
    } finally {
      if (alive.current) setPending(false);
      reload();
    }
  };

  const repository = useInspection(repoId);
  const apps = overview?.apps ?? [];
  // Another browser has no form, but the server knows the language since the registration.
  const isStatic =
    (form?.type ??
      repository.inspection?.language ??
      apps.find(({ name }) => name === app)?.language) === "static";
  /** The app of this repository: bound to it on the server, or registered from it in this browser and not bound yet. */
  const userOf = (id: number) => {
    const free = apps.filter(({ current, repo }) => !current && !repo).map(({ name }) => name);
    const drafted = draftOfRepo(id, free);
    return apps.find(({ repo }) => repo?.id === id) ?? apps.find(({ name }) => name === drafted);
  };
  const user = repoId === null ? undefined : userOf(repoId);
  /** Also those that are registered from it in this browser and not bound yet. */
  const bound = (repo: RepoRef) =>
    apps.map((app) => {
      const drafted = app.repo || app.current ? null : readDraft(app.name)?.repo;
      return drafted?.id === repo.id ? { ...app, repo: drafted } : app;
    });
  const { inspection: whole } = repository;
  const several =
    folder !== null ||
    repo?.separate === true ||
    (repoId !== null && (whole?.apps.length ?? 0) > 0);
  const byRepo = isRepoStep(step) || (app === null && !manual) || (step === null && repo !== null);
  const steps: [Place, string][] = byRepo
    ? REPO_STEPS.filter(
        ([id]) =>
          !((id === "database" || id === "variables") && isStatic) && (id !== "found" || several),
      )
    : MANUAL_STEPS;
  const place =
    app === null
      ? repoId === null
        ? manual
          ? 1
          : "repo"
        : several && folder === null
          ? "found"
          : "check"
      : (step ?? 1);
  const groupId = repoId ?? repo?.id ?? null;
  const position =
    groupId === null
      ? null
      : placeInGroup(groupId, (item) => (app === null ? item.folder === folder : item.app === app));
  return (
    <div className="wiz">
      <Crumb to="/" label="Aplikasi" current="Tambah aplikasi" />
      <PageHead
        title={
          app === null
            ? repoId === null
              ? "Tambah aplikasi"
              : several && folder === null
                ? "Pilih aplikasi"
                : "Periksa pengaturan"
            : step === null
              ? `Siapkan ${app}`
              : TITLES[step](app)
        }
        text={
          position &&
          `Aplikasi ${position.at} dari ${position.of} yang Anda pilih di repositori ini.`
        }
      />
      <div className="new-cols">
        <StepList steps={steps} place={place} />
        <div>
          {app === null && !manual && repoId === null && <RepoStep />}
          {manual && (
            <InfoStep
              key="new"
              registered={null}
              reserved={null}
              form={null}
              dns={[]}
              busy={wanted !== null}
              onDone={(form, dns) => setWanted({ form, dns, repo: null, framework: null })}
            />
          )}
          {user && (repository.error !== null || (whole !== null && !several)) && (
            <InUse app={user} />
          )}
          {repoId !== null && !(user && (repository.error !== null || (whole && !several))) && (
            <Inspected key={repoId} state={repository}>
              {(inspection) => {
                if (several) {
                  const items = candidates(inspection, bound(inspection.repo), folderOf);
                  if (folder === null) return <FoundStep inspection={inspection} items={items} />;
                  return (
                    <OneOfSeveral
                      key={folder}
                      inspection={inspection}
                      repository={repository}
                      folder={folder}
                      taken={items.find(({ found }) => found.directory === folder)?.app ?? null}
                      apps={apps}
                      busy={wanted !== null}
                      onDone={setWanted}
                    />
                  );
                }
                const owner = appOfFile(inspection, apps);
                return owner ? (
                  <AppThere
                    app={owner}
                    repo={inspection.repo.fullName}
                    checking={repository.loading}
                    onCheck={repository.reload}
                  />
                ) : (
                  <InfoStep
                    registered={null}
                    reserved={null}
                    form={null}
                    dns={[]}
                    inspection={inspection}
                    busy={wanted !== null}
                    onDone={(form, dns) =>
                      setWanted({
                        form,
                        dns,
                        repo: inspection.repo,
                        framework:
                          form.language === inspection.language ? inspection.framework : null,
                      })
                    }
                  />
                );
              }}
            </Inspected>
          )}
          {app !== null && (
            <Registered
              key={app}
              app={app}
              step={step}
              form={form}
              dns={dns}
              repo={repo}
              deployKey={key?.name === app ? key : null}
              keyLost={keyLost === app}
              onKey={receiveKey}
              onKeyLost={() => setKeyLost(app)}
              onBusy={setPending}
              onInfo={(info) => {
                saveForm(info.form, info.dns, info.repo);
                setMade(info);
              }}
              onLeave={leave}
            />
          )}
        </div>
      </div>
      {wanted && (
        <FormDialog
          title={`Buat aplikasi ${wanted.form.name}?`}
          text={
            wanted.repo
              ? "Server menyiapkan tempat untuk aplikasi ini. Repositori Anda belum diubah, dan belum ada yang dijalankan."
              : "Server menyiapkan tempat dan kunci deployment untuk aplikasi ini. Belum ada yang dijalankan hingga deployment pertama."
          }
          action="Buat aplikasi"
          busyText={
            wanted.repo
              ? "Membuat aplikasi…"
              : "Membuat aplikasi. Tunggu sebentar, kuncinya hanya ditampilkan sekali."
          }
          code
          hold
          run={({ code }) => register(wanted, code)}
          onClose={() => setWanted(null)}
        />
      )}
    </div>
  );
}

/** All steps: a list beside the page, above it when there is no room, and on a phone only the current one written out. */
function StepList({ steps, place }: { steps: [Place, string][]; place: Place }) {
  const at = steps.findIndex(([id]) => id === place);
  const many = steps.length > 3;
  return (
    <div className="new-steps">
      <ol className={many ? "steps many" : "steps"}>
        {steps.map(([, text], i) => (
          <li
            key={text}
            className={i < at ? "done" : undefined}
            aria-current={i === at ? "step" : undefined}
          >
            <span>{text}</span>
          </li>
        ))}
      </ol>
      {many && at >= 0 && (
        <p className="steps-now" aria-hidden="true">
          Langkah {at + 1} dari {steps.length}: {steps[at]?.[1]}
        </p>
      )}
    </div>
  );
}

const folderOf = (app: string) => readDraft(app)?.repo?.folder ?? null;

/** The settings of one of the apps in a repository, before it is registered. */
function OneOfSeveral({
  inspection: whole,
  repository,
  folder,
  taken,
  apps,
  busy,
  onDone,
}: {
  inspection: Inspection;
  repository: InspectionState;
  folder: string;
  /** The app that this folder is already. */
  taken: AppInfo | null;
  apps: AppInfo[];
  busy: boolean;
  onDone: (info: Info & { framework: Inspection["framework"] }) => void;
}) {
  const { id } = whole.repo;
  const item = useMemo(
    () => readGroup(id)?.items.find((item) => item.folder === folder) ?? null,
    [id, folder],
  );
  // Without a choice in this tab, such as after a restart of the browser: like the app was chosen alone.
  const separate =
    item?.separate ??
    (folder !== "" || apps.some(({ repo }) => repo?.id === id && repo.separate !== true));
  const inspection = useMemo(() => {
    const own = inspectionFor(whole, { app: null, separate, folder });
    return own && item?.serves ? withServed({ ...own, apps: whole.apps }, item.serves) : own;
  }, [whole, separate, folder, item]);
  if (taken) return <InUse app={taken} several />;
  if (inspection === null)
    return (
      <Card>
        <Empty
          title="Folder ini tidak berisi aplikasi"
          action={
            <Link className="btn go" to={repoPath(id)}>
              Lihat aplikasi yang ditemukan
            </Link>
          }
        >
          Isi repositori mungkin berubah sejak halaman ini dibuka.
        </Empty>
      </Card>
    );
  return (
    <Inspected state={{ ...repository, inspection }}>
      {(inspection) => (
        <InfoStep
          registered={null}
          reserved={null}
          form={null}
          dns={[]}
          inspection={inspection}
          preset={item}
          neighbours={neighboursOf(id, null, apps)}
          busy={busy}
          onDone={(form, dns) =>
            onDone({
              form,
              dns,
              repo: { ...whole.repo, folder, ...(separate && { separate }) },
              framework: form.language === inspection.language ? inspection.framework : null,
            })
          }
        />
      )}
    </Inspected>
  );
}

/** The repository already has an app that is not finished, or another one: a second app could never use it. */
function InUse({ app, several = false }: { app: AppInfo; several?: boolean }) {
  return (
    <Card>
      <Empty
        title={
          several
            ? `Folder ini sudah menjadi aplikasi ${app.name}`
            : `Repositori ini sudah dipakai ${app.name}`
        }
        action={
          <>
            <Link className="btn" to="/apps/new">
              Pilih repositori lain
            </Link>
            <Link className="btn go" to={app.current ? `/apps/${app.name}` : setupPath(app.name)}>
              {app.current ? "Buka aplikasinya" : "Lanjutkan penyiapan"}
            </Link>
          </>
        }
      >
        {app.current
          ? several
            ? "Pilih folder lain dari repositori ini, atau buka aplikasinya."
            : "Tidak ada aplikasi lain yang ditemukan di repositori ini."
          : "Aplikasinya sudah terdaftar, tetapi belum selesai disiapkan. Untuk memulai dari awal, hapus dahulu aplikasi itu dari halamannya."}
      </Empty>
    </Card>
  );
}

/** The deploy.json in the repository names an app of this server, which is not connected with this repository. */
function AppThere({
  app,
  repo,
  checking,
  onCheck,
}: {
  app: AppInfo;
  repo: string;
  checking: boolean;
  onCheck: () => void;
}) {
  const { name, current } = app;
  const other = belongsElsewhere(app, repo);
  return (
    <>
      <Card
        title={other ? `Nama ${name} sudah dipakai` : `Repositori ini milik aplikasi ${name}`}
        text={
          other
            ? `deploy.json di ${repo} memakai nama ${name}, sedangkan aplikasi itu ${app.repo ? "terhubung dengan" : "di-deploy dari"} ${other}.`
            : current
              ? `${name} sudah berjalan di server ini. Deployment-nya tetap berfungsi seperti biasa, dan tidak ada yang perlu ditambahkan.`
              : `${name} sudah terdaftar di server ini, tetapi belum pernah di-deploy.`
        }
        pad
      >
        {other ? (
          <>
            <p className="new-there">
              Untuk aplikasi baru, ganti <code>name</code> di deploy.json repositori ini, lalu
              periksa ulang.
            </p>
            {!app.repo && (
              <p className="new-there">
                Jika ini repositori yang sama dan hanya berganti nama di GitHub, jangan ubah berkas
                itu. Deployment tetap berfungsi, dan hanya dalam keadaan ini aplikasinya boleh
                dihubungkan dari terminal dengan <code>{linkCommand(name, repo)}</code>.
              </p>
            )}
          </>
        ) : (
          <LinkHint app={name} repo={repo} />
        )}
      </Card>
      <div className="acts new-end">
        <Link className="btn" to="/apps/new">
          Pilih repositori lain
        </Link>
        {other && (
          <button type="button" className="btn" disabled={checking} onClick={onCheck}>
            Periksa ulang
          </button>
        )}
        <Link className="btn go" to={current ? `/apps/${name}` : setupPath(name)}>
          {current ? "Buka aplikasinya" : "Lanjutkan penyiapan"}
        </Link>
      </div>
    </>
  );
}

/** Pindah langkah: mulai dari atas, dan pembaca layar serta keyboard mulai dari isi yang baru. */
function useStepFocus(place: string) {
  const shown = useRef(place);
  const type = useNavigationType();
  useEffect(() => {
    if (shown.current === place) return;
    shown.current = place;
    document.querySelector("main")?.focus({ preventScroll: true });
    if (type !== "POP") window.scrollTo(0, 0);
  }, [place, type]);
}

/** Aplikasi yang sudah terdaftar: tidak ada langkah di sini yang mendaftarkannya lagi. */
function Registered({
  app,
  step,
  form: typed,
  dns: stored,
  repo: chosen,
  deployKey,
  keyLost,
  onKey,
  onKeyLost,
  onBusy,
  onInfo,
  onLeave,
}: {
  app: string;
  step: Step | null;
  form: AppForm | null;
  dns: DomainDns[];
  /** From this browser. Once the app is bound, the server decides. */
  repo: ChosenRepo | null;
  deployKey: DeployKey | null;
  keyLost: boolean;
  onKey: (key: DeployKey) => void;
  onKeyLost: () => void;
  onBusy: (busy: boolean) => void;
  onInfo: (info: Info) => void;
  onLeave: (go: () => void) => void;
}) {
  const navigate = useNavigate();
  const { data: overview, reload: reloadApps } = useOverview();
  /** Pernah terlihat tanpa versi yang berjalan: yang muncul setelahnya adalah hasil penyiapan ini. */
  const [waited, setWaited] = useState(deployKey !== null);
  const [deployed, setDeployed] = useState(false);
  /** Of the database and the variables; it may hold secrets, so it is gone when the page is left. */
  const [memory, remember] = useState(EMPTY_MEMORY);
  /** Changed information, and the DNS modes in it that still have to be stored with a 2FA code. */
  const [unsaved, setUnsaved] = useState<(Info & { modes: DomainDns[] }) | null>(null);
  const named = NAME_RE.test(app) && app !== "panel";
  const { data, error, reload } = useLive(
    useCallback(
      () => (named ? getApp(app) : Promise.reject(new Error("tidak valid"))),
      [app, named],
    ),
    (step === 3 || step === "progress") && !deployed && named ? POLL_MS : null,
  );
  // Riwayat dari sebelum aplikasi didaftarkan lagi dicatat sebelum dipakai untuk memilih langkah.
  if (data) setBaseline(app, data.lastDeploy ?? null);
  const running = data ? data.current !== null : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadApps dibuat ulang setiap render
  useEffect(() => {
    if (running === false) setWaited(true);
    if (running !== true) return;
    setDeployed(true);
    reloadApps();
  }, [running, app]);
  useEffect(() => {
    if (running === false && step !== null && step !== 1 && step !== "check") saveStep(app, step);
  }, [running, app, step]);
  /** Chosen on this page, because neither this browser nor the repository knows it. */
  const [folder, setFolder] = useState<string | null>(null);
  const repo: ChosenRepo | null = data?.repo ?? chosen;
  // Bound to another repository in the terminal: what was filled in here belongs to the old one.
  const moved = chosen !== null && repo !== null && chosen.id !== repo.id;
  const ownFolder = folder ?? (moved ? null : (chosen?.folder ?? null));
  const separate = repo?.separate === true;
  const form = moved ? null : typed;
  const dns = moved ? [] : stored;
  /** Filled in here for this repository: not to be lost before it was compared with the file that is in use. */
  const pending = form !== null && !form.locked && chosen !== null;
  /** The app runs, so the file that counts is in the repository now. What was read before that is old. */
  const [reread, setReread] = useState(false);
  const whole = useInspection(isRepoStep(step) || reread ? (repo?.id ?? null) : null);
  const { forget } = whole;
  const inspection = useMemo(
    () => whole.inspection && inspectionFor(whole.inspection, { app, separate, folder: ownFolder }),
    [whole.inspection, app, separate, ownFolder],
  );
  const repository = { ...whole, inspection };
  useEffect(() => {
    if (running !== true || !pending || reread) return;
    setReread(true);
    forget();
  }, [running, pending, reread, forget]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `form` because the user may have dropped their version
  useEffect(() => {
    if (running === true) endDraft(app, reread ? inspection : null);
  }, [running, app, reread, inspection, form]);
  const own = ownSettings(form, inspection);
  const placed = repo && ownFolder !== null && !moved ? { ...repo, folder: ownFolder } : repo;
  /** A deploy.json that names another app must not move what belongs to this one. */
  const keep = (info: Info) => onInfo({ ...info, form: { ...info.form, name: app } });
  /** A deploy.json on the default branch decides, whatever was filled in before it was merged. */
  const formOf = (inspection: Inspection | null) =>
    inspection?.existing.deployJson ? formFrom(inspection) : form;

  const next = repo && nextInGroup(repo.id);
  const neighbours = repo ? neighboursOf(repo.id, app, overview?.apps ?? []) : [];
  const file = repoFiles(app, separate).manifest;

  const missing = error !== null && (isMissingApp(error) || /tidak valid/.test(error));
  useEffect(() => {
    if (missing) endDraft(app, null);
  }, [missing, app]);

  if (missing)
    return (
      <Card>
        <Empty
          title="Aplikasi tidak ditemukan"
          action={
            <Link className="btn" to="/apps/new">
              Tambah aplikasi baru
            </Link>
          }
        >
          Aplikasi ini belum terdaftar di server, atau telah dihapus.
        </Empty>
      </Card>
    );
  if (!data && !deployKey)
    return error === null ? (
      <p className="page-state">Memuat…</p>
    ) : (
      <div className="new-gap">
        <Notice
          status="bad"
          title="Aplikasi tidak dapat dimuat"
          action={
            <button type="button" className="btn sm" onClick={reload}>
              Coba lagi
            </button>
          }
        >
          {error}
        </Notice>
      </div>
    );
  const comparison =
    own && inspection && repo ? (
      <OwnSettings
        form={own}
        file={file}
        repo={repo.fullName}
        branch={inspection.branch}
        onDrop={() => {
          keep({ form: formFrom(inspection), dns, repo: placed });
          if (step === "setup" || step === "progress") saveStep(app, step);
        }}
        onReturn={repository.reload}
      />
    ) : pending && repository.error !== null ? (
      <NotCompared
        error={repository.error}
        loading={repository.loading}
        onRetry={repository.reload}
      />
    ) : null;
  if (running && !waited) {
    const reading = pending && (!reread || (inspection === null && repository.error === null));
    if (reading)
      return (
        <p className="page-state" role="status">
          Membaca repositori…
        </p>
      );
    if (comparison === null) return <Navigate to={`/apps/${app}`} replace />;
    return (
      <>
        {comparison}
        <div className="acts new-end">
          <p className="dim">{app} sudah berjalan di server ini.</p>
          <Link className="btn go" to={`/apps/${app}`}>
            Buka halaman aplikasi
          </Link>
        </div>
      </>
    );
  }
  if (step === null)
    return (
      <Navigate
        to={setupPath(
          app,
          resumeStep(readDraft(app), data?.lastDeploy ?? null, data?.repo != null),
        )}
        replace
      />
    );

  // Not bound and unknown in this browser: only the way by hand is left.
  if (step === "check" && repo === null) return <Navigate to={setupPath(app, 2)} replace />;

  if (isRepoStep(step) && repo !== null && whole.inspection !== null && inspection === null)
    return (
      <FolderChoice
        app={app}
        items={whole.inspection.apps}
        onChoose={(folder) => {
          setFolder(folder);
          saveRepo(app, { ...repo, folder });
        }}
      />
    );

  if (step === 1 || step === "check") {
    const proceed = (info: Info) => {
      // A locked form only showed the file in the repository: what was filled in here stays.
      keep(info.form.locked && form !== null && !form.locked ? { ...info, form } : info);
      navigate(setupPath(app, info.repo ? afterCheck(info.form) : 2));
    };
    const info = (inspection: Inspection | null) => (
      <InfoStep
        registered={app}
        reserved={readDraft(app)?.reserved ?? null}
        form={form}
        dns={dns}
        inspection={inspection}
        neighbours={neighbours}
        busy={unsaved !== null}
        onDone={(form, next) => {
          const info = { form, dns: next, repo: step === "check" ? placed : null };
          const modes = unsavedModes(dns, next);
          if (modes.length === 0) proceed(info);
          else setUnsaved({ ...info, modes });
        }}
      />
    );
    return (
      <>
        {step === "check" && repo ? (
          <Inspected key={repo.id} state={repository} registered>
            {info}
          </Inspected>
        ) : (
          info(null)
        )}
        {unsaved && (
          <FormDialog
            title={
              unsaved.modes.length === 1
                ? `Simpan pengaturan DNS ${unsaved.modes[0]?.domain}?`
                : `Simpan pengaturan DNS ${unsaved.modes.length} domain?`
            }
            text={modesText(unsaved.modes)}
            action="Simpan dan lanjutkan"
            code
            run={async ({ code, signal }) => {
              try {
                await setDomainModes(app, unsaved.modes, code);
              } catch (error) {
                // Some may be stored and others not, so all of them are asked for again.
                if (form !== null) keep({ form, dns: notStored(dns, unsaved.modes), repo: chosen });
                throw error;
              }
              if (!signal.aborted) proceed(unsaved);
            }}
            onClose={() => setUnsaved(null)}
          />
        )}
      </>
    );
  }
  if (step === 2)
    return (
      <ConnectStep
        app={app}
        form={form}
        deployKey={deployKey}
        keyLost={keyLost}
        onKey={onKey}
        onKeyLost={onKeyLost}
        onBusy={onBusy}
        onNext={() => {
          const next = () => navigate(setupPath(app, 3));
          if (deployKey) onLeave(next);
          else next();
        }}
      />
    );
  if (step === 3)
    return (
      <DeployStep
        app={app}
        form={form}
        dns={dns}
        detail={data}
        error={error}
        memory={memory}
        remember={remember}
      />
    );
  if (repo === null) return <Navigate to={setupPath(app, 2)} replace />;
  if (step === "database" || step === "variables")
    return (
      <Inspected state={repository} registered>
        {(inspection) => {
          const form = formOf(inspection);
          // Filled in with another browser: the repository gives it back, only the domain has to be typed again.
          if (form === null) return <Navigate to={setupPath(app, "check")} replace />;
          if (form.type === "static") return <Navigate to={setupPath(app, "setup")} replace />;
          if (step === "database")
            return (
              <DatabaseStep
                app={app}
                inspection={inspection}
                memory={memory}
                remember={remember}
                onNext={() => navigate(setupPath(app, "variables"))}
              />
            );
          return (
            <VariablesStep
              app={app}
              form={form}
              inspection={inspection}
              memory={memory}
              remember={remember}
              neighbours={neighbours}
              onNext={() => navigate(setupPath(app, "setup"))}
            />
          );
        }}
      </Inspected>
    );
  return (
    <>
      {/* On the setup page the error of the reading has its own place. */}
      {(own || step === "progress") && comparison}
      {step === "progress" ? (
        <Progress
          app={app}
          repo={repo}
          dns={dns}
          detail={data}
          failed={recentFailure(readDraft(app), data?.lastDeploy ?? null)}
          error={error}
          repository={repository}
          next={next && { name: next.name, to: itemPath(repo.id, next) }}
        />
      ) : (
        <SetupStep
          app={app}
          repo={repo}
          bound={data?.repo != null}
          form={formOf(inspection)}
          differs={own !== null}
          repository={repository}
          onEnded={() => {
            repository.forget();
            reload();
          }}
          next={next?.name ?? null}
          onDone={() => navigate(next ? itemPath(repo.id, next) : setupPath(app, "progress"))}
        />
      )}
    </>
  );
}

/** What storing these modes means, before the code is asked. */
function modesText(modes: DomainDns[]): string {
  const of = (wanted: DomainMode) =>
    modes.filter(({ mode }) => mode === wanted).map(({ domain }) => domain);
  const [auto, manual] = [of("auto"), of("manual")];
  const about = (domains: string[]) =>
    modes.length === 1 ? "domain ini" : domains.join(", ").replace(/, (?=[^,]*$)/, " dan ");
  return [
    auto.length > 0 &&
      `Shiplite akan membuat dan memperbarui catatan DNS ${about(auto)} melalui Cloudflare.`,
    manual.length > 0 &&
      `Catatan DNS ${about(manual)} akan Anda buat sendiri. Shiplite tidak mengubahnya.`,
  ]
    .filter(Boolean)
    .join(" ");
}
