import type { DatabaseHealth } from "../agent.js";
import { PANEL_SPACE } from "../store.js";
import { percent } from "./messages.js";
import type { Alert, AlertKey, AlertLevel, MonitorStore } from "./store.js";
import { isSpaceCopy, parseAlertKey } from "./store.js";

// Alerts about database services and connections, from the answer of db-health. What is seen is remembered in kv, so that
// a restart of the panel or a round without an answer neither starts the wait again nor ends an alert.

const MINUTE = 60_000;

export const DATABASE_RULES = {
  /** A service that is down for two rounds: it may just be starting again. */
  serviceDownSamples: 2,
  /** Connections in use: from 80% of the limit for 5 minutes a warning, over below 70%. */
  connectionsHigh: 0.8,
  connectionsOk: 0.7,
  connectionSamples: 5,
  /** A connected database that does not answer for 5 minutes. */
  unreachableSamples: 5,
  /** Its alert ends after 5 minutes of answers, so one that comes and goes is told once. */
  reachableSamples: 5,
  /** Killed or started again: told at once, and then at most this often, with the count. */
  eventEveryMs: 60 * MINUTE,
  /** Rounds without an answer may lie between two bad ones, but not more time than this: some addresses are known only
   * every 3rd or 4th round. */
  maxGapMs: 5 * MINUTE,
} as const;

const PRODUCT = { postgres: "PostgreSQL", mariadb: "MariaDB" } as const;
const WATCHED = ["db-service", "db-connections", "db-unreachable"];
const SEEN_KEY = "db-watch";
const COUNTERS_KEY = "db-service-counters";

type Service = NonNullable<DatabaseHealth["services"]>[number];
type Database = NonNullable<DatabaseHealth["databases"]>[number];
/** `good` = rounds in a row that were good again while its alert is open. */
type Seen = Record<string, { bad: number; good?: number; at: number }>;
type Counts = { oomKills: number; restarts: number };
/** `untold` = what came since the last message, at `toldAt`. */
type Counters = Record<string, Counts & { untold?: Counts; toldAt?: number }>;

export type DatabaseWatchDeps = {
  store: MonitorStore;
  open: (
    at: number,
    key: AlertKey,
    space: string,
    level: AlertLevel,
    title: string,
    detail: string,
    link: string | null,
  ) => void;
  resolve: (at: number, key: string) => void;
  /** To the server (null) and spaces at once: a chat that they share gets one message. */
  notify: (
    targets: (string | null)[],
    at: number,
    textFor: (target: string | null) => string,
  ) => void;
  alertText: (
    alert: { level: AlertLevel; title: string; detail: string | null },
    link: string | null,
  ) => string;
  resolvedText: (alert: Alert) => string;
  panelLink: (path: string) => string | null;
};

type Message = {
  title: string;
  level: AlertLevel;
  server: string;
  own: (what: string) => string;
};
const down = (product: string): Message => ({
  title: `Layanan ${product} mati`,
  level: "critical",
  server: `Database ${product} yang dibuat Shiplite tidak dapat dibuka. Periksa dengan: sudo shiplite periksa`,
  own: (what) => `Aplikasi tidak dapat membuka ${what}. Pengelola server juga diberi tahu.`,
});
const outOfMemory = (product: string): Message => ({
  title: `Layanan ${product} kehabisan RAM`,
  level: "warning",
  server:
    "Sistem menghentikan prosesnya, lalu menjalankannya lagi. Koneksi ke database terputus sebentar. Lihat pemakaian RAM di halaman Server.",
  own: (what) => `Koneksi ke ${what} terputus sebentar. Pengelola server juga diberi tahu.`,
});
const restarted = (product: string): Message => ({
  title: `Layanan ${product} berhenti mendadak dan dimulai ulang`,
  level: "warning",
  server: "Koneksi ke database terputus sebentar. Periksa log layanan itu di server.",
  own: (what) => `Koneksi ke ${what} terputus sebentar. Pengelola server juga diberi tahu.`,
});

/** The same message about more than one time. */
const repeated = (message: Message, count: number, isFollowUp: boolean): Message => {
  if (count < 2) return message;
  const often = `Terjadi ${count} kali${isFollowUp ? " sejak pemberitahuan sebelumnya" : ""}. `;
  return {
    ...message,
    title: `${message.title} (${count} kali)`,
    server: often + message.server,
    own: (what) => often + message.own(what),
  };
};

const join = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} dan ${names.at(-1)}`;

export function createDatabaseWatch(deps: DatabaseWatchDeps) {
  const { store, panelLink } = deps;
  const read = <T extends object>(key: string): T => JSON.parse(store.getValue(key) ?? "{}") as T;
  const write = (key: string, value: object) => {
    const text = JSON.stringify(value);
    if (text !== store.getValue(key)) store.setValue(key, text);
  };

  /** For the managers (null) and every space that has a database in this service; each reads only about its own. */
  function audience(service: Service, databases: Database[]) {
    const names = new Map<string, string[]>();
    for (const { origin, engine, space, name } of databases)
      if (origin === "created" && engine === service.engine)
        names.set(space, [...(names.get(space) ?? []), name]);
    return [
      { to: null, space: PANEL_SPACE, key: `db-service:${service.engine}` as const, names: [] },
      ...[...names].map(([space, own]) => ({
        to: space,
        space,
        key: `db-service:${service.engine}:${space}` as const,
        names: own.sort(),
      })),
    ];
  }

  /** `keep`: writes one down, and says whether it is news. */
  function tell(
    now: number,
    people: ReturnType<typeof audience>,
    { title, level, server, own }: Message,
    keep: (who: { key: AlertKey; space: string }, detail: string) => boolean,
  ) {
    const news = new Map<string | null, string>();
    for (const { to, space, key, names } of people) {
      const detail = to === null ? server : own(`database ${join(names)}`);
      if (keep({ key, space }, detail)) news.set(to, detail);
    }
    if (news.size === 0) return;
    deps.notify([...news.keys()], now, (to) =>
      deps.alertText(
        { level, title, detail: news.get(to) ?? null },
        panelLink(to === null ? "/server" : "/databases"),
      ),
    );
  }

  return function check(
    now: number,
    { services = [], databases = [] }: DatabaseHealth,
    frozen: Set<string>,
    isUnread: (space: string) => boolean,
  ): void {
    const seen = read<Seen>(SEEN_KEY);
    const counters = read<Counters>(COUNTERS_KEY);
    const watched = new Set<string>();
    /** Has this been bad for so many rounds? */
    const isLasting = (key: string, samples: number): boolean => {
      const last = seen[key];
      const bad = last && now - last.at <= DATABASE_RULES.maxGapMs ? last.bad + 1 : 1;
      seen[key] = { bad, at: now };
      return bad >= samples;
    };
    const active = databases.filter(({ space }) => !frozen.has(space));

    // Kept for a service that is not in this answer: its space may only be unreadable.
    const nextCounters: Counters = { ...counters };
    for (const service of services) {
      const { engine, running, oomKills, restarts } = service;
      const product = PRODUCT[engine];
      const people = audience(service, active);
      for (const { key } of people) watched.add(key);
      const serverKey = `db-service:${engine}`;
      if (running) {
        delete seen[serverKey];
        const solved = store
          .listOpenAlerts()
          .filter(({ key }) => key === serverKey || key.startsWith(`${serverKey}:`))
          .flatMap(({ key }) => store.resolveAlert(key, now) ?? []);
        const [first] = solved;
        const targets = solved.map(({ key, space }) => (key === serverKey ? null : space));
        if (first) deps.notify(targets, now, () => deps.resolvedText(first));
      } else if (isLasting(serverKey, DATABASE_RULES.serviceDownSamples)) {
        const message = down(product);
        tell(now, people, message, ({ key, space }, detail) => {
          return store.openAlert(key, message.level, message.title, detail, now, space) !== null;
        });
      }

      const before = counters[engine];
      // Each on its own: a counter starts again with the server.
      const rise = (kind: keyof Counts) =>
        before === undefined
          ? 0
          : (before.untold?.[kind] ?? 0) + Math.max(0, service[kind] - before[kind]);
      const untold = { oomKills: rise("oomKills"), restarts: rise("restarts") };
      const toldAt = before?.toldAt;
      const isDue = toldAt === undefined || Math.abs(now - toldAt) >= DATABASE_RULES.eventEveryMs;
      if (!isDue || untold.oomKills + untold.restarts === 0) {
        nextCounters[engine] = { oomKills, restarts, untold, ...(toldAt && { toldAt }) };
        continue;
      }
      nextCounters[engine] = { oomKills, restarts, toldAt: now };
      // systemd starts it again after every kill, so those starts say nothing more.
      const [event, count] =
        untold.oomKills > 0
          ? [outOfMemory(product), untold.oomKills]
          : [restarted(product), untold.restarts];
      const message = repeated(event, count, toldAt !== undefined);
      tell(now, people, message, ({ key, space }, detail) => {
        store.recordEvent(key, message.level, message.title, detail, now, space);
        return true;
      });
    }

    for (const { id, space, name, origin, reachable, connections, limit } of active) {
      const link = panelLink(`/databases/${id}`);
      const report = (
        key: AlertKey,
        /** null = not known, or in between: nothing starts and nothing ends. */
        isBad: boolean | null,
        samples: number,
        level: AlertLevel,
        title: string,
        detail: string,
        goodSamples = 1,
      ) => {
        watched.add(key);
        // It has moved to another space: not for the former one any more.
        const former = store.findOpenAlert(key);
        if (former && former.space !== space) store.resolveAlert(key, now);
        if (isBad === false) {
          const last = seen[key];
          const good = last && now - last.at <= DATABASE_RULES.maxGapMs ? (last.good ?? 0) + 1 : 1;
          if (good < goodSamples && store.findOpenAlert(key)) {
            seen[key] = { bad: 0, good, at: now };
            return;
          }
          delete seen[key];
          deps.resolve(now, key);
        } else if (isBad && isLasting(key, samples))
          deps.open(now, key, space, level, title, detail, link);
      };
      if (origin === "connected") {
        report(
          `db-unreachable:${id}`,
          reachable === null ? null : !reachable,
          DATABASE_RULES.unreachableSamples,
          "critical",
          `Database ${name} tidak dapat dihubungi`,
          `Sudah ${DATABASE_RULES.unreachableSamples} menit database itu tidak menjawab server ini. Pastikan database itu menyala dan menerima koneksi dari server ini.`,
          DATABASE_RULES.reachableSamples,
        );
        continue;
      }
      const share = connections === null || !limit ? null : connections / limit;
      const key = `db-connections:${id}` as const;
      const isBetween =
        share !== null &&
        share < DATABASE_RULES.connectionsHigh &&
        share >= DATABASE_RULES.connectionsOk &&
        store.findOpenAlert(key) !== null;
      report(
        key,
        share === null || isBetween ? null : share >= DATABASE_RULES.connectionsHigh,
        DATABASE_RULES.connectionSamples,
        "warning",
        `Koneksi database ${name} hampir habis`,
        `Terpakai ${connections} dari ${limit} koneksi (${percent(share ?? 0)}). Jika batasnya tercapai, aplikasi tidak dapat membuka koneksi baru. Kurangi koneksi di aplikasi, atau minta pengelola menaikkan batasnya.`,
      );
    }

    // Removed, moved, or not told by this engine: closed without a message.
    const open = store.listOpenAlerts();
    for (const { key, space } of open) {
      if (!WATCHED.includes(parseAlertKey(key).kind) || watched.has(key)) continue;
      const isOfDatabases = parseAlertKey(key).kind !== "db-service" || isSpaceCopy(key);
      if (isOfDatabases && space !== null && isUnread(space)) continue;
      // The engine leaves a service out when it cannot read the spaces that use it.
      const mayBeUsed = (copy: Alert) =>
        copy.key.startsWith(`${key}:`) && copy.space !== null && isUnread(copy.space);
      if (!isOfDatabases && open.some(mayBeUsed)) continue;
      store.resolveAlert(key, now);
    }
    for (const [key, { at }] of Object.entries(seen))
      if (now - at > DATABASE_RULES.maxGapMs) delete seen[key];
    write(SEEN_KEY, seen);
    write(COUNTERS_KEY, nextCounters);
  };
}
