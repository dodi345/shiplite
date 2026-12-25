import type {
  DoorsView,
  JobView,
  ServerTotals,
  SpaceApp,
  SpaceLimits,
  SpaceList,
  SpaceView,
} from "../api";
import { bytes, dateTime } from "../format";
import type { Status } from "../ui/controls";
import { joinWords } from "./runtime-rules";
import { quotaWords } from "./usage";

// Words and figures for the pages about spaces, for managers. What they say about a space comes from `space-list` and
// `space-usage` only.

const MB = 1024 ** 2;
const GB_IN_MB = 1024;
/** The smallest quota the engine takes (MIN_LIMITS in engine/lib/spaces.js). */
const LEAST: SpaceLimits = { memoryMb: 128, diskMb: 100 };
const inMb = (value: number) => bytes(value * MB);

// ---- Quota in a form ------------------------------------------------------------------------

/** RAM in MB and disk in GB, as typed. Both empty = no quota. */
export type LimitTexts = { memory: string; disk: string };
const NO_LIMIT: LimitTexts = { memory: "", disk: "" };

const inGb = (diskMb: number, round: (value: number) => number) =>
  String(round((diskMb / GB_IN_MB) * 10) / 10).replace(".", ",");

export const limitTexts = (limits: SpaceLimits | null): LimitTexts =>
  limits === null
    ? NO_LIMIT
    : {
        memory: String(limits.memoryMb),
        disk: inGb(limits.diskMb, Math.round),
      };

export type ReadLimits =
  | { limits: SpaceLimits | null }
  | { field: keyof LimitTexts; problem: string };

/**
 * With the bounds of the engine. `server` null = its size is not known, so the engine decides. `before` = the quota the
 * form started with: the text is rounded, so a field that was not touched keeps its exact figure.
 */
export function readLimits(
  { memory, disk }: LimitTexts,
  {
    server = null,
    before = null,
  }: { server?: SpaceLimits | null; before?: SpaceLimits | null } = {},
): ReadLimits {
  const [ram, space] = [memory.trim(), disk.trim()];
  if (ram === "" && space === "") return { limits: null };
  if (ram === "" || space === "")
    return {
      field: ram === "" ? "memory" : "disk",
      problem: "Isi RAM dan disk, atau kosongkan keduanya untuk tanpa batas.",
    };
  const memoryMb = /^\d{1,8}$/.test(ram) ? Number(ram) : 0;
  if (memoryMb < 1)
    return { field: "memory", problem: "Isi RAM dengan bilangan bulat dalam MB, misalnya 512." };
  const gigabytes = /^\d{1,5}([.,]\d{1,2})?$/.test(space) ? Number(space.replace(",", ".")) : 0;
  if (gigabytes === 0)
    return { field: "disk", problem: "Isi disk dalam GB, misalnya 10 atau 2,5." };
  const untouched = before !== null && limitTexts(before).disk === space;
  const diskMb = untouched ? before.diskMb : Math.round(gigabytes * GB_IN_MB);
  const refuse = (field: keyof LimitTexts, problem: string) => ({ field, problem });
  if (memoryMb < LEAST.memoryMb)
    return refuse("memory", `Jatah RAM paling sedikit ${LEAST.memoryMb} MB.`);
  if (server !== null && memoryMb > server.memoryMb)
    return refuse(
      "memory",
      `Jatah RAM paling banyak ${server.memoryMb} MB, yaitu seluruh RAM server.`,
    );
  if (diskMb < LEAST.diskMb)
    return refuse("disk", `Jatah disk paling sedikit ${inGb(LEAST.diskMb, Math.ceil)} GB.`);
  if (server !== null && diskMb > server.diskMb)
    return refuse(
      "disk",
      `Jatah disk paling banyak ${inGb(server.diskMb, Math.floor)} GB, yaitu seluruh disk server.`,
    );
  return { limits: { memoryMb, diskMb } };
}

/** The new space in a form that also has the existing ones. */
export const NEW_SPACE = "new";
type Quotas = Pick<SpaceView, "id" | "limits">[];
type Use = { memoryMb: number | null; diskMb: number | null } | null;

/** In whole GB, rounded down: a proposal for every space together must not pass the disk. */
const wholeGb = (diskMb: number) => Math.max(1, Math.floor(diskMb / GB_IN_MB));

/** What the form starts with once quotas are wanted. An existing space keeps what it has, also when that is nothing. */
export function startTexts(
  spaces: Quotas,
  suggested: SpaceLimits | null,
): Record<string, LimitTexts> {
  return {
    ...Object.fromEntries(spaces.map(({ id, limits }) => [id, limitTexts(limits)])),
    [NEW_SPACE]: suggestFor(null, suggested, null) ?? NO_LIMIT,
  };
}

/**
 * A quota to offer: an even share (`suggested`), or what the space uses now plus 20% when that is more, because a quota
 * applies at once. null = the figures of the server are not known.
 */
export function suggestFor(
  usage: Use,
  suggested: SpaceLimits | null,
  server: SpaceLimits | null,
): LimitTexts | null {
  if (suggested === null) return null;
  const memory = Math.max(
    LEAST.memoryMb,
    suggested.memoryMb,
    Math.ceil(((usage?.memoryMb ?? 0) * 12) / 10),
  );
  const disk = Math.max(
    wholeGb(suggested.diskMb),
    Math.ceil(((usage?.diskMb ?? 0) * 12) / 10 / GB_IN_MB),
  );
  return {
    memory: String(Math.min(memory, server?.memoryMb ?? memory)),
    disk: String(Math.min(disk, server === null ? disk : wholeGb(server.diskMb))),
  };
}

export function usageText(usage: Use): string {
  const parts = [
    usage?.memoryMb != null && `RAM ${inMb(usage.memoryMb)}`,
    usage?.diskMb != null && `disk ${inMb(usage.diskMb)}`,
  ].filter((part) => part !== false);
  return parts.length === 0
    ? "Pemakaian sekarang belum dapat dibaca."
    : `Sekarang memakai ${joinWords(parts)}.`;
}

/** Warning for a quota that is used up the moment it is stored. */
export function belowUse(limits: SpaceLimits | null, usage: Use): string | null {
  if (limits === null || usage === null) return null;
  const { memoryMb, diskMb } = usage;
  const parts = [
    memoryMb !== null &&
      limits.memoryMb <= memoryMb &&
      `Jatah RAM ini tidak lebih besar daripada pemakaian sekarang (${inMb(memoryMb)}). Jatah berlaku langsung, jadi sistem akan menghentikan aplikasi di ruang ini.`,
    diskMb !== null &&
      limits.diskMb <= diskMb &&
      `Jatah disk ini tidak lebih besar daripada pemakaian sekarang (${inMb(diskMb)}). Deployment, pemulihan, impor, serta aplikasi dan database baru akan ditolak.`,
  ].filter((part) => part !== false);
  return parts.length === 0 ? null : parts.join(" ");
}

/** The quotas in a request for a new space. `on` = quotas are wanted; without them nothing about quotas is sent. */
export function quotaRequest(
  on: boolean,
  spaces: Quotas,
  typed: Record<string, LimitTexts>,
): { limits?: SpaceLimits; limitsOf?: Record<string, SpaceLimits | null> } {
  if (!on) return {};
  const read = readLimits(typed[NEW_SPACE] ?? NO_LIMIT);
  const limitsOf = changedLimits(spaces, typed);
  return {
    ...("limits" in read && read.limits !== null && { limits: read.limits }),
    ...(Object.keys(limitsOf).length > 0 && { limitsOf }),
  };
}

/** Quotas of existing spaces that were changed in the form; the others are not sent. */
export function changedLimits(
  spaces: Quotas,
  typed: Record<string, LimitTexts>,
): Record<string, SpaceLimits | null> {
  const changed: Record<string, SpaceLimits | null> = {};
  for (const { id, limits } of spaces) {
    const now = typed[id];
    const before = limitTexts(limits);
    if (now === undefined || (now.memory === before.memory && now.disk === before.disk)) continue;
    const read = readLimits(now, { before: limits });
    if ("limits" in read) changed[id] = read.limits;
  }
  return changed;
}

/** A warning, never a refusal. `limits` of all spaces together; null = nothing to warn about, or unknown. */
export function quotaWarning(
  limits: (SpaceLimits | null)[],
  server: ServerTotals | null,
): { title: string; text: string } | null {
  if (server === null) return null;
  const forApps = Math.max(0, server.memoryMb - server.reservedMemoryMb);
  const sum = (of: (limit: SpaceLimits) => number) =>
    limits.reduce((total, limit) => total + (limit === null ? 0 : of(limit)), 0);
  const memory = sum(({ memoryMb }) => memoryMb);
  const disk = sum(({ diskMb }) => diskMb);
  const anyway = "Anda tetap dapat menyimpannya";
  if (forApps < LEAST.memoryMb * limits.length)
    return {
      title: `Server ini terlalu kecil untuk ${limits.length} ruang`,
      text: `RAM yang tersedia untuk aplikasi hanya ${inMb(forApps)}, padahal setiap ruang memerlukan sedikitnya ${LEAST.memoryMb} MB. ${anyway}, tetapi aplikasi dapat dihentikan karena kehabisan RAM.`,
    };
  if (memory > forApps)
    return {
      title: "Jumlah jatah RAM melebihi kemampuan server",
      text: `Jumlahnya ${inMb(memory)}, sedangkan yang tersedia untuk aplikasi ${inMb(forApps)}. ${anyway}, tetapi server dapat kehabisan RAM jika semua jatah terpakai.`,
    };
  if (disk > server.diskMb)
    return {
      title: "Jumlah jatah disk melebihi kemampuan server",
      text: `Jumlahnya ${inMb(disk)}, sedangkan disk server ${inMb(server.diskMb)}. ${anyway}, tetapi disk dapat penuh sebelum jatah terpakai.`,
    };
  return null;
}

/**
 * A stored quota that is larger than the server, which can happen after the server was made smaller. The engine refuses
 * to store it again, without saying of which space it is.
 */
export function tooLarge(limits: SpaceLimits | null, server: SpaceLimits | null): string | null {
  if (limits === null || server === null) return null;
  const parts = [
    limits.memoryMb > server.memoryMb && `jatah RAM * menjadi paling banyak ${server.memoryMb} MB`,
    limits.diskMb > server.diskMb &&
      `jatah disk * menjadi paling banyak ${inGb(server.diskMb, Math.floor)} GB`,
  ].filter((part) => part !== false);
  if (parts.length === 0) return null;
  // The space is named once, in the first part.
  const text = joinWords(parts).replace("*", "ruang ini").replace(" *", "");
  return `Turunkan ${text}.`;
}

/** What the engine would refuse too; null = nothing. */
export function spaceNameProblem(name: string, others: Pick<SpaceView, "name">[]): string | null {
  const wanted = name.trim();
  if (wanted === "") return "Isi nama ruang.";
  if (others.some((other) => other.name.toLowerCase() === wanted.toLowerCase()))
    return "Nama ini sudah dipakai ruang lain.";
  return null;
}

// ---- State ----------------------------------------------------------------------------------

/** An app as far as a manager from outside may know it. */
export function appState(
  { status, domains }: Pick<SpaceApp, "status" | "domains">,
  frozen: boolean,
): { status: Status; label: string } {
  if (frozen) return { status: "off", label: "Dibekukan" };
  switch (status) {
    case "active":
      return { status: "ok", label: "Berjalan" };
    case "activating":
    case "reloading":
      return { status: "warn", label: "Sedang dimulai" };
    case null:
      // Without a service. Only a deployed app has domains.
      return { status: "off", label: domains.length > 0 ? "Situs statis" : "Menunggu deployment" };
    default:
      return { status: "bad", label: "Tidak berjalan" };
  }
}

/** Apps that run while nobody looks after them. A new space is empty until the invited member arrives. */
export const unattended = ({
  apps,
  members,
  frozen,
}: Pick<SpaceView, "apps" | "members" | "frozen">): boolean =>
  !frozen && members.length === 0 && apps.length > 0;

export type SpaceState = { status: Status; label: string; text: string | null };

/** The most important thing about a space. `text` = what it does and what helps; null = nothing to do. */
export function spaceState(
  { frozen, apps, usage, limits, members }: SpaceView,
  server: SpaceLimits | null = null,
): SpaceState {
  if (frozen) return { status: "off", label: "Dibekukan", text: null };
  const memory = quotaWords("memory", usage?.memoryMb ?? null, limits?.memoryMb ?? null, "manager");
  const disk = quotaWords("disk", usage?.diskMb ?? null, limits?.diskMb ?? null, "manager");
  if (memory.status === "bad")
    return {
      status: "bad",
      label: "Jatah RAM habis",
      text: "Sistem menghentikan aplikasi terbesar di ruang ini, lalu memulainya ulang. Tambah jatahnya, atau minta anggotanya mengurangi pemakaian.",
    };
  if (disk.status === "bad")
    return {
      status: "bad",
      label: "Jatah disk habis",
      text: "Deployment, pemulihan, impor, serta aplikasi dan database baru di ruang ini ditolak. Tambah jatahnya, atau minta anggotanya menghapus berkas.",
    };
  const stopped = apps.filter((app) => appState(app, false).status === "bad").length;
  if (stopped > 0) return { status: "bad", label: `${stopped} aplikasi berhenti`, text: null };
  if (unattended({ apps, members, frozen }))
    return { status: "warn", label: "Tanpa anggota", text: null };
  const large = tooLarge(limits, server);
  if (large !== null) return { status: "warn", label: "Jatah melebihi server", text: large };
  if (memory.status === "warn") return { status: "warn", label: "RAM hampir habis", text: null };
  if (disk.status === "warn") return { status: "warn", label: "Disk hampir habis", text: null };
  if (usage === null && limits !== null)
    return { status: "off", label: "Belum diketahui", text: null };
  return { status: "ok", label: "Normal", text: null };
}

// ---- Leaving and removing -------------------------------------------------------------------

export type LeaveChoice = { id: "freeze" | "move" | "remove"; title: string; text: string };

/** What can happen to a space whose last member leaves. `others` = number of other spaces an app could move to. */
export function leaveChoices(
  { apps, frozen }: Pick<SpaceView, "apps" | "frozen">,
  others: number,
): LeaveChoice[] {
  const choices: LeaveChoice[] = [
    {
      id: "freeze",
      title: frozen ? "Biarkan dibekukan" : "Bekukan ruang",
      text: frozen
        ? "Aplikasinya tetap berhenti, dan datanya tetap tersimpan."
        : "Aplikasinya berhenti, sedangkan data dan cadangannya tetap. Dapat dicairkan kapan saja.",
    },
  ];
  if (apps.length > 0 && others > 0)
    choices.push({
      id: "move",
      title: "Pindahkan aplikasinya",
      text: `${frozen ? "Ruang tetap dibekukan" : "Ruang dibekukan"}, lalu Anda memindahkan setiap aplikasi ke ruang lain di halaman ini.`,
    });
  choices.push({
    id: "remove",
    title: "Hapus ruang",
    text: "Aplikasi, data, variabel, dan sambungannya dihapus permanen.",
  });
  return choices;
}

/** Every account of before the update is a manager; null = there is a single account, so nothing to check. */
export function managersNow({
  spaces,
  withoutSpace,
}: Pick<SpaceList, "spaces" | "withoutSpace">): string | null {
  const accounts = new Map(
    [...spaces.flatMap(({ members }) => members), ...withoutSpace].map((user) => [user.id, user]),
  );
  if (accounts.size < 2) return null;
  const managers = [...accounts.values()].filter(({ role }) => role === "manager");
  return `Akun ${joinWords(managers.map(({ username }) => username))} adalah pengelola server dan dapat mengurus semua ruang.`;
}

/** What is still to be done after someone left; `text` null = nothing. `self` = the user took themselves out. */
export function leftText({
  username,
  space,
  self,
  rest,
  choice,
  hasOther,
}: {
  username: string;
  space: string;
  self: boolean;
  /** Members who remain. */
  rest: string[];
  /** null = others remain. */
  choice: LeaveChoice["id"] | null;
  /** They are in another space too. */
  hasOther: boolean;
}): { title: string; text: string | null } {
  const who = self ? "Anda" : username;
  const parts = [
    choice === null &&
      `Minta ${joinWords(rest)} memeriksa Sambungan. Akun GitHub, Cloudflare, atau penyimpanan yang dipakai mungkin milik ${who}, dan kunci yang diketahui ${who} perlu diganti.`,
    choice === "move" &&
      "Setelah ruang ini dibekukan, pindahkan aplikasinya satu per satu dari daftar di bawah.",
    !self &&
      !hasOther &&
      `Akun ${username} masih ada. Hapus di Pengaturan jika tidak diperlukan lagi.`,
  ].filter((part) => part !== false);
  // The rest of the panel changes with the active space, so this is never without a word.
  if (self && parts.length === 0)
    parts.push(
      hasOther
        ? "Halaman lain sekarang menampilkan ruang Anda yang lain."
        : "Anda belum menjadi anggota ruang lain.",
    );
  return {
    title: self ? `Anda tidak lagi menjadi anggota ${space}` : `${username} telah dikeluarkan`,
    text: parts.length === 0 ? null : parts.join(" "),
  };
}

const MAX_NAMED = 5;

/** "Aplikasi a dan b", or only their number when there are many. */
function appsNamed(names: string[]): string {
  return names.length > MAX_NAMED
    ? `Semua ${names.length} aplikasi`
    : `Aplikasi ${joinWords(names)}`;
}

/** What removing a space leaves alone: it belongs to the accounts of its members. */
export const REMOVAL_KEEPS =
  "Yang tidak dihapus: cadangan yang sudah ada di penyimpanan ruang ini beserta bucket-nya, database yang dihubungkan beserta isinya, repositori GitHub, dan GitHub App.";

/** How the backups that remain can be used again. */
export const AFTER_REMOVAL =
  "Simpan kunci cadangannya agar cadangan itu dapat dipakai lagi di ruang lain. Database hanya dapat dipulihkan melalui terminal, sebagai database baru; caranya ada di Panduan.";

/** How old the backups are that remain when the last one is skipped; null = there is no app. */
export function lastBackupText({
  apps,
  lastBackup,
}: Pick<SpaceView, "apps" | "lastBackup">): string | null {
  if (apps.length === 0) return null;
  if (lastBackup === null) return "Ada aplikasi yang belum memiliki cadangan.";
  return `Semua aplikasi memiliki cadangan. Yang paling lama dari ${dateTime(lastBackup)}.`;
}

/**
 * Must freezing this space wait? It is the emergency brake: only for other work on this space, or a move from or to it
 * (clashes in engine/lib/jobs.js). The target of work on a space is its name. What cannot be seen here, such as a move to
 * it of an app that is still elsewhere, the engine refuses itself.
 */
export const freezeWaits = (
  jobs: Pick<JobView, "type" | "target">[],
  { id, name, apps }: Pick<SpaceView, "id" | "name" | "apps">,
): boolean =>
  jobs.some(({ type, target }) =>
    type.startsWith("space-")
      ? target === name || target === id
      : type === "app-move" && apps.some((app) => app.name === target),
  );

/** A removal with a last backup deletes nothing when that backup is incomplete. */
export const LAST_BACKUP_COMPLETE =
  "Cadangan itu harus memuat semua database yang dibuat di ruang ini, serta semua berkas dan variabel setiap aplikasi; jika tidak, tidak ada yang dihapus. Lengkapi isian “backup” di deploy.json aplikasinya, atau hapus tanpa cadangan terakhir.";

/** What is deleted together with a space, one line each. */
export function removalEffects({ apps, members }: Pick<SpaceView, "apps" | "members">): string[] {
  const names = apps.map(({ name }) => name);
  const people = joinWords(members.map(({ username }) => username));
  return [
    names.length === 0
      ? "Data dan variabel yang masih tersimpan dari aplikasi yang sudah dihapus"
      : `${appsNamed(names)}, beserta semua data dan variabelnya`,
    "Database yang dibuat di ruang ini, beserta isinya",
    ...(names.length === 0 ? [] : ["Record DNS yang dibuat Shiplite untuk aplikasinya"]),
    "Sambungan GitHub, Cloudflare, penyimpanan cadangan, dan notifikasi ruang ini",
    ...(people === "" ? [] : [`Akses ${people} ke ruang ini; akunnya tidak dihapus`]),
  ];
}

// ---- Invitation -----------------------------------------------------------------------------

/** An address of the panel that works on another computer; null = not known. */
export function panelAddress(
  doors: Pick<DoorsView, "domain" | "ip" | "ipOpen"> | null,
  origin: string,
): string | null {
  if (doors?.domain) return `https://${doors.domain}`;
  // Through an SSH tunnel the address is of this computer only.
  if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return doors?.ipOpen && doors.ip ? `https://${doors.ip}` : null;
}

export function invitationText({
  space,
  username,
  code,
  until,
  address,
}: {
  space: string;
  username: string;
  code: string;
  /** The end of the code, written out. */
  until: string;
  address: string | null;
}): string {
  return [
    `Anda mendapat akses ke ruang "${space}" di server kami. Nama pengguna Anda: ${username}.`,
    "",
    address === null
      ? "1. Buka alamat panel yang diberikan pengelola, lalu tambahkan /setup di belakangnya."
      : `1. Buka ${address}/setup`,
    `2. Masukkan kode ${code}. Kode ini berlaku satu kali, sampai ${until}.`,
    "3. Buat kata sandi, lalu pasang 2FA dengan aplikasi autentikator.",
    "",
    "Siapkan akun GitHub, Cloudflare, dan penyimpanan cadangan milik Anda sendiri.",
  ].join("\n");
}

// ---- Runtime --------------------------------------------------------------------------------

/** What a runtime update restarts, counted per space. */
export function restartsText(apps: string[], spaces: Pick<SpaceView, "name" | "apps">[]): string {
  const counts = spaces
    .map(({ name, apps: own }) => ({
      name: `di ${name}`,
      count: own.filter((app) => apps.includes(app.name)).length,
    }))
    .filter(({ count }) => count > 0);
  const known = counts.reduce((sum, { count }) => sum + count, 0);
  if (apps.length > known) counts.push({ name: "lainnya", count: apps.length - known });
  const each = joinWords(counts.map(({ name, count }) => `${count} ${name}`));
  return `${apps.length} aplikasi dimulai ulang${apps.length > 1 ? " satu per satu" : ""}: ${each}.`;
}
