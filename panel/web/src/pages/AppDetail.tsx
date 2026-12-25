import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { type AppInfo, type DeployKey, getApp, isMissingApp } from "../api";
import { isService } from "../format";
import { IconExternal, IconRestart } from "../icons";
import type { BuildAnswer } from "../lib/deployments";
import { findRunning } from "../lib/job-watch";
import { moveNextSteps, readOutcome } from "../lib/move-words";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { useToast } from "../toast";
import { Card, Crumb, Empty, LangMark, NavTabs, Notice, PageHead, Pill } from "../ui/controls";
import { useJob } from "../ui/jobs";
import { LinkHint } from "../ui/link-hint";
import { siteUrl, useAppActions } from "./app/actions";
import { CommandTab } from "./app/Command";
import { CertificateNotice } from "./app/certificates";
import { DeploymentsTab } from "./app/Deployments";
import { EnvTab } from "./app/Env";
import { LogsTab } from "./app/Logs";
import { OverviewTab } from "./app/Overview";
import { SettingsTab } from "./app/Settings";
import { appStatus } from "./app/status";
import { useAppSpace } from "./app/use-app-space";
import { useBuildWatch } from "./app/use-build-watch";
import { useLive } from "./app/use-live";

const EVERY_MS = 15_000;
/** The same text = nothing new since. */
const newsOf = ({ build, failure }: Pick<AppInfo, "build" | "failure"> | BuildAnswer) =>
  [build?.id, build?.attempt, build?.status, failure?.id, failure?.count].join();
/** Situs statis tidak memiliki proses, variabel, atau log. Kunci = bagian terakhir alamatnya. */
const SERVICE_ONLY = ["env", "logs", "command"];

export function AppDetailPage() {
  const { name = "" } = useParams();
  const { jobs } = useJob();
  // During a move the app leaves this space before the process ends; its end decides where to go.
  const moving = findRunning(jobs, "app-move", name) !== null;
  useAppSpace(moving ? null : name);
  // Berganti aplikasi = halaman baru: tidak ada isian, kunci, atau hasil perintah yang terbawa.
  return <Detail key={name} name={name} />;
}

function Detail({ name }: { name: string }) {
  const { tab } = useParams();
  const { data } = useOverview();
  const {
    data: app,
    error,
    reload,
  } = useLive(
    useCallback(() => getApp(name), [name]),
    EVERY_MS,
  );
  const { restart, rollback, busy } = useAppActions(reload);
  const { jobs } = useJob();
  /** Kunci deployment baru, hanya di memori halaman ini; tetap ada saat berpindah tab. */
  const [newKey, setNewKey] = useState<DeployKey | null>(null);
  const toast = useToast();
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const receiveKey = (key: DeployKey | null) => {
    if (here.current || key === null) return setNewKey(key);
    // App bound to a repository: the server has already set the secrets.
    if (key.privateKey === undefined) return;
    // Halaman ditinggalkan (misalnya tombol Kembali) sebelum jawabannya tiba: kuncinya tidak dapat ditampilkan lagi.
    toast.show({
      tone: "warn",
      title: `Kunci baru ${name} tidak sempat ditampilkan`,
      description:
        "Kunci lama sudah tidak berlaku. Pilih Perbarui sambungan GitHub sekali lagi di Pengaturan aplikasi, lalu salin kunci baru ke GitHub.",
    });
  };

  const { session, space } = useSession();
  const frozen = space?.frozen === true;
  const watched = useBuildWatch(app, frozen);
  /** GitHub knows more than the page: the server has just written it down. */
  const isBehind = watched !== null && app !== null && newsOf(watched) !== newsOf(app);
  useEffect(() => {
    if (isBehind) reload();
  }, [isBehind, reload]);
  const moved = readOutcome(useLocation().state);
  const crumb = <Crumb to="/" label="Aplikasi" current={name} />;
  const missing = error !== null && isMissingApp(error);
  if (missing || !app)
    return (
      <>
        {crumb}
        <PageHead title={name} />
        {missing ? (
          <Card>
            <Empty
              title="Aplikasi tidak ditemukan"
              action={
                <Link className="btn" to="/">
                  Lihat daftar aplikasi
                </Link>
              }
            >
              Aplikasi mungkin telah dihapus.
            </Empty>
          </Card>
        ) : error ? (
          <Notice
            status="bad"
            title="Aplikasi tidak dapat dimuat"
            action={
              <button type="button" className="btn sm" onClick={reload}>
                Coba lagi
              </button>
            }
          >
            {error}
          </Notice>
        ) : (
          <p className="page-state">Memuat…</p>
        )}
      </>
    );

  // Uptime dan pemeriksaan terakhir hanya dikirim bersama daftar aplikasi.
  const summary = data?.apps.find((other) => other.name === name);
  const full = { ...app, uptime24h: summary?.uptime24h, lastCheck: summary?.lastCheck };
  const base = `/apps/${name}`;
  const tabs = (
    [
      ["", "Ringkasan"],
      ["deployments", "Deployment"],
      ["env", "Variabel"],
      ["logs", "Log"],
      ["command", "Perintah"],
      ["settings", "Pengaturan"],
    ] satisfies [string, string][]
  ).filter(
    ([key]) =>
      !(app.type === "static" && SERVICE_ONLY.includes(key ?? "")) &&
      !(name === "panel" && key === "command"),
  );
  if (tab !== undefined && !tabs.some(([key]) => key === tab))
    return <Navigate to={base} replace />;

  const beingRemoved = findRunning(jobs, "app-remove", name) !== null;
  const { status, label } = beingRemoved
    ? { status: "warn" as const, label: "Sedang dihapus" }
    : appStatus(full, frozen);
  const site = siteUrl(app);
  const locked = beingRemoved || frozen || busy.has(name);

  return (
    <>
      {crumb}
      <div className="head">
        <div className="id">
          <LangMark type={app.type} language={app.language} framework={app.framework} big />
          <div className="app-title">
            <h1>{name}</h1>
            <span>
              <Pill status={status}>{label}</Pill>
            </span>
          </div>
        </div>
        <div className="acts">
          {isService(app) && app.current && (
            <button type="button" className="btn" disabled={locked} onClick={() => restart(name)}>
              <IconRestart />
              Mulai ulang
            </button>
          )}
          {site && (
            <a className="btn go" href={site} target="_blank" rel="noreferrer">
              <IconExternal />
              Buka situs<span className="sr-only"> (tab baru)</span>
            </a>
          )}
        </div>
      </div>
      <NavTabs
        label="Bagian aplikasi"
        tabs={tabs.map(([key, text]) => [key ? `${base}/${key}` : base, text ?? ""])}
      />
      {error && (
        <div className="app-stale">
          <Notice status="warn" title="Data aplikasi gagal diperbarui">
            {error}
          </Notice>
        </div>
      )}
      {moved && space && (
        <div className="app-stale">
          <Notice
            status="ok"
            title={`Aplikasi sudah berada di ruang ${space.name}`}
            action={
              <div className="acts">
                {moveNextSteps(moved, name).map(({ to, label }) => (
                  <Link key={to} className="btn sm" to={to}>
                    {label}
                  </Link>
                ))}
              </div>
            }
          >
            Perbarui sambungan GitHub agar kunci lama tidak dapat dipakai.
          </Notice>
        </div>
      )}
      {moved?.unlinked && (
        <Card title="Hubungkan lagi repositori GitHub" pad>
          <LinkHint app={name}>
            {`Hubungannya terlepas karena pemindahan. Hubungkan GitHub di ruang ini dan izinkan repositorinya, lalu ${session.role === "manager" ? "jalankan di server:" : "minta pengelola server menjalankan:"}`}
          </LinkHint>
        </Card>
      )}
      {tab === undefined && <CertificateNotice app={app} />}
      {tab === undefined && (
        <OverviewTab app={full} busy={locked} onRollback={() => rollback(app)} />
      )}
      {tab === "deployments" && (
        <DeploymentsTab app={full} busy={locked} onRollback={() => rollback(app)} />
      )}
      {tab === "env" && <EnvTab name={name} deployed={app.current !== null} onChanged={reload} />}
      {tab === "logs" && <LogsTab app={app} />}
      {tab === "command" && <CommandTab app={app} />}
      {tab === "settings" && <SettingsTab app={app} newKey={newKey} onNewKey={receiveKey} />}
    </>
  );
}
