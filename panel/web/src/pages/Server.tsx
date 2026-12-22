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
import { checkHelp, sortChecks } from "../lib/check-links";
import { type RamPart, ramParts } from "../lib/ram";
import { useOverview } from "../overview";
import { CertPill, CertProblem } from "../ui/cert";
import { Card, Empty, PageHead, Spinner, type Status, Tick } from "../ui/controls";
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
          <System server={data.server} cpu={data.cpu} />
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

/** "11 normal, 1 perlu perhatian". */
function countText(checks: Check[]): string {
  const count = (status: Check["status"]) => checks.filter((c) => c.status === status).length;
  return (["ok", "fail", "warn", "skip"] as const)
    .map((status) => [count(status), CHECK_STATUS[status][1].toLowerCase()] as const)
    .filter(([number]) => number > 0)
    .map(([number, text]) => `${number} ${text}`)
    .join(", ");
}

function Checks() {
  const { data, error, loading, reload } = useLive(getChecks, null);
  return (
    <Card
      title="Hasil pemeriksaan"
      text={data ? countText(data) : "Memeriksa layanan, jaringan, dan kapasitas server"}
      actions={
        <button
          type="button"
          className="btn sm"
          aria-disabled={loading}
          onClick={() => loading || reload()}
        >
          {loading && <Spinner />}
          {loading ? "Memeriksa…" : "Periksa lagi"}
        </button>
      }
    >
      {error !== null && (
        <div className="pad">
          <RetryNotice title="Server tidak dapat diperiksa" reason={error} onRetry={reload} />
        </div>
      )}
      {data && (
        <ul className="list">
          {sortChecks(data).map((check) => (
            // Satu nama dapat memiliki beberapa hasil (Layanan, Sertifikat); labelnya selalu berbeda.
            <CheckRow key={`${check.name} ${check.label}`} check={check} />
          ))}
        </ul>
      )}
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
  const used = memory.totalBytes - memory.availableBytes;
  return (
    <Card
      title="Pemakaian RAM"
      text={`${bytes(used)} terpakai dari ${bytes(memory.totalBytes)}`}
      pad
    >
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

function System({ server, cpu }: { server: ServerStats; cpu: number | null }) {
  const { disk, swap, updatesPending } = server;
  const facts: [string, string][] = [
    ["CPU", `${cpu === null ? "-" : percent(cpu)} dari ${server.cpus} vCPU`],
    ["Beban rata-rata", server.load.map((n) => n.toFixed(2).replace(".", ",")).join(" / ")],
    ["Disk", `${bytes(disk.availableBytes)} tersisa dari ${bytes(disk.totalBytes)}`],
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
