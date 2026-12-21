import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import {
  type AppDetail,
  type AppInfo,
  type AppMetrics,
  api,
  type EnvKeys,
  type LogEntry,
  type RangeKey,
  type RestartResult,
} from "../api";
import { LineChart, niceMax, RangePicker, useRemote } from "../chart";
import {
  AppStatusPill,
  Bar,
  Callout,
  Card,
  ConfirmButton,
  Empty,
  PageState,
  Pill,
  Tabs,
} from "../components";
import {
  ago,
  appKind,
  bytes,
  commitUrl,
  dateTime,
  isService,
  limitBytes,
  uptimeText,
} from "../format";
import { IconExternal, IconRefresh, IconRestart, IconUndo } from "../icons";
import { useOverview } from "../overview";
import { useToast, withToast } from "../toast";

type TabKey = "ringkasan" | "log" | "env" | "deploy";

const healthy = (status: number) => status >= 200 && status < 400;

export function AppDetailPage() {
  const { name = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const overview = useOverview();
  const [app, setApp] = useState<AppDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"restart" | "rollback" | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const toast = useToast();

  const load = useCallback(() => {
    api<AppDetail>("GET", `/api/apps/${name}`)
      .then((detail) => {
        setApp(detail);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Gagal memuat"));
  }, [name]);
  useEffect(load, [load]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: atur ulang saat pindah app
  useEffect(() => {
    setRollbackOpen(false);
  }, [name]);

  const run = async (
    kind: "restart" | "rollback",
    action: () => Promise<unknown>,
    success: string,
  ) => {
    setBusy(kind);
    const ok = await withToast(
      toast,
      {
        loading: kind === "restart" ? `Me-restart ${name}…` : `Rollback ${name}…`,
        success,
        failure: kind === "restart" ? `Restart ${name} gagal` : `Rollback ${name} gagal`,
      },
      action,
    );
    if (ok) setRollbackOpen(false);
    setBusy(null);
    load();
    overview.reload();
  };

  if (!app) return <PageState error={error} />;
  const summary = overview.data?.apps.find((a) => a.name === name) ?? null;

  const tabs: [TabKey, string][] = isService(app)
    ? [
        ["ringkasan", "Ringkasan"],
        ["log", "Log"],
        ["env", "Environment"],
        ["deploy", "Deploy"],
      ]
    : [
        ["ringkasan", "Ringkasan"],
        ["deploy", "Deploy"],
      ];
  const requested = searchParams.get("tab");
  const tab = tabs.find(([key]) => key === requested)?.[0] ?? "ringkasan";
  const setTab = (next: TabKey) =>
    setSearchParams(next === "ringkasan" ? {} : { tab: next }, { replace: true });

  return (
    <>
      <section className="card">
        <div className="app-head">
          <div className="app-meta">
            <AppStatusPill app={app} />
            <span className="tag">{appKind(app)}</span>
            <span className="app-links">
              {app.domains.map((domain) => (
                <a key={domain} href={`https://${domain}`} target="_blank" rel="noreferrer">
                  {domain}
                  <IconExternal />
                  <span className="sr-only"> (tab baru)</span>
                </a>
              ))}
            </span>
          </div>
          {isService(app) && (
            <div className="app-actions">
              <ConfirmButton
                label={busy === "restart" ? "Me-restart…" : "Restart"}
                confirmLabel="Ya, restart"
                icon={<IconRestart />}
                disabled={busy !== null}
                onConfirm={() =>
                  run(
                    "restart",
                    () => api("POST", `/api/apps/${name}/restart`, {}),
                    `${name} di-restart, health check sehat`,
                  )
                }
              />
              <button
                type="button"
                className="btn danger-outline"
                disabled={busy !== null || !app.previous}
                title={app.previous ? undefined : "Belum ada versi sebelumnya"}
                aria-expanded={rollbackOpen}
                onClick={() => setRollbackOpen((open) => !open)}
              >
                <IconUndo />
                Rollback
              </button>
            </div>
          )}
        </div>
        {rollbackOpen && app.previous && (
          <RollbackPanel
            name={name}
            target={app.previous.sha.slice(0, 7)}
            busy={busy === "rollback"}
            onCancel={() => setRollbackOpen(false)}
            onRollback={(confirm) =>
              run(
                "rollback",
                () => api("POST", `/api/apps/${name}/rollback`, { confirm }),
                `${name} kembali ke ${app.previous?.sha.slice(0, 7)}`,
              )
            }
          />
        )}
      </section>

      <AppTiles app={app} summary={summary} />

      <div>
        <Tabs label="Bagian app" value={tab} tabs={tabs} onChange={setTab} />
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "ringkasan" && <AppHistory name={name} app={app} />}
        {tab === "log" && <LogSection name={name} />}
        {tab === "env" && <EnvSection name={name} onChanged={load} />}
        {tab === "deploy" && <DeployHistory app={app} />}
      </div>
    </>
  );
}

function AppTiles({ app, summary }: { app: AppDetail; summary: AppInfo | null }) {
  const url = commitUrl(app.current);
  const version = (
    <div className="card tile">
      <p className="tile-label">Versi</p>
      <p className="tile-value mono">
        {app.current ? (
          url ? (
            <a href={url} target="_blank" rel="noreferrer">
              {app.current.sha.slice(0, 7)}
            </a>
          ) : (
            app.current.sha.slice(0, 7)
          )
        ) : (
          "-"
        )}
      </p>
      <p className="tile-sub">
        Deploy {ago(app.current?.at)}
        {app.previous && ` · sebelumnya ${app.previous.sha.slice(0, 7)}`}
      </p>
    </div>
  );

  if (!isService(app)) {
    const check = summary?.lastCheck ?? null;
    return (
      <section className="tiles" aria-label="Keadaan app">
        {version}
        <div className="card tile">
          <p className="tile-label">Cek lewat Caddy</p>
          <p className="tile-value">
            {check ? (check.status === 0 ? "Tidak menjawab" : `HTTP ${check.status}`) : "-"}
          </p>
          <p className="tile-sub">{check ? `${check.ms} ms · ${ago(check.at)}` : "Belum dicek"}</p>
        </div>
        <div className="card tile">
          <p className="tile-label">Uptime 24 jam</p>
          <p className="tile-value num">{uptimeText(summary?.uptime24h)}</p>
          <p className="tile-sub">Menit dengan situs bisa diakses</p>
        </div>
      </section>
    );
  }

  const limit = limitBytes(app.memoryLimit);
  const memory = app.unit?.memoryBytes ?? null;
  const health = app.healthCheck;
  const since = app.unit?.since ? Date.parse(app.unit.since) : Number.NaN;

  return (
    <section className="tiles" aria-label="Keadaan app">
      {version}
      <div className="card tile">
        <p className="tile-label">Proses</p>
        <p className="tile-value">
          {app.unit?.active === "active" ? "Berjalan" : (app.unit?.active ?? "-")}
        </p>
        <p className="tile-sub">
          Restart otomatis {app.unit?.restarts ?? 0}
          {!Number.isNaN(since) && ` · start ${ago(new Date(since).toISOString())}`}
        </p>
      </div>
      <div className="card tile">
        <p className="tile-label">RAM</p>
        <p className="tile-value num">
          {bytes(memory)}
          {limit !== null && <span className="unit"> / {bytes(limit)}</span>}
        </p>
        <p className="tile-sub">Batas memori dari deploy.json</p>
        {memory !== null && limit !== null && <Bar value={memory} max={limit} label="RAM app" />}
      </div>
      <div className="card tile">
        <p className="tile-label">Health {app.health}</p>
        <p className="tile-value">
          {!health ? "-" : health.status === 0 ? "Tidak menjawab" : `HTTP ${health.status}`}
        </p>
        <p className="tile-sub">
          {health ? `${health.ms} ms · ${healthy(health.status) ? "sehat" : "gagal"}` : "-"} ·
          uptime 24 jam {uptimeText(summary?.uptime24h)}
        </p>
      </div>
    </section>
  );
}

function RollbackPanel({
  name,
  target,
  busy,
  onCancel,
  onRollback,
}: {
  name: string;
  target: string;
  busy: boolean;
  onCancel: () => void;
  onRollback: (confirm: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="confirm-panel"
      onSubmit={(event) => {
        event.preventDefault();
        onRollback(text);
      }}
    >
      <p>
        Kembali ke versi <span className="mono">{target}</span>. Ketik <strong>{name}</strong> untuk
        konfirmasi.
      </p>
      <input
        aria-label={`Ketik ${name} untuk konfirmasi rollback`}
        placeholder={name}
        value={text}
        autoComplete="off"
        onChange={(event) => setText(event.target.value)}
        disabled={busy}
      />
      <button type="submit" className="btn danger" disabled={busy || text !== name}>
        {busy ? "Rollback…" : "Rollback sekarang"}
      </button>
      <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
        Batal
      </button>
    </form>
  );
}

const RANGE_NAMES: Record<RangeKey, string> = { "1h": "1 jam", "24h": "24 jam", "7d": "7 hari" };

/** Grafik RAM dan waktu respons app + uptime pada rentang yang dipilih. */
function AppHistory({ name, app }: { name: string; app: AppDetail }) {
  const [range, setRange] = useState<RangeKey>("24h");
  const { data, error, loading } = useRemote<AppMetrics>(
    `/api/metrics/apps/${name}?range=${range}`,
    60_000,
  );
  const points = data?.points ?? [];
  const limit = limitBytes(app.memoryLimit);
  const memoryMax = Math.max(0, ...points.map((p) => p.memory ?? 0));
  const memoryTop = limit ?? niceMax(memoryMax * 1.2);
  const msMax = niceMax(Math.max(100, ...points.map((p) => p.ms ?? 0)) * 1.1);

  return (
    <Card
      title="Riwayat"
      description={
        data ? (
          <>
            Uptime {RANGE_NAMES[range]}: <strong>{uptimeText(data.uptime)}</strong> (menit dengan
            health check sehat)
          </>
        ) : undefined
      }
      actions={<RangePicker value={range} onChange={setRange} />}
    >
      {error && !data && <PageState error={error} />}
      {!data && !error && <p className="chart-empty">Memuat grafik…</p>}
      {data && (
        <div className="charts">
          {isService(app) && (
            <div>
              <h3 className="chart-title">RAM</h3>
              <LineChart
                label="RAM app"
                times={points.map((p) => p.t)}
                series={[
                  { key: "memory", label: "RAM", slot: 1, values: points.map((p) => p.memory) },
                ]}
                step={data.step}
                from={data.from}
                to={data.to}
                yMax={memoryTop}
                yTicks={[0, memoryTop / 2, memoryTop]}
                format={(v) => bytes(v)}
                limit={
                  limit === null ? undefined : { value: limit, label: `batas ${bytes(limit)}` }
                }
                stale={loading}
              />
            </div>
          )}
          <div>
            <h3 className="chart-title">
              Waktu respons {isService(app) ? `health ${app.health ?? "/"}` : "lewat Caddy"}
            </h3>
            <LineChart
              label="Waktu respons"
              times={points.map((p) => p.t)}
              series={[{ key: "ms", label: "Respons", slot: 1, values: points.map((p) => p.ms) }]}
              step={data.step}
              from={data.from}
              to={data.to}
              yMax={msMax}
              yTicks={[0, msMax / 2, msMax]}
              format={(v) => `${Math.round(v)} ms`}
              stale={loading}
            />
          </div>
        </div>
      )}
    </Card>
  );
}

function DeployHistory({ app }: { app: AppDetail }) {
  const entries = [...app.history].reverse();
  return (
    <Card title="Riwayat deploy" description="20 deploy terakhir, terbaru di atas" flush>
      {entries.length === 0 ? (
        <Empty title="Belum ada deploy" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Versi</th>
                <th>Hasil</th>
                <th className="hide-sm">Keterangan</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const url = commitUrl(entry);
                return (
                  <tr key={`${entry.at}-${entry.release}`}>
                    <td className="nowrap">{dateTime(entry.at)}</td>
                    <td className="mono">
                      {url ? (
                        <a href={url} target="_blank" rel="noreferrer">
                          {entry.sha.slice(0, 7)}
                        </a>
                      ) : (
                        entry.sha.slice(0, 7)
                      )}
                    </td>
                    <td>
                      {entry.result === "failed" ? (
                        <Pill tone="bad">Gagal</Pill>
                      ) : entry.result === "rollback" ? (
                        <Pill tone="warn">Rollback</Pill>
                      ) : (
                        <Pill tone="ok">Berhasil</Pill>
                      )}
                    </td>
                    <td className="hide-sm muted">{entry.error ?? ""}</td>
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

function EnvSection({ name, onChanged }: { name: string; onChanged: () => void }) {
  const [env, setEnv] = useState<EnvKeys | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const toast = useToast();

  const load = useCallback(() => {
    api<EnvKeys>("GET", `/api/apps/${name}/env`)
      .then((data) => {
        setEnv(data);
        setLoadError(null);
      })
      .catch((err: unknown) =>
        setLoadError(err instanceof Error ? err.message : "Gagal memuat env"),
      );
  }, [name]);
  useEffect(load, [load]);

  const apply = async (method: "PUT" | "DELETE", key: string, value?: string) => {
    setBusy(true);
    const saving = method === "PUT";
    const id = toast.show({
      tone: "loading",
      title: `${saving ? "Menyimpan" : "Menghapus"} ${key} dan me-restart ${name}…`,
    });
    try {
      const result = await api<{ restart: RestartResult }>(
        method,
        `/api/apps/${name}/env/${key}`,
        saving ? { value } : {},
      );
      const done = saving ? "disimpan" : "dihapus";
      toast.update(
        id,
        result.restart.ok
          ? { tone: "ok", title: `${key} ${done}, ${name} di-restart` }
          : result.restart.reverted
            ? {
                tone: "bad",
                title: `${key} tidak ${saving ? "diubah" : "dihapus"}: restart gagal`,
                description: result.restart.error,
              }
            : {
                tone: "bad",
                title: `${key} ${done}, tapi restart gagal`,
                description: result.restart.error,
              },
      );
      setEditing(null);
    } catch (err) {
      toast.update(id, {
        tone: "bad",
        title: `Gagal ${saving ? "menyimpan" : "menghapus"} ${key}`,
        description: err instanceof Error ? err.message : "Terjadi kesalahan",
      });
    } finally {
      setBusy(false);
      load();
      onChanged();
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>, fixedKey?: string) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const key = fixedKey ?? String(form.get("key") ?? "").trim();
    void apply("PUT", key, String(form.get("value") ?? ""));
    event.currentTarget.reset();
  };

  return (
    <Card
      title="Environment"
      description="Nilai tidak pernah ditampilkan. Setiap perubahan langsung me-restart app lalu menjalankan health check."
      flush
    >
      {(loadError || !env || env.missing.length > 0) && (
        <div className="stack card-body">
          {loadError && <Callout tone="bad">{loadError}</Callout>}
          {env && env.missing.length > 0 && (
            <Callout tone="warn">Wajib tapi belum diisi: {env.missing.join(", ")}</Callout>
          )}
          {!env && !loadError && <p className="muted">Memuat…</p>}
        </div>
      )}
      {env && env.keys.length === 0 && <Empty title="Belum ada variabel" />}
      {env?.keys.map((key) => (
        <div key={key} className="env-row">
          <span className="env-key">
            <code>{key}</code>
            {env.required.includes(key) && <span className="tag">wajib</span>}
          </span>
          {editing === key ? (
            <form className="inline-form" onSubmit={(event) => submit(event, key)}>
              <input
                name="value"
                type="password"
                autoComplete="off"
                aria-label={`Nilai baru ${key}`}
                placeholder="Nilai baru"
              />
              <button type="submit" className="btn primary sm" disabled={busy}>
                Simpan &amp; restart
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setEditing(null)}>
                Batal
              </button>
            </form>
          ) : (
            <span className="inline-form">
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => setEditing(key)}
              >
                Ganti nilai
              </button>
              <ConfirmButton
                label="Hapus"
                confirmLabel="Ya, hapus"
                className="sm ghost"
                disabled={busy}
                onConfirm={() => void apply("DELETE", key)}
              />
            </span>
          )}
        </div>
      ))}
      <form className="inline-form env-row" onSubmit={(event) => submit(event)}>
        <input
          name="key"
          aria-label="Nama variabel baru"
          placeholder="NAMA_VARIABEL"
          pattern="[A-Za-z_][A-Za-z0-9_]*"
          required
        />
        <input
          name="value"
          type="password"
          autoComplete="off"
          aria-label="Nilai"
          placeholder="Nilai"
        />
        <button type="submit" className="btn primary" disabled={busy}>
          Tambah &amp; restart
        </button>
      </form>
    </Card>
  );
}

function LogSection({ name }: { name: string }) {
  const [lines, setLines] = useState(200);
  const [filter, setFilter] = useState("");
  const [auto, setAuto] = useState(false);
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    api<LogEntry[]>("GET", `/api/apps/${name}/logs?lines=${lines}`)
      .then((data) => {
        setEntries(data);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Gagal memuat log"))
      .finally(() => setLoading(false));
  }, [name, lines]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [auto, load]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return [...entries]
      .reverse()
      .filter((entry) => !needle || entry.message.toLowerCase().includes(needle));
  }, [entries, filter]);

  return (
    <Card
      title="Log"
      description="Terbaru di atas · dari journald"
      flush
      actions={
        <div className="toolbar">
          <input
            type="search"
            aria-label="Cari di log"
            placeholder="Cari…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <select
            aria-label="Jumlah baris"
            value={lines}
            onChange={(event) => setLines(Number(event.target.value))}
          >
            {[100, 200, 500, 1000].map((n) => (
              <option key={n} value={n}>
                {n} baris
              </option>
            ))}
          </select>
          <label className="check">
            <input
              type="checkbox"
              checked={auto}
              onChange={(event) => setAuto(event.target.checked)}
            />
            Otomatis (10 dtk)
          </label>
          <button type="button" className="btn sm" onClick={load} disabled={loading}>
            <IconRefresh className={loading ? "spin" : undefined} />
            Muat ulang
          </button>
        </div>
      }
    >
      {error && (
        <div className="card-body">
          <Callout tone="bad">{error}</Callout>
        </div>
      )}
      {!error && shown.length === 0 ? (
        <Empty title={filter ? "Tidak ada yang cocok" : "Log kosong"} />
      ) : (
        <pre className="logs">
          {shown.map((entry) => (
            <span
              key={`${entry.time}-${entry.message}`}
              className={entry.priority <= 3 ? "log-error" : entry.priority === 4 ? "log-warn" : ""}
            >
              <span className="log-time">{new Date(entry.time).toLocaleTimeString("id-ID")}</span>{" "}
              {entry.message}
              {"\n"}
            </span>
          ))}
        </pre>
      )}
    </Card>
  );
}
