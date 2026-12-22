import { useState } from "react";
import { type DeployKey, rotateKey } from "../api";
import { answerLost } from "../lib/backup-outcome";
import { addressProblem } from "../lib/manifest";
import { Field } from "./controls";
import { CopyButton } from "./copy";
import { FormDialog } from "./form-dialog";

/**
 * Ganti kunci deployment. Tidak dapat ditutup selama permintaannya berjalan, karena kuncinya hanya dikirim sekali.
 * `onBusy`: selama itu. `onLost`: jawabannya tidak diterima, jadi kunci lama mungkin sudah diganti.
 */
export function RotateKeyDialog({
  app,
  onKey,
  onBusy,
  onLost,
  onClose,
}: {
  app: string;
  onKey: (key: DeployKey) => void;
  onBusy?: (busy: boolean) => void;
  onLost?: () => void;
  onClose: () => void;
}) {
  return (
    <FormDialog
      title={`Buat kunci deployment baru untuk ${app}?`}
      text="Kunci lama langsung tidak berlaku. Deployment akan gagal hingga DEPLOY_SSH_KEY di GitHub diperbarui."
      action="Buat kunci baru"
      busyText="Membuat kunci. Tunggu sebentar, kunci hanya ditampilkan sekali."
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

/** Tiga secret GitHub dari kunci yang baru dibuat. Kuncinya hanya ada di memori halaman yang menampilkannya. */
export function DeploySecrets({ deployKey }: { deployKey: DeployKey }) {
  const { host, hostKey, privateKey } = deployKey;
  const [typed, setTyped] = useState("");
  const address = host ?? typed.trim();
  const problem = host === null && address !== "" ? addressProblem(address) : null;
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
