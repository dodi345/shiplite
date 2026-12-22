import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useNavigationType, useSearchParams } from "react-router";
import { type DeployKey, getApp, registerApp } from "../api";
import { answerLost } from "../lib/backup-outcome";
import { type AppForm, NAME_RE } from "../lib/manifest";
import { useOverview } from "../overview";
import { useToast } from "../toast";
import { Card, Crumb, Empty, Notice, PageHead } from "../ui/controls";
import { FormDialog } from "../ui/form-dialog";
import { useLive } from "./app/use-live";
import { ConnectStep } from "./new-app/ConnectStep";
import { DeployStep } from "./new-app/DeployStep";
import {
  dropDraft,
  readDraft,
  resumeStep,
  type Step,
  saveForm,
  saveStep,
  setBaseline,
  setupPath,
  startDraft,
} from "./new-app/draft";
import { InfoStep } from "./new-app/InfoStep";
import { useKeyGuard } from "./new-app/key-guard";

// Tambah aplikasi, tiga langkah di satu alamat: /apps/new sebelum terdaftar, lalu ?app=<nama>&step=<1..3>. Tanpa `step`,
// langkahnya dipilih dari keadaan aplikasi ("Lanjutkan penyiapan"). Kunci deployment hanya ada di state halaman ini.

const POLL_MS = 5_000;
const STEPS = ["Informasi aplikasi", "Hubungkan GitHub", "Variabel dan deployment"];

const titleOf = (app: string | null, step: Step | null) => {
  if (app === null) return "Tambah aplikasi";
  if (step === null || step === 1) return `Informasi ${app}`;
  return step === 2 ? `Hubungkan ${app} ke GitHub` : `Siapkan ${app}`;
};

export function NewAppPage() {
  const [params] = useSearchParams();
  const app = params.get("app");
  const step = ([1, 2, 3] as const).find((n) => String(n) === params.get("step")) ?? null;
  const [key, setKey] = useState<DeployKey | null>(null);
  /** Isian terakhir di halaman ini; tetap dipakai walau penyimpanan peramban diblokir. */
  const [made, setMade] = useState<AppForm | null>(null);
  /** Isian yang menunggu kode 2FA untuk didaftarkan. */
  const [wanted, setWanted] = useState<AppForm | null>(null);
  /** Permintaan yang jawabannya berisi kunci sedang berjalan. */
  const [pending, setPending] = useState(false);
  /** Aplikasi yang kuncinya mungkin sudah diganti tanpa pernah tampil. */
  const [keyLost, setKeyLost] = useState<string | null>(null);
  /** Nama yang pendaftarannya pernah tidak terjawab di halaman ini. */
  const unanswered = useRef<string | null>(null);
  const alive = useRef(false);
  const navigate = useNavigate();
  const toast = useToast();
  const { reload } = useOverview();
  const leave = useKeyGuard(
    key !== null,
    pending,
    useCallback(() => setKey(null), []),
  );
  useStepFocus(`${app} ${step}`);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const form = useMemo(
    () => (made && made.name === app ? made : app === null ? null : (readDraft(app)?.form ?? null)),
    [made, app],
  );
  const receiveKey = (next: DeployKey) => {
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
  const showRegistered = (form: AppForm) => {
    saveForm(form);
    setMade(form);
    // Tombol Kembali membuka informasi aplikasi yang sudah terdaftar, bukan formulir pendaftaran.
    navigate(setupPath(form.name, 1), { replace: true });
    navigate(setupPath(form.name, 2));
  };

  const register = async (form: AppForm, code: string) => {
    // Disimpan sebelum dikirim: jika jawabannya hilang, aplikasinya mungkin sudah terdaftar dan isiannya diperlukan.
    const undo = startDraft(form);
    setPending(true);
    try {
      const created = await registerApp(form.name, form.port, code);
      receiveKey(created);
      if (alive.current) showRegistered({ ...form, port: created.port ?? form.port });
    } catch (error) {
      const lost = answerLost(error);
      const retried = unanswered.current === form.name;
      if (retried || !lost) undo();
      if (!retried && !lost) throw error;
      // Yang terdaftar mungkin percobaan pertama: port yang dipesan berasal dari sana, isiannya yang terbaru.
      if (retried) saveForm(form);
      unanswered.current = form.name;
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
      setKeyLost(form.name);
      showRegistered(form);
    } finally {
      if (alive.current) setPending(false);
      reload();
    }
  };

  const current = step ?? 1;
  return (
    <div className="wiz">
      <Crumb to="/" label="Aplikasi" current="Tambah aplikasi" />
      <PageHead title={titleOf(app, step)} />
      <ol className="steps">
        {STEPS.map((text, i) => (
          <li
            key={text}
            className={i + 1 < current ? "done" : undefined}
            aria-current={i + 1 === current ? "step" : undefined}
          >
            {text}
          </li>
        ))}
      </ol>
      {app === null ? (
        <InfoStep
          key="new"
          registered={null}
          reserved={null}
          form={null}
          busy={wanted !== null}
          onDone={setWanted}
        />
      ) : (
        <Registered
          key={app}
          app={app}
          step={step}
          form={form}
          deployKey={key?.name === app ? key : null}
          keyLost={keyLost === app}
          onKey={receiveKey}
          onKeyLost={() => setKeyLost(app)}
          onBusy={setPending}
          onForm={(form) => {
            saveForm(form);
            setMade(form);
          }}
          onLeave={leave}
        />
      )}
      {wanted && (
        <FormDialog
          title={`Buat aplikasi ${wanted.name}?`}
          text="Server menyiapkan tempat dan kunci deployment untuk aplikasi ini. Belum ada yang dijalankan hingga deployment pertama."
          action="Buat aplikasi"
          busyText="Membuat aplikasi. Tunggu sebentar, kuncinya hanya ditampilkan sekali."
          code
          hold
          run={({ code }) => register(wanted, code)}
          onClose={() => setWanted(null)}
        />
      )}
    </div>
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
  form,
  deployKey,
  keyLost,
  onKey,
  onKeyLost,
  onBusy,
  onForm,
  onLeave,
}: {
  app: string;
  step: Step | null;
  form: AppForm | null;
  deployKey: DeployKey | null;
  keyLost: boolean;
  onKey: (key: DeployKey) => void;
  onKeyLost: () => void;
  onBusy: (busy: boolean) => void;
  onForm: (form: AppForm) => void;
  onLeave: (go: () => void) => void;
}) {
  const navigate = useNavigate();
  const { reload: reloadApps } = useOverview();
  /** Pernah terlihat tanpa versi yang berjalan: yang muncul setelahnya adalah hasil penyiapan ini. */
  const [waited, setWaited] = useState(deployKey !== null);
  const [deployed, setDeployed] = useState(false);
  const named = NAME_RE.test(app) && app !== "panel";
  const { data, error, reload } = useLive(
    useCallback(
      () => (named ? getApp(app) : Promise.reject(new Error("tidak valid"))),
      [app, named],
    ),
    step === 3 && !deployed && named ? POLL_MS : null,
  );
  // Riwayat dari sebelum aplikasi didaftarkan lagi dicatat sebelum dipakai untuk memilih langkah.
  if (data) setBaseline(app, data.lastDeploy ?? null);
  const running = data ? data.current !== null : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadApps dibuat ulang setiap render
  useEffect(() => {
    if (running === false) setWaited(true);
    if (running !== true) return;
    setDeployed(true);
    dropDraft(app);
    reloadApps();
  }, [running, app]);
  useEffect(() => {
    if (running === false && (step === 2 || step === 3)) saveStep(app, step);
  }, [running, app, step]);

  const missing = error !== null && /tidak (?:terdaftar|valid)/.test(error);
  useEffect(() => {
    if (missing) dropDraft(app);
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
  if (running && !waited) return <Navigate to={`/apps/${app}`} replace />;
  if (step === null)
    return (
      <Navigate to={setupPath(app, resumeStep(readDraft(app), data?.lastDeploy ?? null))} replace />
    );

  if (step === 1)
    return (
      <InfoStep
        registered={app}
        reserved={readDraft(app)?.reserved ?? null}
        form={form}
        busy={false}
        onDone={(next) => {
          onForm(next);
          navigate(setupPath(app, 2));
        }}
      />
    );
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
  return <DeployStep app={app} form={form} detail={data} error={error} />;
}
