import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { type AppDetail, type DeployKey, getGithub } from "../../api";
import { bytes, isService, langLabel, limitBytes } from "../../format";
import { githubReady } from "../../lib/github-problem";
import { repositoryOf } from "../../lib/inspection";
import { findRunning } from "../../lib/job-watch";
import { repoFiles } from "../../lib/manifest";
import { Card, Notice } from "../../ui/controls";
import { DeploySecrets, RotateKeyDialog } from "../../ui/deploy-key";
import { useJob } from "../../ui/jobs";
import { LinkHint } from "../../ui/link-hint";
import { Outside } from "../connections/Guide";
import { RemoveAppDialog } from "./actions";
import { MoveApp, UnfinishedMove, useUnfinishedMove } from "./MoveApp";
import { useLive } from "./use-live";

const GITHUB = "github";
const RENEW = "Perbarui sambungan GitHub";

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
  const { jobs } = useJob();
  const unfinished = useUnfinishedMove(app);
  const { data: github } = useLive(getGithub, null);
  const connected = githubReady(github);
  const cutOff = app.repo != null && connected === false;
  /** Filled in by hand, although the server could do it. */
  const canLink = !app.repo && connected === true;
  const beingRemoved = findRunning(jobs, "app-remove", name) !== null;
  const { hash } = useLocation();
  useEffect(() => {
    if (hash !== `#${GITHUB}`) return;
    const part = document.getElementById(GITHUB);
    part?.scrollIntoView({ block: "start" });
    part?.focus({ preventScroll: true });
  }, [hash]);

  return (
    <>
      {unfinished && <UnfinishedMove name={name} {...unfinished} />}
      <Manifest app={app} />
      {app.repo && <Repository fullName={app.repo.fullName} />}
      {name !== "panel" && (
        <>
          <Card
            id={GITHUB}
            title="Sambungan GitHub"
            footer={
              <>
                <span>
                  {cutOff ? (
                    <>
                      GitHub tidak terhubung.{" "}
                      <Link to="/connections/github">Periksa sambungan</Link> terlebih dahulu.
                    </>
                  ) : (
                    "Memerlukan kode 2FA."
                  )}
                </span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={newKey !== null || beingRemoved || cutOff}
                  onClick={() => setRotating(true)}
                >
                  {RENEW}
                </button>
              </>
            }
          >
            <div className="pad">
              <p>
                Perbarui jika sambungannya gagal, atau jika kuncinya hilang atau bocor: kunci baru
                dibuat{" "}
                {app.repo
                  ? "dan semua secret dikirim lagi ke GitHub"
                  : "untuk Anda salin ke GitHub"}
                , dan kunci lama langsung tidak berlaku.
              </p>
              {canLink && <LinkHint app={name} repo={repositoryOf(app)} />}
            </div>
            {newKey && <NewKey deployKey={newKey} onDone={() => onNewKey(null)} />}
          </Card>
          {!unfinished && <MoveApp name={name} waiting={beingRemoved || newKey !== null} />}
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
        <RotateKeyDialog
          app={name}
          bound={app.repo != null}
          title={`Perbarui sambungan GitHub untuk ${name}?`}
          action={RENEW}
          onKey={onNewKey}
          onClose={() => setRotating(false)}
        />
      )}
      {removing && <RemoveAppDialog app={app} onClose={() => setRemoving(false)} />}
    </>
  );
}

function Repository({ fullName }: { fullName: string }) {
  return (
    <Card title="Repositori" pad>
      <p>
        Deployment dijalankan dari{" "}
        <Outside href={`https://github.com/${fullName}`}>{fullName}</Outside> di GitHub.
      </p>
    </Card>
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
              Diubah melalui berkas <code>{repoFiles(app.name, app.repo?.separate).manifest}</code>{" "}
              di repositori, dan berlaku pada deployment berikutnya.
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
  /** false = app bound to a repository: the server has already set the secrets, nothing to copy. */
  const manual = deployKey.privateKey !== undefined;
  return (
    <section aria-label="Kunci deployment baru">
      {manual && (
        <div className="pad app-key">
          <Notice status="warn" title="Kunci ini hanya ditampilkan sekali">
            Salin ke GitHub sebelum meninggalkan halaman ini: Settings › Secrets and variables ›
            Actions. Kunci lama sudah tidak berlaku.
          </Notice>
        </div>
      )}
      <DeploySecrets deployKey={deployKey} />
      <div className="pad app-key">
        <div className="acts">
          <button type="button" className="btn sm" onClick={onDone}>
            {manual ? "Sudah saya salin" : "Tutup"}
          </button>
        </div>
      </div>
    </section>
  );
}
