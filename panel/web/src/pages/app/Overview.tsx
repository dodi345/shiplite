import { useState } from "react";
import { Link } from "react-router";
import type { AppDetail, AppMetrics, RangeKey } from "../../api";
import { LineChart, niceMax, RangePicker, useRemote } from "../../chart";
import { ago, bytes, isService, langLabel, limitBytes, sentence, uptimeText } from "../../format";
import { openFailure, runningBuild } from "../../lib/deployments";
import { partnersOf } from "../../lib/repo-apps";
import { useOverview } from "../../overview";
import { useSession } from "../../session";
import { Card, Empty, Notice, Pill } from "../../ui/controls";
import { Explanation } from "../../ui/explanation";
import { AppDatabases } from "../databases/AppDatabases";
import { readDraft, recentFailure, setupPath } from "../new-app/draft";
import { versionTitle } from "./actions";
import { Building } from "./Building";
import { CommitCode } from "./Commit";
import { appStatus, backupResult, isRunning } from "./status";

export function OverviewTab({
  app,
  busy,
  onRollback,
}: {
  app: AppDetail;
  busy: boolean;
  onRollback: () => void;
}) {
  const { name, current } = app;
  const frozen = useSession().space?.frozen === true;
  const failed = current
    ? app.lastDeploy?.result === "failed"
      ? app.lastDeploy
      : null
    : recentFailure(readDraft(name), app.lastDeploy ?? null);
  const explained = openFailure(app);
  const build = runningBuild(app, Date.now());
  const failure = explained ? (
    <Explanation failure={explained} app={app} served={isRunning(app, frozen)} />
  ) : failed ? (
    <div className="app-failure">
      <Notice
        status="bad"
        title={current ? "Deployment terbaru gagal" : "Deployment pertama gagal"}
        action={
          <Link className="btn sm" to={`/apps/${name}/deployments`}>
            Lihat deployment
          </Link>
        }
      >
        {sentence(failed.error)}
        {current && " Versi di bawah ini tetap digunakan."}
      </Notice>
    </div>
  ) : null;
  const latest = (
    <>
      {build && <Building build={build} />}
      {failure}
    </>
  );
  const bound = app.repo != null;
  // The card says what is wrong and what to do: only the way back to the setup is left.
  if (!current && explained)
    return (
      <>
        {latest}
        <Card
          title="Menuju deployment pertama"
          text={
            bound
              ? "Kemajuannya dapat diikuti langkah demi langkah."
              : "Penyiapannya dapat dilanjutkan kapan saja."
          }
          actions={
            <Link className="btn sm" to={setupPath(name)}>
              {bound ? "Lihat kemajuan" : "Lanjutkan penyiapan"}
            </Link>
          }
        />
      </>
    );
  if (!current)
    return (
      <>
        {latest}
        <Card>
          <Empty
            title={failed ? "Belum ada versi yang berjalan" : "Siap menerima deployment pertama"}
            action={
              <Link className="btn go" to={setupPath(name)}>
                {bound ? "Lihat kemajuan" : "Lanjutkan penyiapan"}
              </Link>
            }
          >
            {bound ? (
              <>
                {failed
                  ? "Perbaiki penyebabnya, lalu lakukan push ke"
                  : "Aplikasi berjalan setelah pull request dari Shiplite digabungkan di"}{" "}
                {app.repo?.fullName}. Kemajuannya dapat diikuti langkah demi langkah.
              </>
            ) : (
              <>
                {failed ? "Perbaiki penyebabnya, lalu lakukan" : "Lakukan"} push ke branch main di
                GitHub. Jika GitHub belum terhubung atau secret hilang, lanjutkan penyiapannya.
              </>
            )}
          </Empty>
        </Card>
      </>
    );
  const running = isRunning(app, frozen);
  const { status, label } = running
    ? { status: "ok" as const, label: "Berjalan" }
    : appStatus(app, frozen);
  return (
    <div className="grid2">
      <div>
        {latest}
        <Card
          title={running ? "Versi yang sedang berjalan" : "Versi yang digunakan"}
          actions={<Pill status={status}>{label}</Pill>}
          footer={
            app.previous ? (
              <>
                <span>Versi sebelumnya masih tersimpan.</span>
                <button type="button" className="btn sm" disabled={busy} onClick={onRollback}>
                  Kembalikan versi sebelumnya
                </button>
              </>
            ) : (
              <span>Belum ada versi sebelumnya yang tersimpan.</span>
            )
          }
          pad
        >
          <div className="live">
            <div>
              <p className="msg">{versionTitle(current)}</p>
              <p className="dim">
                <CommitCode version={current} />
                {name === "panel" ? ", dipasang " : " dari branch main, "}
                {ago(current.at)}
              </p>
            </div>
          </div>
        </Card>
        <History app={app} />
      </div>
      <div>
        <Facts app={app} />
        {isService(app) && name !== "panel" && <AppDatabases app={name} frozen={frozen} />}
      </div>
    </div>
  );
}

/** A domain, or the parts of it that this app answers. */
const SiteLinks = ({ domain, paths }: { domain: string; paths: string[] }) =>
  (paths.length > 0 ? paths : [""]).map((path) => (
    <a key={path} href={`https://${domain}${path}`} target="_blank" rel="noreferrer">
      {domain}
      {path}
      <span className="sr-only"> (tab baru)</span>
    </a>
  ));

function Facts({ app }: { app: AppDetail }) {
  const partners = partnersOf(app, useOverview().data?.apps ?? []);
  const { healthCheck: health, unit, lastCheck: check } = app;
  const since = Date.parse(unit?.since ?? "");
  const backup = backupResult([app]);
  const answer = (status: number, ms: number) =>
    status === 0 ? "Tidak menjawab" : `HTTP ${status}, ${ms} ms`;
  return (
    <Card title="Detail" pad>
      <dl className="facts">
        <div>
          <dt>Bahasa</dt>
          <dd>{langLabel(app)}</dd>
        </div>
        <div>
          <dt>Domain</dt>
          <dd className="app-lines">
            {app.domains.length === 0 && "Belum ada"}
            {app.domains.map((domain) => (
              <SiteLinks key={domain} domain={domain} paths={app.paths ?? []} />
            ))}
          </dd>
        </div>
        {partners.length > 0 && (
          <div>
            <dt>Satu repositori dengan</dt>
            <dd className="app-lines">
              {partners.map(({ name }) => (
                <Link key={name} to={`/apps/${name}`}>
                  {name}
                </Link>
              ))}
            </dd>
          </div>
        )}
        {app.workers.length > 0 && (
          <div>
            <dt>Worker</dt>
            <dd>{app.workers.join(", ")}</dd>
          </div>
        )}
        {health && (
          <div>
            <dt>Pemeriksaan kesehatan</dt>
            <dd>{answer(health.status, health.ms)}</dd>
          </div>
        )}
        {app.type === "static" && check && (
          <div>
            <dt>Pemeriksaan situs</dt>
            <dd>{answer(check.status, check.ms)}</dd>
          </div>
        )}
        <div>
          <dt>Ketersediaan 24 jam</dt>
          <dd>{uptimeText(app.uptime24h)}</dd>
        </div>
        {unit?.active === "active" && !Number.isNaN(since) && (
          <div>
            <dt>Berjalan sejak</dt>
            <dd>{ago(new Date(since).toISOString())}</dd>
          </div>
        )}
        {unit && unit.restarts > 0 && (
          <div>
            <dt>Dimulai ulang otomatis</dt>
            <dd>{unit.restarts} kali</dd>
          </div>
        )}
        <div>
          <dt>Cadangan terakhir</dt>
          <dd>
            <Link to={`/backups/${app.name}`}>
              {backup.label}
              {backup.at && `, ${ago(backup.at)}`}
            </Link>
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function History({ app }: { app: AppDetail }) {
  const [range, setRange] = useState<RangeKey>("24h");
  const { data, error, loading } = useRemote<AppMetrics>(
    `/api/metrics/apps/${app.name}?range=${range}`,
    60_000,
  );
  const points = data?.points ?? [];
  const limit = limitBytes(app.memoryLimit);
  const used = app.unit?.memoryBytes ?? null;
  const memoryTop = limit ?? niceMax(Math.max(0, ...points.map((p) => p.memory ?? 0)) * 1.2);
  const msTop = niceMax(Math.max(100, ...points.map((p) => p.ms ?? 0)) * 1.1);
  const common = data && {
    times: points.map((p) => p.t),
    step: data.step,
    from: data.from,
    to: data.to,
    stale: loading,
  };
  const state = error ? `Grafik tidak dapat dimuat: ${error}` : "Memuat grafik…";

  return (
    <Card
      title="Pemakaian"
      text={
        data && data.uptime !== null
          ? `Ketersediaan pada rentang ini ${uptimeText(data.uptime)}.`
          : undefined
      }
      actions={<RangePicker value={range} onChange={setRange} />}
      pad
    >
      {!common && <p className="chart-empty">{state}</p>}
      {common && isService(app) && (
        <div className="app-chart">
          <h3 className="chart-title">
            RAM{" "}
            {used !== null && (
              <span className="dim sm-t num">
                {bytes(used)}
                {limit !== null && ` dari ${bytes(limit)}`}
              </span>
            )}
          </h3>
          <LineChart
            {...common}
            label="RAM aplikasi"
            series={[
              { key: "memory", label: "RAM", tone: "ram", values: points.map((p) => p.memory) },
            ]}
            yMax={memoryTop}
            yTicks={[0, memoryTop / 2, memoryTop]}
            format={(value) => bytes(value)}
            limit={limit === null ? undefined : { value: limit, label: `batas ${bytes(limit)}` }}
          />
        </div>
      )}
      {common && (
        <div className="app-chart">
          <h3 className="chart-title">Waktu respons</h3>
          <LineChart
            {...common}
            label="Waktu respons"
            series={[
              { key: "ms", label: "Respons", tone: "time", values: points.map((p) => p.ms) },
            ]}
            yMax={msTop}
            yTicks={[0, msTop / 2, msTop]}
            format={(value) => `${Math.round(value)} ms`}
          />
        </div>
      )}
    </Card>
  );
}
