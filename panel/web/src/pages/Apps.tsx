import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { type AppInfo, getUsage, type Overview } from "../api";
import { ago, bytes, isService, limitBytes, percent } from "../format";
import { IconExternal, IconMore, IconPlus, IconRestart } from "../icons";
import { addressOf, byRepository } from "../lib/repo-apps";
import { quotaWords } from "../lib/usage";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { Empty, LangMark, Meter, Notice, PageHead, Pill, Segmented, Tick } from "../ui/controls";
import { Menu, type MenuItem } from "../ui/menu";
import { type Column, RowLink, Table } from "../ui/table";
import { RemoveAppDialog, siteUrl, useAppActions, versionTitle } from "./app/actions";
import { appStatus, backupResult, homeAlerts, isRunning } from "./app/status";
import { useLive } from "./app/use-live";
import { FirstSteps } from "./FirstSteps";

type Filter = "all" | "running" | "attention";
const FILTERS: [Filter, string][] = [
  ["all", "Semua"],
  ["running", "Berjalan"],
  ["attention", "Perlu perhatian"],
];
const SHOWN_ALERTS = 3;

export function AppsPage() {
  const { data, error, reload } = useOverview();
  const [filter, setFilter] = useState<Filter>("all");
  const frozen = useSession().space?.frozen === true;
  const head = (
    <PageHead
      title="Aplikasi"
      actions={
        !frozen && (
          <Link className="btn go" to="/apps/new">
            <IconPlus />
            Tambah aplikasi
          </Link>
        )
      }
    />
  );
  if (!data)
    return (
      <>
        {head}
        {error ? (
          <Notice
            status="bad"
            title="Daftar aplikasi tidak dapat dimuat"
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
  return (
    <>
      {head}
      {/* The apps of a frozen space are stopped on purpose; the notice above says so. */}
      {!frozen && <Alerts data={data} />}
      <Numbers data={data} onRunning={() => setFilter("running")} />
      <AppList apps={data.apps} filter={filter} onFilter={setFilter} />
    </>
  );
}

function Alerts({ data }: { data: Overview }) {
  const [all, setAll] = useState(false);
  const alerts = homeAlerts(data);
  if (alerts.length === 0) return null;
  const shown = all ? alerts : alerts.slice(0, SHOWN_ALERTS);
  const hidden = alerts.length - shown.length;
  return (
    <section className="card" aria-label="Perlu diperiksa">
      <ul className="list apps-alerts">
        {shown.map(({ id, status, title, text, to, action }) => (
          <li key={id}>
            <Tick status={status} />
            <div>
              <RowLink to={to}>{title}</RowLink>
              {text && <span className="dim sm-t cut">{text}</span>}
            </div>
            <span className="dim sm-t apps-go" aria-hidden="true">
              {action}
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <footer className="apps-more">
          <button type="button" className="btn sm" onClick={() => setAll(true)}>
            Tampilkan {hidden} peringatan lain
          </button>
        </footer>
      )}
    </section>
  );
}

/** Bars have the colour of what they measure, the same as on Kondisi server and Pemakaian. */
const TONES = { "RAM server": "ram", RAM: "ram", Disk: "disk" } as const;

function Usage({ label, used, total }: { label: keyof typeof TONES; used: number; total: number }) {
  return (
    <Link to="/server">
      <span>{label}</span>
      <strong className="num">
        {total > 0 ? percent(used / total) : "-"} <small>{bytes(used)}</small>
      </strong>
      <Meter value={used} max={total} label={label} tone={TONES[label]} />
    </Link>
  );
}

function Numbers({ data, onRunning }: { data: Overview; onRunning: () => void }) {
  const { server } = data;
  const backup = backupResult(data.apps);
  const frozen = useSession().space?.frozen === true;
  return (
    <section className="card stats" aria-label="Ringkasan">
      <Link to="/" onClick={onRunning}>
        <span>Aplikasi berjalan</span>
        <strong className="num">
          {data.apps.filter((app) => isRunning(app, frozen)).length}{" "}
          <small>dari {data.apps.length}</small>
        </strong>
      </Link>
      {server === null && <OwnUsage />}
      {server && (
        <>
          <Usage
            label="RAM server"
            used={server.memory.totalBytes - server.memory.availableBytes}
            total={server.memory.totalBytes}
          />
          <Usage
            label="Disk"
            used={server.disk.totalBytes - server.disk.availableBytes}
            total={server.disk.totalBytes}
          />
        </>
      )}
      <Link to="/backups">
        <span>Pencadangan terakhir</span>
        <strong>
          {backup.label} {backup.at && <small>{ago(backup.at)}</small>}
        </strong>
      </Link>
    </section>
  );
}

/** What a member sees instead of the figures of the server. */
function OwnUsage() {
  const { data } = useLive(getUsage, 60_000);
  const tiles: [keyof typeof TONES, "memory" | "disk", number | null, number | null][] = [
    ["RAM", "memory", data?.memoryMb ?? null, data?.limits?.memoryMb ?? null],
    ["Disk", "disk", data?.diskMb ?? null, data?.limits?.diskMb ?? null],
  ];
  return tiles.map(([label, kind, used, limit]) => (
    <Link key={label} to="/usage">
      <span>{label}</span>
      <strong className="num">
        {bytes(used === null ? null : used * 1024 ** 2)}{" "}
        {limit !== null && <small className="stat-of">dari {bytes(limit * 1024 ** 2)}</small>}
      </strong>
      {limit !== null && (
        <Meter
          value={used ?? 0}
          max={limit}
          label={label}
          tone={TONES[label]}
          status={quotaWords(kind, used, limit, "member").status}
        />
      )}
    </Link>
  ));
}

function Ram({ app }: { app: AppInfo }) {
  const used = app.unit?.memoryBytes ?? null;
  const limit = limitBytes(app.memoryLimit);
  if (used === null) return <span className="dim apps-none">Tidak digunakan</span>;
  return (
    <div>
      <span className="num">{bytes(used)}</span>
      <span className="apps-unit"> RAM</span>
      {limit !== null && <Meter value={used} max={limit} label={`RAM ${app.name}`} tone="ram" />}
    </div>
  );
}

function AppList({
  apps,
  filter,
  onFilter,
}: {
  apps: AppInfo[];
  filter: Filter;
  onFilter: (filter: Filter) => void;
}) {
  const frozen = useSession().space?.frozen === true;
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<AppInfo | null>(null);
  const { restart, rollback, busy } = useAppActions();
  const navigate = useNavigate();

  if (apps.length === 0 && frozen)
    return (
      <section className="card">
        <Empty title="Belum ada aplikasi">
          Aplikasi dapat ditambahkan setelah ruang ini dicairkan.
        </Empty>
      </section>
    );
  if (apps.length === 0)
    return (
      <FirstSteps>
        <section className="card">
          <Empty
            title="Belum ada aplikasi"
            action={
              <Link className="btn go" to="/apps/new">
                Tambah aplikasi
              </Link>
            }
          >
            Tambahkan aplikasi pertama Anda, lalu hubungkan dengan repositori GitHub-nya.
          </Empty>
        </section>
      </FirstSteps>
    );

  const needle = query.trim().toLowerCase();
  const shown = apps.filter((app) => {
    if (![app.name, ...app.domains].some((text) => text.toLowerCase().includes(needle)))
      return false;
    if (filter === "running") return isRunning(app, frozen);
    return filter === "all" || (!frozen && appStatus(app, false).status !== "ok");
  });

  const rows = byRepository(shown);
  const groups = new Map(rows.map(({ app, group }) => [app.name, group]));

  const items = (app: AppInfo): MenuItem[] => {
    const site = siteUrl(app);
    const service = app.type !== "static";
    const base = `/apps/${app.name}`;
    return [
      ...(site
        ? [
            {
              label: "Buka situs",
              icon: <IconExternal />,
              onSelect: () => void window.open(site, "_blank", "noopener"),
            },
          ]
        : []),
      ...(!frozen && isService(app) && app.current && !busy.has(app.name)
        ? [{ label: "Mulai ulang", icon: <IconRestart />, onSelect: () => restart(app.name) }]
        : []),
      ...(!frozen && app.previous && !busy.has(app.name)
        ? [{ label: "Kembalikan versi sebelumnya", onSelect: () => rollback(app) }]
        : []),
      ...(service ? [{ label: "Lihat log", onSelect: () => navigate(`${base}/logs`) }] : []),
      ...(service && app.name !== "panel"
        ? [{ label: "Ubah variabel", onSelect: () => navigate(`${base}/env`) }]
        : []),
      ...(app.name === "panel"
        ? []
        : [{ label: "Hapus aplikasi…", danger: true, onSelect: () => setRemoving(app) }]),
    ];
  };

  const columns: Column<AppInfo>[] = [
    {
      label: "Aplikasi",
      cell: (app) => (
        <div className="id">
          <LangMark type={app.type} language={app.language} framework={app.framework} />
          <div>
            <RowLink to={`/apps/${app.name}`}>{app.name}</RowLink>
            <span className="dim sm-t">{addressOf(app) ?? "Belum ada domain"}</span>
          </div>
        </div>
      ),
    },
    {
      label: "Status",
      cell: (app) => {
        const { status, label } = appStatus(app, frozen);
        return <Pill status={status}>{label}</Pill>;
      },
    },
    {
      label: "Versi aktif",
      cell: ({ current }) =>
        current ? (
          <div className="apps-deploy">
            <span className="cut">{versionTitle(current)}</span>
            <span className="dim sm-t">{ago(current.at)}</span>
          </div>
        ) : (
          <span className="dim apps-none">Belum ada</span>
        ),
    },
    { label: "RAM", cell: (app) => <Ram app={app} /> },
    {
      label: "Aksi",
      kind: "actions",
      cell: (app) => (
        <Menu label={`Aksi untuk ${app.name}`} icon={<IconMore />} items={items(app)} />
      ),
    },
  ];

  return (
    <section className="card" aria-label="Daftar aplikasi">
      <div className="tools">
        <Segmented label="Saring aplikasi" value={filter} options={FILTERS} onChange={onFilter} />
        <input
          type="search"
          className="search"
          aria-label="Cari aplikasi atau domain"
          placeholder="Cari aplikasi atau domain"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {shown.length > 0 ? (
        <Table
          label="Aplikasi"
          className="apps"
          columns={columns}
          rows={rows.map(({ app }) => app)}
          rowKey={(app) => app.name}
          groupOf={(app) => groups.get(app.name) ?? null}
        />
      ) : (
        <Empty title="Tidak ada hasil">Ubah kata kunci atau pilih Semua.</Empty>
      )}
      {removing && <RemoveAppDialog app={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}
