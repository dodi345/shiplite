import type { Check } from "../api";
import { sentence } from "../format";

// Hasil `shiplite periksa` di halaman Kondisi server. Nama pemeriksaan dari runNamedChecks (engine/lib/doctor.js).

const LINKS = new Map([
  ["Backup", { to: "/backups", label: "Buka Cadangan" }],
  ["Token DNS", { to: "/domains", label: "Buka Domain" }],
  ["Tunnel panel", { to: "/settings/access", label: "Buka Akses panel" }],
]);

/** Yang mungkin tidak selesai di halamannya saja: perintah dari engine tetap ditampilkan. */
const WITH_COMMAND = new Set(["Tunnel panel"]);

/** Halaman panel untuk menyelesaikan masalahnya; null = hanya `fix`. */
export const checkLink = (name: string): { to: string; label: string } | null =>
  LINKS.get(name) ?? null;

const INSTALL =
  "curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash";
const SECURITY_UPDATES = `printf 'Unattended-Upgrade::Allowed-Origins:: "\${distro_id}:\${distro_codename}-security";\\nUnattended-Upgrade::Allowed-Origins:: "deb.sury.org:\${distro_codename}";\\n' | sudo tee /etc/apt/apt.conf.d/52shiplite-upgrades`;
/** Commands of engine/lib/doctor.js with more than plain words in them, whole; the test compares them with the engine. */
const FIXED = new Set([
  INSTALL,
  `${INSTALL} -s -- bootstrap --user <nama>`,
  "sudo ufw allow 80,443/tcp",
  "sudo du -xh / --max-depth=2 | sort -h | tail",
  "sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile",
  SECURITY_UPDATES,
  `sudo apt-get update && sudo apt-get install -y unattended-upgrades && printf 'APT::Periodic::Update-Package-Lists "1";\\nAPT::Periodic::Unattended-Upgrade "1";\\nAPT::Periodic::Enable "1";\\n' | sudo tee /etc/apt/apt.conf.d/53shiplite-periodic && ${SECURITY_UPDATES}`,
]);
/** Nothing in it means more to the shell than a word. */
const PLAIN = /^sudo [A-Za-z0-9 ._:@/=-]+$/;
/** It is pasted as root, so anything else is only shown as text. */
const mayCopy = (command: string) => FIXED.has(command) || PLAIN.test(command);

/** `fix` dari engine berupa perintah, kalimat, atau "kalimat, lalu: perintah". */
export function fixParts(fix: string): { text: string | null; command: string | null } {
  if (mayCopy(fix)) return { text: null, command: fix };
  const capital = fix.charAt(0).toUpperCase() + fix.slice(1);
  const at = capital.indexOf(", lalu: ");
  const command = at === -1 ? "" : capital.slice(at + ", lalu: ".length);
  if (!mayCopy(command)) return { text: sentence(capital), command: null };
  return {
    text: `${capital.slice(0, at)}, lalu jalankan perintah berikut.`,
    command,
  };
}

/** Yang ditampilkan untuk menyelesaikan satu pemeriksaan. */
export function checkHelp({ name, status, fix }: Check) {
  const link = status === "ok" ? null : checkLink(name);
  const shown = fix !== undefined && status !== "ok" && (link === null || WITH_COMMAND.has(name));
  return { link, ...(shown ? fixParts(fix) : { text: null, command: null }) };
}

const ORDER: Record<Check["status"], number> = { fail: 0, warn: 1, skip: 2, ok: 3 };

/** Yang perlu ditangani di atas; urutan dari engine dipertahankan di dalam setiap keadaan. */
export const sortChecks = (checks: Check[]): Check[] =>
  [...checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]);

/**
 * What the page says first. `problems` need handling and are always listed; `rest` (normal, or not checked) is only a
 * number until it is opened.
 */
export function checkSummary(checks: Check[]): {
  status: "ok" | "warn" | "bad" | "off";
  title: string;
  text: string;
  problems: Check[];
  rest: Check[];
} {
  const sorted = sortChecks(checks);
  const problems = sorted.filter(({ status }) => status === "fail" || status === "warn");
  const rest = sorted.filter((check) => !problems.includes(check));
  const normal = rest.filter(({ status }) => status === "ok").length;
  const skipped = rest.length - normal;
  const counts = [
    normal > 0 && `${normal} pemeriksaan ${problems.length > 0 ? "lainnya " : ""}normal`,
    skipped > 0 && `${skipped} tidak diperiksa`,
  ].filter((part) => part !== false);
  const failed = problems.some(({ status }) => status === "fail");
  return {
    ...(problems.length > 0
      ? {
          status: failed ? "bad" : "warn",
          title: `${problems.length} hal perlu ${failed ? "ditangani" : "perhatian"}`,
        }
      : normal > 0
        ? { status: "ok", title: "Server berjalan normal" }
        : { status: "off", title: "Belum ada hasil pemeriksaan" }),
    text: counts.length > 0 ? `${counts.join(", ")}.` : "",
    problems,
    rest,
  };
}
