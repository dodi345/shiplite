import { type ReactNode, useEffect, useRef, useState } from "react";
import { getUsage, type SpaceUsage } from "../api";
import { ago, bytes, percent } from "../format";
import { type CpuSample, cpuShare, type QuotaWords, quotaWords, restartEffect } from "../lib/usage";
import { useSession } from "../session";
import { Card, Meter, Notice, PageHead } from "../ui/controls";
import { useAppActions } from "./app/actions";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";

const EVERY_MS = 15_000;
/** CPU needs two measurements; the second one comes sooner. */
const FIRST_MS = 3_000;
const MB = 1024 ** 2;

export type Measured = { usage: SpaceUsage; at: number };
const measure = async (): Promise<Measured> => ({ usage: await getUsage(), at: Date.now() });

/** What the apps of the active space use, against its quota. */
export function UsagePage() {
  const { data, error, reload } = useLive(measure, EVERY_MS);
  const cpu = useCpu(data, reload);
  const { role } = useSession().session;
  const usage = data?.usage;
  const memory = quotaWords(
    "memory",
    usage?.memoryMb ?? null,
    usage?.limits?.memoryMb ?? null,
    role,
  );
  const disk = quotaWords("disk", usage?.diskMb ?? null, usage?.limits?.diskMb ?? null, role);
  return (
    <>
      <PageHead title="Pemakaian" text="RAM, CPU, dan disk yang dipakai aplikasi Anda." />
      {error !== null && (
        <RetryNotice title="Pemakaian tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!usage && error === null && <p className="page-state">Memuat…</p>}
      {[memory, disk].map(
        ({ status, title, text }) =>
          title && (
            <Notice key={title} status={status} title={title}>
              {text}
            </Notice>
          ),
      )}
      {usage && (
        <>
          <Numbers usage={usage} cpu={cpu} memory={memory} disk={disk} />
          {usage.pendingRestart.length > 0 && (
            <PendingRestart
              apps={usage.pendingRestart}
              quota={usage.limits !== null}
              onChanged={reload}
            />
          )}
        </>
      )}
    </>
  );
}

/** Share of one CPU since the previous answer; null = not known yet. */
export function useCpu(data: Measured | null, reload: () => void): number | null {
  const before = useRef<CpuSample | null>(null);
  const [share, setShare] = useState<number | null>(null);
  useEffect(() => {
    if (data === null) return;
    const now = { cpuUsec: data.usage.cpuUsec, at: data.at };
    const first = before.current === null;
    setShare(cpuShare(before.current, now));
    before.current = now;
    if (!first) return;
    const timer = setTimeout(reload, FIRST_MS);
    return () => clearTimeout(timer);
  }, [data, reload]);
  return share;
}

function Numbers({
  usage: { memoryMb, diskMb, diskAt, limits, cpuUsec },
  cpu,
  memory,
  disk,
}: {
  usage: SpaceUsage;
  cpu: number | null;
  memory: QuotaWords;
  disk: QuotaWords;
}) {
  const fine = memory.title === null && disk.title === null;
  return (
    <Card
      footer={
        limits && (
          <span>
            {fine ? "Pemakaian masih di bawah jatah." : "Jatah diatur oleh pengelola server."}
          </span>
        )
      }
    >
      <div className="stats three">
        <Quota label="RAM" used={memoryMb} limit={limits?.memoryMb ?? null} words={memory}>
          Seluruh aplikasi yang berjalan
        </Quota>
        <div>
          <span>CPU</span>
          <strong className="num">
            {cpu !== null ? percent(cpu) : cpuUsec === null ? "-" : "…"} <small>dari 1 CPU</small>
          </strong>
          <Meter value={cpu ?? 0} max={1} label="CPU" tone="cpu" />
          <span className="stat-note">Dibagi rata saat server sibuk</span>
        </div>
        <Quota label="Disk" used={diskMb} limit={limits?.diskMb ?? null} words={disk}>
          {diskAt === null ? "Belum diukur" : `Diukur ${ago(diskAt)}`}
        </Quota>
      </div>
    </Card>
  );
}

export function Quota({
  label,
  used,
  limit,
  words,
  children,
}: {
  label: "RAM" | "Disk";
  used: number | null;
  limit: number | null;
  words: QuotaWords;
  children: ReactNode;
}) {
  return (
    <div>
      <span>{label}</span>
      <strong className="num">
        {bytes(used === null ? null : used * MB)}{" "}
        {limit !== null && <small className="stat-of">dari {bytes(limit * MB)}</small>}
      </strong>
      {limit !== null && (
        <Meter
          value={used ?? 0}
          max={limit}
          label={label}
          status={words.status}
          tone={label === "RAM" ? "ram" : "disk"}
        />
      )}
      <span className="stat-note">{children}</span>
    </div>
  );
}

function PendingRestart({
  apps,
  quota,
  onChanged,
}: {
  apps: string[];
  quota: boolean;
  onChanged: () => void;
}) {
  const { restart, busy } = useAppActions(onChanged);
  const { shared } = useSession().session;
  return (
    <Card title="Perlu dimulai ulang" text={`Aplikasi berikut ${restartEffect(quota, shared)}`}>
      <ul className="list">
        {apps.map((name) => (
          <li key={name}>
            <div>
              <strong>{name}</strong>
            </div>
            <button
              type="button"
              className="btn sm"
              aria-label={`Mulai ulang ${name}`}
              disabled={busy.has(name)}
              onClick={() => restart(name)}
            >
              Mulai ulang
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
