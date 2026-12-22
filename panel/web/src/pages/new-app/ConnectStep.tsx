import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router";
import { checkManifest, type DeployKey } from "../../api";
import {
  type AppForm,
  buildManifest,
  manifestText,
  problemsByField,
  requirements,
  WORKFLOW,
} from "../../lib/manifest";
import { Card, Notice } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { DeploySecrets, RotateKeyDialog } from "../../ui/deploy-key";
import { useLive } from "../app/use-live";
import { setupPath } from "./draft";

/** Satu berkas untuk repositori: tempatnya, tombol Salin, dan isinya. */
export function RepoFile({ name, place, text }: { name: string; place: ReactNode; text: string }) {
  return (
    <>
      <div className="sec">
        <div>
          <h3>{name}</h3>
          <span className="dim">{place}</span>
        </div>
        <CopyButton what={name} value={text} />
      </div>
      <div className="pad app-key deploy-key">
        <details>
          <summary>Lihat isi {name}</summary>
          <pre className="log-wrap">{text}</pre>
        </details>
      </div>
    </>
  );
}

/** Teks dengan kode di antara tanda `. */
const withCode = (text: string) =>
  // biome-ignore lint/suspicious/noArrayIndexKey: potongan teks tetap, urutannya tidak berubah
  text.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));

/**
 * deploy.json dari isian, setelah diperiksa server: port dan domain dapat dipakai aplikasi lain setelah langkah 1,
 * karena hanya port dari pendaftaran yang dipesan. Jika pemeriksaannya gagal dimuat, berkasnya tetap ditampilkan.
 */
function ManifestFile({ app, form }: { app: string; form: AppForm }) {
  const { data, error } = useLive(
    useCallback(() => checkManifest(buildManifest(form)), [form]),
    null,
  );
  if (!data && error === null)
    return (
      <p className="pad dim" role="status">
        Memeriksa deploy.json…
      </p>
    );
  if (data && data.problems.length > 0) {
    const { fields, other } = problemsByField(data.problems, form);
    return (
      <div className="pad app-key">
        <Notice
          status="bad"
          title="deploy.json perlu disesuaikan"
          action={
            <Link className="btn sm" to={setupPath(app, 1)}>
              Ubah informasi aplikasi
            </Link>
          }
        >
          {[...Object.values(fields), ...other].join(" ")}
        </Notice>
      </div>
    );
  }
  return (
    <>
      <RepoFile
        name="deploy.json"
        place="Simpan di folder utama repositori."
        text={manifestText(form)}
      />
      <section className="pad new-needs" aria-labelledby="new-needs">
        <h3 id="new-needs">Yang harus ada di proyek Anda</h3>
        <ul>
          {requirements(form).map((need) => (
            <li key={need}>{withCode(need)}</li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** Langkah 2: tiga secret dan dua berkas. `form` null = deploy.json dibuat di peramban lain. */
export function ConnectStep({
  app,
  form,
  deployKey,
  keyLost,
  onKey,
  onKeyLost,
  onBusy,
  onNext,
}: {
  app: string;
  form: AppForm | null;
  deployKey: DeployKey | null;
  /** Kunci baru pernah diminta, tetapi jawabannya tidak diterima. */
  keyLost: boolean;
  onKey: (key: DeployKey) => void;
  onKeyLost: () => void;
  onBusy: (busy: boolean) => void;
  onNext: () => void;
}) {
  const [rotating, setRotating] = useState(false);
  return (
    <>
      <Card
        title="Tambahkan 3 secret"
        text="Di repositori GitHub, buka Settings › Secrets and variables › Actions, lalu New repository secret. Gunakan nama yang sama persis."
        footer={
          <span>
            Jika SSH server tidak memakai port 22, tambahkan juga secret <code>DEPLOY_PORT</code>{" "}
            berisi nomor portnya.
          </span>
        }
      >
        {deployKey ? (
          <>
            <div className="pad app-key">
              <Notice status="warn" title="Salin DEPLOY_SSH_KEY sekarang">
                Kunci ini hanya ditampilkan satu kali, dan hilang jika halaman ini dimuat ulang.
              </Notice>
            </div>
            <DeploySecrets deployKey={deployKey} />
          </>
        ) : (
          <div className="pad app-key">
            <Notice
              status={keyLost ? "warn" : "off"}
              title={
                keyLost
                  ? "Kunci baru tidak sempat ditampilkan"
                  : "Kunci tidak dapat ditampilkan lagi"
              }
              action={
                <button type="button" className="btn sm" onClick={() => setRotating(true)}>
                  Buat kunci baru
                </button>
              }
            >
              {keyLost
                ? "Jawaban server tidak diterima, jadi kunci lama mungkin sudah tidak berlaku. Buat kunci baru, lalu isi ketiga secret di GitHub."
                : "Jika ketiga secret sudah ada di GitHub, langsung lanjutkan. Jika belum, buat kunci baru untuk menampilkan ketiganya."}
            </Notice>
          </div>
        )}
      </Card>
      <Card
        title="Tambahkan 2 berkas ke repositori"
        text="Berkas dibuat berdasarkan informasi aplikasi Anda."
        footer={
          <span>
            Sudah memiliki <code>deploy.json</code>? Berkas itu dapat tetap dipakai jika{" "}
            <code>name</code> di dalamnya adalah <code>{app}</code>.
          </span>
        }
      >
        {form ? (
          <ManifestFile app={app} form={form} />
        ) : (
          <div className="pad app-key">
            <Notice
              status="off"
              title="Isi deploy.json perlu dibuat lagi"
              action={
                <Link className="btn sm" to={setupPath(app, 1)}>
                  Isi informasi aplikasi
                </Link>
              }
            >
              Isian sebelumnya hanya tersimpan di peramban yang dipakai saat aplikasi dibuat.
            </Notice>
          </div>
        )}
        <RepoFile
          name="deploy.yml"
          place={
            <>
              Simpan sebagai <code>.github/workflows/deploy.yml</code>
            </>
          }
          text={WORKFLOW}
        />
      </Card>
      <div className="acts new-end">
        <Link className="btn" to={setupPath(app, 1)}>
          Kembali
        </Link>
        <button type="button" className="btn go" onClick={onNext}>
          Lanjut
        </button>
      </div>
      {rotating && (
        <RotateKeyDialog
          app={app}
          onKey={onKey}
          onBusy={onBusy}
          onLost={onKeyLost}
          onClose={() => setRotating(false)}
        />
      )}
    </>
  );
}
