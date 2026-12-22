import { type Agent, type AgentApp, agentAppListSchema, isServiceType } from "../agent.js";
import type { Channel, ChannelName } from "../notify.js";
import type { CertResult, CpuTimes, HealthResult } from "../probe.js";
import { cpuUsage } from "../probe.js";
import type { ServerStats } from "../system.js";
import type { TunnelStatus } from "../tunnel.js";
import {
  alertText,
  bytes,
  certDaysLeft,
  certProblem,
  dateText,
  durationText,
  localClock,
  percent,
  resolvedText,
  sentence,
  summaryText,
  tunnelText,
} from "./messages.js";
import type { AlertLevel, AppSample, MonitorStore } from "./store.js";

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
  agentFailures: 3,
  /** Tunnel panel dianggap mati setelah dua pemeriksaan gagal berturut-turut. */
  tunnelFailures: 2,
  heartbeatIntervalMs: 5 * MINUTE,
  pruneIntervalMs: HOUR,
  /** Ringkasan harian hanya dikirim dalam satu jam setelah jamnya (panel mati = dilewati). */
  summaryWindowMinutes: 60,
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
/** Host terakhir yang berhasil dikirim ke kanal ini. */
const announcedKey = (channel: ChannelName) => `tunnel-announced:${channel}`;
/** Sidik jari saluran yang menerima pengumuman terakhir itu. */
const announcedToKey = (channel: ChannelName) => `tunnel-announced-to:${channel}`;
/** "1" = tunnel sudah pulih, tapi kanal ini belum berhasil dikabari. */
const recoveredKey = (channel: ChannelName) => `tunnel-recovered:${channel}`;

const healthy = (status: number) => status >= 200 && status < 400;
const short = (sha: string) => sha.slice(0, 7);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createMonitor(deps: MonitorDeps) {
  const { store } = deps;
  let previousCpu: CpuTimes | null = null;
  let agentFailures = 0;
  let tunnelFailures = 0;
  let tunnelFailedAt = 0;
  let lastHeartbeat = Number.NEGATIVE_INFINITY;
  let running = false;
  let lastTickAt: number | null = null;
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

  const notify = (text: string, at: number) => {
    for (const channel of deps.channels) store.enqueue(channel.name, text, at);
  };
  const panelLink = (path: string) => {
    const base = deps.panelUrl();
    return base === null ? null : `${base}${path}`;
  };
  const appLink = (name: string) => panelLink(`/apps/${name}`);
  const alertsLink = () => panelLink("/activity");

  const open = (
    at: number,
    key: string,
    level: AlertLevel,
    title: string,
    detail: string | null,
    link: string | null,
  ) => {
    const alert = store.openAlert(key, level, title, detail, at);
    if (alert) notify(alertText(alert, link), at);
  };
  const resolve = (at: number, key: string) => {
    const alert = store.resolveAlert(key, at);
    if (alert) notify(resolvedText(alert), at);
  };
  const event = (
    at: number,
    key: string,
    level: AlertLevel,
    title: string,
    detail: string | null,
    link: string | null,
  ) => {
    store.recordEvent(key, level, title, detail, at);
    notify(alertText({ level, title, detail }, link), at);
  };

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
          "critical",
          `Tunnel panel mati sejak ${localClock(tunnelFailedAt, deps.timeZone).time}`,
          "Periksa dengan: sudo shiplite periksa. Jalan lain: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu buka http://localhost:4600",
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
   * Kabari tiap kanal yang belum tahu alamat ini. Dikirim langsung, tidak lewat antrean: yang gagal dicoba lagi
   * putaran berikutnya tanpa batas, selalu dengan alamat terbaru.
   */
  async function announceTunnel(now: number, host: string) {
    for (const { name, fingerprint, notifier } of deps.channels) {
      const sameChannel = store.getValue(announcedToKey(name)) === fingerprint;
      const announced = sameChannel ? store.getValue(announcedKey(name)) : null;
      const recovered = store.getValue(recoveredKey(name)) === "1";
      if (!recovered && announced === host) continue;
      // Antrean dulu: "pulih" tidak boleh mendahului "mati" yang belum terkirim.
      if (store.pendingMessages(name, now, 1).length > 0) continue;
      const news = recovered ? "recovered" : announced === null ? "first" : "changed";
      try {
        await notifier.send(tunnelText(news, host));
        store.setValue(announcedKey(name), host);
        store.setValue(announcedToKey(name), fingerprint);
        store.setValue(recoveredKey(name), "");
      } catch (error) {
        logOnce(`kirim:${name}`, `[monitor] ${errorText(error)}`);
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

  async function sampleApps(now: number, ts: number, apps: AgentApp[]) {
    const samples = (await Promise.all(apps.map((app) => sampleApp(ts, app)))).filter(
      (s): s is AppSample => s !== null,
    );
    const previous = new Map(
      samples.map((s) => [s.app, store.lastAppSamples(s.app, 1)[0] ?? null] as const),
    );
    store.insertAppSamples(samples);

    for (const app of apps) {
      const sample = samples.find((s) => s.app === app.name);
      if (sample) {
        const recent = store.lastAppSamples(app.name, RULES.appDownSamples);
        const down =
          recent.length === RULES.appDownSamples &&
          recent.every((s) => !s.up) &&
          (recent.at(-1)?.ts ?? 0) >= ts - (RULES.appDownSamples + 2) * MINUTE;
        if (down) {
          open(
            now,
            `app:${app.name}`,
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
          sample.restarts > before.restarts
        ) {
          event(
            now,
            `crash:${app.name}`,
            "warning",
            `${app.name} berhenti mendadak dan dimulai ulang oleh systemd`,
            `Mulai ulang otomatis ke-${sample.restarts} sejak terakhir dijalankan. Periksa log di panel.`,
            appLink(app.name),
          );
        }
      }
      checkDeploy(now, app);
      checkBackup(now, app);
    }

    // App yang sudah dihapus dari platform: peringatannya ditutup.
    const names = new Set(apps.map((a) => a.name));
    for (const alert of store.listOpenAlerts()) {
      if (alert.key.startsWith("app:") && !names.has(alert.key.slice(4))) resolve(now, alert.key);
    }
  }

  /** Backup off-site: gagal → kritis; tidak ada yang berhasil > 26 jam → peringatan. */
  function checkBackup(now: number, app: AgentApp) {
    const key = `backup:${app.name}`;
    const backup = app.backup;
    const backupLink = panelLink(`/backups/${app.name}`);
    if (!backup?.enabled || backup.lastAt === null) {
      resolve(now, key);
      return;
    }
    if (backup.ok === false) {
      open(
        now,
        key,
        "critical",
        `Cadangan ${app.name} gagal`,
        `${sentence(backup.error)} Buka Cadangan di panel untuk melihat penyebabnya dan mencoba lagi.`,
        backupLink,
      );
      return;
    }
    const last = backup.lastSuccessAt === null ? Number.NaN : Date.parse(backup.lastSuccessAt);
    if (!Number.isNaN(last) && now - last > RULES.backupStaleMs) {
      open(
        now,
        key,
        "warning",
        `Cadangan ${app.name} terlambat`,
        `Cadangan terakhir yang berhasil dibuat ${durationText(now - last)} yang lalu. Pilih Cadangkan sekarang di halaman Cadangan. Jika besok masih terlambat, periksa jadwalnya di server: systemctl status shiplite-backup.timer`,
        backupLink,
      );
      return;
    }
    resolve(now, key);
  }

  /** Deploy gagal atau rollback (lastDeploy). Pertama kali = patokan. */
  function checkDeploy(now: number, app: AgentApp) {
    const last = app.lastDeploy;
    if (!last) return;
    const key = `deploy-seen:${app.name}`;
    const marker = `${last.at}|${last.sha}|${last.result}`;
    const seen = store.getValue(key);
    if (seen === marker) return;
    store.setValue(key, marker);
    if (seen === null) return;
    if (last.result === "failed") {
      event(
        now,
        `deploy:${app.name}`,
        "critical",
        `Deployment ${app.name} gagal (${short(last.sha)})`,
        `${sentence(last.error)}${app.current === null ? "" : " Versi sebelumnya tetap berjalan."}`,
        appLink(app.name),
      );
    } else if (last.result === "rollback") {
      event(
        now,
        `deploy:${app.name}`,
        "warning",
        `${app.name} dikembalikan ke versi ${short(last.sha)}`,
        null,
        appLink(app.name),
      );
    }
  }

  // --- Sertifikat -----------------------------------------------------------------------

  async function checkCerts(now: number, apps: AgentApp[]) {
    const domains = [...new Set(apps.filter((a) => a.current !== null).flatMap((a) => a.domains))];
    const known = new Set(store.listCerts().map((c) => c.domain));
    const due = now - Number(store.getValue("certs-checked-at") ?? 0) >= RULES.certIntervalMs;
    const toCheck = due ? domains : domains.filter((d) => !known.has(d));

    for (const domain of toCheck) {
      const result = await deps.checkCert(domain);
      store.upsertCert({ domain, checkedAt: now, ...result });
      const key = `cert:${domain}`;
      const days = certDaysLeft(result, now);
      if (result.error !== null || days === null) {
        open(
          now,
          key,
          "critical",
          `Sertifikat ${domain} bermasalah`,
          `${sentence(certProblem(result.error ?? "masa berlaku tidak terbaca"))} Pastikan DNS domain mengarah ke server ini, lalu periksa log Caddy (journalctl -u caddy).`,
          alertsLink(),
        );
      } else if (days < RULES.certWarnDays) {
        open(
          now,
          key,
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
    for (const alert of store.listOpenAlerts()) {
      if (alert.key.startsWith("cert:") && !domains.includes(alert.key.slice(5)))
        resolve(now, alert.key);
    }
  }

  // --- Ringkasan, heartbeat, pengiriman -------------------------------------------------

  function dailySummary(now: number, stats: ServerStats, apps: AgentApp[] | null) {
    if (!deps.summaryTime || deps.channels.length === 0) return;
    const [hour = 0, minute = 0] = deps.summaryTime.split(":").map(Number);
    const target = hour * 60 + minute;
    const clock = localClock(now, deps.timeZone);
    if (clock.minutes < target || clock.minutes >= target + RULES.summaryWindowMinutes) return;
    if (store.getValue("summary-date") === clock.date) return;
    store.setValue("summary-date", clock.date);
    notify(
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
                .map((a) => ({ name: a.name, uptime: store.uptime(a.name, now - DAY) })),
        certs: store.listCerts(),
        backups:
          apps === null
            ? null
            : apps
                .filter((a) => a.backup?.enabled)
                .map((a) => ({
                  name: a.name,
                  ok: a.backup?.ok ?? null,
                  bytes: a.backup?.bytes ?? null,
                })),
        openAlerts: store.listOpenAlerts(),
        link: panelLink("/"),
      }),
      now,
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

  /** Tiap kanal punya antrean sendiri: satu kanal bermasalah tidak menahan kanal lain. */
  async function flushOutbox(now: number) {
    for (const channel of deps.channels) {
      for (const message of store.pendingMessages(channel.name, now, 5)) {
        try {
          await channel.notifier.send(message.text);
          store.markSent(message.id, deps.now());
        } catch (error) {
          store.markFailed(message.id, errorText(error));
          logOnce(`kirim:${channel.name}`, `[monitor] ${errorText(error)}`);
          break; // Kanal ini bermasalah: coba lagi menit berikutnya.
        }
      }
    }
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
        const apps = await listApps(now);
        if (apps) await step("app", () => sampleApps(now, ts, apps));
        if (stats) await step("heartbeat", () => sendHeartbeat(now));
        if (apps) await step("sertifikat", () => checkCerts(now, apps));
        if (stats) await step("ringkasan", () => dailySummary(now, stats, apps));
        await step("bersih-bersih", () => {
          if (now - Number(store.getValue("pruned-at") ?? 0) < RULES.pruneIntervalMs) return;
          store.prune(now);
          store.setValue("pruned-at", String(now));
        });
        await step("kirim pesan", () => flushOutbox(now));
        if (tunnelHost !== null) await step("alamat tunnel", () => announceTunnel(now, tunnelHost));
        lastTickAt = now;
      } finally {
        running = false;
      }
    },

    /** Pesan uji langsung ke satu saluran (tanpa antrean); error dilempar ke pemanggil. */
    async sendTest(
      username: string,
      name: ChannelName,
      channels: Channel[] = deps.channels,
    ): Promise<void> {
      const channel = channels.find((c) => c.name === name);
      if (!channel) throw new Error(`${CHANNEL_LABEL[name]} belum diatur`);
      await channel.notifier.send(
        `🔔 Pesan uji dari panel server (dikirim oleh ${username}). Peringatan akan dikirim ke ${CHANNEL_LABEL[name]} ini.${alertsLink() === null ? "" : `\n${alertsLink()}`}`,
      );
    },

    lastTickAt: () => lastTickAt,
  };
}

export type Monitor = ReturnType<typeof createMonitor>;
