import { useCallback, useState } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router";
import { type Alert, type AlertsInfo, type AuditEntry, api, getJobs, type JobView } from "../api";
import { ago, dateTime, durationBetween, jobTitle } from "../format";
import { auditTitle, searchAudit } from "../lib/audit-words";
import { useSession } from "../session";
import {
  Card,
  Empty,
  NavTabs,
  Notice,
  PageHead,
  Pill,
  Segmented,
  type Status,
  Tick,
} from "../ui/controls";
import { JobLog, JobPill } from "../ui/job-log";
import { JOBS_PATH, jobPath, useJob } from "../ui/jobs";
import { type Column, Table } from "../ui/table";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";

const TABS: [string, string][] = [
  ["/activity", "Peringatan"],
  [JOBS_PATH, "Proses"],
  ["/activity/history", "Riwayat"],
];

export function ActivityPage() {
  const { tab } = useParams();
  const { space } = useSession();
  if (tab !== undefined && !TABS.some(([to]) => to === `/activity/${tab}`))
    return <Navigate to="/activity" replace />;
  return (
    <>
      <PageHead title="Aktivitas" />
      {/* Without a space there are only the jobs of the server. */}
      {space !== null && <NavTabs label="Bagian aktivitas" tabs={TABS} />}
      {tab === undefined && <Alerts />}
      {tab === "jobs" && <Jobs />}
      {tab === "history" && <History />}
    </>
  );
}

const Loading = () => <p className="page-state">Memuat…</p>;

// ---- Peringatan -----------------------------------------------------------------------------

const getAlerts = () => api<AlertsInfo>("GET", "/api/alerts");
const LEVEL_STATUS: Record<Alert["level"], Status> = {
  critical: "bad",
  warning: "warn",
  info: "off",
};

function Alerts() {
  const { data, error, reload } = useLive(getAlerts, 30_000);
  const { role } = useSession().session;
  const stale = error !== null && (
    <div className="tab-notice">
      <RetryNotice title="Peringatan tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <Loading />;
  const channels = [data.discord === "on" && "Discord", data.telegram === "on" && "Telegram"]
    .filter(Boolean)
    .join(" dan ");
  const past = data.recent.filter(
    ({ resolvedAt, kind }) => resolvedAt !== null || kind === "event",
  );
  return (
    <>
      {stale}
      <Card
        title="Perlu perhatian"
        text={
          data.lastTickAt
            ? `${role === "manager" ? "Server dan aplikasi" : "Aplikasi"} diperiksa setiap menit. Terakhir ${ago(data.lastTickAt)}.`
            : "Pemeriksaan pertama berjalan beberapa detik setelah panel menyala."
        }
        footer={
          <>
            <span>
              {channels
                ? `Peringatan turut dikirim ke ${channels}.`
                : "Peringatan hanya tampil di panel ini."}
              {(data.unsent ?? 0) > 0 && ` ${data.unsent} pesan menunggu dikirim ulang.`}
            </span>
            <Link className="btn sm" to="/connections/notifications">
              Atur notifikasi
            </Link>
          </>
        }
      >
        {data.open.length === 0 ? (
          <Empty title="Tidak ada peringatan aktif">
            {role === "manager"
              ? "Jika sebuah aplikasi, sertifikat, atau server bermasalah, penjelasannya tampil di sini."
              : "Jika sebuah aplikasi atau sertifikat bermasalah, penjelasannya tampil di sini."}
          </Empty>
        ) : (
          <ul className="list">
            {data.open.map((alert) => (
              <AlertRow key={alert.id} alert={alert} />
            ))}
          </ul>
        )}
      </Card>
      {past.length > 0 && (
        <Card title="Sebelumnya">
          <ul className="list">
            {past.map((alert) => (
              <AlertRow key={alert.id} alert={alert} />
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

function AlertRow({ alert }: { alert: Alert }) {
  const { title, detail, level, kind, openedAt, resolvedAt } = alert;
  const over = kind === "state" && resolvedAt !== null;
  return (
    <li>
      <Tick status={over ? "ok" : LEVEL_STATUS[level]} />
      <div className="alert-row">
        <strong>{title}</strong>
        {detail && <p className="dim">{detail}</p>}
        <p className="dim sm-t when">
          <time dateTime={openedAt} title={dateTime(openedAt)}>
            {kind === "event" ? ago(openedAt) : `Sejak ${ago(openedAt)}`}
          </time>
          {over && resolvedAt && `, pulih setelah ${durationBetween(openedAt, resolvedAt)}`}
        </p>
      </div>
      {over && <Pill status="ok">Pulih</Pill>}
    </li>
  );
}

// ---- Proses ---------------------------------------------------------------------------------

function Jobs() {
  const { jobs } = useJob();
  // Selang yang berganti langsung memuat ulang: proses yang baru mulai atau berakhir segera tampil.
  const { data, error, reload } = useLive(getJobs, jobs.length > 0 ? 3_000 : 15_000);
  const [search] = useSearchParams();
  const wanted = search.get("job");

  const stale = error !== null && (
    <div className="tab-notice">
      <RetryNotice title="Daftar proses tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <Loading />;

  // Tanpa alamat sendiri, yang dibuka adalah yang sedang berjalan, atau yang terakhir.
  const open = wanted ?? (data.find(({ status }) => status === "running") ?? data[0])?.id ?? null;
  const missing = wanted !== null && ![...data, ...jobs].some(({ id }) => id === wanted);
  return (
    <>
      {stale}
      {missing && (
        <div className="tab-notice">
          <Notice status="off" title="Proses ini tidak lagi tercatat">
            Hanya 50 proses terakhir yang disimpan.
          </Notice>
        </div>
      )}
      <Card
        title="Proses"
        text="Pekerjaan yang berjalan di server, seperti pencadangan dan pemasangan runtime. Tetap berjalan meskipun halaman ini ditutup."
      >
        {data.length === 0 ? (
          <Empty title="Belum ada proses">
            Proses tampil di sini setelah Anda mencadangkan, memulihkan, memasang runtime, atau
            menjalankan perintah.
          </Empty>
        ) : (
          <ul className="job-list">
            {data.map((job) => (
              <JobRow key={job.id} job={job} open={job.id === open} onEnd={reload} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function JobRow({ job, open, onEnd }: { job: JobView; open: boolean; onEnd: () => void }) {
  // Proses yang selesai dalam satu menit tidak perlu disebut lamanya.
  const long =
    job.finishedAt !== null && Date.parse(job.finishedAt) - Date.parse(job.startedAt) >= 60_000;
  return (
    <li>
      <div className="job-row">
        <div>
          <Link
            className="row-link"
            to={jobPath(job.id)}
            replace={open}
            aria-current={open ? "true" : undefined}
          >
            <strong>{jobTitle(job)}</strong>
          </Link>
          <p className="dim sm-t when">
            <time dateTime={job.startedAt} title={dateTime(job.startedAt)}>
              {ago(job.startedAt)}
            </time>
            , oleh {job.actor}
            {long && job.finishedAt && `, selama ${durationBetween(job.startedAt, job.finishedAt)}`}
          </p>
        </div>
        <JobPill job={job} />
      </div>
      {open && (
        <div className="job-open">
          {/* onEnd juga dipanggil untuk proses yang sudah lama selesai. */}
          <JobLog key={job.id} job={job} onEnd={() => job.status === "running" && onEnd()} />
        </div>
      )}
    </li>
  );
}

// ---- Riwayat --------------------------------------------------------------------------------

/** Batas terbesar yang diberikan server. */
const LIMIT = 500;
const PAGE = 50;

function History() {
  const { data, error, reload } = useLive(
    useCallback(() => api<AuditEntry[]>("GET", `/api/audit?limit=${LIMIT}`), []),
    60_000,
  );
  const [text, setText] = useState("");
  const [show, setShow] = useState<"all" | "failed">("all");
  const [shown, setShown] = useState(PAGE);

  const stale = error !== null && (
    <div className="tab-notice">
      <RetryNotice title="Riwayat tidak dapat dimuat" reason={error} onRetry={reload} />
    </div>
  );
  if (!data) return stale || <Loading />;

  const found = searchAudit(data, text, show === "failed");
  const columns: Column<AuditEntry>[] = [
    { label: "Waktu", cell: ({ at }) => <span className="history-time">{dateTime(at)}</span> },
    {
      label: "Pelaku",
      cell: ({ username, cfEmail, ip }) => (
        <div>
          {username ?? "Tidak dikenal"}
          <p className="dim sm-t">{[cfEmail, ip].filter(Boolean).join(" · ")}</p>
        </div>
      ),
    },
    {
      label: "Aksi",
      cell: ({ action, target }) => (
        <div>
          {auditTitle(action)}
          {target && <p className="dim sm-t">{target}</p>}
        </div>
      ),
    },
    {
      label: "Hasil",
      cell: ({ ok, detail }) => (
        <div className="state-cell">
          <Pill status={ok ? "ok" : "bad"}>{ok ? "Berhasil" : "Gagal"}</Pill>
          {detail && <p className="dim sm-t">{detail}</p>}
        </div>
      ),
    },
  ];
  return (
    <>
      {stale}
      <Card
        footer={
          <>
            <span>
              {`${Math.min(shown, found.length)} dari ${found.length} catatan`}
              {data.length === LIMIT && `. Hanya ${LIMIT} catatan terakhir yang tersedia di sini.`}
            </span>
            {found.length > shown && (
              <button type="button" className="btn sm" onClick={() => setShown(shown + PAGE)}>
                Tampilkan lebih banyak
              </button>
            )}
          </>
        }
      >
        <div className="tools">
          <input
            type="search"
            className="search"
            aria-label="Cari di riwayat"
            placeholder="Cari aksi, aplikasi, atau pelaku"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setShown(PAGE);
            }}
          />
          <Segmented
            label="Hasil"
            value={show}
            options={[
              ["all", "Semua"],
              ["failed", "Gagal"],
            ]}
            onChange={(value) => {
              setShow(value);
              setShown(PAGE);
            }}
          />
        </div>
        {found.length > 0 ? (
          <Table
            label="Riwayat"
            columns={columns}
            rows={found.slice(0, shown)}
            rowKey={({ id }) => id}
          />
        ) : (
          <Empty title={data.length === 0 ? "Belum ada riwayat" : "Tidak ada yang cocok"}>
            {data.length === 0
              ? "Setiap kali seseorang masuk atau mengubah sesuatu, catatannya tampil di sini."
              : "Ubah kata pencarian, atau pilih Semua."}
          </Empty>
        )}
      </Card>
    </>
  );
}
