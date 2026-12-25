import { useState } from "react";
import { Link } from "react-router";
import {
  type Check,
  type DatabaseServiceDetail,
  getChecks,
  type Overview,
  type RangeKey,
  type ServerMetrics,
  type ServerStats,
} from "../api";
import { LineChart, RangePicker, useRemote } from "../chart";
import { ago, bytes, dateTime, duration, percent } from "../format";
import { checkHelp, checkSummary } from "../lib/check-links";
import { type RamPart, ramParts } from "../lib/ram";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { CertPill, CertProblem } from "../ui/cert";
import { Card, Empty, Meter, PageHead, Spinner, type Status, Tick } from "../ui/controls";
import { CopyButton } from "../ui/copy";
import { type Column, Table } from "../ui/table";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";
import { ServerDatabases, useServices } from "./databases/Services";

const PERCENT_TICKS = [0, 0.5, 1];

export function ServerPage() {
  const { data, error, loading, reload } = useOverview();
  const services = useServices();
  return (
    <>
      <PageHead
        title="Kondisi server"
        text={
          data?.server && `${data.server.hostname}, menyala ${duration(data.server.uptimeSeconds)}`
        }
      />
      {data?.server && <Usage server={data.server} cpu={data.cpu} />}
      <Checks />
      {!data && error !== null && (
        <RetryNotice title="Data server tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && loading && <p className="page-state">Memuat…</p>}
      {data?.server && (
        <Ram
          memory={data.server.memory}
          apps={data.apps}
          services={services.data?.services ?? []}
        />
      )}
      <ServerDatabases overview={services} />
      <History />
      {data && (
        <div className="grid2">
          <Certs data={data} />
          {data.server && <System server={data.server} />}
        </div>
      )}
    </>
  );
}

const CHECK_STATUS: Record<Check["status"], [Status, string]> = {
  fail: ["bad", "Bermasalah"],
  warn: ["warn", "Perlu perhatian"],
  skip: ["off", "Tidak diperiksa"],
  ok: ["ok", "Normal"],
};

/** Problems are listed at once. What is normal stays one line until it is opened. */
function Checks() {
  const { data, error, loading, reload } = useLive(getChecks, null);
  const summary = data && checkSummary(data);
  return (
    <Card
      title={
        <span className="check-title">
          {summary ? <Tick status={summary.status} /> : error === null && <Spinner />}
          {summary?.title ?? (error === null ? "Memeriksa server…" : "Hasil pemeriksaan")}
        </span>
      }
      text={summary ? summary.text : "Layanan, jaringan, dan kapasitas server."}
      actions={
        <button
          type="button"
          className="btn sm"
          aria-disabled={loading}
          onClick={() => loading || reload()}
        >
          {loading && data && <Spinner />}
          {loading ? "Memeriksa…" : "Periksa lagi"}
        </button>
      }
    >
      {error !== null && (
        <div className="pad">
          <RetryNotice title="Server tidak dapat diperiksa" reason={error} onRetry={reload} />
        </div>
      )}
      {summary && summary.problems.length > 0 && (
        <ul className="list">
          {summary.problems.map((check) => (
            // Satu nama dapat memiliki beberapa hasil (Layanan, Sertifikat); labelnya selalu berbeda.
            <CheckRow key={`${check.name} ${check.label}`} check={check} />
          ))}
        </ul>
      )}
      {summary && summary.rest.length > 0 && (
        <details className="check-rest">
          <summary>
            {summary.problems.length > 0 ? "Lihat pemeriksaan lainnya" : "Lihat rincian"}
          </summary>
          <ul>
            {summary.rest.map((check) => {
              const [tone, word] = CHECK_STATUS[check.status];
              const { link } = checkHelp(check);
              return (
                <li key={`${check.name} ${check.label}`}>
                  <Tick status={tone} />
                  <span>
                    <span className="sr-only">{word}: </span>
                    {check.label}
                    {link && (
                      <>
                        {" "}
                        <Link to={link.to}>{link.label}</Link>
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </Card>
  );
}

/** The numbers people open this page for. */
function Usage({ server, cpu }: { server: ServerStats; cpu: number | null }) {
  const { memory, disk } = server;
  const used = (part: { totalBytes: number; availableBytes: number }) =>
    part.totalBytes - part.availableBytes;
  return (
    <Card>
      <div className="stats three">
        <div>
          <span>CPU</span>
          <strong>
            {cpu === null ? "-" : percent(cpu)} <small>dari {server.cpus} vCPU</small>
          </strong>
          <Meter value={cpu ?? 0} max={1} label="CPU terpakai" tone="cpu" />
        </div>
        <div>
          <span>RAM</span>
          <strong>
            {bytes(used(memory))} <small>dari {bytes(memory.totalBytes)}</small>
          </strong>
          <Meter value={used(memory)} max={memory.totalBytes} label="RAM terpakai" tone="ram" />
        </div>
        <div>
          <span>Disk</span>
          <strong>
            {bytes(used(disk))} <small>dari {bytes(disk.totalBytes)}</small>
          </strong>
          <Meter value={used(disk)} max={disk.totalBytes} label="Disk terpakai" tone="disk" />
        </div>
      </div>
    </Card>
  );
}

function CheckRow({ check }: { check: Check }) {
  const { status, label } = check;
  const [tone, word] = CHECK_STATUS[status];
  const { link, text, command } = checkHelp(check);
  return (
    <li>
      <Tick status={tone} />
      <div>
        <strong>
          <span className="sr-only">{word}: </span>
          {label}
        </strong>
        {text && <p className="dim">{text}</p>}
        {command && (
          <>
            {!text && <p className="dim">Jalankan perintah berikut di terminal server.</p>}
            <div className="command">
              <code>{command}</code>
              <CopyButton what="Perintah" value={command} />
            </div>
          </>
        )}
      </div>
      {link && (
        <Link className="btn sm" to={link.to}>
          {link.label}
        </Link>
      )}
    </li>
  );
}

const ramClass = ({ kind, slot }: RamPart) =>
  slot === null ? (kind === "app" ? "rest" : kind) : `data-${slot}`;

/** All RAM in one bar: first the database services, then the apps. Apps stand in the order of their colours, so that neighbours are easy to tell apart. */
function RamBar({ parts, total }: { parts: RamPart[]; total: number }) {
  const width = 1000;
  let x = 0;
  const order = ({ kind, slot }: RamPart) =>
    slot === "postgres" ? -1 : slot === "mariadb" ? 0 : (slot ?? (kind === "app" ? 9 : 10));
  return (
    <svg
      className="ram-bar"
      viewBox={`0 0 ${width} 24`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {[...parts]
        .sort((a, b) => order(a) - order(b))
        .map((part) => {
          const share = (part.bytes / total) * width;
          const from = x;
          x += share;
          return (
            <rect
              key={part.key}
              className={ramClass(part)}
              x={from}
              width={Math.max(share - 3, 1)}
              height="24"
            >
              <title>{`${part.label}: ${bytes(part.bytes)}`}</title>
            </rect>
          );
        })}
    </svg>
  );
}

function Ram({
  memory,
  apps,
  services,
}: {
  memory: ServerStats["memory"];
  apps: Overview["apps"];
  services: DatabaseServiceDetail[];
}) {
  // The list has only the apps of the active space.
  const { shared } = useSession().session;
  const parts = ramParts(memory, apps, shared ? "Sistem dan ruang lain" : "Sistem", services);
  const inApps = parts.filter(({ kind }) => kind === "app" || kind === "database");
  const withServices = inApps.some(({ kind }) => kind === "database");
  const largest = Math.max(...inApps.map((part) => part.bytes));
  return (
    <Card
      title="Pembagian RAM"
      text={`Aplikasi, ${withServices ? "layanan database, " : ""}sistem, dan yang masih tersedia`}
      pad
    >
      <RamBar parts={parts} total={memory.totalBytes} />
      <ul className="ram-legend">
        {parts
          .filter(({ kind }) => kind === "system" || kind === "free")
          .map((part) => (
            <li key={part.key}>
              <span className={`ram-key ${ramClass(part)}`} aria-hidden="true" />
              {part.label} <b className="num">{bytes(part.bytes)}</b>
              <span className="dim num">{percent(part.bytes / memory.totalBytes)}</span>
            </li>
          ))}
      </ul>
      {inApps.length > 0 && (
        <>
          <h3 className="chart-title">
            {withServices ? "Per aplikasi dan layanan database" : "Per aplikasi"}
          </h3>
          <ul className="ram-list">
            {inApps.map((part) => (
              <li key={part.key}>
                <span className={`ram-key ${ramClass(part)}`} aria-hidden="true" />
                <span className="cut">{part.label}</span>
                <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                  <rect
                    className={ramClass(part)}
                    width={Math.max((part.bytes / largest) * 100, 1)}
                    height="10"
                  />
                </svg>
                <b className="num">{bytes(part.bytes)}</b>
                <span className="dim num">{percent(part.bytes / memory.totalBytes)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function History() {
  const [range, setRange] = useState<RangeKey>("24h");
  const { data, error, loading, reload } = useRemote<ServerMetrics>(
    `/api/metrics/server?range=${range}`,
    60_000,
  );
  const points = data?.points ?? [];
  const shared = data && {
    times: points.map((p) => p.t),
    step: data.step,
    from: data.from,
    to: data.to,
    yMax: 1,
    yTicks: PERCENT_TICKS,
    format: percent,
    stale: loading,
  };
  return (
    <Card
      title="Riwayat pemakaian"
      text="Rata-rata per titik. Arahkan kursor ke grafik untuk melihat angkanya."
      actions={<RangePicker value={range} onChange={setRange} />}
      pad
    >
      {error !== null && !data && (
        <RetryNotice title="Grafik tidak dapat dimuat" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="chart-empty">Memuat grafik…</p>}
      {shared && (
        <div className="charts">
          <div>
            <h3 className="chart-title">CPU terpakai</h3>
            <LineChart
              label="CPU terpakai"
              series={[{ key: "cpu", label: "CPU", tone: "cpu", values: points.map((p) => p.cpu) }]}
              {...shared}
            />
          </div>
          <div>
            <h3 className="chart-title">Memori dan disk terpakai</h3>
            <LineChart
              label="Memori dan disk terpakai"
              series={[
                { key: "mem", label: "RAM", tone: "ram", values: points.map((p) => p.mem) },
                { key: "swap", label: "Swap", tone: "swap", values: points.map((p) => p.swap) },
                { key: "disk", label: "Disk", tone: "disk", values: points.map((p) => p.disk) },
              ]}
              {...shared}
            />
          </div>
        </div>
      )}
    </Card>
  );
}

function Certs({ data }: { data: Overview }) {
  const columns: Column<Overview["certs"][number]>[] = [
    {
      label: "Domain",
      cell: (cert) => (
        <>
          {cert.domain}
          <CertProblem cert={cert} />
        </>
      ),
    },
    { label: "Sisa", cell: (cert) => <CertPill cert={cert} /> },
    {
      label: "Berlaku sampai",
      cell: ({ validTo }) => <span className="dim">{dateTime(validTo)}</span>,
    },
  ];
  const checked = data.certs.map(({ checkedAt }) => checkedAt).sort()[0];
  return (
    <Card
      title="Sertifikat HTTPS"
      text={
        checked
          ? `Diperpanjang otomatis. Terakhir diperiksa ${ago(checked)}.`
          : "Diperpanjang otomatis."
      }
    >
      {data.certs.length === 0 ? (
        <Empty
          title="Belum ada sertifikat"
          action={
            <Link className="btn" to="/domains">
              Lihat domain
            </Link>
          }
        >
          Sertifikat tampil di sini beberapa menit setelah aplikasi dengan domain selesai di-deploy.
        </Empty>
      ) : (
        <Table
          label="Sertifikat HTTPS"
          columns={columns}
          rows={data.certs}
          rowKey={({ domain }) => domain}
        />
      )}
    </Card>
  );
}

function System({ server }: { server: ServerStats }) {
  const { swap, updatesPending } = server;
  const facts: [string, string][] = [
    ["Beban rata-rata", server.load.map((n) => n.toFixed(2).replace(".", ",")).join(" / ")],
    [
      "Swap",
      swap.totalBytes === 0
        ? "Tidak ada"
        : `${bytes(swap.totalBytes - swap.freeBytes)} terpakai dari ${bytes(swap.totalBytes)}`,
    ],
    [
      "Pembaruan sistem",
      updatesPending === null
        ? "Tidak diketahui"
        : updatesPending === 0
          ? "Sudah terbaru"
          : `${updatesPending} paket menunggu`,
    ],
    [
      "Mulai ulang server",
      server.rebootRequired ? "Diperlukan setelah pembaruan sistem" : "Tidak diperlukan",
    ],
  ];
  return (
    <Card title="Sistem" pad>
      <dl className="facts">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd className="num">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
