// Pemeriksa rahasia untuk uji ujung ke ujung (release/e2e-apps.sh, e2e-github.sh, e2e-spaces.sh).
//
//   watch <hasil>                    catat argumen semua proses sampai SIGTERM (dijalankan sebagai root)
//   scan <rahasia> <sejak> <hasil> <kerja>
//                                    cari rahasia di journald, berkas milik Shiplite, folder sementara (kecuali <kerja>,
//                                    folder kerja uji ini), database panel, dan hasil watch
//   redact <rahasia>                 stdin → stdout dengan rahasia disamarkan, untuk mencetak log di CI
//
// <rahasia>: satu per baris, "<nama>\t<base64 nilai>". Nilainya tidak pernah dicetak, hanya nama dan tempatnya.
// Nama berawalan "penanda-" adalah pembanding yang sengaja ditaruh di setiap tempat: kalau tidak ditemukan,
// pemeriksaannya sendiri yang rusak.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const PANEL_DATA = "/srv/apps/panel/shared/data";
/** Folder yang tidak boleh memuat rahasia. src/ hanya berisi paket rilis. */
const PLACES = [
  "/var/lib/shiplite",
  "/var/log",
  "/tmp",
  "/var/tmp",
  "/run/shiplite",
  "/run/systemd/transient",
  "/etc/systemd/system",
  "/etc/caddy",
  PANEL_DATA,
  "/srv/apps/panel/shared/uploads",
];
const SKIP = new Set(["/var/lib/shiplite/src", "/var/log/journal"]);
/** Rahasia 2FA dan saluran notifikasi ruang memang disimpan di database panel, tetapi tidak di tempat lain. */
const ALLOWED = [
  { name: "rahasia 2FA", under: PANEL_DATA },
  { name: "saluran ruang", under: PANEL_DATA },
];

const [command, ...args] = process.argv.slice(2);

/** @param {string} file @returns {{ name: string, value: string }[]} */
function readSecrets(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name = "", encoded = ""] = line.split("\t");
      const value = Buffer.from(encoded, "base64").toString("utf8");
      if (value.length < 8) throw new Error(`rahasia "${name}" terlalu pendek untuk dicari`);
      return { name, value };
    });
}

/**
 * Argumen proses hanya terlihat selama prosesnya hidup, jadi dibaca tiap 10 ms. Ini sampel, bukan bukti lengkap: proses
 * yang selesai di antara dua pembacaan tidak tertangkap (journald mencatat argumen sebagian darinya di _CMDLINE).
 * @param {string} out
 */
function watch(out) {
  const seen = new Set();
  const read = () => {
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const line = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
        if (line !== "") seen.add(line);
      } catch {
        // prosesnya sudah selesai
      }
    }
  };
  const timer = setInterval(read, 10);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    fs.writeFileSync(out, [...seen].join("\n"), { mode: 0o600 });
    process.exit(0);
  });
}

/** Isi satu nilai journal: teks, larik byte, atau larik nilai. @param {unknown} value @returns {string} */
function journalText(value) {
  if (!Array.isArray(value)) return String(value ?? "");
  return value.every((item) => typeof item === "number") ? Buffer.from(value).toString("utf8") : value.map(journalText).join("\n");
}

/** @param {string} dir @param {Set<string>} skip @returns {Generator<string>} */
function* filesIn(dir, skip) {
  if (skip.has(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* filesIn(file, skip);
    else if (entry.isFile()) yield file;
  }
}

const CHUNK = 16 * 1024 * 1024;
/** Berkas yang lebih besar dilewati dan disebut di keluaran, mis. lastlog yang berlubang di /var/log. */
const MAX_FILE = 1024 * 1024 * 1024;

/**
 * Isi berkas bagian demi bagian, dengan `overlap` byte terakhir diulang supaya nilai di perbatasan tetap ditemukan.
 * @param {string} file @param {Buffer} buffer @param {number} overlap @returns {Generator<Buffer>}
 */
function* chunksOf(file, buffer, overlap) {
  const fd = fs.openSync(file, "r");
  try {
    let kept = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, kept, buffer.length - kept, null);
      if (read === 0) return;
      const length = kept + read;
      yield buffer.subarray(0, length);
      kept = Math.min(overlap, length);
      buffer.copyWithin(0, length - kept, length);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} secretsFile @param {string} since @param {string} processes @param {string} work */
async function scan(secretsFile, since, processes, work) {
  if (work === "") throw new Error("folder kerja uji wajib diisi");
  const secrets = readSecrets(secretsFile);
  /** tempat → nama rahasia yang ditemukan. @type {Map<string, Set<string>>} */
  const found = new Map();
  /** @param {string} text @param {string} place */
  const look = (text, place) => {
    for (const { name, value } of secrets) if (text.includes(value)) report(name, place);
  };
  /** @param {string} name @param {string} place */
  const report = (name, place) => {
    if (ALLOWED.some((rule) => rule.name === name && place.startsWith(rule.under))) return;
    found.set(place, (found.get(place) ?? new Set()).add(name));
  };

  // --all: tanpa itu nilai panjang atau berisi karakter kendali diganti null.
  const journal = spawn("journalctl", ["--all", "-o", "json", "--no-pager", `--since=${since}`], { stdio: ["ignore", "pipe", "inherit"] });
  let entries = 0;
  for await (const line of createInterface({ input: journal.stdout })) {
    entries += 1;
    const entry = JSON.parse(line);
    // Semua kolom, termasuk _CMDLINE dari proses yang menulisnya.
    for (const [field, value] of Object.entries(entry)) {
      look(journalText(value), `journald ${entry._SYSTEMD_UNIT ?? entry.SYSLOG_IDENTIFIER ?? "?"} ${field}`);
    }
  }

  let files = 0;
  /** @type {string[]} */
  const skipped = [];
  const needles = secrets.map(({ name, value }) => ({ name, bytes: Buffer.from(value) }));
  const overlap = Math.max(...needles.map(({ bytes }) => bytes.length)) - 1;
  const buffer = Buffer.alloc(CHUNK + overlap);
  for (const dir of PLACES) {
    for (const file of filesIn(dir, new Set([...SKIP, work]))) {
      try {
        const { size } = fs.statSync(file);
        if (size > MAX_FILE) {
          skipped.push(`${file} (${Math.round(size / 1024 / 1024)} MB)`);
          continue;
        }
        for (const chunk of chunksOf(file, buffer, overlap)) {
          for (const { name, bytes } of needles) if (chunk.includes(bytes)) report(name, file);
        }
        files += 1;
      } catch (error) {
        if (error.code !== "ENOENT") throw error; // folder sementara milik proses lain
      }
    }
  }

  const db = new DatabaseSync(path.join(PANEL_DATA, "panel.db"), { readOnly: true });
  const audit = db.prepare("SELECT * FROM audit").all();
  for (const row of audit) look(JSON.stringify(row), "tabel audit panel");
  db.close();

  const commands = fs.readFileSync(processes, "utf8").split("\n");
  for (const line of commands) look(line, `argumen proses ${line.split(" ", 1)[0]}`);

  console.log(`diperiksa: ${entries} baris journald, ${files} berkas, ${audit.length} baris audit, ${commands.length} perintah proses`);
  if (skipped.length > 0) console.log(`! tidak diperiksa, lebih dari ${MAX_FILE / 1024 / 1024} MB: ${skipped.join(", ")}`);
  let problems = 0;
  for (const [place, names] of found) {
    for (const name of names) {
      if (name.startsWith("penanda-")) continue;
      problems += 1;
      console.log(`✗ ${name} ditemukan di ${place}`);
    }
  }
  /** Tempat setiap penanda harus ditemukan. @type {Record<string, (place: string) => boolean>} */
  const markers = {
    "penanda-journald": (place) => place.startsWith("journald ") && place.endsWith(" MESSAGE"),
    "penanda-proses": (place) => place.startsWith("argumen proses "),
    "penanda-log": (place) => place.startsWith("/var/lib/shiplite/jobs/"),
    "penanda-audit": (place) => place === "tabel audit panel",
  };
  for (const [name, matches] of Object.entries(markers)) {
    if ([...found].some(([place, names]) => names.has(name) && matches(place))) continue;
    problems += 1;
    console.log(`✗ ${name} tidak ditemukan: pemeriksaan tempat itu tidak bekerja`);
  }
  if (audit.length === 0) {
    problems += 1;
    console.log("✗ tabel audit kosong");
  }
  process.exitCode = problems === 0 ? 0 : 1;
}

/** @param {string} secretsFile */
function redact(secretsFile) {
  // The text first: secrets may be added to the file until its last line is written.
  const input = fs.readFileSync(0, "utf8");
  const secrets = readSecrets(secretsFile).filter(({ name }) => !name.startsWith("penanda-"));
  const text = secrets.reduce((result, { name, value }) => result.replaceAll(value, `<${name}>`), input);
  process.stdout.write(
    text
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "<private key>")
      .replace(/spb-priv-[\w-]+/g, "<kunci privat cadangan>")
      .replace(/\b[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}\b/g, "<kode penyiapan>"),
  );
}

if (command === "watch") watch(args[0] ?? "");
else if (command === "scan") await scan(args[0] ?? "", args[1] ?? "", args[2] ?? "", args[3] ?? "");
else if (command === "redact") redact(args[0] ?? "");
else throw new Error("pemakaian: secrets.mjs watch | scan | redact");
