import { useState } from "react";
import { type DeployKey, rotateKey } from "../api";
import { answerLost } from "../lib/backup-outcome";
import { addressProblem } from "../lib/manifest";
import { Field, Notice } from "./controls";
import { CopyButton } from "./copy";
import { FormDialog } from "./form-dialog";

/**
 * Ganti kunci deployment. Tidak dapat ditutup selama permintaannya berjalan, karena kuncinya hanya dikirim sekali.
 * `onBusy`: selama itu. `onLost`: jawabannya tidak diterima, jadi kunci lama mungkin sudah diganti.
 */
export function RotateKeyDialog({
  app,
  bound = false,
  title = `Buat kunci deployment baru untuk ${app}?`,
  action = "Buat kunci baru",
  onKey,
  onBusy,
  onLost,
  onClose,
}: {
  app: string;
  /** The server stores the new key at GitHub itself; nothing is shown. */
  bound?: boolean;
  title?: string;
  action?: string;
  onKey: (key: DeployKey) => void;
  onBusy?: (busy: boolean) => void;
  onLost?: () => void;
  onClose: () => void;
}) {
  return (
    <FormDialog
      title={title}
      text={
        bound
          ? "Kunci lama langsung tidak berlaku. Secret di GitHub diperbarui secara otomatis, jadi tidak ada yang perlu disalin."
          : "Kunci lama langsung tidak berlaku. Deployment akan gagal hingga DEPLOY_SSH_KEY di GitHub diperbarui."
      }
      action={action}
      busyText={
        bound
          ? "Membuat kunci dan memperbarui secret di GitHub…"
          : "Membuat kunci. Tunggu sebentar, kunci hanya ditampilkan sekali."
      }
      code
      hold
      run={async ({ code }) => {
        onBusy?.(true);
        try {
          onKey(await rotateKey(app, code));
        } catch (error) {
          if (!answerLost(error)) throw error;
          onLost?.();
          throw new Error(
            "Jawaban server tidak diterima. Kunci lama mungkin sudah tidak berlaku. Masukkan kode 2FA yang baru untuk membuat kunci lagi.",
          );
        } finally {
          onBusy?.(false);
        }
      }}
      onClose={onClose}
    />
  );
}

/**
 * Three GitHub secrets from a newly made key. The key exists only in the memory of the page that shows it. Without
 * `privateKey` (app bound to a repository) there is nothing to copy.
 */
export function DeploySecrets({ deployKey }: { deployKey: DeployKey }) {
  const { host, hostKey, privateKey } = deployKey;
  const [typed, setTyped] = useState("");
  const address = host ?? typed.trim();
  const problem = host === null && address !== "" ? addressProblem(address) : null;
  if (privateKey === undefined)
    return (
      <div className="pad app-key">
        <Notice status="ok" title="Secret di GitHub sudah diperbarui">
          Kuncinya langsung disimpan di repositori aplikasi ini dan tidak ditampilkan.
        </Notice>
      </div>
    );
  return (
    <>
      <div className="sec">
        <div>
          <h3>DEPLOY_HOST</h3>
          {host !== null ? (
            <code className="cut">{host}</code>
          ) : (
            <Field
              label="Alamat IP server"
              hint="Tidak terbaca otomatis. Lihat di halaman penyedia server Anda."
            >
              <input
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder="203.0.113.10"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={problem !== null}
                aria-describedby={problem === null ? undefined : "deploy-host-problem"}
              />
            </Field>
          )}
          {problem !== null && (
            <p className="err" id="deploy-host-problem">
              {problem}
            </p>
          )}
        </div>
        {addressProblem(address) === null && <CopyButton what="DEPLOY_HOST" value={address} />}
      </div>
      <div className="sec">
        <div>
          <h3>DEPLOY_HOST_KEY</h3>
          <code className="cut">{hostKey}</code>
        </div>
        <CopyButton what="DEPLOY_HOST_KEY" value={hostKey} />
      </div>
      <div className="sec">
        <div>
          <h3>DEPLOY_SSH_KEY</h3>
          <code className="cut">Kunci privat, disembunyikan</code>
        </div>
        <CopyButton what="DEPLOY_SSH_KEY" value={privateKey} />
      </div>
      <div className="pad app-key deploy-key">
        <details>
          <summary>Tampilkan DEPLOY_SSH_KEY</summary>
          <pre className="log-wrap">{privateKey}</pre>
        </details>
      </div>
    </>
  );
}
