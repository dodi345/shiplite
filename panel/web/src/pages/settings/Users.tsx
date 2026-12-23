import { useCallback, useState } from "react";
import { Link } from "react-router";
import {
  addUser,
  getSpaces,
  getUsers,
  type PanelUser,
  removeUser,
  resetUser,
  type SetupCode,
  type SpaceList,
  type SpaceMember,
  saveRole,
} from "../../api";
import { dateTime } from "../../format";
import { joinWords } from "../../lib/runtime-rules";
import { useSession } from "../../session";
import { useToast } from "../../toast";
import { Card, Field, Pill } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { Dialog, useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

/** Sama dengan USERNAME_RE dan BAD_USERNAME di server. */
export const USERNAME = /^[A-Za-z0-9._-]{3,32}$/;
export const BAD_USERNAME =
  "Nama pengguna terdiri dari 3–32 huruf, angka, titik, garis bawah, atau tanda hubung.";

/** `added`: pengguna baru, yang belum ada di daftar. */
type Issued = SetupCode & { username: string; added: boolean };

const ROLE_WORDS = { manager: "Pengelola server", member: "Anggota" };

/** With several accounts also the role, and on a shared server the spaces; `role` null = not known, or a single account. */
type Row = PanelUser & {
  role: SpaceMember["role"] | null;
  spaces: { id: string; name: string }[];
  /** Spaces that would have no member left. Not the main one: there is nothing to choose for it. */
  emptied: { id: string; name: string }[];
};

async function readUsers(shared: boolean): Promise<Row[]> {
  const users = await getUsers();
  // Before sharing the roles can be put right already; without them the page is as it was.
  let list: SpaceList | null = null;
  if (shared) list = await getSpaces();
  else if (users.length > 1) list = await getSpaces().catch(() => null);
  return users.map((user) => {
    const spaces = list?.spaces.filter(({ members }) => members.some(({ id }) => id === user.id));
    const account = [
      ...(list?.withoutSpace ?? []),
      ...(spaces?.flatMap(({ members }) => members) ?? []),
    ].find(({ id }) => id === user.id);
    return {
      ...user,
      role: account?.role ?? null,
      spaces: spaces?.map(({ id, name }) => ({ id, name })) ?? [],
      emptied:
        spaces
          ?.filter(({ id, members }) => id !== "main" && members.length === 1)
          .map(({ id, name }) => ({ id, name })) ?? [],
    };
  });
}

/** `me` = nama pengguna yang sedang masuk. */
export function UsersTab({ me }: { me: string }) {
  const { shared } = useSession().session;
  const { data, error, reload } = useLive(
    useCallback(() => readUsers(shared), [shared]),
    null,
  );
  const [adding, setAdding] = useState(false);
  const [last, setLast] = useState<Row | null>(null);
  /** Hanya di sini, dan hilang bersama dialognya. */
  const [issued, setIssued] = useState<Issued | null>(null);
  const confirm = useConfirm();
  const toast = useToast();

  if (!data)
    return error === null ? (
      <p className="page-state">Memuat…</p>
    ) : (
      <div className="tab-notice">
        <RetryNotice title="Daftar pengguna tidak dapat dimuat" reason={error} onRetry={reload} />
      </div>
    );

  const reset = ({ id, username }: Row) =>
    confirm({
      title: `Atur ulang ${username}?`,
      text: `Kata sandi dan 2FA lama tidak berlaku setelah kode baru digunakan.${
        shared ? " Semua ruangnya mendapat pemberitahuan." : ""
      }`,
      action: "Buat kode",
      code: true,
      run: async ({ code }) => {
        const created = await resetUser(id, code);
        // Dialog ini harus tertutup dulu; membuka yang berikutnya di sini akan ikut ditutupnya.
        setTimeout(() => setIssued({ ...created, username, added: false }));
      },
    });
  const remove = (user: Row) => {
    const { id, username, emptied } = user;
    // The server refuses it; what happens to those spaces is chosen on their pages.
    if (emptied.length > 0) return setLast(user);
    confirm({
      title: `Hapus ${username}?`,
      text: "Semua sesi pengguna ini akan langsung diakhiri.",
      action: "Hapus pengguna",
      danger: true,
      code: true,
      run: async ({ code }) => {
        await removeUser(id, code);
        toast.show({ tone: "ok", title: `${username} telah dihapus` });
        reload();
      },
    });
  };

  const changeRole = ({ id, username, role }: Row) => {
    const next = role === "manager" ? "member" : "manager";
    confirm({
      title:
        next === "member"
          ? `Jadikan ${username} anggota?`
          : `Jadikan ${username} pengelola server?`,
      text:
        next === "member"
          ? shared
            ? `${username} tidak lagi dapat mengurus ruang, runtime, dan akses panel. Aplikasi di ruangnya tetap dapat dibuka.`
            : `${username} tidak lagi dapat mengurus pengguna, runtime, dan akses panel. Aplikasinya tetap dapat dibuka.`
          : `${username} dapat mengurus ${shared ? "semua ruang, anggota, jatah" : "pengguna"}, runtime, dan akses panel.`,
      action: next === "member" ? "Jadikan anggota" : "Jadikan pengelola",
      code: true,
      run: async ({ code }) => {
        await saveRole(id, next, code);
        toast.show({ tone: "ok", title: `Peran ${username} telah diubah` });
        reload();
      },
    });
  };

  const where = ({ createdAt, spaces }: Row) => {
    if (!shared) return `ditambahkan ${dateTime(createdAt)}`;
    return spaces.length === 0
      ? "tanpa ruang"
      : `ruang ${joinWords(spaces.map(({ name }) => name))}`;
  };

  return (
    <>
      <Card
        title="Pengguna"
        text={
          shared
            ? "Pengelola mengurus server. Anggota hanya mengurus ruangnya sendiri."
            : data.some(({ role }) => role !== null)
              ? "Pengelola mengurus server. Anggota hanya mengurus aplikasi."
              : data.length === 1
                ? "Semua pengguna memiliki akses penuh."
                : undefined
        }
        actions={
          shared ? (
            <Link className="btn" to="/spaces">
              Kelola ruang
            </Link>
          ) : (
            <button type="button" className="btn go" onClick={() => setAdding(true)}>
              Tambah pengguna
            </button>
          )
        }
        footer={
          data.length === 1 ? (
            <span>Pengguna terakhir tidak dapat dihapus, agar panel selalu dapat dibuka.</span>
          ) : shared ? (
            <span>Pengguna baru ditambahkan dari halaman ruangnya.</span>
          ) : (
            <span>Akun Anda sendiri hanya dapat dihapus oleh pengguna lain.</span>
          )
        }
      >
        {error !== null && (
          <div className="pad">
            <RetryNotice title="Daftar tidak dapat diperbarui" reason={error} onRetry={reload} />
          </div>
        )}
        <ul className="list">
          {data.map((user) => {
            const { id, username, createdAt, role } = user;
            const mine = username === me;
            return (
              <li key={id}>
                <div>
                  <strong>
                    {username} {mine && <span className="dim">(Anda)</span>}
                  </strong>
                  <p className="dim sm-t">
                    {role === null
                      ? `Ditambahkan ${dateTime(createdAt)}`
                      : `${ROLE_WORDS[role]}, ${where(user)}`}
                  </p>
                </div>
                {mine && <Pill status="ok">Sedang masuk</Pill>}
                <div className="acts">
                  {!mine && role !== null && (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={`Ubah peran ${username}`}
                      onClick={() => changeRole(user)}
                    >
                      Ubah peran
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`Atur ulang ${username}`}
                    onClick={() => reset(user)}
                  >
                    Atur ulang
                  </button>
                  {!mine && (
                    <button
                      type="button"
                      className="btn sm risk"
                      aria-label={`Hapus ${username}`}
                      onClick={() => remove(user)}
                    >
                      Hapus
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </Card>
      {!shared && (
        <Card
          title="Berbagi server"
          text="Teman Anda memasang aplikasinya sendiri di sini, terpisah dari milik Anda."
          actions={
            <Link className="btn" to="/spaces/share">
              Pakai server ini bersama
            </Link>
          }
        />
      )}
      {adding && (
        <AddDialog
          onClose={() => setAdding(false)}
          onAdded={(created) => setTimeout(() => setIssued(created))}
        />
      )}
      {last && <LastMemberDialog user={last} onClose={() => setLast(null)} />}
      {issued && (
        <CodeDialog
          issued={issued}
          onClose={() => {
            setIssued(null);
            reload();
          }}
        />
      )}
    </>
  );
}

/** Before any code is asked for: this account cannot be deleted yet. */
function LastMemberDialog({ user, onClose }: { user: Row; onClose: () => void }) {
  const { username, emptied } = user;
  return (
    <Dialog
      title={`${username} belum dapat dihapus`}
      onClose={onClose}
      actions={
        <button type="button" className="btn" onClick={onClose}>
          Tutup
        </button>
      }
    >
      <p className="dim">
        {username} adalah anggota terakhir {joinWords(emptied.map(({ name }) => name))}. Keluarkan{" "}
        {username} dari halaman ruangnya, dan pilih apa yang terjadi dengan aplikasinya.
      </p>
      <ul className="last-spaces">
        {emptied.map(({ id, name }) => (
          <li key={id}>
            <Link className="btn sm" to={`/spaces/${id}`}>
              Buka {name}
            </Link>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

function AddDialog({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (created: Issued) => void;
}) {
  const [name, setName] = useState("");
  const username = name.trim();
  return (
    <FormDialog
      title="Tambah pengguna"
      text="Pengguna baru memilih kata sandi dan memasang 2FA sendiri dengan kode yang Anda berikan."
      action="Buat kode"
      code
      check={() => {
        if (!USERNAME.test(username)) throw new FieldProblem("username", BAD_USERNAME);
      }}
      run={async ({ code }) => {
        onAdded({ ...(await addUser(username, code)), username, added: true });
      }}
      onClose={onClose}
    >
      {(field) => (
        <Field label="Nama pengguna">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={32}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            {...field("username")}
          />
        </Field>
      )}
    </FormDialog>
  );
}

/** Kode penyiapan hanya tampil sekali, jadi klik di luar tidak menutup dialognya. */
function CodeDialog({ issued, onClose }: { issued: Issued; onClose: () => void }) {
  const { username, code, expiresAt, added } = issued;
  const { origin, hostname } = window.location;
  // Melalui terowongan SSH alamatnya hanya berlaku di komputer ini.
  const address = /^(localhost|127\.0\.0\.1)$/.test(hostname) ? null : `${origin}/setup`;
  return (
    <Dialog
      title={`Kode untuk ${username}`}
      keepOpen
      onClose={onClose}
      actions={
        <button type="button" className="btn go" onClick={onClose}>
          Sudah saya salin
        </button>
      }
    >
      <p className="dim">
        Berlaku untuk satu kali penggunaan sampai {dateTime(expiresAt)}. Kirimkan bersama alamat
        panel.
      </p>
      <div className="command">
        <code className="setup-code">{code}</code>
        <CopyButton what="Kode" value={code} />
      </div>
      {address && (
        <div className="command">
          <code>{address}</code>
          <CopyButton what="Alamat" value={address} />
        </div>
      )}
      <p className="dim">
        Kode ini tidak dapat ditampilkan lagi setelah dialog ditutup.
        {added && ` ${username} tampil di daftar setelah menyelesaikan penyiapannya.`}
      </p>
    </Dialog>
  );
}
