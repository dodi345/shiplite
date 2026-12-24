import { type FormEvent, type ReactNode, useCallback, useState } from "react";
import { useNavigate } from "react-router";
import {
  type DatabaseSecret,
  type DatabaseView,
  forgetDatabase,
  getDatabases,
  getDoors,
  limitDatabase,
  removeDatabase,
  revealDatabase,
} from "../../api";
import { sentence } from "../../format";
import {
  appsOf,
  LAPTOP_PORT,
  limitHint,
  MAX_CONNECTIONS,
  tunnelCommand,
} from "../../lib/database-words";
import { useSession } from "../../session";
import { useToast } from "../../toast";
import { Card, Field, Notice, Spinner } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { Dialog, useConfirm } from "../../ui/dialog";
import { FormDialog } from "../../ui/form-dialog";
import { problemText, useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { capital, ENGINE_LABELS } from "./parts";

export function SettingsTab({
  database,
  busy,
  reload,
}: {
  database: DatabaseView;
  /** It is being removed. */
  busy: boolean;
  reload: () => void;
}) {
  const manager = useSession().session.role === "manager";
  return (
    <>
      <Address database={database} />
      {database.local && <Laptop database={database} manager={manager} />}
      {manager && database.connectionLimit !== null && (
        <Limit key={database.connectionLimit} database={database} onSaved={reload} />
      )}
      <Remove database={database} busy={busy} />
    </>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const TLS = {
  off: "Tidak dipakai",
  verify: "Wajib, sertifikat diperiksa",
  unverified: "Wajib, sertifikat tidak diperiksa",
};

function Address({ database }: { database: DatabaseView }) {
  const [asking, setAsking] = useState(false);
  /** Only while its dialog is open. */
  const [secret, setSecret] = useState<DatabaseSecret | null>(null);
  return (
    <Card
      title="Alamat"
      text="Aplikasi yang terhubung sudah menerima alamat ini di variabelnya."
      actions={
        <button type="button" className="btn sm" onClick={() => setAsking(true)}>
          Tampilkan alamat
        </button>
      }
      pad
    >
      <Facts
        rows={[
          ["Jenis", ENGINE_LABELS[database.engine]],
          ["Alamat server", database.host],
          ["Port", database.port],
          ["Nama database", database.database],
          ["Pengguna", database.user],
          ["Kata sandi", "Disembunyikan"],
          ...(database.local ? [] : [["Enkripsi", TLS[database.tls]] as [string, string]]),
        ]}
      />
      {asking && (
        <FormDialog
          title="Tampilkan alamat"
          text="Alamat ini memuat kata sandi. Pembukaannya dicatat di Aktivitas."
          action="Tampilkan alamat"
          code
          run={async ({ code, signal }) => {
            const answer = await revealDatabase(database.id, code);
            if (!signal.aborted) setSecret(answer);
          }}
          onClose={() => setAsking(false)}
        />
      )}
      {secret && <SecretDialog secret={secret} onClose={() => setSecret(null)} />}
    </Card>
  );
}

function SecretDialog({ secret, onClose }: { secret: DatabaseSecret; onClose: () => void }) {
  const rows: [string, string][] = [
    ["Alamat lengkap", secret.url],
    ["Pengguna", secret.user],
    ["Kata sandi", secret.password],
  ];
  return (
    <Dialog
      title="Alamat database"
      onClose={onClose}
      keepOpen
      actions={
        <button type="button" className="btn go" onClick={onClose}>
          Selesai
        </button>
      }
    >
      <p className="dim">Siapa pun yang memilikinya dapat membuka isi database.</p>
      {rows.map(([name, value]) => (
        <div key={name} className="db-secret">
          <h3>{name}</h3>
          <div className="command">
            <code translate="no">{value}</code>
            <CopyButton what={name} value={value} />
          </div>
        </div>
      ))}
    </Dialog>
  );
}

const nobody = async () => null;

function Laptop({ database, manager }: { database: DatabaseView; manager: boolean }) {
  // Only managers may read the address of the server.
  const { data: doors } = useLive(manager ? getDoors : nobody, null);
  const command = tunnelCommand(database, doors?.ip ?? null);
  return (
    <Card
      title="Buka dari laptop"
      text="Untuk TablePlus, DBeaver, dan aplikasi sejenis. Memerlukan akses SSH ke server."
      pad
    >
      <p>1. Jalankan perintah berikut di laptop, lalu biarkan terminalnya terbuka.</p>
      <div className="command">
        <code>{command}</code>
        <CopyButton what="Perintah SSH" value={command} />
      </div>
      <p className="dim">
        Ganti {doors?.ip ? "<pengguna>" : "<pengguna> dan <ip-server>"} dengan yang biasa Anda
        gunakan untuk SSH.
      </p>
      <p className="db-step">
        2. Buat koneksi baru di TablePlus atau DBeaver dengan isian berikut.
      </p>
      <Facts
        rows={[
          ["Jenis", ENGINE_LABELS[database.engine]],
          ["Host", "127.0.0.1"],
          ["Port", LAPTOP_PORT[database.engine]],
          ["Database", database.database],
          ["Pengguna", database.user],
          ["Kata sandi", "Dari Tampilkan alamat"],
        ]}
      />
    </Card>
  );
}

function Limit({ database, onSaved }: { database: DatabaseView; onSaved: () => void }) {
  const [typed, setTyped] = useState(String(database.connectionLimit));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<ReactNode>(null);
  const toast = useToast();
  const { data } = useLive(getDatabases, null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const limit = Number(typed);
    if (!/^\d+$/.test(typed.trim()) || limit < 1 || limit > MAX_CONNECTIONS)
      return setProblem(`Batas koneksi harus 1 sampai ${MAX_CONNECTIONS}.`);
    setProblem(null);
    setSaving(true);
    try {
      await limitDatabase(database.id, limit);
      toast.show({ tone: "ok", title: `Batas koneksi ${database.name} menjadi ${limit}` });
      onSaved();
    } catch (error) {
      setProblem(problemText(error));
    }
    setSaving(false);
  };
  return (
    <Card title="Batas koneksi" pad>
      <form onSubmit={save} noValidate>
        <Field label="Koneksi sekaligus" hint={limitHint(database, data?.services ?? null)}>
          <input
            className="db-limit"
            inputMode="numeric"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setProblem(null);
            }}
            autoComplete="off"
            aria-invalid={problem !== null}
          />
        </Field>
        <p className="err" role="alert">
          {problem}
        </p>
        <div className="acts db-save">
          <button
            type="submit"
            className="btn"
            aria-disabled={saving || typed.trim() === String(database.connectionLimit)}
          >
            {saving && <Spinner />}
            Simpan
          </button>
        </div>
      </form>
    </Card>
  );
}

/** The dialogs that take a database off the list, for one in use and for one that the server refused to drop. */
function useRemoval({ id, name, removalProblem }: DatabaseView) {
  const confirm = useConfirm();
  const { begin } = useJob();
  const navigate = useNavigate();
  const toast = useToast();
  const marked = removalProblem !== undefined;
  const leave = useCallback(() => {
    if (window.location.pathname.startsWith(`/databases/${id}`)) navigate("/databases");
  }, [id, navigate]);
  const remove = () =>
    confirm({
      title: `Hapus database ${name}?`,
      text: "Seluruh isinya dihapus. Database ini belum dicadangkan, jadi isinya tidak dapat dikembalikan.",
      action: "Hapus database",
      danger: true,
      typeName: name,
      code: true,
      run: async ({ code }) => {
        await begin(removeDatabase(id, name, code), (job) => {
          if (job.status === "ok") leave();
        });
      },
    });
  const forget = () =>
    confirm({
      title: `${marked ? "Lupakan" : "Lepaskan"} ${name}?`,
      text: marked
        ? "Hanya catatannya di Shiplite yang dihapus. Database dan penggunanya dapat tetap ada di server, tetapi tidak dikelola lagi dari sini."
        : "Hanya catatannya di Shiplite yang dihapus. Database dan isinya tidak berubah.",
      action: marked ? "Lupakan" : "Lepaskan",
      danger: marked,
      run: async () => {
        const { note } = await forgetDatabase(id);
        toast.show({
          // Something stays that nobody looks after: shown longer.
          tone: note === undefined ? "ok" : "warn",
          title: `${name} ${marked ? "dilupakan" : "dilepaskan dari Shiplite"}`,
          ...(note !== undefined && { description: note }),
        });
        leave();
      },
    });
  return { remove, forget };
}

/** All that is left for a database that had to go and is still there. */
export function FailedRemoval({ database, busy }: { database: DatabaseView; busy: boolean }) {
  const { remove, forget } = useRemoval(database);
  // The server refuses both while an app is linked.
  const used = database.links.length > 0;
  return (
    <Notice
      status="bad"
      title="Database gagal dihapus"
      action={
        <div className="acts">
          <button type="button" className="btn sm" disabled={used || busy} onClick={forget}>
            Lupakan
          </button>
          {database.origin === "created" && (
            <button type="button" className="btn sm risk" disabled={used || busy} onClick={remove}>
              Hapus lagi
            </button>
          )}
        </div>
      }
    >
      {sentence(capital(database.removalProblem ?? null))}{" "}
      {used
        ? `Masih dipakai ${appsOf(database)}. Lepas dahulu di bawah ini.`
        : "Database ini tidak dapat dipakai lagi."}
    </Notice>
  );
}

function Remove({ database, busy }: { database: DatabaseView; busy: boolean }) {
  const { links, origin } = database;
  const { remove, forget } = useRemoval(database);
  const used = links.length > 0;
  const created = origin === "created";
  return (
    <Card
      title={created ? "Hapus database" : "Lepaskan dari Shiplite"}
      footer={
        <>
          <span>
            {used
              ? `Masih dipakai ${appsOf(database)}. Lepas dahulu di Ringkasan.`
              : created
                ? "Isi yang dihapus tidak dapat dikembalikan."
                : "Dapat dihubungkan lagi kapan saja."}
          </span>
          <button
            type="button"
            className="btn sm risk"
            disabled={used || busy}
            onClick={created ? remove : forget}
          >
            {created ? "Hapus" : "Lepaskan"}
          </button>
        </>
      }
      pad
    >
      <p>
        {created
          ? "Database beserta seluruh isinya dihapus dari server."
          : "Shiplite berhenti mencatat database ini. Database dan isinya tidak berubah."}
      </p>
    </Card>
  );
}
