import { useState } from "react";
import {
  addUser,
  getUsers,
  type PanelUser,
  removeUser,
  resetUser,
  type SetupCode,
} from "../../api";
import { dateTime } from "../../format";
import { useToast } from "../../toast";
import { Card, Field, Pill } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { Dialog, useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";

/** Sama dengan USERNAME_RE dan BAD_USERNAME di server. */
const USERNAME = /^[A-Za-z0-9._-]{3,32}$/;
const BAD_USERNAME =
  "Nama pengguna terdiri dari 3–32 huruf, angka, titik, garis bawah, atau tanda hubung.";

/** `added`: pengguna baru, yang belum ada di daftar. */
type Issued = SetupCode & { username: string; added: boolean };

/** `me` = nama pengguna yang sedang masuk. */
export function UsersTab({ me }: { me: string }) {
  const { data, error, reload } = useLive(getUsers, null);
  const [adding, setAdding] = useState(false);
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

  const reset = ({ id, username }: PanelUser) =>
    confirm({
      title: `Atur ulang ${username}?`,
      text: "Kata sandi dan 2FA lama tidak berlaku setelah kode baru digunakan.",
      action: "Buat kode",
      code: true,
      run: async ({ code }) => {
        const created = await resetUser(id, code);
        // Dialog ini harus tertutup dulu; membuka yang berikutnya di sini akan ikut ditutupnya.
        setTimeout(() => setIssued({ ...created, username, added: false }));
      },
    });
  const remove = ({ id, username }: PanelUser) =>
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

  return (
    <>
      <Card
        title="Pengguna"
        text="Semua pengguna memiliki akses penuh."
        actions={
          <button type="button" className="btn go" onClick={() => setAdding(true)}>
            Tambah pengguna
          </button>
        }
        footer={
          data.length === 1 ? (
            <span>Pengguna terakhir tidak dapat dihapus, agar panel selalu dapat dibuka.</span>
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
            const { id, username, createdAt } = user;
            const mine = username === me;
            return (
              <li key={id}>
                <div>
                  <strong>
                    {username} {mine && <span className="dim">(Anda)</span>}
                  </strong>
                  <p className="dim sm-t">Ditambahkan {dateTime(createdAt)}</p>
                </div>
                {mine && <Pill status="ok">Sedang masuk</Pill>}
                <div className="acts">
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
      {adding && (
        <AddDialog
          onClose={() => setAdding(false)}
          onAdded={(created) => setTimeout(() => setIssued(created))}
        />
      )}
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
