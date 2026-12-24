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
import { blocking } from "../lib/job-watch";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { Card, Crumb, Empty, Field, Notice, PageHead, Spinner } from "../ui/controls";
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
import { untouchedDatabases, useDatabasesOf } from "./databases/AppDatabases";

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

const OTHER_KEY = (
  <>
    Cadangan ini mungkin dibuat dengan kunci lain, atau berkasnya rusak. Jika dibuat dengan kunci
    lain, aktifkan kunci itu di <Link to="/connections/storage">Penyimpanan cadangan</Link>. Jika
    tidak, pilih cadangan lain.
  </>
);

/** Yang diketahui setelah pemeriksaan gagal: tidak selesai diperiksa bukan berarti cadangannya buruk. */
function verifyResult(when: string, error: string | null) {
  switch (verifyFailure(error)) {
    case "closed":
      return {
        status: "bad" as const,
        title: `Cadangan ${when} tidak dapat dibuka`,
        text: OTHER_KEY,
      };
    case "damaged":
      return {
        status: "bad" as const,
        title: `Cadangan ${when} bermasalah`,
        text: "Isinya tidak utuh, jadi jangan diandalkan. Periksa cadangan lain dan buat cadangan baru.",
      };
    default:
      return {
        status: "warn" as const,
        title: `Pemeriksaan cadangan ${when} tidak selesai`,
        text: "Cadangan ini belum terbukti baik atau rusak, dan tidak ada data yang diubah. Atasi penyebabnya, lalu periksa lagi.",
      };
  }
}

/** Keadaan data dan aplikasi setelah pemulihan gagal, dan langkah berikutnya. */
function restoreResult(name: string, when: string, error: string | null) {
  const { data, appDown } = restoreFailure(error);
  const app = <Link to={`/apps/${name}`}>halaman aplikasi</Link>;
  const down = appDown && (
    <> Aplikasi atau worker-nya belum menyala lagi; pilih Mulai ulang di {app}.</>
  );
  if (data === "replaced")
    return {
      status: "warn" as const,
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
      status: "bad" as const,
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
      status: "bad" as const,
      title: `Pemulihan ${name} gagal di tengah`,
      text: (
        <>
          Sebagian data lama tidak dapat dikembalikan ke tempatnya, tetapi salinannya masih ada di
          server. Baca log untuk mengetahui letaknya sebelum mencoba lagi.{down}
        </>
      ),
    };
  return {
    status: "bad" as const,
    title: `Pemulihan ${name} terhenti`,
    text: (
      <>
        Data mungkin sudah diganti sebagian, dan aplikasi mungkin berhenti. Salinan data sebelumnya
        tetap disimpan di server. Baca log dan periksa {app} sebelum mencoba lagi.
      </>
    ),
  };
}

function WorkNotice({ work, name }: { work: Work; name: string }) {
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
        Data sebelumnya masih disimpan di server.
      </Notice>
    );
  const { status, title, text } =
    action === "verify" ? verifyResult(when, job.error) : restoreResult(name, when, job.error);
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
  locked,
  onChoose,
}: {
  files: BackupFile[];
  chosen: BackupFile;
  locked: boolean;
  onChoose: (key: string) => void;
}) {
  const [all, setAll] = useState(false);
  return (
    <Card
      title="Pilih cadangan"
      text={`${files.length} cadangan tersimpan, yang terbaru di atas.`}
      footer={
        !all &&
        files.length > FIRST && (
          <button type="button" className="btn sm" onClick={() => setAll(true)}>
            Tampilkan semua ({files.length})
          </button>
        )
      }
    >
      <div className="picks" role="radiogroup" aria-label="Cadangan">
        {files.slice(0, all ? undefined : FIRST).map((file) => (
          <label key={file.key}>
            <input
              type="radio"
              name="backup"
              checked={file.key === chosen.key}
              disabled={locked}
              onChange={() => onChoose(file.key)}
            />
            <span>
              {dateTime(file.at)} <span className="dim sm-t backup-ago">{ago(file.at)}</span>
            </span>
            <span className="dim num">{bytes(file.bytes)}</span>
          </label>
        ))}
      </div>
    </Card>
  );
}

/** Akibat pemulihan, sebelum apa pun diminta. */
function Consequences({
  name,
  when,
  withEnv,
  app,
}: {
  name: string;
  when: string;
  withEnv: boolean;
  app: AppInfo | undefined;
}) {
  const { data, error } = useDatabasesOf(name);
  const databases = untouchedDatabases(data, error !== null);
  return (
    <Card title="Yang terjadi saat dipulihkan" pad>
      <ul className="backup-effects">
        <li>
          Data {name} saat ini diganti dengan isi cadangan {when}. Perubahan setelah waktu itu tidak
          ada di dalamnya.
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
  );
}

/** Peramban tidak dapat menghitung kunci berkas: jalan lain tanpa mengirim kunci privat. */
function TerminalOnly({ name, file }: { name: string; file: string }) {
  return (
    <Card title="Lanjutkan di terminal server" pad>
      <p className="dim">
        Peramban ini belum dapat mengolah kunci cadangan, dan kunci privat tidak pernah dikirim ke
        server. Perbarui peramban Anda, atau jalankan perintah berikut di terminal server.
      </p>
      <h3 className="backup-cmd-title">Periksa cadangan ini</h3>
      <pre className="backup-cmd">{`sudo shiplite backup-verify ${name} ${file}`}</pre>
      <h3 className="backup-cmd-title">Pulihkan dari cadangan ini</h3>
      <pre className="backup-cmd">{`sudo shiplite backup-restore ${name} ${file}`}</pre>
      <p className="dim">
        Tambahkan <code>--with-env</code> untuk memulihkan variabel lingkungan juga.
      </p>
    </Card>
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
  const supported = useKeySupport();
  const confirm = useConfirm();
  const { begin, jobs } = useJob();
  const { session } = useSession();
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [privateKey, setPrivateKey] = useState("");
  const [withEnv, setWithEnv] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [keyProblem, setKeyProblem] = useState<string | null>(null);
  /** Kuncinya sah, tetapi bukan yang sedang dipakai server. */
  const [otherKey, setOtherKey] = useState(false);
  const [problem, setProblem] = useState<{ unsure: boolean; text: ReactNode } | null>(null);
  const [work, setWork] = useState<Work | null>(null);
  const alive = useRef(false);
  /** Klik kedua dapat tiba sebelum React sempat memasang `busy`. */
  const sending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const chosen = files.find(({ key }) => key === chosenKey) ?? files[0];
  if (!chosen) return null;
  const when = dateTime(chosen.at);
  const blocked = blocking(jobs, session.shared, name).length > 0;
  const waiting = busy !== null || blocked;

  /** Setelah pekerjaannya diterima server, kunci privat tidak diperlukan lagi. */
  const send = async (action: Action, request: Promise<JobStarted>) => {
    const job = await begin(request, (done) => {
      setWork({ action, when, job: done });
      return alive.current;
    });
    setPrivateKey("");
    setWork({ action, when, job });
  };

  const showKeyProblem = (error: unknown) => {
    setKeyProblem(errorText(error));
    setOtherKey(error instanceof KeyMismatchError);
  };

  const run = async (action: Action) => {
    if (sending.current || blocked) return;
    sending.current = true;
    setBusy(action);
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
      const { header } = await getBackupHeader(name, key);
      const fileKey = await fileKeyFor(privateKey, publicKey, header);
      if (!alive.current) return;
      if (action === "verify") {
        await send(action, verifyBackup(name, { key, fileKey }));
        return;
      }
      confirm({
        title: `Pulihkan ${name}?`,
        text: `Data ${name} diganti dengan cadangan ${when}${withEnv ? ", termasuk variabel lingkungan" : ""}. Data saat ini tetap disimpan di server.`,
        action: "Pulihkan data",
        danger: true,
        typeName: name,
        code: true,
        run: async ({ code }) => {
          const body = { key, fileKey, withEnv, confirm: name, code };
          await send(action, restoreBackup(name, body));
        },
      });
    } catch (error) {
      const unsure = error instanceof ActionProblem && error.unsure;
      if (alive.current) setProblem({ unsure, text: problemText(error) });
    } finally {
      sending.current = false;
      setBusy(null);
    }
  };

  return (
    <form
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void run("verify");
      }}
    >
      <Files files={files} chosen={chosen} locked={busy !== null} onChoose={setChosenKey} />
      {supported === false && <TerminalOnly name={name} file={chosen.file} />}
      {supported && (
        <>
          {name !== "panel" && <Consequences name={name} when={when} withEnv={withEnv} app={app} />}
          <Card pad>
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
            {name !== "panel" && (
              <label className="c">
                <input
                  type="checkbox"
                  checked={withEnv}
                  disabled={busy !== null}
                  onChange={(event) => setWithEnv(event.target.checked)}
                />
                <span>Pulihkan juga variabel lingkungan</span>
              </label>
            )}
          </Card>
          <div className="backup-end">
            {problem !== null && (
              <Notice
                status={problem.unsure ? "warn" : "bad"}
                title={
                  problem.unsure ? "Jawaban server tidak diterima" : "Proses tidak dapat dimulai"
                }
              >
                {problem.text}
              </Notice>
            )}
            {work && <WorkNotice work={work} name={name} />}
            {name === "panel" && (
              <Notice status="off" title="Data panel dipulihkan melalui terminal server">
                <code>{`sudo shiplite backup-restore panel ${chosen.file}`}</code>
              </Notice>
            )}
            <div className="acts">
              <p className="dim">Periksa hanya menguji cadangan, tanpa mengubah data.</p>
              <button type="submit" className="btn" aria-disabled={waiting}>
                {busy === "verify" && <Spinner />}
                Periksa
              </button>
              {name !== "panel" && (
                <button
                  type="button"
                  className="btn risk"
                  aria-disabled={waiting}
                  onClick={() => void run("restore")}
                >
                  {busy === "restore" && <Spinner />}
                  Pulihkan
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </form>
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
      <PageHead
        title={`Cadangan ${name}`}
        text="Pilih cadangan, lalu masukkan kunci privat untuk memeriksa atau memulihkannya."
      />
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
