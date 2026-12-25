import {
  type Agent,
  type AgentApp,
  AgentError,
  agentAppListSchema,
  buildsWatchSchema,
  type DatabaseHealth,
  databaseHealthSchema,
  isServiceType,
  spaceUsageSchema,
  unreadableSpacesSchema,
} from "../agent.js";
import type { Channel, ChannelName } from "../notify.js";
import type { CertResult, CpuTimes, HealthResult } from "../probe.js";
import { cpuUsage } from "../probe.js";
import { MAIN_SPACE, PANEL_SPACE, type Store } from "../store.js";
import type { ServerStats } from "../system.js";
import type { TunnelStatus } from "../tunnel.js";
import { createDatabaseWatch } from "./databases.js";
import {
  alertText,
  bytes,
  certDaysLeft,
  certProblem,
  dateText,
  durationText,
  isCertMissing,
  localClock,
  percent,
  resolvedText,
  sentence,
  summaryText,
  tunnelText,
} from "./messages.js";
import {
  type Alert,
  type AlertKey,
  type AlertKind,
  type AlertLevel,
  type AppSample,
  AUDIENCE,
  isSpaceCopy,
  type MonitorStore,
  parseAlertKey,
} from "./store.js";

// Satu putaran per menit: catat metrik server + app, nilai aturan peringatan, cek sertifikat
// (tiap 12 jam), ringkasan harian, heartbeat, lalu kirim antrean pesan dan alamat tunnel panel.
// Setiap langkah berdiri sendiri: satu yang gagal tidak menghentikan yang lain.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const RULES = {
  /** App dianggap mati setelah 3 menit berturut-turut tidak sehat (deploy/restart tidak memicu). */
  appDownSamples: 3,
  /** RAM tersedia < 10% selama 5 menit → peringatan; pulih setelah ≥ 15%. */
  ramLowSamples: 5,
  ramLow: 0.1,
  ramOk: 0.15,
  /** Disk terpakai ≥ 85% → peringatan (≥ 95% kritis); pulih di bawah 80%. */
  diskHigh: 0.85,
  diskCritical: 0.95,
  diskOk: 0.8,
  /** Backup off-site dianggap terlambat kalau tidak ada yang berhasil > 26 jam (jadwal harian + jeda). */
  backupStaleMs: 26 * HOUR,
  /** Sertifikat < 14 hari (Caddy memperpanjang 30 hari sebelum habis) → peringatan; < 7 kritis. */
  certWarnDays: 14,
  certCriticalDays: 7,
  certIntervalMs: 12 * HOUR,
  /** "No certificate yet" is only an alert after 10 minutes: Caddy needs a moment to get one for a new domain. */
  certMissingMs: 10 * MINUTE,
  /** A certificate with an alert is looked at this often, so that the alert ends soon after the repair. */
  certRetryMs: 5 * MINUTE,
  /** Quota of a space: from 90% a warning, over below 85%. */
  quotaHigh: 0.9,
  quotaOk: 0.85,
  agentFailures: 3,
  /** Tunnel panel dianggap mati setelah dua pemeriksaan gagal berturut-turut. */
  tunnelFailures: 2,
  heartbeatIntervalMs: 5 * MINUTE,
  /** How often the engine looks at the builds on GitHub; an engine that does not know the operation is asked again later. */
  buildsIntervalMs: 5 * MINUTE,
  buildsUnknownMs: HOUR,
  pruneIntervalMs: HOUR,
  /** Ringkasan harian hanya dikirim dalam satu jam setelah jamnya (panel mati = dilewati). */
  summaryWindowMinutes: 60,
  /** After this long no further queued message is sent to a channel in this round, so that the next one starts in time. */
  sendMs: 20_000,
} as const;

export type MonitorDeps = {
  store: MonitorStore;
  agent: Agent;
  readStats: () => ServerStats;
  readCpu: () => CpuTimes | null;
  checkHealth: (port: number, path: string) => Promise<HealthResult>;
  probeSite: (domain: string, path: string) => Promise<HealthResult>;
  checkCert: (domain: string) => Promise<CertResult>;
  /** Kanal pengiriman (Telegram, Discord). Kosong = peringatan hanya tercatat di panel. */
  channels: Channel[];
  /** What the panel knows about spaces, and where messages for them go. Not given = only the main space. */
  spaces?: Pick<Store, "everShared" | "listSpaces"> & {
    channelsFor: (space: string | null) => Channel[];
  };
  heartbeat: (() => Promise<void>) | null;
  now: () => number;
  /** URL panel untuk tautan di pesan; null = tidak ada pintu terbuka (tautan dihilangkan). */
  panelUrl: () => string | null;
  /** Status tunnel panel, dibaca ulang tiap putaran; null = pintu tunnel tertutup. */
  tunnel: () => Promise<TunnelStatus | null>;
  timeZone: string;
  summaryTime: string | null;
  log: (message: string) => void;
};

const CHANNEL_LABEL: Record<ChannelName, string> = { telegram: "Telegram", discord: "Discord" };

const TUNNEL_ALERT = "tunnel";
const ofSpace = (space: string | null) => (space === null ? "" : `:${space}`);
/** Host terakhir yang berhasil dikirim ke kanal ini. */
const announcedKey = (channel: ChannelName, space: string | null = null) =>
  `tunnel-announced:${channel}${ofSpace(space)}`;
/** Sidik jari saluran yang menerima pengumuman terakhir itu. */
const announcedToKey = (channel: ChannelName, space: string | null = null) =>
  `tunnel-announced-to:${channel}${ofSpace(space)}`;
/** Last minute in which this space was seen frozen. store.ts removes these keys of a space that is gone. */
const frozenAtKey = (space: string) => `frozen-at:${space}`;
const deploySeenKey = (app: string) => `deploy-seen:${app}`;
/** Deployment gagal atau rollback terakhir sudah diketahui kalau tandanya sama. */
const deployMarker = ({ at, sha, result }: NonNullable<AgentApp["lastDeploy"]>) =>
  `${at}|${sha}|${result}`;
/** "<ms>|<id>", see seenFailure. */
const failureSeenKey = (app: string) => `failure-seen:${app}`;
/** "1" = tunnel sudah pulih, tapi kanal ini belum berhasil dikabari. */
const recoveredKey = (channel: ChannelName) => `tunnel-recovered:${channel}`;

const healthy = (status: number) => status >= 200 && status < 400;
const short = (sha: string) => sha.slice(0, 7);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type OwnedApp = AgentApp & { space: string };
type AppFailure = NonNullable<AgentApp["failure"]>;
/** One channel; `space` = whose it is, null = the server's. */
type Destination = { space: string | null; channel: Channel };

export function createMonitor(deps: MonitorDeps) {
  const { store } = deps;
  const spaces = deps.spaces ?? {
    everShared: () => false,
    listSpaces: () => [{ id: MAIN_SPACE, name: "", frozen: false }],
    channelsFor: () => deps.channels,
  };
  let previousCpu: CpuTimes | null = null;
  let agentFailures = 0;
  let tunnelFailures = 0;
  let tunnelFailedAt = 0;
  let lastHeartbeat = Number.NEGATIVE_INFINITY;
  let buildsAskedAt = Number.NEGATIVE_INFINITY;
  let buildsWaitMs: number = RULES.buildsIntervalMs;
  let watchingBuilds = false;
  /** Spaces whose problem with GitHub is in the log already. */
  let buildProblems = new Set<string>();
  let running = false;
  let lastTickAt: number | null = null;
  /** Since when Caddy has no certificate for a domain. */
  const certMissingSince = new Map<string, number>();
  const lastLogged = new Map<string, number>();

  // Database 0.3 belum menyimpan sidik jari: saluran yang sekarang dianggap saluran yang dulu dikabari.
  for (const { name, fingerprint } of deps.channels)
    if (
      store.getValue(announcedKey(name)) !== null &&
      store.getValue(announcedToKey(name)) === null
    )
      store.setValue(announcedToKey(name), fingerprint);

  /** Error yang sama paling sering dicatat sekali per 30 menit (log tidak banjir). */
  const logOnce = (key: string, message: string) => {
    const now = deps.now();
    if ((lastLogged.get(key) ?? Number.NEGATIVE_INFINITY) + 30 * MINUTE > now) return;
    lastLogged.set(key, now);
    deps.log(message);
  };

  /** The word "ruang" is not used while there is only one. */
  const isShared = () => spaces.listSpaces().length > 1;

  /** The channels for these spaces (null = the server), each once. */
  const destinations = (targets: (string | null)[]): Destination[] => {
    const found = new Map<string, Destination>();
    for (const target of targets)
      for (const channel of target === null ? deps.channels : spaces.channelsFor(target)) {
        // The main space and the panel app may use the server's channels.
        const space = deps.channels.includes(channel) ? null : target;
        const key = `${channel.name}${ofSpace(space)}`;
        if (!found.has(key)) found.set(key, { space, channel });
      }
    return [...found.values()];
  };
  /** The same without a chat that is already in the list for another space. */
  const distinct = (list: Destination[]) =>
    list.filter(
      ({ channel }, i) =>
        list.findIndex((other) => other.channel.fingerprint === channel.fingerprint) === i,
    );
  const everyone = () => destinations([null, ...spaces.listSpaces().map(({ id }) => id)]);

  const notify = (
    targets: (string | null)[],
    at: number,
    textFor: (target: string | null) => string,
  ) => {
    for (const { space, channel } of distinct(destinations(targets)))
      store.enqueue(channel.name, textFor(space), at, space);
  };
  /** For whom an alert about this space is. */
  const audienceOf = ({ key, space }: Pick<Alert, "key" | "space">): (string | null)[] => {
    switch (AUDIENCE[parseAlertKey(key).kind as AlertKind]) {
      case "manager":
        return [null];
      case "both":
        return [space, null];
      case "space":
        // Not known whose: tell nobody. The panel app is of the server, see channelsFor.
        return space === null ? [] : [space];
    }
  };
  const panelLink = (path: string) => {
    const base = deps.panelUrl();
    return base === null ? null : `${base}${path}`;
  };
  const appLink = (name: string) => panelLink(`/apps/${name}`);
  const alertsLink = () => panelLink("/activity");

  const open = (
    at: number,
    key: AlertKey,
    space: string | null,
    level: AlertLevel,
    title: string,
    detail: string | null,
    link: string | null,
    serverLink = link,
  ) => {
    const alert = store.openAlert(key, level, title, detail, at, space);
    if (alert)
      notify(audienceOf(alert), at, (to) => alertText(alert, to === null ? serverLink : link));
  };
  const resolve = (at: number, key: string) => {
    const alert = store.resolveAlert(key, at);
    if (alert) notify(audienceOf(alert), at, () => resolvedText(alert));
  };
  const event = (
    at: number,
    key: AlertKey,
    space: string,
    level: AlertLevel,
    title: string,
    detail: string | null,
    link: string | null,
    /** For the channels of the space itself, not for those of the server. */
    spaceDetail = detail,
  ) => {
    store.recordEvent(key, level, title, detail, at, space);
    notify(audienceOf({ key, space }), at, (to) =>
      alertText({ level, title, detail: to === null ? detail : spaceDetail }, link),
    );
  };

  const watchDatabases = createDatabaseWatch({
    store,
    open,
    resolve,
    notify,
    alertText,
    resolvedText,
    panelLink,
  });

  // --- Server ---------------------------------------------------------------------------

  function sampleServer(ts: number): ServerStats {
    const stats = deps.readStats();
    const cpuNow = deps.readCpu();
    const cpu = cpuUsage(previousCpu, cpuNow);
    previousCpu = cpuNow;
    store.insertServerSample({
      ts,
      cpu,
      load1: stats.load[0],
      memTotal: stats.memory.totalBytes,
      memAvailable: stats.memory.availableBytes,
      swapTotal: stats.swap.totalBytes,
      swapFree: stats.swap.freeBytes,
      diskTotal: stats.disk.totalBytes,
      diskAvailable: stats.disk.availableBytes,
    });
    return stats;
  }

  function evaluateServer(now: number, ts: number) {
    const recent = store.lastServerSamples(RULES.ramLowSamples);
    const latest = recent[0];
    if (!latest) return;
    const availableFraction = (s: { memAvailable: number; memTotal: number }) =>
      s.memTotal > 0 ? s.memAvailable / s.memTotal : 1;
    const ramLow =
      recent.length === RULES.ramLowSamples &&
      recent.every((s) => availableFraction(s) < RULES.ramLow) &&
      (recent.at(-1)?.ts ?? 0) >= ts - (RULES.ramLowSamples + 2) * MINUTE;
    if (ramLow) {
      open(
        now,
        "ram",
        null,
        "warning",
        "RAM hampir habis",
        `Tersedia ${bytes(latest.memAvailable)} dari ${bytes(latest.memTotal)} (${percent(availableFraction(latest))}) selama ${RULES.ramLowSamples} menit`,
        panelLink("/server"),
      );
    } else if (availableFraction(latest) >= RULES.ramOk) {
      resolve(now, "ram");
    }

    const diskUsed = latest.diskTotal > 0 ? 1 - latest.diskAvailable / latest.diskTotal : 0;
    if (diskUsed >= RULES.diskHigh) {
      open(
        now,
        "disk",
        null,
        diskUsed >= RULES.diskCritical ? "critical" : "warning",
        "Disk hampir penuh",
        `Terpakai ${percent(diskUsed)}, sisa ${bytes(latest.diskAvailable)}`,
        panelLink("/server"),
      );
    } else if (diskUsed < RULES.diskOk) {
      resolve(now, "disk");
    }
  }

  // --- Tunnel panel ---------------------------------------------------------------------

  /** Alert tunnel mati/pulih. Mengembalikan host yang boleh diumumkan; null = tertutup atau tidak tersambung. */
  async function checkTunnel(now: number): Promise<string | null> {
    const status = await deps.tunnel();
    if (status === null) {
      // Ditutup pengguna, bukan pulih: alert ditutup tanpa pesan.
      tunnelFailures = 0;
      store.resolveAlert(TUNNEL_ALERT, now);
      for (const { name } of deps.channels)
        if (store.getValue(recoveredKey(name))) store.setValue(recoveredKey(name), "");
      return null;
    }
    if (!status.ready || status.host === null) {
      tunnelFailures += 1;
      if (tunnelFailures === 1) tunnelFailedAt = now;
      // Alert yang masih terbuka dari sebelum panel restart tidak diperbarui, supaya jamnya tetap.
      if (tunnelFailures >= RULES.tunnelFailures && store.findOpenAlert(TUNNEL_ALERT) === null) {
        open(
          now,
          TUNNEL_ALERT,
          null,
          "critical",
          `Tunnel panel mati sejak ${localClock(tunnelFailedAt, deps.timeZone).time}`,
          "Periksa dengan: sudo shiplite check. Jalan lain: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu buka http://localhost:4600",
          null, // Tautan panel bisa berupa alamat tunnel yang sedang mati.
        );
      }
      return null;
    }
    tunnelFailures = 0;
    if (store.findOpenAlert(TUNNEL_ALERT) !== null) {
      for (const { name } of deps.channels) store.setValue(recoveredKey(name), "1");
      store.resolveAlert(TUNNEL_ALERT, now);
    }
    return status.host;
  }

  /**
   * Kabari kanal ini kalau belum tahu alamatnya. Dikirim langsung, tidak lewat antrean: yang gagal dicoba lagi
   * putaran berikutnya tanpa batas, selalu dengan alamat terbaru.
   */
  async function announceTunnel(now: number, host: string, { space, channel }: Destination) {
    const { name, fingerprint, notifier } = channel;
    const sameChannel = store.getValue(announcedToKey(name, space)) === fingerprint;
    const announced = sameChannel ? store.getValue(announcedKey(name, space)) : null;
    // Only the managers were told that the tunnel was down.
    const recovered = space === null && store.getValue(recoveredKey(name)) === "1";
    if (!recovered && announced === host) return;
    // Antrean dulu: "pulih" tidak boleh mendahului "mati" yang belum terkirim.
    if (store.pendingMessages(name, now, 1, space).length > 0) return;
    const news = recovered ? "recovered" : announced === null ? "first" : "changed";
    try {
      await notifier.send(tunnelText(news, host));
      store.setValue(announcedKey(name, space), host);
      store.setValue(announcedToKey(name, space), fingerprint);
      if (space === null) store.setValue(recoveredKey(name), "");
    } catch (error) {
      logSendError(space, name, error);
    }
  }

  // --- Owners ---------------------------------------------------------------------------

  /**
   * From the same answer as what is reported about the app, so that it never reaches a later owner. null = the engine
   * cannot tell: no alert about it, for anyone.
   */
  const spaceOf = ({ name, space }: AgentApp): string | null => {
    if (name === PANEL_SPACE) return PANEL_SPACE;
    return space === undefined ? (spaces.everShared() ? null : MAIN_SPACE) : space;
  };
  /** Domains of active versions; null = not known, or claimed by apps of different spaces. */
  const domainSpaces = (apps: AgentApp[]): Map<string, string | null> => {
    const owners = new Map<string, string | null>();
    for (const app of apps.filter(({ current }) => current !== null))
      for (const domain of app.domains) {
        const space = spaceOf(app);
        owners.set(domain, (owners.get(domain) ?? space) === space ? space : null);
      }
    return owners;
  };

  /** Spaces that are frozen: their apps are stopped on purpose, so nothing about them is a problem. */
  const frozenSpaces = () =>
    new Set(spaces.listSpaces().flatMap(({ id, frozen }) => (frozen ? [id] : [])));
  const frozenAt = (space: string) => Number(store.getValue(frozenAtKey(space)) ?? 0);
  /** Just unfrozen: its apps may still be starting. As long as an app may be down before it is reported. */
  const isThawing = (space: string, ts: number) => {
    const since = ts - frozenAt(space);
    return since >= 0 && since < RULES.appDownSamples * MINUTE;
  };

  /**
   * An app or domain that is gone or has another owner takes its samples and open alerts with it, without a message. The
   * new owner gets an alert of their own if the problem persists. The open alerts of a frozen space close as well.
   */
  function followOwners(now: number, ts: number, apps: AgentApp[], frozen: Set<string>) {
    const owners = new Map(apps.map((app) => [app.name, spaceOf(app)]));
    const moved = store.syncSampledApps(owners);
    // What happened before is not for the new owner, and after a freeze it is old news.
    for (const { name, space, lastDeploy, failure } of apps) {
      if (!moved.has(name) && !frozen.has(space ?? "")) continue;
      if (lastDeploy) store.setValue(deploySeenKey(name), deployMarker(lastDeploy));
      if (failure !== undefined) setSeenFailure(name, now);
    }
    for (const space of frozen) store.setValue(frozenAtKey(space), String(ts));
    const domains = domainSpaces(apps);
    const shared = spaces.everShared();
    for (const { id, key, space } of store.listOpenAlerts()) {
      const { kind, subject } = parseAlertKey(key);
      if (space !== null && frozen.has(space)) {
        store.resolveAlert(key, now);
        // Looked at again as soon as the space is active.
        if (kind === "cert" && subject !== null) store.forgetCert(subject);
        continue;
      }
      // Who has a database is not in the list of apps: checkDatabases follows that.
      if (subject === null || kind.startsWith("db-") || AUDIENCE[kind as AlertKind] !== "space")
        continue;
      const owner = (kind === "cert" ? domains : owners).get(subject);
      if (owner === null || owner === space) continue;
      // With one space nothing changes hands, except a domain between an app and the panel.
      if (!shared && owner !== undefined) store.setAlertSpace(id, owner);
      // As before 0.6, sampleApps and checkCerts then report these as solved.
      else if (!shared && kind !== "backup") continue;
      else {
        store.resolveAlert(key, now);
        if (kind === "cert") store.forgetCert(subject);
      }
    }
  }

  // --- App ------------------------------------------------------------------------------

  async function listApps(now: number): Promise<AgentApp[] | null> {
    try {
      const raw = await deps.agent.call<unknown>({ op: "list", actor: "monitor" });
      const apps = agentAppListSchema.parse(raw);
      agentFailures = 0;
      resolve(now, "agent");
      return apps;
    } catch (error) {
      agentFailures += 1;
      logOnce("agent", `[monitor] agent: ${errorText(error)}`);
      if (agentFailures >= RULES.agentFailures) {
        open(
          now,
          "agent",
          null,
          "critical",
          "Agent Shiplite tidak dapat dihubungi",
          `${errorText(error)} (${agentFailures} menit berturut-turut). Status aplikasi tidak terpantau.`,
          panelLink("/"),
        );
      }
      return null;
    }
  }

  async function sampleApp(ts: number, app: AgentApp): Promise<AppSample | null> {
    if (app.current === null) return null;
    if (isServiceType(app.type)) {
      if (!app.unit || app.port === null) return null;
      const health = await deps.checkHealth(app.port, app.health ?? "/");
      return {
        ts,
        app: app.name,
        up: app.unit.active === "active" && healthy(health.status),
        status: health.status,
        ms: health.ms,
        active: app.unit.active,
        memory: app.unit.memoryBytes,
        restarts: app.unit.restarts,
      };
    }
    const domain = app.domains[0];
    if (app.type !== "static" || !domain) return null;
    const probe = await deps.probeSite(domain, "/");
    return {
      ts,
      app: app.name,
      up: healthy(probe.status),
      status: probe.status,
      ms: probe.ms,
      active: null,
      memory: null,
      restarts: null,
    };
  }

  function downDetail(app: AgentApp, sample: AppSample): string {
    const answer = sample.status === 0 ? "tidak menjawab" : `HTTP ${sample.status}`;
    if (app.type === "static") return `Melalui Caddy (${app.domains[0]}): ${answer}`;
    return `Pemeriksaan kesehatan ${app.health ?? "/"}: ${answer} · systemd: ${sample.active ?? "?"}`;
  }

  async function sampleApps(now: number, ts: number, listed: AgentApp[], frozen: Set<string>) {
    const apps = listed.flatMap((app) => {
      const space = spaceOf(app);
      if (space !== null) return frozen.has(space) ? [] : [{ ...app, space }];
      logOnce(`owner:${app.name}`, `[monitor] ruang aplikasi ${app.name} tidak diketahui`);
      return [];
    });
    const samples = (await Promise.all(apps.map((app) => sampleApp(ts, app)))).filter(
      (s): s is AppSample => s !== null,
    );
    const previous = new Map(
      samples.map((s) => [s.app, store.lastAppSamples(s.app, 1)[0] ?? null] as const),
    );
    store.insertAppSamples(samples);
    const awaited = awaitedBackups(now, "backup-since");

    for (const app of apps) {
      const sample = samples.find((s) => s.app === app.name);
      if (sample) {
        const recent = store.lastAppSamples(app.name, RULES.appDownSamples);
        const down =
          recent.length === RULES.appDownSamples &&
          recent.every((s) => !s.up && s.ts > frozenAt(app.space)) &&
          (recent.at(-1)?.ts ?? 0) >= ts - (RULES.appDownSamples + 2) * MINUTE;
        if (down) {
          open(
            now,
            `app:${app.name}`,
            app.space,
            "critical",
            `${app.name} tidak sehat`,
            `${downDetail(app, sample)} (${RULES.appDownSamples} menit berturut-turut)`,
            appLink(app.name),
          );
        } else if (sample.up) {
          resolve(now, `app:${app.name}`);
        }

        // systemd me-restart app sendiri (Restart=on-failure) = app crash, walau sudah sehat lagi.
        const before = previous.get(app.name);
        if (
          before?.restarts !== null &&
          before?.restarts !== undefined &&
          sample.restarts !== null &&
          sample.restarts > before.restarts &&
          !isThawing(app.space, ts)
        ) {
          event(
            now,
            `crash:${app.name}`,
            app.space,
            "warning",
            `${app.name} berhenti mendadak dan dimulai ulang oleh systemd`,
            `Mulai ulang otomatis ke-${sample.restarts} sejak terakhir dijalankan. Periksa log di panel.`,
            appLink(app.name),
          );
        }
      }
      checkDeploy(now, app);
      checkBackup(now, app, awaited);
    }
    // The nightly backup goes on in a frozen space.
    for (const { name, space, backup } of listed)
      if (backup?.enabled && frozen.has(space ?? "")) awaited.keep(`backup:${name}`);
    awaited.save();

    // App yang sudah dihapus dari platform: peringatannya ditutup.
    const names = new Set(listed.map((a) => a.name));
    for (const alert of store.listOpenAlerts()) {
      if (alert.key.startsWith("app:") && !names.has(alert.key.slice(4))) resolve(now, alert.key);
    }
  }

  /**
   * Since when each backup is awaited, by the key of its alert, kept in kv: after a pause (daily backup switched off, no
   * storage) the last success is old, but nothing is late until a nightly run has passed. The rest is forgotten by save().
   */
  function awaitedBackups(now: number, name: "backup-since" | "db-backup-since") {
    const text = store.getValue(name);
    const before = new Map<string, { space: string; since: number }>(
      Object.entries(JSON.parse(text ?? "{}")),
    );
    const next = new Map<string, { space: string; since: number }>();
    return {
      before,
      since(key: AlertKey, space: string): number {
        // Not written down before this version: then as if it was always awaited.
        const isOld = text === null || store.findOpenAlert(key) !== null;
        const entry = before.get(key) ?? { space, since: isOld ? 0 : now };
        next.set(key, entry);
        return entry.since;
      },
      keep(key: string) {
        const entry = before.get(key);
        if (entry) next.set(key, entry);
      },
      save() {
        const written = JSON.stringify(Object.fromEntries(next));
        if (written !== text) store.setValue(name, written);
      },
    };
  }

  /** Backup off-site: gagal → kritis; tidak ada yang berhasil > 26 jam → peringatan. */
  function reportBackup(
    now: number,
    key: AlertKey,
    space: string,
    what: string,
    last: { ok: boolean | null; error: string | null; lastSuccessAt: string | null; since: number },
    /** Where to look and where the button to try again is. */
    page: { link: string | null; failed: string; late: string },
  ) {
    if (last.ok === false) {
      open(
        now,
        key,
        space,
        "critical",
        `Cadangan ${what} gagal`,
        `${sentence(last.error)} ${page.failed}`,
        page.link,
      );
      return;
    }
    const success = last.lastSuccessAt === null ? Number.NaN : Date.parse(last.lastSuccessAt);
    if (!Number.isNaN(success) && now - Math.max(success, last.since) > RULES.backupStaleMs) {
      open(
        now,
        key,
        space,
        "warning",
        `Cadangan ${what} terlambat`,
        `Cadangan terakhir yang berhasil dibuat ${durationText(now - success)} yang lalu. ${page.late} Jika besok masih terlambat, periksa jadwalnya di server: systemctl status shiplite-backup.timer`,
        page.link,
      );
      return;
    }
    resolve(now, key);
  }

  function checkBackup(now: number, app: OwnedApp, awaited: ReturnType<typeof awaitedBackups>) {
    const key = `backup:${app.name}` as const;
    const backup = app.backup;
    if (!backup?.enabled) {
      resolve(now, key);
      return;
    }
    const since = awaited.since(key, app.space);
    if (backup.lastAt === null) {
      resolve(now, key);
      return;
    }
    reportBackup(
      now,
      key,
      app.space,
      app.name,
      { ...backup, since },
      {
        link: panelLink(`/backups/${app.name}`),
        failed: "Buka Cadangan di panel untuk melihat penyebabnya dan mencoba lagi.",
        late: "Pilih Cadangkan sekarang di halaman Cadangan.",
      },
    );
  }

  /** Backups, services and connections of databases, from one answer. */
  async function checkDatabases(now: number, frozen: Set<string>) {
    let answer: unknown;
    try {
      answer = await deps.agent.call<unknown>({ op: "db-health", actor: "monitor" });
    } catch (error) {
      // An older engine does not know it; then there are no database backups to watch either.
      if (error instanceof AgentError && error.message === "operasi tidak dikenal") return;
      throw error;
    }
    const health = databaseHealthSchema.parse(answer);
    await checkDatabaseBackups(now, frozen, health);
    await step("layanan database", async () => {
      const present = new Set(health.databases?.map(({ space }) => space));
      // An engine that does not tell about databases has nothing that could be missing.
      const isAbsent = ({ key, space }: Alert) =>
        /^db-(service|connections|unreachable):/.test(key) &&
        space !== null &&
        space !== PANEL_SPACE &&
        !present.has(space);
      const ask = health.databases !== undefined && store.listOpenAlerts().some(isAbsent);
      watchDatabases(now, health, frozen, ask ? await unreadDatabases() : () => false);
    });
  }

  /** The same for the databases that are backed up; the engine names only those. */
  async function checkDatabaseBackups(
    now: number,
    frozen: Set<string>,
    { backups }: DatabaseHealth,
  ) {
    const awaited = awaitedBackups(now, "db-backup-since");
    const watched = new Set<string>();
    for (const database of backups) {
      const { space, id, name, at } = database;
      const key = `db-backup:${id}` as const;
      const since = awaited.since(key, space);
      if (frozen.has(space)) continue;
      watched.add(key);
      const former = store.findOpenAlert(key);
      if (former && former.space !== space) store.resolveAlert(key, now);
      if (at === null) resolve(now, key);
      else
        reportBackup(
          now,
          key,
          space,
          `database ${name}`,
          { ...database, since },
          {
            link: panelLink(`/databases/${id}`),
            failed:
              "Buka halaman database itu di panel untuk melihat penyebabnya dan mencoba lagi.",
            late: "Pilih Cadangkan sekarang di halaman database itu.",
          },
        );
    }
    const alerts = store
      .listOpenAlerts()
      .filter(({ key }) => parseAlertKey(key).kind === "db-backup" && !watched.has(key));
    const present = new Set(backups.map(({ space }) => space));
    const absent = [...alerts, ...awaited.before.values()].some(
      ({ space }) => space !== null && !present.has(space),
    );
    const isUnread = absent ? await unreadDatabases() : () => false;
    for (const [key, { space }] of awaited.before)
      if (!present.has(space) && isUnread(space)) awaited.keep(key);
    // Removed, or not backed up any more: closed without a message.
    for (const { key, space } of alerts)
      if (space === null || present.has(space) || !isUnread(space)) store.resolveAlert(key, now);
    awaited.save();
  }

  /**
   * db-health leaves a space out when it has nothing to back up, but also when its list cannot be read. Only then is
   * nothing known about its databases.
   */
  async function unreadDatabases(): Promise<(space: string) => boolean> {
    const known = new Set(spaces.listSpaces().map(({ id }) => id));
    try {
      const answer = await deps.agent.call<unknown>({ op: "db-overview", actor: "monitor" });
      const { unreadable = [] } = unreadableSpacesSchema.parse(answer);
      return (space) => known.has(space) && unreadable.includes(space);
    } catch (error) {
      logOnce("db-overview", `[monitor] daftar database: ${errorText(error)}`);
      return (space) => known.has(space);
    }
  }

  /** `since`: what failed after this time is news. `told`: id of the last one that a message was sent about; "" = none. */
  const seenFailure = (app: string): { since: number; told: string } | null => {
    const text = store.getValue(failureSeenKey(app));
    if (text === null) return null;
    const split = text.indexOf("|");
    return { since: Number(text.slice(0, split)), told: text.slice(split + 1) };
  };
  const setSeenFailure = (app: string, since: number, told = "") =>
    store.setValue(failureSeenKey(app), `${since}|${told}`);

  const isRecordOf = (failure: AppFailure, last: AgentApp["lastDeploy"]) =>
    last?.sha === failure.sha && Date.parse(last.at) === Date.parse(failure.at);

  /**
   * What a message says about a failure. Not `text`, and never the evidence: that is what the log says. An unknown cause
   * comes with a `fix` that is about the evidence, which a message does not show.
   */
  function failureWords({ known, title, fix, step }: AppFailure, serverError: string | null) {
    if (known) return `${sentence(title)} ${sentence(fix)}`;
    const reason = step === null ? serverError : `Langkah yang gagal: "${step}"`;
    return `Penyebabnya belum dikenali. ${reason === null ? "" : `${sentence(reason)} `}Buktinya dapat dibaca di halaman aplikasi di panel.`;
  }

  /**
   * A deployment that failed, on GitHub or on the server. The id stays the same while the same cause repeats, so it is
   * told once. The first look is the baseline: what failed before it is no news, even when it is only found later.
   */
  function checkFailure(now: number, app: OwnedApp, failure: AppFailure | null) {
    const seen = seenFailure(app.name);
    if (seen === null) {
      setSeenFailure(app.name, now);
      return;
    }
    // The clock went back: otherwise nothing is news until it is that late again.
    const since = Math.min(seen.since, now);
    if (since !== seen.since) setSeenFailure(app.name, since, seen.told);
    if (failure === null || failure.id === seen.told || Date.parse(failure.at) <= since) return;
    setSeenFailure(app.name, since, failure.id);
    // Its record came later than the deployment, which was told by checkDeploy.
    const { lastDeploy } = app;
    const own = lastDeploy && isRecordOf(failure, lastDeploy) ? lastDeploy : null;
    if (own && store.getValue(deploySeenKey(app.name)) === deployMarker(own)) return;
    const words = failureWords(failure, own?.error ?? null);
    const previous = app.current === null ? "" : " Versi sebelumnya tetap berjalan.";
    // The members of a space cannot open the pages of the server. Advice that names the manager already says who.
    const who =
      failure.known && failure.action?.manager && !failure.fix.includes("pengelola server")
        ? " Langkah ini hanya dapat dilakukan oleh pengelola server."
        : "";
    event(
      now,
      `deploy:${app.name}`,
      app.space,
      "critical",
      `Deployment ${app.name} gagal (${short(failure.sha)})`,
      `${words}${previous}`,
      appLink(app.name),
      `${words}${who}${previous}`,
    );
  }

  /** Whether checkFailure tells this deployment. The engine may have been unable to store why it failed. */
  const isExplained = ({ sha, at }: NonNullable<AgentApp["lastDeploy"]>, app: OwnedApp) =>
    app.failure?.sha === sha && Date.parse(app.failure.at) >= Date.parse(at);

  /** Deploy gagal atau rollback (lastDeploy). Pertama kali = patokan. */
  function checkDeploy(now: number, app: OwnedApp) {
    if (app.failure !== undefined) checkFailure(now, app, app.failure);
    const last = app.lastDeploy;
    if (!last) return;
    const key = deploySeenKey(app.name);
    const marker = deployMarker(last);
    const seen = store.getValue(key);
    if (seen === marker) return;
    store.setValue(key, marker);
    // Not the baseline when the app was looked at before its very first deployment.
    const isNews =
      app.failure !== undefined && Date.parse(last.at) > (seenFailure(app.name)?.since ?? now);
    if (seen === null && !isNews) return;
    if (last.result === "failed") {
      if (isExplained(last, app)) return;
      event(
        now,
        `deploy:${app.name}`,
        app.space,
        "critical",
        `Deployment ${app.name} gagal (${short(last.sha)})`,
        `${sentence(last.error)}${app.current === null ? "" : " Versi sebelumnya tetap berjalan."}`,
        appLink(app.name),
      );
    } else if (last.result === "rollback") {
      event(
        now,
        `deploy:${app.name}`,
        app.space,
        "warning",
        `${app.name} dikembalikan ke versi ${short(last.sha)}`,
        null,
        appLink(app.name),
      );
    }
  }

  // --- Sertifikat -----------------------------------------------------------------------

  async function checkCerts(now: number, apps: AgentApp[], frozen: Set<string>) {
    const owners = domainSpaces(apps);
    const domains = [...owners.keys()];
    const known = new Map(store.listCerts().map((c) => [c.domain, c]));
    const isDue = (at: number) => now - at >= RULES.certIntervalMs;
    /** One that could not be read: every round while there is no alert about it yet, then every 5 minutes. */
    const isRetry = (domain: string) => {
      const cert = known.get(domain);
      if (!cert || cert.error === null) return false;
      return !store.findOpenAlert(`cert:${domain}`) || now - cert.checkedAt >= RULES.certRetryMs;
    };
    const due = isDue(Number(store.getValue("certs-checked-at") ?? 0));
    // Also one that was skipped when the others were checked, because its owner was not known or its space was frozen.
    const toCheck = due
      ? domains
      : domains.filter((d) => isDue(known.get(d)?.checkedAt ?? 0) || isRetry(d));

    for (const domain of toCheck) {
      const space = owners.get(domain) ?? null;
      if (space === null || frozen.has(space)) continue;
      const result = await deps.checkCert(domain);
      store.upsertCert({ domain, checkedAt: now, ...result });
      const key = `cert:${domain}` as const;
      const days = certDaysLeft(result, now);
      if (!isCertMissing(result.error)) certMissingSince.delete(domain);
      else if (!certMissingSince.has(domain)) certMissingSince.set(domain, now);
      if (now - (certMissingSince.get(domain) ?? 0) < RULES.certMissingMs) continue;
      if (result.error !== null || days === null) {
        open(
          now,
          key,
          space,
          "critical",
          `Sertifikat ${domain} bermasalah`,
          `${sentence(certProblem(result.error ?? "masa berlaku tidak terbaca"))} Pastikan DNS domain mengarah ke server ini, lalu periksa log Caddy (journalctl -u caddy).`,
          alertsLink(),
        );
      } else if (days < RULES.certWarnDays) {
        open(
          now,
          key,
          space,
          days < RULES.certCriticalDays ? "critical" : "warning",
          `Sertifikat ${domain} tinggal ${days} hari`,
          `Berlaku sampai ${dateText(result.validTo ?? now, deps.timeZone)}. Caddy seharusnya sudah memperpanjang; periksa log Caddy (journalctl -u caddy).`,
          alertsLink(),
        );
      } else {
        resolve(now, key);
      }
    }
    if (due) store.setValue("certs-checked-at", String(now));

    store.retainCerts(domains);
    for (const domain of certMissingSince.keys())
      if (!domains.includes(domain) || frozen.has(owners.get(domain) ?? ""))
        certMissingSince.delete(domain);
    for (const alert of store.listOpenAlerts()) {
      if (alert.key.startsWith("cert:") && !domains.includes(alert.key.slice(5)))
        resolve(now, alert.key);
    }
  }

  // --- Quota ----------------------------------------------------------------------------

  /** Use against the quota of each space. An engine without this operation: nothing to compare. */
  async function checkQuotas(now: number, ts: number, frozen: Set<string>) {
    if (!spaces.everShared()) return;
    const answer = await deps.agent.call<unknown>({ op: "space-usage", actor: "monitor" });
    const names = new Map(spaces.listSpaces().map(({ id, name }) => [id, name]));
    const watched = new Set<string>();
    for (const { space, memoryMb, diskMb, limits } of spaceUsageSchema.parse(answer)) {
      const name = names.get(space);
      if (limits === null || name === undefined) continue;
      if (frozen.has(space) || isThawing(space, ts)) continue;
      const where = isShared() ? ` ruang ${name}` : "";
      const check = (
        key: AlertKey,
        what: string,
        used: number,
        allowed: number,
        effect: string,
      ) => {
        const share = used / allowed;
        if (share >= RULES.quotaHigh)
          open(
            now,
            key,
            space,
            "warning",
            `Jatah ${what}${where} hampir habis`,
            `Terpakai ${used} MB dari jatah ${allowed} MB (${percent(share)}). ${effect}`,
            panelLink("/usage"),
            panelLink(`/spaces/${space}`),
          );
        else if (share < RULES.quotaOk) resolve(now, key);
      };
      const [ram, disk] = [`quota-ram:${space}`, `quota-disk:${space}`] as const;
      watched.add(ram).add(disk);
      // null: nothing runs in this space.
      check(
        ram,
        "RAM",
        memoryMb ?? 0,
        limits.memoryMb,
        "Jika jatah habis, sistem memulai ulang aplikasi terbesar.",
      );
      // null: not measured yet.
      if (diskMb !== null)
        check(
          disk,
          "disk",
          diskMb,
          limits.diskMb,
          "Jika jatah habis, deployment, pemulihan, impor, serta aplikasi dan database baru ditolak.",
        );
    }
    // No quota any more, or no space.
    for (const { key } of store.listOpenAlerts())
      if (AUDIENCE[parseAlertKey(key).kind as AlertKind] === "both" && !watched.has(key))
        store.resolveAlert(key, now);
  }

  // --- Ringkasan, heartbeat, pengiriman -------------------------------------------------

  function dailySummary(
    now: number,
    stats: ServerStats,
    apps: AgentApp[] | null,
    frozen: Set<string>,
  ) {
    if (!deps.summaryTime || deps.channels.length === 0) return;
    const [hour = 0, minute = 0] = deps.summaryTime.split(":").map(Number);
    const target = hour * 60 + minute;
    const clock = localClock(now, deps.timeZone);
    if (clock.minutes < target || clock.minutes >= target + RULES.summaryWindowMinutes) return;
    if (store.getValue("summary-date") === clock.date) return;
    store.setValue("summary-date", clock.date);
    // One summary, for the managers: of other spaces only what they may see, which is names, status and usage.
    const shared = spaces.everShared();
    const own = (space: string | null | undefined) =>
      !shared || space === MAIN_SPACE || space === PANEL_SPACE;
    const domains = domainSpaces(apps ?? []);
    const detailed = (alert: Alert) => {
      if (isSpaceCopy(alert.key)) return false;
      const { kind } = parseAlertKey(alert.key);
      const ofServer = AUDIENCE[kind as AlertKind] !== "space";
      return ofServer || own(alert.space);
    };
    notify([null], now, () =>
      summaryText({
        now,
        timeZone: deps.timeZone,
        hostname: stats.hostname,
        memory: stats.memory,
        swap: stats.swap,
        disk: stats.disk,
        updatesPending: stats.updatesPending,
        rebootRequired: stats.rebootRequired,
        apps:
          apps === null
            ? null
            : apps
                .filter((a) => a.current !== null)
                .map((a) => ({
                  name: a.name,
                  uptime: store.uptime(a.name, now - DAY),
                  frozen: frozen.has(spaceOf(a) ?? ""),
                })),
        certs: store.listCerts().filter(({ domain }) => own(domains.get(domain))),
        backups:
          apps === null
            ? null
            : apps
                .filter((a) => a.backup?.enabled && own(spaceOf(a)))
                .map((a) => ({
                  name: a.name,
                  ok: a.backup?.ok ?? null,
                  bytes: a.backup?.bytes ?? null,
                  warnings: a.backup?.warnings ?? 0,
                })),
        openAlerts: store.listOpenAlerts().filter(detailed),
        link: panelLink("/"),
      }),
    );
  }

  async function sendHeartbeat(now: number) {
    if (!deps.heartbeat || now - lastHeartbeat < RULES.heartbeatIntervalMs - 10_000) return;
    lastHeartbeat = now;
    try {
      await deps.heartbeat();
      store.setValue("heartbeat-ok-at", String(now));
      store.setValue("heartbeat-error", "");
    } catch (error) {
      store.setValue("heartbeat-error", errorText(error).slice(0, 300));
      logOnce("heartbeat", `[monitor] ${errorText(error)}`);
    }
  }

  // --- Builds on GitHub -----------------------------------------------------------------

  /**
   * Let the engine look at the builds; the next round reads what it found from `list`. GitHub may be slow, so no round
   * waits for this, and it raises no alert.
   */
  async function watchBuilds(now: number) {
    // The absolute difference: a clock that goes back must not stop this.
    if (watchingBuilds || Math.abs(now - buildsAskedAt) < buildsWaitMs - 10_000) return;
    watchingBuilds = true;
    buildsAskedAt = now;
    buildsWaitMs = RULES.buildsIntervalMs;
    try {
      const answer = await deps.agent.call<unknown>({ op: "builds-watch", actor: "monitor" });
      const { data } = buildsWatchSchema.safeParse(answer);
      if (data) logBuildProblems(data);
    } catch (error) {
      if (error instanceof AgentError && error.message === "operasi tidak dikenal")
        buildsWaitMs = RULES.buildsUnknownMs;
      else logOnce("builds-watch", `[monitor] build di GitHub: ${errorText(error)}`);
    } finally {
      watchingBuilds = false;
    }
  }

  /** Once per space until it is solved: the text can differ each time (minutes left of a limit). */
  function logBuildProblems(answer: { space: string; problem: string | null }[]) {
    const current = answer.filter(({ problem }) => problem !== null);
    for (const { space, problem } of current)
      if (!buildProblems.has(space))
        deps.log(`[monitor] build di GitHub${isShared() ? `, ruang ${space}` : ""}: ${problem}`);
    buildProblems = new Set(current.map(({ space }) => space));
  }

  const logSendError = (space: string | null, name: ChannelName, error: unknown) =>
    logOnce(
      `kirim:${name}${ofSpace(space)}`,
      `[monitor] ${space === null ? "" : `ruang ${space}: `}${errorText(error)}`,
    );

  /** Tiap kanal punya antrean sendiri: satu kanal bermasalah tidak menahan kanal lain. */
  async function flushOutbox(now: number, { space, channel }: Destination) {
    const started = performance.now();
    for (const message of store.pendingMessages(channel.name, now, 5, space)) {
      try {
        await channel.notifier.send(message.text);
        store.markSent(message.id, deps.now());
      } catch (error) {
        store.markFailed(message.id, errorText(error));
        logSendError(space, channel.name, error);
        break; // Kanal ini bermasalah: coba lagi menit berikutnya.
      }
      if (performance.now() - started > RULES.sendMs) break;
    }
  }

  /** All channels at the same time. */
  async function deliver(now: number, tunnelHost: string | null) {
    // Main has no channel of its own (any more): what waits for one goes to the server's.
    if (spaces.channelsFor(MAIN_SPACE) === deps.channels) store.giveToServer(MAIN_SPACE);
    const all = everyone();
    const announced = distinct(all);
    await Promise.all(
      all.map(async (destination) => {
        await step("kirim pesan", () => flushOutbox(now, destination));
        if (tunnelHost !== null && announced.includes(destination))
          await step("alamat tunnel", () => announceTunnel(now, tunnelHost, destination));
      }),
    );
  }

  async function step<T>(name: string, run: () => T | Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (error) {
      logOnce(`step:${name}`, `[monitor] ${name} gagal: ${errorText(error)}`);
      return null;
    }
  }

  return {
    /** Satu putaran. Dipanggil tiap menit; putaran yang masih jalan tidak ditumpuk. */
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        const now = deps.now();
        const ts = Math.floor(now / MINUTE) * MINUTE;
        // Paling awal, supaya tautan panel di pesan putaran ini memakai alamat terbaru.
        const tunnelHost = await step("tunnel", () => checkTunnel(now));
        const stats = await step("server", () => sampleServer(ts));
        if (stats) await step("aturan server", () => evaluateServer(now, ts));
        const listed = await listApps(now);
        const frozen = frozenSpaces();
        const followed =
          listed !== null &&
          (await step("pemilik", () => {
            followOwners(now, ts, listed, frozen);
            return true;
          })) === true;
        // Without the owners of this round, an alert could reach the former one.
        const apps = followed ? listed : null;
        if (apps) await step("app", () => sampleApps(now, ts, apps, frozen));
        if (stats) await step("heartbeat", () => sendHeartbeat(now));
        if (apps) await step("cadangan database", () => checkDatabases(now, frozen));
        if (apps) await step("sertifikat", () => checkCerts(now, apps, frozen));
        if (apps) await step("jatah", () => checkQuotas(now, ts, frozen));
        // Not sent in a round without owners: the next one is still in time.
        if (stats && (apps || listed === null))
          await step("ringkasan", () => dailySummary(now, stats, apps, frozen));
        await step("bersih-bersih", () => {
          if (now - Number(store.getValue("pruned-at") ?? 0) < RULES.pruneIntervalMs) return;
          store.prune(now);
          store.setValue("pruned-at", String(now));
        });
        // Not awaited. After the first look at the apps, which is the baseline for what this finds.
        if (listed !== null) void watchBuilds(now);
        await step("kirim pesan", () => deliver(now, tunnelHost));
        lastTickAt = now;
      } finally {
        running = false;
      }
    },

    /** A message for the channels of these spaces, sent in the next round. Only on a shared server. */
    tell(targets: string[], text: string): void {
      if (isShared()) notify(targets, deps.now(), () => text);
    },

    /** `apps`: the apps that use this runtime, per space. Each space is told only about its own. */
    runtimeUpdate(label: string, apps: Map<string, string[]>): void {
      if (!isShared()) return;
      for (const [space, names] of apps)
        if (names.length > 0)
          event(
            deps.now(),
            `runtime:${space}`,
            space,
            "info",
            `Pembaruan runtime ${label} dimulai`,
            `Jika ada versi baru, aplikasi berikut dimulai ulang: ${names.join(", ")}.`,
            alertsLink(),
          );
    },

    /**
     * Pesan uji langsung ke satu saluran (tanpa antrean); error dilempar ke pemanggil. `space`: name of the space that
     * the channel is of, on a shared server.
     */
    async sendTest(
      username: string,
      name: ChannelName,
      channels: Channel[] = deps.channels,
      space: string | null = null,
    ): Promise<void> {
      const channel = channels.find((c) => c.name === name);
      if (!channel) throw new Error(`${CHANNEL_LABEL[name]} belum diatur`);
      await channel.notifier.send(
        `🔔 Pesan uji dari panel server (dikirim oleh ${username}). Peringatan${space === null ? "" : ` ruang ${space}`} akan dikirim ke ${CHANNEL_LABEL[name]} ini.${alertsLink() === null ? "" : `\n${alertsLink()}`}`,
      );
    },

    lastTickAt: () => lastTickAt,
  };
}

export type Monitor = ReturnType<typeof createMonitor>;
