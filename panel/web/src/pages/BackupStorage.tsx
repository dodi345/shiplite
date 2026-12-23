import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { parseStorage } from "../../../src/http/storage-fields";
import {
  ApiError,
  type BackupStatus,
  type BackupStorage,
  errorText,
  getConnections,
  saveBackupStorage,
} from "../api";
import {
  generateKeys,
  isPublicKey,
  keyFileName,
  readBackupKey,
  sameKey,
  setupCommand,
} from "../lib/backup-key";
import { answerLost, endpointHost } from "../lib/backup-outcome";
import { connectionWords, type Words } from "../lib/connection-words";
import { useSession } from "../session";
import { useToast } from "../toast";
import { Card, Crumb, Field, Notice, PageHead } from "../ui/controls";
import { useConfirm } from "../ui/dialog";
import { KeyField, useKeySupport } from "./AppBackups";
import { useLive } from "./app/use-live";
import { type Configured, RetryNotice, useBackupStatus } from "./Backups";
import { ACCOUNT, RemoveButton, TestButton, useAccounts } from "./connections/account";
import { R2Guide } from "./connections/Guide";
import { ConnectionRow } from "./connections/Row";

type Keys = { publicKey: string; privateKey: string };

/** Panjang awal kunci publik yang ditampilkan, sama dengan `shiplite backup-status`. */
const SHORT = 20;
const shortKey = (publicKey: string) => `${publicKey.slice(0, SHORT)}…`;

/** Contoh alamat; layanan lain yang kompatibel dengan S3 juga dapat dipakai. */
const PROVIDERS: { name: string; endpoint: string; region: string }[] = [
  {
    name: "Cloudflare R2",
    endpoint: "https://<account-id>.r2.cloudflarestorage.com",
    region: "auto",
  },
  {
    name: "Backblaze B2",
    endpoint: "https://s3.us-west-004.backblazeb2.com",
    region: "us-west-004",
  },
  {
    name: "AWS S3",
    endpoint: "https://s3.ap-southeast-1.amazonaws.com",
    region: "ap-southeast-1",
  },
  { name: "MinIO", endpoint: "https://minio.example.com", region: "auto" },
];

/** Isian yang salah diketahui sebelum kode 2FA diminta, dengan aturan yang sama seperti di server. */
function problemIn(storage: BackupStorage): string | null {
  // Peramban tanpa URL.parse: server yang memeriksa, juga sebelum kodenya dipakai.
  if (typeof URL.parse !== "function") return null;
  const parsed = parseStorage({ storage, publicKey: null });
  return "problem" in parsed ? parsed.problem : null;
}

/** `space` = name of the space on a shared server, else null. */
function downloadKey({ privateKey, publicKey }: Keys, space: string | null): void {
  // Isinya hanya kunci, supaya berkasnya juga dapat dipakai dengan --key-file di terminal.
  const url = URL.createObjectURL(new Blob([`${privateKey}\n`], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  // Awal kunci publik dan tanggalnya membedakan berkas ini dari kunci lain yang pernah diunduh.
  link.download = keyFileName(publicKey, new Date().toLocaleDateString("sv"), space);
  link.click();
  // Unduhan dapat menunggu pengguna memilih tempat menyimpannya.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Kunci baru dibuat di peramban atas permintaan pengguna, dan hanya ditampilkan di sini. */
function NewKey({
  keys,
  saved,
  onKeys,
  onSaved,
}: {
  keys: Keys | null;
  saved: boolean;
  onKeys: (keys: Keys) => void;
  onSaved: (saved: boolean) => void;
}) {
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const { session, space } = useSession();
  const owner = session.shared ? (space?.name ?? null) : null;

  if (keys === null)
    return (
      <>
        <button
          type="button"
          className="btn"
          onClick={() =>
            generateKeys().then(onKeys, (error: unknown) => setProblem(errorText(error)))
          }
        >
          Buat kunci
        </button>
        <p className="err" role="alert">
          {problem}
        </p>
      </>
    );
  return (
    <>
      <div className="backup-new-key">
        <code translate="no">{keys.privateKey}</code>
        <div className="acts">
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              // navigator.clipboard tidak ada tanpa HTTPS.
              Promise.resolve(navigator.clipboard?.writeText(keys.privateKey)).then(
                () => setCopy(navigator.clipboard ? "done" : "failed"),
                () => setCopy("failed"),
              )
            }
          >
            {copy === "done" ? "Tersalin" : "Salin"}
          </button>
          <button type="button" className="btn sm" onClick={() => downloadKey(keys, owner)}>
            Unduh berkas
          </button>
        </div>
        {copy === "failed" && (
          <p className="dim sm-t">Tidak dapat menyalin otomatis. Pilih teksnya, lalu salin.</p>
        )}
      </div>
      <p className="dim">
        {owner !== null && `Kunci ini hanya untuk cadangan ruang ${owner}. `}
        Simpan di pengelola kata sandi atau tempat aman lain di luar server ini. Kunci ini hanya
        ditampilkan sekarang dan tidak dikirim ke server. Jika halaman ini dibuka ulang sebelum
        disimpan, buat dan simpan kunci yang baru.{" "}
        <strong>Tanpa kunci ini, cadangan tidak dapat dibuka oleh siapa pun, termasuk Anda.</strong>
      </p>
      <label className="c">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => onSaved(event.target.checked)}
        />
        <span>Sudah tersimpan</span>
      </label>
    </>
  );
}

type OwnedKey = Awaited<ReturnType<typeof readBackupKey>>;

/** Kunci yang sudah dimiliki pengguna. Dari kunci privat hanya kunci publiknya yang keluar dari sini. */
function ExistingKey({
  current,
  disconnected,
  supported,
  text,
  read,
  held,
  problem,
  locked,
  onText,
  onHeld,
  onProblem,
}: {
  current: string | null;
  disconnected: boolean;
  supported: boolean;
  text: string;
  /** null = isiannya belum berupa kunci yang utuh. */
  read: OwnedKey | null;
  held: boolean;
  problem: string | null;
  locked: boolean;
  onText: (text: string) => void;
  onHeld: (held: boolean) => void;
  onProblem: (error: unknown) => void;
}) {
  return (
    <>
      <KeyField
        label="Kunci yang sudah Anda miliki"
        hint={
          supported
            ? "Kunci privat (spb-priv-…) atau kunci publik (spb-pub-…). Kunci privat tetap di peramban ini; yang dikirim ke server hanya kunci publiknya."
            : "Kunci publik (spb-pub-…). Peramban ini belum dapat mengolah kunci privat."
        }
        placeholder={supported ? "spb-priv-… atau spb-pub-…" : "spb-pub-…"}
        value={text}
        onChange={onText}
        file={supported}
        problem={problem}
        locked={locked}
        onProblem={onProblem}
      />
      {read && (
        <p className="backup-found" role="status">
          Kunci publik: <code translate="no">{shortKey(read.publicKey)}</code>{" "}
          {sameKey(read.publicKey, current) &&
            `Kunci ini sama dengan kunci ${disconnected ? "cadangan yang lama" : "yang sedang dipakai"}, jadi kuncinya tidak berubah.`}
        </p>
      )}
      {read && !read.proven && (
        <>
          <p className="dim">
            Dari kunci publik saja, halaman ini tidak dapat memastikan bahwa kunci privatnya masih
            ada.{" "}
            <strong>Tanpa kunci privat itu, cadangan tidak dapat dibuka oleh siapa pun.</strong>
          </p>
          <label className="c">
            <input
              type="checkbox"
              checked={held}
              onChange={(event) => onHeld(event.target.checked)}
            />
            <span>Saya masih menyimpan kunci privatnya</span>
          </label>
        </>
      )}
    </>
  );
}

type KeyChoice = "keep" | "existing" | "new";

/** Key choices. A key already on the server is kept unless it is replaced on purpose. */
function KeyCard({
  current,
  disconnected,
  supported,
  choice,
  changes,
  locked,
  onChoice,
  children,
}: {
  /** Public key on the server; null = none yet. */
  current: string | null;
  /** That key belongs to a storage that has been disconnected. */
  disconnected: boolean;
  supported: boolean;
  choice: KeyChoice;
  /** Kunci yang dipakai akan berbeda dari yang sekarang. */
  changes: boolean;
  /** Pilihan lain belum ditawarkan: hasil penyimpanan sebelumnya belum pasti. */
  locked: boolean;
  onChoice: (choice: KeyChoice) => void;
  children: ReactNode;
}) {
  const { session, space } = useSession();
  const command = setupCommand(session.role, space?.id ?? "main");
  const options: { value: KeyChoice; label: string; note: ReactNode }[] = [
    {
      value: "existing",
      label:
        disconnected && current !== null
          ? "Pakai kunci lain yang Anda miliki"
          : "Pakai kunci yang sudah ada",
      note:
        current === null
          ? "Misalnya setelah pindah server, agar cadangan lama tetap dapat dibuka."
          : "Misalnya untuk membuka cadangan yang dibuat dengan kunci sebelumnya.",
    },
  ];
  const fresh = {
    value: "new" as const,
    label: "Buat kunci baru",
    note:
      current === null
        ? "Jika Anda belum pernah mengatur cadangan."
        : "Hanya jika kunci lama hilang atau diketahui orang lain.",
  };
  if (current === null && supported) options.unshift(fresh);
  if (current !== null) {
    options.unshift({
      value: "keep",
      label: disconnected ? "Gunakan kunci cadangan yang lama" : "Tetap memakai kunci saat ini",
      note: (
        <>
          {disconnected && "Cadangan lama hanya dapat dibuka dengan kunci ini. "}
          Kunci publik <span translate="no">{shortKey(current)}</span>
        </>
      ),
    });
    if (supported) options.push(fresh);
  }
  return (
    <Card
      title="Kunci cadangan"
      text="Cadangan dienkripsi. Hanya kunci privat yang dapat membukanya, dan hanya Anda yang memegangnya."
      footer={
        !supported && (
          <span>
            Peramban ini belum dapat membuat kunci baru. Perbarui peramban Anda, atau{" "}
            {command === null ? (
              "minta bantuan pengelola server."
            ) : (
              <>
                jalankan <code>{command}</code> di terminal server.
              </>
            )}
          </span>
        )
      }
    >
      <div className="picks" role="radiogroup" aria-label="Kunci cadangan">
        {options.map(({ value, label, note }) => (
          <label key={value}>
            <input
              type="radio"
              name="key"
              checked={choice === value}
              disabled={locked}
              onChange={() => onChoice(value)}
            />
            <span>
              {label} <span className="dim sm-t backup-note">{note}</span>
            </span>
          </label>
        ))}
      </div>
      {choice !== "keep" && (
        <div className="pad backup-replace">
          {changes && (
            <Notice
              status={current === null ? "off" : "warn"}
              title="Hanya satu kunci yang aktif pada satu waktu"
            >
              Cadangan baru memakai kunci yang dipilih di sini. Cadangan yang dibuat dengan kunci
              lain hanya dapat dibuka di panel selama kunci itu yang aktif, jadi simpan semua kunci
              privat Anda.
            </Notice>
          )}
          {children}
        </div>
      )}
    </Card>
  );
}

type Place = Pick<Configured, "endpointHost" | "bucket" | "region">;

/** Penyimpanan yang jawabannya tidak diterima: server mungkin sudah, atau masih akan, menyimpannya. */
type Lost = {
  /** Kunci publik yang dikirim; null = kuncinya tidak diubah. */
  sent: string | null;
  /** Penyimpanan yang dikirim, jika berbeda dari yang tercatat; null = tidak berbeda atau tidak diketahui. */
  place: Place | null;
  /** Keadaan server belum terbaca setelah jawabannya hilang. */
  unread: boolean;
  /** Date.now() saat mulai ditunggu. */
  since: number;
  /** Isian yang dikirim masih ada di halaman; false setelah halaman dimuat ulang atau ditinggalkan. */
  onPage: boolean;
};

/**
 * Setelah selama ini server pasti sudah selesai: systemd menghentikan proses agent paling lama setelah 15 menit
 * (RuntimeMaxSec di engine/systemd/shiplite-admin@.service).
 */
const SETTLED_MS = 16 * 60_000;

const samePlace = (a: Place, b: Place) =>
  a.endpointHost === b.endpointHost && a.bucket === b.bucket && a.region === b.region;

/** Perubahan yang ditunggu sudah tampak di server. */
function landed({ sent, place, unread }: Lost, status: Configured | null): boolean {
  if (unread || status === null) return false;
  return sent === null
    ? place !== null && samePlace(status, place)
    : sameKey(status.publicKey, sent);
}

/** Hanya kunci publik, supaya muat ulang tidak menghilangkan peringatannya. Kunci privat tidak pernah disimpan. */
const SENT_KEY = "shiplite:backup-key-sent";
/** Every space has its own storage and key. */
const sentKeyOf = (space: string) => {
  const name = space === "main" ? SENT_KEY : `${SENT_KEY}:${space}`;
  return {
    read(): string | null {
      try {
        const text = sessionStorage.getItem(name);
        return text !== null && isPublicKey(text) ? text : null;
      } catch {
        return null;
      }
    },
    write(publicKey: string | null): void {
      try {
        if (publicKey === null) sessionStorage.removeItem(name);
        else sessionStorage.setItem(name, publicKey);
      } catch {
        // Penyimpanan peramban diblokir: peringatannya hanya ada selama halaman terbuka.
      }
    },
  };
};

function LostNotice({
  lost,
  status,
  onCheck,
}: {
  lost: Lost;
  status: Configured | null;
  onCheck: () => void;
}) {
  const { sent, unread, onPage } = lost;
  if (landed(lost, status))
    return (
      <Notice
        status="ok"
        title={
          sent === null
            ? "Perubahan penyimpanan sudah tersimpan"
            : `Kunci ${shortKey(sent)} sudah aktif di server`
        }
        action={
          <Link className="btn sm" to="/backups">
            Buka Cadangan
          </Link>
        }
      >
        Perubahan telah tersimpan walaupun jawaban server tidak diterima.{" "}
        {sent !== null &&
          "Cadangan berikutnya hanya dapat dibuka dengan kunci privatnya, jadi pastikan kunci itu sudah Anda simpan."}
      </Notice>
    );
  return (
    <Notice
      status="warn"
      title="Hasil penyimpanan belum diketahui"
      action={
        <button type="button" className="btn sm" onClick={onCheck}>
          Periksa lagi
        </button>
      }
    >
      Jawaban server tidak diterima.{" "}
      {unread ? (
        "Keadaan server belum dapat dibaca."
      ) : status ? (
        <>
          Saat ini server memakai bucket {status.bucket} dan kunci{" "}
          <span translate="no">{shortKey(status.publicKey)}</span>, tetapi perubahan Anda mungkin
          masih diproses.
        </>
      ) : (
        "Saat ini cadangan belum diatur di server, tetapi perubahan Anda mungkin masih diproses."
      )}{" "}
      {sent !== null && (
        <strong>
          Jangan buang kunci privat untuk <span translate="no">{shortKey(sent)}</span>: server
          mungkin sudah atau akan memakainya.
        </strong>
      )}{" "}
      {onPage
        ? "Pilih Simpan sekali lagi dengan isian yang sama, atau periksa lagi."
        : "Masukkan kunci yang sama lalu simpan sekali lagi, atau periksa lagi."}{" "}
      Hasilnya pasti paling lama 16 menit setelah{" "}
      {onPage ? "penyimpanan dikirim" : "halaman ini dibuka"}.
    </Notice>
  );
}

/** Yang berbeda antara keadaan yang ditampilkan dan keadaan server sekarang; null = sama. */
function changeBetween(shown: Configured | null, now: Configured | null): string | null {
  if (now === null) return shown && "Cadangan tidak lagi diatur di server.";
  if (shown === null)
    return `Cadangan sudah diatur dari tempat lain, dengan kunci ${shortKey(now.publicKey)} dan bucket ${now.bucket}.`;
  const parts = [
    !sameKey(shown.publicKey, now.publicKey) &&
      `Kunci yang aktif sekarang ${shortKey(now.publicKey)}, bukan ${shortKey(shown.publicKey)} lagi.`,
    !samePlace(shown, now) &&
      `Penyimpanan berubah dari ${shown.bucket} di ${shown.endpointHost} (region ${shown.region}) menjadi ${now.bucket} di ${now.endpointHost} (region ${now.region}).`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : null;
}

const EMPTY = { endpoint: "", bucket: "", accessKeyId: "", secretAccessKey: "", region: "auto" };

/** Isian yang diketahui dari server. Kunci akses tidak pernah dikirim server, jadi harus diisi lagi. */
const fieldsOf = ({ endpointHost, bucket, region }: Place) => ({
  endpoint: `https://${endpointHost}`,
  bucket,
  region,
});

const keptKey = (status: BackupStatus): string | null =>
  status.configured ? null : (status.publicKey ?? null);

function StorageForm({
  status,
  kept,
  supported,
  reload,
}: {
  status: Configured | null;
  /** Public key of the disconnected storage; null = none. */
  kept: string | null;
  supported: boolean;
  reload: () => Promise<BackupStatus | null>;
}) {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const toast = useToast();
  const space = useSession().space?.id ?? "main";
  const sentKey = useMemo(() => sentKeyOf(space), [space]);
  const [storage, setStorage] = useState({ ...EMPTY, ...(status && fieldsOf(status)) });
  /** Tetap selama halaman terbuka, supaya bagiannya tidak menutup sendiri saat diketik. */
  const [regionShown] = useState(storage.region !== "auto");
  const [lost, setLost] = useState<Lost | null>(() => {
    const sent = sentKey.read();
    return sent === null
      ? null
      : { sent, place: null, unread: false, since: Date.now(), onPage: false };
  });
  const settled = lost !== null && landed(lost, status);
  const [choice, setChoice] = useState<KeyChoice>(() => {
    if (lost !== null && !settled) return "existing";
    return status || kept !== null ? "keep" : supported ? "new" : "existing";
  });
  const [ownedText, setOwnedText] = useState("");
  const [owned, setOwned] = useState<OwnedKey | null>(null);
  const [held, setHeld] = useState(false);
  const [keyProblem, setKeyProblem] = useState<string | null>(null);
  const [keys, setKeys] = useState<Keys | null>(null);
  const [saved, setSaved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Keadaan server sedang dibaca ulang sebelum dialog dibuka. */
  const checking = useRef(false);
  const [news, setNews] = useState<{ title: string; text: string } | null>(null);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Kunci yang belum utuh tidak ditegur selama masih diketik; Simpan yang menyebutkan masalahnya.
  useEffect(() => {
    let alive = true;
    setOwned(null);
    readBackupKey(ownedText).then(
      (key) => {
        if (alive) setOwned(key);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [ownedText]);

  const current = status?.publicKey ?? kept;
  // Simpanan yang belum pasti dapat tiba setelah simpanan berikutnya, jadi kuncinya tidak boleh diganti dahulu.
  const unknown = lost !== null && !settled;
  const locked = saving || unknown;
  /** Setelah dimuat ulang kunci yang dikirim tidak ada lagi di halaman dan harus dimasukkan kembali. */
  const typeable = !saving && (!unknown || !lost.onPage);
  useEffect(() => {
    if (settled) sentKey.write(null);
  }, [settled, sentKey]);
  useEffect(() => {
    if (!locked) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [locked]);
  /** Yang masih harus dilakukan sebelum Simpan dapat dipilih. */
  let missing: string | null = null;
  if (choice === "new" && !saved)
    missing = keys ? "Centang Sudah tersimpan untuk melanjutkan." : "Buat kunci untuk melanjutkan.";
  if (choice === "existing" && owned && !owned.proven && !held)
    missing = "Centang pernyataan tentang kunci privat untuk melanjutkan.";
  if (saving) missing = "Penyimpanan sedang diuji dan disimpan.";

  const field = (name: keyof typeof EMPTY) => ({
    value: storage[name],
    onChange: (event: { target: { value: string } }) => {
      setStorage({ ...storage, [name]: event.target.value });
      setProblem(null);
    },
    autoComplete: "off",
    autoCapitalize: "none",
    spellCheck: false,
  });

  /** null = tetap memakai kunci di server; undefined = belum lengkap, alasannya sudah ditampilkan. */
  const chosenKey = async (): Promise<string | null | undefined> => {
    if (choice === "keep") return null;
    if (choice === "new") return keys?.publicKey;
    try {
      const key = await readBackupKey(ownedText);
      if (unknown && lost.sent !== null && !sameKey(key.publicKey, lost.sent))
        throw new Error(
          `Selama hasilnya belum pasti, hanya kunci ${shortKey(lost.sent)} yang dapat disimpan lagi.`,
        );
      return key.proven || held ? key.publicKey : undefined;
    } catch (error) {
      setKeyProblem(errorText(error));
      return undefined;
    }
  };

  /** false = keadaan server berbeda dari yang ditampilkan atau tidak terbaca; alasannya sudah ditampilkan. */
  const unchanged = async (): Promise<boolean> => {
    const now = await reload();
    if (now === null) {
      setNews({
        title: "Keadaan server belum dapat dibaca",
        text: "Belum ada yang disimpan. Coba lagi setelah koneksi pulih.",
      });
      return false;
    }
    const fresh = now.configured ? now : null;
    const waited = lost && { ...lost, unread: false };
    if (waited) setLost(waited);
    const freshKept = keptKey(now);
    const change =
      status === null && fresh === null && kept !== freshKept
        ? "Kunci cadangan yang lama di server telah berganti."
        : changeBetween(status, fresh);
    if (change === null) return true;
    // Isian yang belum diubah pengguna mengikuti keadaan yang baru.
    const before = status ? fieldsOf(status) : null;
    if (before && fresh) {
      const after = fieldsOf(fresh);
      setStorage((typed) => ({
        ...typed,
        endpoint: typed.endpoint === before.endpoint ? after.endpoint : typed.endpoint,
        bucket: typed.bucket === before.bucket ? after.bucket : typed.bucket,
        region: typed.region === before.region ? after.region : typed.region,
      }));
    }
    if (fresh === null && freshKept === null && choice === "keep")
      setChoice(supported ? "new" : "existing");
    // Simpanan yang ditunggu ternyata sudah tiba: LostNotice yang menyebutkannya.
    if (waited && landed(waited, fresh)) return false;
    setNews({
      title: "Pengaturan cadangan telah berubah",
      text: `${change} Belum ada yang disimpan. Periksa isian dan pilihan kunci, lalu simpan lagi.`,
    });
    return false;
  };

  /** Baca ulang keadaan server untuk simpanan yang belum pasti. */
  const check = async () => {
    const now = await reload();
    if (lost === null) return;
    const next = { ...lost, unread: now === null };
    const fresh = now?.configured ? now : null;
    if (now === null || landed(next, fresh) || Date.now() - lost.since < SETTLED_MS)
      return setLost(next);
    // Server pasti sudah selesai, jadi keadaan yang terbaca adalah hasilnya.
    setLost(null);
    sentKey.write(null);
    const state = fresh
      ? `Server memakai kunci ${shortKey(fresh.publicKey)} dan bucket ${fresh.bucket}.`
      : "Cadangan belum diatur di server.";
    setNews(
      lost.sent === null && lost.place === null
        ? {
            title: "Kunci akses yang baru belum tentu tersimpan",
            text: `${state} Simpan sekali lagi untuk memastikannya.`,
          }
        : { title: "Perubahan tidak tersimpan", text: `${state} Anda dapat menyimpan lagi.` },
    );
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (missing !== null || checking.current) return;
    setNews(null);
    const wrong = problemIn(storage);
    setProblem(wrong);
    if (wrong !== null) return;
    checking.current = true;
    let chosen: string | null | undefined;
    try {
      chosen = await chosenKey();
      if (chosen === undefined || !(await unchanged()) || !alive.current) return;
    } finally {
      checking.current = false;
    }
    // Kunci yang sama tidak dikirim, supaya simpanan yang terlambat tidak memasangnya kembali.
    const publicKey = chosen === null || sameKey(chosen, current) ? null : chosen;
    const moved =
      status !== null &&
      (status.bucket !== storage.bucket.trim() ||
        status.endpointHost !== endpointHost(storage.endpoint));
    confirm({
      title: status ? "Ubah penyimpanan cadangan?" : "Aktifkan cadangan?",
      text: [
        "Koneksi diuji lebih dahulu dengan satu berkas kecil. Jika ujinya gagal, tidak ada yang berubah.",
        moved &&
          "Cadangan lama tetap berada di penyimpanan lama dan tidak lagi tampil di panel; cadangan berikutnya dikirim ke penyimpanan baru.",
        publicKey !== null &&
          (current === null
            ? `Kunci ${shortKey(publicKey)} dipakai untuk cadangan berikutnya.`
            : `Kunci ${shortKey(publicKey)} dipakai untuk cadangan berikutnya; cadangan yang sudah ada tetap memerlukan kunci lama (${shortKey(current)}), jadi jangan buang kunci privatnya.`),
      ]
        .filter(Boolean)
        .join(" "),
      action: "Uji dan simpan",
      code: true,
      run: async ({ code }) => {
        setSaving(true);
        // Sebelum dikirim: halaman dapat dimuat ulang selagi menunggu jawabannya.
        if (publicKey !== null) sentKey.write(publicKey);
        try {
          await saveBackupStorage({ storage, publicKey, code });
        } catch (error) {
          // Kunci yang ditampilkan harus yang benar-benar aktif sebelum pilihan lain ditawarkan.
          const now = await reload();
          if (!answerLost(error)) {
            // Penolakan ini tidak membuktikan nasib simpanan sebelumnya.
            if (!unknown) sentKey.write(null);
            if (!(error instanceof ApiError && error.status === 424 && now?.configured))
              throw error;
            throw new Error(
              `${error.message.replace(/\.$/, "")}. Kunci yang aktif saat ini: ${shortKey(now.publicKey)}`,
            );
          }
          const place = {
            endpointHost: endpointHost(storage.endpoint) ?? "",
            bucket: storage.bucket.trim(),
            region: storage.region.trim() || "auto",
          };
          if (alive.current)
            setLost({
              sent: publicKey,
              place: status && samePlace(status, place) ? null : place,
              unread: now === null,
              since: Date.now(),
              onPage: true,
            });
          else
            toast.show({
              tone: "bad",
              title: "Hasil penyimpanan belum diketahui",
              description: `Jawaban server tidak diterima. ${publicKey !== null ? `Kunci privat untuk ${shortKey(publicKey)} harus tetap disimpan. ` : ""}Periksa kunci yang aktif di Penyimpanan cadangan.`,
            });
          return;
        } finally {
          setSaving(false);
        }
        setLost(null);
        sentKey.write(null);
        // Sudah dipakai: kunci tidak menunggu halaman benar-benar berganti.
        setOwnedText("");
        setKeys(null);
        setSaved(false);
        setStorage({ ...storage, secretAccessKey: "" });
        toast.show({
          tone: "ok",
          title: "Penyimpanan cadangan telah disimpan",
          description: status ? undefined : "Buat cadangan pertama dengan Cadangkan sekarang.",
        });
        // Pengguna mungkin sudah membuka halaman lain selama menunggu.
        if (alive.current) navigate("/backups");
      },
    });
  };

  return (
    <form noValidate onSubmit={submit}>
      <Card pad>
        <Field label="Endpoint" hint="Alamat https dari layanan penyimpanan, tanpa nama bucket.">
          <input type="url" placeholder="https://…" {...field("endpoint")} />
        </Field>
        <details className="backup-providers">
          <summary>Contoh untuk R2, B2, AWS S3, dan MinIO</summary>
          <dl className="facts">
            {PROVIDERS.map(({ name, endpoint, region }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>
                  <code>{endpoint}</code>
                  <br />
                  <span className="dim">Region {region}</span>
                </dd>
              </div>
            ))}
          </dl>
        </details>
        <details className="backup-providers">
          <summary>Cara membuat bucket dan kunci akses di Cloudflare R2</summary>
          <R2Guide />
        </details>
        <Field label="Bucket">
          <input type="text" {...field("bucket")} />
        </Field>
        <div className="pair">
          <Field label="Access Key ID">
            <input type="text" {...field("accessKeyId")} />
          </Field>
          <Field label="Secret Access Key">
            <input type="password" {...field("secretAccessKey")} autoComplete="new-password" />
          </Field>
        </div>
        <p className="dim sm-t backup-hint">
          {status
            ? "Kunci akses yang tersimpan tidak ditampilkan. Isi kembali untuk menyimpan perubahan."
            : "Buat kunci akses dengan izin baca dan tulis, khusus untuk bucket ini."}
        </p>
        <details open={regionShown}>
          <summary>Pengaturan lanjutan</summary>
          <Field
            label="Region"
            hint="Biarkan auto untuk Cloudflare R2. Backblaze B2 dan AWS S3 memerlukan region yang tertulis pada alamat endpoint."
          >
            <input type="text" {...field("region")} />
          </Field>
        </details>
      </Card>
      <KeyCard
        current={current}
        disconnected={status === null}
        supported={supported}
        choice={choice}
        changes={choice === "new" ? current !== null : !sameKey(owned?.publicKey ?? null, current)}
        locked={locked}
        onChoice={(next) => {
          // Kunci dari pilihan sebelumnya tidak ditinggalkan di halaman.
          setChoice(next);
          setKeys(null);
          setSaved(false);
          setOwnedText("");
          setHeld(false);
          setKeyProblem(null);
          setLost(null);
          setNews(null);
        }}
      >
        {choice === "new" ? (
          <NewKey keys={keys} saved={saved} onKeys={setKeys} onSaved={setSaved} />
        ) : (
          <ExistingKey
            current={current}
            disconnected={status === null}
            supported={supported}
            text={ownedText}
            read={owned}
            held={held}
            problem={keyProblem}
            locked={!typeable}
            onText={(text) => {
              setOwnedText(text);
              setHeld(false);
              setKeyProblem(null);
            }}
            onHeld={setHeld}
            onProblem={(error) => setKeyProblem(errorText(error))}
          />
        )}
      </KeyCard>
      <div className="backup-end">
        {lost && <LostNotice lost={lost} status={status} onCheck={() => void check()} />}
        {news && (
          <Notice status="warn" title={news.title}>
            {news.text}
          </Notice>
        )}
        {problem !== null && (
          <Notice status="bad" title="Periksa kembali isian Anda">
            {problem}
          </Notice>
        )}
        <div className="acts">
          {missing !== null && <p className="dim">{missing}</p>}
          <Link className="btn" to="/connections/backups">
            Batal
          </Link>
          <button type="submit" className="btn go" disabled={missing !== null}>
            Simpan
          </button>
        </div>
      </div>
    </form>
  );
}

export function BackupStoragePage() {
  const { status, error, reload } = useBackupStatus();
  const supported = useKeySupport();
  const connection = useLive(getConnections, null);
  const { test, remove, reasonOf } = useAccounts(() => {
    void reload();
    connection.reload();
  });
  const row = connection.data?.storage;
  // The row is there from the start: reading every account can take seconds, and the form must not move meanwhile.
  const words: Words =
    row && row.state !== "none"
      ? connectionWords("storage", row, reasonOf("storage", row.lastTest))
      : {
          status: "off",
          label: "Tersimpan",
          text:
            connection.error === null
              ? "Memuat hasil tes terakhir…"
              : "Hasil tes terakhir tidak dapat dibaca.",
        };
  const ready = status !== null && supported !== null;
  return (
    <div className="wiz">
      <Crumb to="/connections/backups" label="Sambungan" current="Penyimpanan cadangan" />
      <PageHead
        title="Penyimpanan cadangan"
        text="Mendukung Cloudflare R2, Backblaze B2, AWS S3, MinIO, dan layanan lain yang kompatibel dengan S3."
      />
      {error !== null && (
        <RetryNotice title="Pengaturan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!ready && error === null && <p className="page-state">Memuat…</p>}
      {ready && status.configured && (
        <Card>
          <ul className="list">
            <ConnectionRow mark="storage" name={ACCOUNT.storage} words={words}>
              <TestButton kind="storage" onTest={test} />
              <RemoveButton kind="storage" onRemove={remove} />
            </ConnectionRow>
          </ul>
        </Card>
      )}
      {ready && (
        <StorageForm
          status={status.configured ? status : null}
          kept={keptKey(status)}
          supported={supported}
          reload={reload}
        />
      )}
    </div>
  );
}
