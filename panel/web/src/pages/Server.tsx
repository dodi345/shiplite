import { useState } from "react";
import { Link } from "react-router";
import {
  type Check,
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
import { CertPill, CertProblem } from "../ui/cert";
import { Card, Empty, Meter, PageHead, Spinner, type Status, Tick } from "../ui/controls";
import { CopyButton } from "../ui/copy";
import { type Column, Table } from "../ui/table";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";

const PERCENT_TICKS = [0, 0.5, 1];

export function ServerPage() {
  const { data, error, reload } = useOverview();
  return (
    <>
      <PageHead
        title="Kondisi server"
        text={data && `${data.server.hostname}, menyala ${duration(data.server.uptimeSeconds)}`}
      />
      {data && <Usage server={data.server} cpu={data.cpu} />}
      <Checks />
      {!data && error !== null && (
        <RetryNotice title="Data server tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {data && <Ram data={data} />}
      <History />
      {data && (
        <div className="grid2">
          <Certs data={data} />
          <System server={data.server} />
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
          <Meter value={cpu ?? 0} max={1} label="CPU terpakai" />
        </div>
        <div>
          <span>RAM</span>
          <strong>
            {bytes(used(memory))} <small>dari {bytes(memory.totalBytes)}</small>
          </strong>
          <Meter value={used(memory)} max={memory.totalBytes} label="RAM terpakai" />
        </div>
        <div>
          <span>Disk</span>
          <strong>
            {bytes(used(disk))} <small>dari {bytes(disk.totalBytes)}</small>
          </strong>
          <Meter value={used(disk)} max={disk.totalBytes} label="Disk terpakai" />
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

/** Batang seluruh RAM. Warna membedakan aplikasi, sistem, dan yang tersedia; namanya ada di daftar dengan urutan sama. */
function RamBar({ parts, total }: { parts: RamPart[]; total: number }) {
  const width = 1000;
  let x = 0;
  return (
    <svg
      className="ram-bar"
      viewBox={`0 0 ${width} 24`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {parts.map(({ key, label, bytes: size, kind }) => {
        const share = (size / total) * width;
        const from = x;
        x += share;
        return (
          <rect key={key} className={kind} x={from} width={Math.max(share - 3, 1)} height="24">
            <title>{`${label}: ${bytes(size)}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function Ram({ data }: { data: Overview }) {
  const { memory } = data.server;
  const parts = ramParts(memory, data.apps);
  return (
    <Card title="Pembagian RAM" text="Aplikasi, sistem, dan yang masih tersedia" pad>
      <RamBar parts={parts} total={memory.totalBytes} />
      <ul className="ram-list">
        {parts.map(({ key, label, bytes: size, kind }) => (
          <li key={key}>
            <span className={`ram-key ${kind}`} aria-hidden="true" />
            <span className="cut">{label}</span>
            <b className="num">{bytes(size)}</b>
            <span className="dim num">{percent(size / memory.totalBytes)}</span>
          </li>
        ))}
      </ul>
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
              series={[{ key: "cpu", label: "CPU", slot: 1, values: points.map((p) => p.cpu) }]}
              {...shared}
            />
          </div>
          <div>
            <h3 className="chart-title">Memori dan disk terpakai</h3>
            <LineChart
              label="Memori dan disk terpakai"
              series={[
                { key: "mem", label: "RAM", slot: 1, values: points.map((p) => p.mem) },
                { key: "swap", label: "Swap", slot: 2, values: points.map((p) => p.swap) },
                { key: "disk", label: "Disk", slot: 3, values: points.map((p) => p.disk) },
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
