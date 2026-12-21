import { useState } from "react";
import { Link } from "react-router";
import type { AppInfo, Overview, RangeKey, ServerMetrics } from "../api";
import { LineChart, RangePicker, useRemote } from "../chart";
import {
  AppStatusPill,
  appStatus,
  Bar,
  Card,
  CertPill,
  Empty,
  LevelPill,
  PageState,
  Pill,
} from "../components";
import { ago, bytes, dateTime, duration, limitBytes, percent, uptimeText } from "../format";
import { IconCheck, IconWarning } from "../icons";
import { useOverview } from "../overview";

const PERCENT_TICKS = [0, 0.5, 1];

export function DashboardPage() {
  const { data, error } = useOverview();
  const [range, setRange] = useState<RangeKey>("24h");
  const history = useRemote<ServerMetrics>(`/api/metrics/server?range=${range}`, 60_000);

  if (!data) return <PageState error={error} />;
  const points = history.data?.points ?? [];

  return (
    <>
      <HealthSummary data={data} />
      <Tiles data={data} />

      <Card
        title="Riwayat server"
        description="Rata-rata per titik; arahkan kursor ke grafik untuk melihat angkanya"
        actions={<RangePicker value={range} onChange={setRange} />}
      >
        {history.error && !history.data && <PageState error={history.error} />}
        {!history.data && !history.error && <p className="chart-empty">Memuat grafik…</p>}
        {history.data && (
          <div className="charts">
            <div>
              <h3 className="chart-title">CPU terpakai</h3>
              <LineChart
                label="CPU terpakai"
                times={points.map((p) => p.t)}
                series={[{ key: "cpu", label: "CPU", slot: 1, values: points.map((p) => p.cpu) }]}
                step={history.data.step}
                from={history.data.from}
                to={history.data.to}
                yMax={1}
                yTicks={PERCENT_TICKS}
                format={percent}
                stale={history.loading}
              />
            </div>
            <div>
              <h3 className="chart-title">Memori dan disk terpakai</h3>
              <LineChart
                label="Memori dan disk terpakai"
                times={points.map((p) => p.t)}
                series={[
                  { key: "mem", label: "RAM", slot: 1, values: points.map((p) => p.mem) },
                  { key: "swap", label: "Swap", slot: 2, values: points.map((p) => p.swap) },
                  { key: "disk", label: "Disk", slot: 3, values: points.map((p) => p.disk) },
                ]}
                step={history.data.step}
                from={history.data.from}
                to={history.data.to}
                yMax={1}
                yTicks={PERCENT_TICKS}
                format={percent}
                stale={history.loading}
              />
            </div>
          </div>
        )}
      </Card>

      <AppsTable apps={data.apps} />
      <BackupCard apps={data.apps} />

      <div className="grid-2">
        <CertsCard data={data} />
        <SystemCard data={data} />
      </div>
    </>
  );
}

function HealthSummary({ data }: { data: Overview }) {
  const apps = data.apps.filter((a) => a.current);
  const healthy = apps.filter((a) => appStatus(a).tone === "ok").length;
  const open = data.openAlerts;
  const critical = open.some((a) => a.level === "critical");

  if (open.length === 0) {
    return (
      <section className="card summary ok" aria-label="Status keseluruhan">
        <span className="summary-icon">
          <IconCheck />
        </span>
        <div className="summary-main">
          <h2 className="summary-title">Semua sistem normal</h2>
          <p className="summary-text">
            {healthy} dari {apps.length} aplikasi sehat · tidak ada peringatan aktif
          </p>
        </div>
      </section>
    );
  }
  return (
    <section
      className={`card summary ${critical ? "bad" : "warn"}`}
      aria-label="Status keseluruhan"
    >
      <span className="summary-icon">
        <IconWarning />
      </span>
      <div className="summary-main">
        <div className="row">
          <h2 className="summary-title">{open.length} masalah perlu perhatian</h2>
          <Link to="/alerts" className="small">
            Lihat semua peringatan
          </Link>
        </div>
        <ul className="summary-list">
          {open.slice(0, 4).map((alert) => (
            <li key={alert.id}>
              <LevelPill level={alert.level} />
              <span>{alert.title}</span>
              <span className="muted small">sejak {ago(alert.openedAt)}</span>
            </li>
          ))}
          {open.length > 4 && <li className="muted small">dan {open.length - 4} lainnya</li>}
        </ul>
      </div>
    </section>
  );
}

function Tiles({ data }: { data: Overview }) {
  const { server, cpu } = data;
  const memUsed = server.memory.totalBytes - server.memory.availableBytes;
  const swapUsed = server.swap.totalBytes - server.swap.freeBytes;
  const diskUsed = server.disk.totalBytes - server.disk.availableBytes;
  const share = (used: number, total: number) => (total > 0 ? used / total : 0);

  const tiles = [
    {
      label: "CPU",
      value: cpu === null ? "-" : percent(cpu),
      sub: `Load ${server.load[0].toFixed(2)} · ${server.cpus} vCPU`,
      used: cpu ?? 0,
      total: 1,
    },
    {
      label: "RAM",
      value: percent(share(memUsed, server.memory.totalBytes)),
      sub: `${bytes(memUsed)} dari ${bytes(server.memory.totalBytes)}`,
      used: memUsed,
      total: server.memory.totalBytes,
    },
    {
      label: "Swap",
      value: percent(share(swapUsed, server.swap.totalBytes)),
      sub: `${bytes(swapUsed)} dari ${bytes(server.swap.totalBytes)}`,
      used: swapUsed,
      total: server.swap.totalBytes,
    },
    {
      label: "Disk",
      value: percent(share(diskUsed, server.disk.totalBytes)),
      sub: `${bytes(server.disk.availableBytes)} tersisa`,
      used: diskUsed,
      total: server.disk.totalBytes,
    },
  ];

  return (
    <section className="tiles" aria-label="Pemakaian sumber daya">
      {tiles.map((tile) => (
        <div key={tile.label} className="card tile">
          <p className="tile-label">{tile.label}</p>
          <p className="tile-value num">{tile.value}</p>
          <p className="tile-sub">{tile.sub}</p>
          <Bar value={tile.used} max={tile.total} label={tile.label} />
        </div>
      ))}
    </section>
  );
}

function AppsTable({ apps }: { apps: AppInfo[] }) {
  return (
    <Card title="Aplikasi" description={`${apps.length} app terdaftar`} flush>
      {apps.length === 0 ? (
        <Empty title="Belum ada app">
          Daftarkan app di server: sudo shiplite register &lt;nama&gt;
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table stack-table">
            <thead>
              <tr>
                <th>Aplikasi</th>
                <th>Status</th>
                <th className="right">Uptime 24 jam</th>
                <th>RAM</th>
                <th className="right">Respons</th>
                <th>Versi</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((app) => {
                const limit = limitBytes(app.memoryLimit);
                const memory = app.unit?.memoryBytes ?? null;
                const ms = app.healthCheck?.ms ?? app.lastCheck?.ms ?? null;
                return (
                  <tr key={app.name} className="clickable">
                    <td>
                      <Link to={`/apps/${app.name}`} className="cell-main stretched">
                        {app.name}
                      </Link>
                      <div className="cell-sub">{app.domains[0] ?? "-"}</div>
                    </td>
                    <td data-label="Status">
                      <AppStatusPill app={app} />
                    </td>
                    <td data-label="Uptime 24 jam" className="right num">
                      {uptimeText(app.uptime24h)}
                    </td>
                    <td data-label="RAM">
                      {memory === null ? (
                        <span className="muted">{app.type === "static" ? "statis" : "-"}</span>
                      ) : (
                        <span className="cell-meter num">
                          {limit !== null && (
                            <Bar value={memory} max={limit} inline label={`RAM ${app.name}`} />
                          )}
                          {bytes(memory)}
                          {limit !== null && <span className="muted"> / {bytes(limit)}</span>}
                        </span>
                      )}
                    </td>
                    <td data-label="Respons" className="right num">
                      {ms === null ? "-" : `${ms} ms`}
                    </td>
                    <td data-label="Versi" className="nowrap">
                      <span className="mono">
                        {app.current ? app.current.sha.slice(0, 7) : "-"}
                      </span>{" "}
                      <span className="muted small">{ago(app.current?.at)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function BackupCard({ apps }: { apps: AppInfo[] }) {
  // Platform lama tidak mengirim field backup sama sekali: kartu tidak ditampilkan.
  if (apps.every((a) => a.backup === undefined)) return null;
  const configured = apps.some((a) => a.backup);
  const rows = apps.filter((a) => a.backup?.enabled);
  return (
    <Card
      title="Backup off-site"
      description="Cloudflare R2, terenkripsi, tiap hari 03:00 WIB · retensi 14 harian, 8 mingguan, 6 bulanan"
      flush
    >
      {!configured ? (
        <Empty title="Backup belum diatur">Di server: sudo shiplite backup-setup</Empty>
      ) : rows.length === 0 ? (
        <Empty title="Belum ada app yang di-backup">
          Isi "backup" di deploy.json app, mis. ["data/app.db"]
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table stack-table">
            <thead>
              <tr>
                <th>Aplikasi</th>
                <th>Status</th>
                <th>Terakhir</th>
                <th className="right">Ukuran</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((app) => {
                const b = app.backup;
                if (!b) return null;
                const stale =
                  b.lastSuccessAt !== null &&
                  Date.now() - Date.parse(b.lastSuccessAt) > 26 * 3_600_000;
                return (
                  <tr key={app.name}>
                    <td>
                      <span className="cell-main">{app.name}</span>
                      {b.error && <div className="cell-sub">{b.error}</div>}
                    </td>
                    <td data-label="Status">
                      {b.lastAt === null ? (
                        <Pill tone="neutral">Belum pernah</Pill>
                      ) : b.ok === false ? (
                        <Pill tone="bad">Gagal</Pill>
                      ) : stale ? (
                        <Pill tone="warn">Terlambat</Pill>
                      ) : (
                        <Pill tone="ok">Berhasil</Pill>
                      )}
                    </td>
                    <td data-label="Terakhir" className="nowrap">
                      {b.lastAt === null ? "-" : ago(b.lastAt)}
                      {b.ok === false && b.lastSuccessAt && (
                        <div className="cell-sub">berhasil terakhir {ago(b.lastSuccessAt)}</div>
                      )}
                    </td>
                    <td data-label="Ukuran" className="right num">
                      {b.bytes === null ? "-" : bytes(b.bytes)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function CertsCard({ data }: { data: Overview }) {
  return (
    <Card title="Sertifikat HTTPS" description="Dicek di server tiap 12 jam" flush>
      {data.certs.length === 0 ? (
        <Empty title="Belum dicek">Hasil muncul setelah putaran monitor pertama.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Domain</th>
                <th>Sisa</th>
                <th className="hide-sm">Berlaku sampai</th>
              </tr>
            </thead>
            <tbody>
              {data.certs.map((cert) => (
                <tr key={cert.domain}>
                  <td>
                    {cert.domain}
                    {cert.error && <div className="cell-sub">{cert.error}</div>}
                  </td>
                  <td>
                    <CertPill cert={cert} />
                  </td>
                  <td className="hide-sm muted nowrap">{dateTime(cert.validTo)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function SystemCard({ data }: { data: Overview }) {
  const { server } = data;
  return (
    <Card title="Sistem">
      <dl className="facts">
        <dt>Host</dt>
        <dd>{server.hostname}</dd>
        <dt>CPU</dt>
        <dd className="num">
          {server.cpus} vCPU · load {server.load.map((n) => n.toFixed(2)).join(" / ")}
        </dd>
        <dt>Menyala</dt>
        <dd>{duration(server.uptimeSeconds)}</dd>
        <dt>Update</dt>
        <dd>
          {server.updatesPending === null ? (
            <span className="muted">tidak diketahui</span>
          ) : server.updatesPending === 0 ? (
            "Terkini"
          ) : (
            `${server.updatesPending} paket menunggu`
          )}
        </dd>
        <dt>Reboot</dt>
        <dd>{server.rebootRequired ? "Diperlukan (setelah update kernel)" : "Tidak perlu"}</dd>
      </dl>
    </Card>
  );
}
