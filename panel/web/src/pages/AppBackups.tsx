import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  type AppInfo,
  type BackupFile,
  errorText,
  getBackupFiles,
  getBackupHeader,
  type JobStarted,
  type JobView,
  restoreBackup,
  verifyBackup,
} from "../api";
import { ago, bytes, dateTime } from "../format";
import { ActionProblem } from "../lib/action-problem";
import {
  checkPrivateKey,
  fileKeyFor,
  findPrivateKeys,
  KeyMismatchError,
  matchingKey,
  supportsX25519,
} from "../lib/backup-key";
import { restoreFailure, verifyFailure } from "../lib/backup-outcome";
import { leftOut } from "../lib/backup-scope";
import { backupCommands } from "../lib/commands";
import { blocking } from "../lib/job-watch";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { Card, Crumb, Empty, Field, Notice, PageHead, Spinner, type Status } from "../ui/controls";
import { useConfirm } from "../ui/dialog";
import { jobPath, problemText, useJob } from "../ui/jobs";
import { useAppSpace } from "./app/use-app-space";
import {
  BackupNow,
  type Configured,
  NotConfigured,
  RetryNotice,
  useBackupStatus,
  whyExcluded,
} from "./Backups";
import { NearestBackups, untouchedDatabases, useDatabasesOf } from "./databases/AppDatabases";

/** Cadangan yang langsung terlihat; sisanya lewat "Tampilkan semua". */
const FIRST = 6;

/** null = masih diperiksa. */
export function useKeySupport(): boolean | null {
  const [supported, setSupported] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void supportsX25519().then((result) => {
      if (alive) setSupported(result);
    });
    return () => {
      alive = false;
    };
  }, []);
  return supported;
}

/** Isian kunci cadangan: ditempel, atau dibaca dari berkas di komputer ini. Isinya hanya ada di state halaman. */
export function KeyField({
  label,
  hint,
  placeholder,
  value,
  onChange,
  problem,
  help,
  file = true,
  locked = false,
  choose,
  onProblem,
}: {
  label: string;
  hint: string;
  placeholder: string;
  value: string;
  onChange: (key: string) => void;
  problem: string | null;
  /** Jalan keluar untuk `problem`, misalnya tautan. */
  help?: ReactNode;
  /** Berkas yang dibaca berisi kunci privat; tidak ditawarkan jika kunci privat tidak dapat diolah. */
  file?: boolean;
  /** Isinya sedang dipakai dan tidak dapat diubah. */
  locked?: boolean;
  /** Memilih satu dari beberapa kunci di dalam berkas; melempar jika tidak dapat dipilih. */
  choose?: (privateKeys: string[]) => Promise<string>;
  onProblem: (error: unknown) => void;
}) {
  const [visible, setVisible] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => {
    if (problem !== null) input.current?.focus();
  }, [problem]);
  // Kunci yang sudah dipakai dikosongkan; yang berikutnya tidak langsung terlihat.
  useEffect(() => {
    if (value === "") setVisible(false);
  }, [value]);

  const read = async (file: File | undefined) => {
    if (!file) return;
    // Berkas kunci hanya puluhan karakter; berkas besar pasti salah pilih.
    const keys = file.size > 100_000 ? [] : findPrivateKeys(await file.text().catch(() => ""));
    try {
      const [first, second] = keys;
      if (first === undefined)
        throw new Error(`Tidak ada kunci privat di dalam berkas ${file.name}.`);
      if (second !== undefined && !choose)
        throw new Error(
          `Berkas ${file.name} berisi ${keys.length} kunci privat. Buka berkasnya, lalu tempel kunci yang ingin dipakai.`,
        );
      onChange(second !== undefined && choose ? await choose(keys) : first);
    } catch (error) {
      onProblem(error);
    }
  };

  return (
    <>
      <Field label={label} hint={hint}>
        <input
          ref={input}
          // Bukan type="password": pengelola kata sandi akan menyimpannya dan mengisikannya di halaman masuk.
          type="text"
          className={visible ? undefined : "backup-masked"}
          translate="no"
          readOnly={locked}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={problem !== null}
          aria-describedby={errorId}
        />
      </Field>
      <p className="err" role="alert" id={errorId}>
        {problem !== null && (
          <>
            {problem} {help}
          </>
        )}
      </p>
      <div className="acts backup-tools">
        <button
          type="button"
          className="btn sm"
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
        >
          {visible ? "Sembunyikan kunci" : "Tampilkan kunci"}
        </button>
        {file && (
          <button
            type="button"
            className="btn sm"
            disabled={locked}
            onClick={() => picker.current?.click()}
          >
            Ambil dari berkas
          </button>
        )}
        <input
          ref={picker}
          type="file"
          hidden
          disabled={locked}
          aria-label="Berkas kunci privat"
          onChange={(event) => {
            void read(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
    </>
  );
}

type Action = "verify" | "restore";
type Work = { action: Action; when: string; job: JobView };
type Outcome = { status: Status; title: string; text: ReactNode };

export const OTHER_KEY = (
  <>
    Cadangan ini mungkin dibuat dengan kunci lain, atau berkasnya rusak. Jika dibuat dengan kunci
    lain, aktifkan kunci itu di <Link to="/connections/storage">Penyimpanan cadangan</Link>. Jika
    tidak, pilih cadangan lain.
  </>
);

/** Yang diketahui setelah pemeriksaan gagal: tidak selesai diperiksa bukan berarti cadangannya buruk. */
function verifyResult(when: string, error: string | null): Outcome {
  switch (verifyFailure(error)) {
    case "closed":
      return {
        status: "bad",
        title: `Cadangan ${when} tidak dapat dibuka`,
        text: OTHER_KEY,
      };
    case "damaged":
      return {
        status: "bad",
        title: `Cadangan ${when} bermasalah`,
        text: "Isinya tidak utuh, jadi jangan diandalkan. Periksa cadangan lain dan buat cadangan baru.",
      };
    default:
      return {
        status: "warn",
        title: `Pemeriksaan cadangan ${when} tidak selesai`,
        text: "Cadangan ini belum terbukti baik atau rusak, dan tidak ada data yang diubah. Atasi penyebabnya, lalu periksa lagi.",
      };
  }
}

/** Keadaan data dan aplikasi setelah pemulihan gagal, dan langkah berikutnya. */
function restoreResult(name: string, when: string, error: string | null): Outcome {
  const { data, appDown } = restoreFailure(error);
  const app = <Link to={`/apps/${name}`}>halaman aplikasi</Link>;
  const down = appDown && (
    <> Aplikasi atau worker-nya belum menyala lagi; pilih Mulai ulang di {app}.</>
  );
  if (data === "replaced")
    return {
      status: "warn",
      title: `Data ${name} telah dipulihkan, tetapi aplikasi belum sehat`,
      text: (
        <>
          Isi cadangan {when} sudah terpasang, jadi tidak perlu dipulihkan lagi. Data sebelumnya
          masih disimpan di server. Periksa log di {app}, perbaiki penyebabnya, lalu mulai ulang.
        </>
      ),
    };
  if (data === "same") {
    const cause = verifyFailure(error);
    return {
      status: "bad",
      title: `Pemulihan ${name} tidak selesai`,
      text: (
        <>
          Data {name} tidak berubah.{down}{" "}
          {cause === "closed"
            ? OTHER_KEY
            : cause === "damaged"
              ? "Isi cadangan ini tidak utuh; pilih cadangan lain."
              : "Atasi penyebabnya, lalu coba lagi."}
        </>
      ),
    };
  }
  if (data === "mixed")
    return {
      status: "bad",
      title: `Pemulihan ${name} gagal di tengah`,
      text: (
        <>
          Sebagian data lama tidak dapat dikembalikan ke tempatnya, tetapi salinannya masih ada di
          server. Baca log untuk mengetahui letaknya sebelum mencoba lagi.{down}
        </>
      ),
    };
  return {
    status: "bad",
    title: `Pemulihan ${name} terhenti`,
    text: (
      <>
        Data mungkin sudah diganti sebagian, dan aplikasi mungkin berhenti. Salinan data sebelumnya
        tetap disimpan di server. Baca log dan periksa {app} sebelum mencoba lagi.
      </>
    ),
  };
}

function WorkNotice({
  work,
  name,
  restored,
  failed,
}: {
  work: Work;
  name: string;
  /** What is true after a restore that worked. */
  restored: ReactNode;
  /** What is known after a restore that did not. */
  failed: (when: string, error: string | null) => Outcome;
}) {
  const { action, when, job } = work;
  const { jobs } = useJob();
  const log = (
    <Link className="btn sm" to={jobPath(job.id)}>
      Lihat log
    </Link>
  );
  if (job.status === "running") {
    // Catatannya hilang dari server sebelum hasilnya terbaca: penanda pun sudah tidak ada.
    if (!jobs.some(({ id }) => id === job.id)) return null;
    return (
      <Notice
        status="off"
        title={
          action === "verify" ? `Memeriksa cadangan ${when}` : `Memulihkan ${name} dari ${when}`
        }
        action={log}
      >
        Proses berjalan di server. Anda boleh meninggalkan halaman ini.
      </Notice>
    );
  }
  if (job.status === "ok")
    return action === "verify" ? (
      <Notice status="ok" title={`Cadangan ${when} dapat dipulihkan`} action={log}>
        Berkasnya terbuka, isinya utuh, dan tidak ada data yang diubah.
      </Notice>
    ) : (
      <Notice status="ok" title={`${name} telah dipulihkan dari cadangan ${when}`} action={log}>
        {restored}
      </Notice>
    );
  const { status, title, text } =
    action === "verify" ? verifyResult(when, job.error) : failed(when, job.error);
  return (
    <Notice status={status} title={title} action={log}>
      {text}
      <span className="backup-cause">Penyebab: {job.error ?? "proses berhenti tanpa hasil."}</span>
    </Notice>
  );
}

function Files({
  files,
  chosen,
  onChoose,
  children,
}: {
  files: BackupFile[];
  chosen: BackupFile;
  onChoose: (key: string) => void;
  /** What can be done with the chosen one. */
  children: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const more = !all && files.length > FIRST;
  return (
    <Card
      title="Pilih cadangan"
      text={`${files.length} cadangan tersimpan, yang terbaru di atas.`}
      footer={
        (more || children) && (
          <>
            {more && (
              <button type="button" className="btn sm" onClick={() => setAll(true)}>
                Tampilkan semua ({files.length})
              </button>
            )}
            <div className="acts backup-do">{children}</div>
          </>
        )
      }
    >
      <div className="picks" role="radiogroup" aria-label="Cadangan">
        {/* The list is short again after Batal; the chosen one stays in it. */}
        {files
          .filter((file, index) => !more || index < FIRST || file.key === chosen.key)
          .map((file) => (
            <label key={file.key}>
              <input
                type="radio"
                name="backup"
                checked={file.key === chosen.key}
                onChange={() => onChoose(file.key)}
              />
              <span>
                {dateTime(file.at)} <span className="dim sm-t one-line">{ago(file.at)}</span>
              </span>
              <span className="dim num one-line">{bytes(file.bytes)}</span>
            </label>
          ))}
      </div>
    </Card>
  );
}

/** Akibat pemulihan, sebelum apa pun diminta. */
function Consequences({
  name,
  title,
  chosen,
  when,
  withEnv,
  app,
}: {
  name: string;
  title: string;
  chosen: BackupFile;
  when: string;
  withEnv: boolean;
  app: AppInfo | undefined;
}) {
  const { data, error } = useDatabasesOf(name);
  const databases = untouchedDatabases(data, error !== null);
  return (
    <>
      <Card title={title} text="Yang terjadi saat dipulihkan:" pad>
        <ul className="backup-effects">
          <li>
            Data {name} saat ini diganti dengan isi cadangan {when}. Perubahan setelah waktu itu
            tidak ada di dalamnya.
          </li>
          {withEnv && <li>Variabel lingkungan juga diganti dengan yang ada di cadangan.</li>}
          {databases !== null && <li>{databases}</li>}
          <li>Data yang diganti tidak dihapus; salinannya tetap disimpan di server.</li>
          <li>
            {app && app.current === null
              ? "Aplikasi belum pernah di-deploy: datanya disiapkan sekarang dan dipakai mulai deployment pertama."
              : "Aplikasi berhenti sementara, lalu dijalankan lagi dan diperiksa."}
          </li>
        </ul>
      </Card>
      {data !== null && data.length > 0 && <NearestBackups databases={data} at={chosen.at} />}
    </>
  );
}

/** Peramban tidak dapat menghitung kunci berkas: jalan lain tanpa mengirim kunci privat. */
function AppCommands({ name, file }: { name: string; file: string }) {
  const [verify, restore] = backupCommands(name, file);
  return (
    <>
      <h3 className="backup-cmd-title">Periksa cadangan ini</h3>
      <pre className="backup-cmd">{verify}</pre>
      <h3 className="backup-cmd-title">Pulihkan dari cadangan ini</h3>
      <pre className="backup-cmd">{restore}</pre>
      <p className="dim">
        Tambahkan <code>--with-env</code> untuk memulihkan variabel lingkungan juga.
      </p>
    </>
  );
}

/** What a restore is started with, once the key fits. */
export type Opened = { key: string; fileKey: string; when: string };

/** What is needed to check or to restore the chosen backup; it takes the place of the list. */
export function RestoreStep({
  kind,
  title,
  action,
  risky,
  busy,
  waiting,
  effects,
  before,
  keyField,
  problem,
  onCancel,
}: {
  kind: Action;
  /** Names the chosen backup. */
  title: string;
  /** Text of the button that restores. */
  action: string;
  risky: boolean;
  busy: Action | null;
  /** It cannot be started now. */
  waiting: boolean;
  /** Has the title on it. */
  effects: ReactNode;
  before: ReactNode;
  keyField: ReactNode;
  problem: { unsure: boolean; text: ReactNode } | null;
  onCancel: () => void;
}) {
  const part = useRef<HTMLElement>(null);
  useEffect(() => arriveAt(part.current), []);
  const verify = kind === "verify";
  return (
    <section ref={part} className="backup-step" tabIndex={-1} aria-label={title}>
      {verify ? (
        <Card title={title} text="Hanya menguji cadangan, tanpa mengubah data." pad>
          {keyField}
        </Card>
      ) : (
        <>
          {effects}
          {before}
          <Card pad>{keyField}</Card>
        </>
      )}
      <div className="backup-end">
        {problem !== null && (
          <Notice
            status={problem.unsure ? "warn" : "bad"}
            title={problem.unsure ? "Jawaban server tidak diterima" : "Proses tidak dapat dimulai"}
          >
            {problem.text}
          </Notice>
        )}
        <div className="acts">
          <button type="button" className="btn" disabled={busy !== null} onClick={onCancel}>
            Batal
          </button>
          <button
            type="submit"
            className={verify || !risky ? "btn go" : "btn risk"}
            aria-disabled={waiting}
          >
            {busy !== null && <Spinner />}
            {verify ? "Periksa" : action}
          </button>
        </div>
      </div>
    </section>
  );
}

/** Focus and scroll to a part that took the place of what was used last. */
function arriveAt(part: HTMLElement | null) {
  part?.focus({ preventScroll: true });
  part?.scrollIntoView({ block: "nearest" });
}

/**
 * Choose a backup, open it with the private key in this browser, and check or restore it: for an app and for a database.
 * First only the list; what a check or a restore needs is asked after it was chosen. The private key never leaves this
 * component.
 */
export function RestoreForm({
  name,
  files,
  publicKey,
  blocked,
  header,
  verify,
  ready,
  restore,
  risky = true,
  action = "Pulihkan",
  effects,
  options,
  before,
  commands,
  restored,
  failed,
  note,
}: {
  name: string;
  files: BackupFile[];
  publicKey: string;
  /** Other work on the server keeps it from starting. */
  blocked: boolean;
  /** The first bytes of one backup. */
  header: (key: string) => Promise<{ header: string }>;
  verify: (body: { key: string; fileKey: string }) => Promise<JobStarted>;
  /** Something else to fill in first; false = it is not right yet, and the page says why. */
  ready?: () => boolean;
  /** Asks for the confirmation and starts the restore with `send`; absent = not from here. */
  restore?: (
    opened: Opened,
    send: (request: Promise<JobStarted>, onDone?: (job: JobView) => void) => Promise<void>,
  ) => void;
  /** It replaces something that is in use. */
  risky?: boolean;
  /** Text of the button that restores. */
  action?: string;
  /** What a restore does, in a card with this title. */
  effects?: (chosen: BackupFile, when: string, title: string) => ReactNode;
  /** Below the key, for a restore. */
  options?: (busy: boolean) => ReactNode;
  /** Between the consequences and the key. */
  before?: (busy: boolean) => ReactNode;
  /** For a browser that cannot work with the key. */
  commands: (file: string) => ReactNode;
  restored?: ReactNode;
  failed: (when: string, error: string | null) => Outcome;
  /** Below the list. */
  note?: (file: string) => ReactNode;
}) {
  const supported = useKeySupport();
  const { begin } = useJob();
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [step, setStep] = useState<Action | null>(null);
  const [privateKey, setPrivateKey] = useState("");
  const [busy, setBusy] = useState<Action | null>(null);
  const [keyProblem, setKeyProblem] = useState<string | null>(null);
  /** Kuncinya sah, tetapi bukan yang sedang dipakai server. */
  const [otherKey, setOtherKey] = useState(false);
  const [problem, setProblem] = useState<{ unsure: boolean; text: ReactNode } | null>(null);
  const [work, setWork] = useState<Work | null>(null);
  const alive = useRef(false);
  /** Klik kedua dapat tiba sebelum React sempat memasang `busy`. */
  const sending = useRef(false);
  const toVerify = useRef<HTMLButtonElement>(null);
  const toRestore = useRef<HTMLButtonElement>(null);
  /** The step that Batal closed: its button gets the focus back. */
  const left = useRef<Action | null>(null);
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (step !== null || left.current === null) return;
    arriveAt((left.current === "verify" ? toVerify : toRestore).current);
    left.current = null;
  }, [step]);
  const started = work?.job.id;
  useEffect(() => {
    if (started === undefined) return;
    // The confirmation is still open, and gives the focus back in the frame after it closes.
    const dialog = document.querySelector("dialog[open]");
    const arrive = () => requestAnimationFrame(() => arriveAt(result.current));
    if (dialog) dialog.addEventListener("close", arrive, { once: true });
    else arrive();
  }, [started]);

  const chosen = files.find(({ key }) => key === chosenKey) ?? files[0];
  if (!chosen) return null;
  const when = dateTime(chosen.at);

  const open = (kind: Action) => {
    if (blocked) return;
    // A newer backup may arrive in the list meanwhile.
    setChosenKey(chosen.key);
    setKeyProblem(null);
    setProblem(null);
    setStep(kind);
  };
  const cancel = () => {
    left.current = step;
    setPrivateKey("");
    setStep(null);
  };

  /** Setelah pekerjaannya diterima server, kunci privat tidak diperlukan lagi. */
  const send = async (
    kind: Action,
    request: Promise<JobStarted>,
    onDone?: (job: JobView) => void,
  ) => {
    const job = await begin(request, (done) => {
      setWork({ action: kind, when, job: done });
      if (onDone && alive.current) {
        onDone(done);
        // It may have opened another page, which does not say how it went.
        return done.status !== "ok";
      }
      return alive.current;
    });
    setPrivateKey("");
    setStep(null);
    setWork({ action: kind, when, job });
  };

  const showKeyProblem = (error: unknown) => {
    setKeyProblem(errorText(error));
    setOtherKey(error instanceof KeyMismatchError);
  };

  const run = async (kind: Action) => {
    if (sending.current || blocked) return;
    if (kind === "restore" && ready?.() === false) return;
    sending.current = true;
    setBusy(kind);
    setKeyProblem(null);
    setProblem(null);
    try {
      // Kunci yang salah ketahuan di sini, sebelum ada permintaan ke server.
      try {
        await checkPrivateKey(privateKey, publicKey);
      } catch (error) {
        if (alive.current) showKeyProblem(error);
        return;
      }
      const { key } = chosen;
      const fileKey = await fileKeyFor(privateKey, publicKey, (await header(key)).header);
      if (!alive.current) return;
      if (kind === "verify") await send(kind, verify({ key, fileKey }));
      else restore?.({ key, fileKey, when }, (request, onDone) => send(kind, request, onDone));
    } catch (error) {
      const unsure = error instanceof ActionProblem && error.unsure;
      if (alive.current) setProblem({ unsure, text: problemText(error) });
    } finally {
      sending.current = false;
      setBusy(null);
    }
  };

  const title =
    step === "verify" ? `Periksa cadangan ${when}` : `Pulihkan ${name} dari cadangan ${when}`;
  return (
    <form
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (step !== null) void run(step);
      }}
    >
      {work && (step === null || work.job.status === "running") && (
        <div ref={result} className="backup-work" tabIndex={-1}>
          <WorkNotice work={work} name={name} restored={restored} failed={failed} />
        </div>
      )}
      {step === null ? (
        <>
          <Files files={files} chosen={chosen} onChoose={setChosenKey}>
            {supported !== false && (
              <>
                <button
                  ref={toVerify}
                  type="button"
                  className="btn"
                  aria-disabled={blocked}
                  onClick={() => open("verify")}
                >
                  Periksa
                </button>
                {restore && (
                  <button
                    ref={toRestore}
                    type="button"
                    className="btn"
                    aria-disabled={blocked}
                    onClick={() => open("restore")}
                  >
                    {action}
                  </button>
                )}
              </>
            )}
          </Files>
          {supported === false && (
            <Card title="Lanjutkan di terminal server" pad>
              <p className="dim">
                Peramban ini belum dapat mengolah kunci cadangan, dan kunci privat tidak pernah
                dikirim ke server. Perbarui peramban Anda, atau jalankan perintah berikut di
                terminal server.
              </p>
              {commands(chosen.file)}
            </Card>
          )}
          {supported !== false && note?.(chosen.file)}
        </>
      ) : (
        <RestoreStep
          kind={step}
          title={title}
          action={action}
          risky={risky}
          busy={busy}
          waiting={busy !== null || blocked}
          effects={step === "restore" && effects?.(chosen, when, title)}
          before={step === "restore" && before?.(busy !== null)}
          keyField={
            <>
              <KeyField
                label="Kunci privat cadangan"
                hint="Kunci ini tetap di peramban ini; yang dikirim ke server hanya kunci untuk satu berkas cadangan yang dipilih."
                placeholder="spb-priv-…"
                value={privateKey}
                onChange={(key) => {
                  setPrivateKey(key);
                  setKeyProblem(null);
                }}
                problem={keyProblem}
                help={
                  otherKey && (
                    <Link to="/connections/storage">
                      Ganti kunci yang dipakai di Penyimpanan cadangan
                    </Link>
                  )
                }
                locked={busy !== null}
                choose={(keys) => matchingKey(keys, publicKey)}
                onProblem={showKeyProblem}
              />
              {step === "restore" && options?.(busy !== null)}
            </>
          }
          problem={problem}
          onCancel={cancel}
        />
      )}
    </form>
  );
}

function Restore({
  name,
  files,
  publicKey,
  app,
}: {
  name: string;
  files: BackupFile[];
  publicKey: string;
  app: AppInfo | undefined;
}) {
  const confirm = useConfirm();
  const { jobs } = useJob();
  const { session } = useSession();
  const [withEnv, setWithEnv] = useState(false);
  const isPanel = name === "panel";
  return (
    <RestoreForm
      name={name}
      files={files}
      publicKey={publicKey}
      blocked={blocking(jobs, session.shared, name).length > 0}
      header={(key) => getBackupHeader(name, key)}
      verify={(body) => verifyBackup(name, body)}
      {...(!isPanel && {
        restore: ({ key, fileKey, when }, send) =>
          confirm({
            title: `Pulihkan ${name}?`,
            text: `Data ${name} diganti dengan cadangan ${when}${withEnv ? ", termasuk variabel lingkungan" : ""}. Data saat ini tetap disimpan di server.`,
            action: "Pulihkan data",
            danger: true,
            typeName: name,
            code: true,
            run: ({ code }) =>
              send(restoreBackup(name, { key, fileKey, withEnv, confirm: name, code })),
          }),
        effects: (chosen, when, title) => (
          <Consequences
            name={name}
            title={title}
            chosen={chosen}
            when={when}
            withEnv={withEnv}
            app={app}
          />
        ),
        options: (busy) => (
          <label className="c">
            <input
              type="checkbox"
              checked={withEnv}
              disabled={busy}
              onChange={(event) => setWithEnv(event.target.checked)}
            />
            <span>Pulihkan juga variabel lingkungan</span>
          </label>
        ),
      })}
      commands={(file) => <AppCommands name={name} file={file} />}
      restored="Data sebelumnya masih disimpan di server."
      failed={(when, error) => restoreResult(name, when, error)}
      note={(file) =>
        isPanel && (
          <Notice status="off" title="Data panel dipulihkan melalui terminal server">
            <code>{backupCommands("panel", file)[1]}</code>
          </Notice>
        )
      }
    />
  );
}

/** Daftar berkas dimuat ulang setelah pencadangan selesai (`status` baru). */
export function AppFiles({ name, status }: { name: string; status: Configured }) {
  const app = useOverview().data?.apps.find((info) => info.name === name);
  const backup = status.apps.find((entry) => entry.name === name);
  const [files, setFiles] = useState<BackupFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const registered = backup !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: status dan turn = tanda untuk memuat ulang
  useEffect(() => {
    if (!registered) return;
    let alive = true;
    getBackupFiles(name).then(
      (result) => {
        if (!alive) return;
        setFiles(result);
        setError(null);
      },
      (problem: unknown) => {
        if (alive) setError(errorText(problem));
      },
    );
    return () => {
      alive = false;
    };
  }, [name, registered, status, turn]);

  if (!backup)
    return (
      <Card>
        <Empty
          title={`${name} tidak terdaftar di server ini`}
          action={
            <Link className="btn" to="/apps/new">
              Tambah aplikasi
            </Link>
          }
        >
          Cadangan dipulihkan ke aplikasi yang terdaftar. Jika aplikasi ini pernah dihapus,
          daftarkan kembali dengan nama yang sama; cadangannya yang masih tersimpan akan muncul di
          sini.
        </Empty>
      </Card>
    );
  const missing = backup.planned ? leftOut(backup) : null;
  return (
    <>
      {backup.planned && backup.last?.ok === false && (
        <Notice status="bad" title={`Pencadangan terakhir gagal ${ago(backup.last.at)}`}>
          {backup.last.error}
        </Notice>
      )}
      {missing !== null && <Notice status="off">{missing}</Notice>}
      {error !== null && (
        <RetryNotice
          title="Daftar cadangan tidak dapat dibaca"
          reason={error}
          onRetry={() => setTurn(turn + 1)}
        />
      )}
      {files === null && error === null && <p className="page-state">Memuat…</p>}
      {files?.length === 0 && (
        <Card>
          <Empty
            title="Belum ada cadangan"
            action={backup.planned && <BackupNow app={name}>Cadangkan sekarang</BackupNow>}
          >
            {backup.planned
              ? "Cadangan pertama dibuat pada jadwal berikutnya, atau sekarang jika Anda memilihnya."
              : whyExcluded(backup, app)}
          </Empty>
        </Card>
      )}
      {files && files.length > 0 && (
        <Restore name={name} files={files} publicKey={status.publicKey} app={app} />
      )}
    </>
  );
}

function AppBackups({ name }: { name: string }) {
  const { status, error, reload } = useBackupStatus();
  return (
    <div className="wiz">
      <Crumb to="/backups" label="Cadangan" current={name} />
      <PageHead title={`Cadangan ${name}`} text="Pilih cadangan, lalu periksa atau pulihkan." />
      {error !== null && (
        <RetryNotice title="Status cadangan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {status === null && error === null && <p className="page-state">Memuat…</p>}
      {status?.configured === false && <NotConfigured />}
      {status?.configured && <AppFiles name={name} status={status} />}
    </div>
  );
}

export function AppBackupsPage() {
  const { name = "" } = useParams();
  useAppSpace(name);
  // key: pindah aplikasi memulai dari awal, termasuk kunci privat yang sudah diketik.
  return <AppBackups key={name} name={name} />;
}
