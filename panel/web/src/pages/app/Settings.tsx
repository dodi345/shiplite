import { useState } from "react";
import type { AppDetail, DeployKey } from "../../api";
import { bytes, isService, langLabel, limitBytes } from "../../format";
import { Card, Notice } from "../../ui/controls";
import { DeploySecrets, RotateKeyDialog } from "../../ui/deploy-key";
import { useJob } from "../../ui/jobs";
import { RemoveAppDialog } from "./actions";

export function SettingsTab({
  app,
  newKey,
  onNewKey,
}: {
  app: AppDetail;
  newKey: DeployKey | null;
  onNewKey: (key: DeployKey | null) => void;
}) {
  const { name } = app;
  const [removing, setRemoving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const { running } = useJob();
  const beingRemoved = running?.type === "app-remove" && running.target === name;

  return (
    <>
      <Manifest app={app} />
      {name !== "panel" && (
        <>
          <Card
            title="Kunci deployment"
            footer={
              <>
                <span>Secret di GitHub perlu diperbarui setelahnya.</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={newKey !== null || beingRemoved}
                  onClick={() => setRotating(true)}
                >
                  Buat kunci baru
                </button>
              </>
            }
          >
            <div className="pad">
              <p>
                Buat kunci baru jika kunci lama hilang atau bocor. Kunci lama langsung tidak
                berlaku.
              </p>
            </div>
            {newKey && <NewKey deployKey={newKey} onDone={() => onNewKey(null)} />}
          </Card>
          <Card
            title="Hapus aplikasi"
            footer={
              <>
                <span>{beingRemoved ? "Aplikasi sedang dihapus." : "Memerlukan kode 2FA."}</span>
                <button
                  type="button"
                  className="btn sm risk"
                  disabled={beingRemoved}
                  onClick={() => setRemoving(true)}
                >
                  Hapus aplikasi
                </button>
              </>
            }
            pad
          >
            <p>
              {app.current
                ? "Aplikasi dihentikan dan domainnya dilepas."
                : "Aplikasi dihapus dari daftar dan kunci deployment dicabut."}{" "}
              Anda dapat memilih untuk menyimpan atau menghapus datanya.
            </p>
          </Card>
        </>
      )}
      {rotating && (
        <RotateKeyDialog app={name} onKey={onNewKey} onClose={() => setRotating(false)} />
      )}
      {removing && <RemoveAppDialog app={app} onClose={() => setRemoving(false)} />}
    </>
  );
}

/** Isi deploy.json versi yang sedang dipakai; hanya dapat dibaca di sini. */
function Manifest({ app }: { app: AppDetail }) {
  const service = isService(app);
  const facts: [string, string][] = [
    ["Bahasa", langLabel(app)],
    ["Domain", app.domains.join(", ") || "Belum ada"],
    ...(service
      ? ([
          ["Port", app.port === null ? "-" : String(app.port)],
          ["Batas RAM", bytes(limitBytes(app.memoryLimit))],
          ["Alamat pemeriksaan kesehatan", app.health ?? "-"],
        ] satisfies [string, string][])
      : []),
    ...(service
      ? ([["Worker", app.workers.join(", ") || "Tidak ada"]] satisfies [string, string][])
      : []),
  ];
  return (
    <Card
      title="Konfigurasi"
      footer={
        <span>
          {app.name === "panel" ? (
            "Mengikuti versi Shiplite yang terpasang di server."
          ) : (
            <>
              Diubah melalui berkas <code>deploy.json</code> di repositori, dan berlaku pada
              deployment berikutnya.
            </>
          )}
        </span>
      }
      pad
    >
      {app.current ? (
        <dl className="facts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="dim">Konfigurasi akan ditampilkan setelah deployment pertama berhasil.</p>
      )}
    </Card>
  );
}

function NewKey({ deployKey, onDone }: { deployKey: DeployKey; onDone: () => void }) {
  return (
    <section aria-label="Kunci deployment baru">
      <div className="pad app-key">
        <Notice status="warn" title="Kunci ini hanya ditampilkan sekali">
          Salin ke GitHub sebelum meninggalkan halaman ini: Settings › Secrets and variables ›
          Actions. Kunci lama sudah tidak berlaku.
        </Notice>
      </div>
      <DeploySecrets deployKey={deployKey} />
      <div className="pad app-key">
        <div className="acts">
          <button type="button" className="btn sm" onClick={onDone}>
            Sudah saya salin
          </button>
        </div>
      </div>
    </section>
  );
}
