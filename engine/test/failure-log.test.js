// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";
import { cleanLog, evidence, failedStepLines, secretMasker, sharesSecret } from "../lib/failure-log.js";

const at = (/** @type {number} */ n) => `2026-01-02T03:04:05.${String(n).padStart(7, "0")}Z `;
const github = (/** @type {string[]} */ ...lines) => `\ufeff${lines.map((line, i) => at(i) + line).join("\n")}\n`;
const MASK = "<rahasia>";
/** @param {Partial<Parameters<typeof secretMasker>[0]>} [input] */
const masker = (input = {}) => secretMasker({ env: {}, passwords: [], domains: [], ...input });

const STEPS = [
  "##[group]Run actions/checkout@v4",
  "##[endgroup]",
  "error: this step went well all the same",
  "##[group]Run npm ci",
  "\u001b[36;1mnpm ci\u001b[0m",
  "##[endgroup]",
  "added 3 packages",
  "##[group]Run npm test",
  "\u001b[36;1mnpm test\u001b[0m",
  "##[endgroup]",
  "\u001b[31m1 failed\u001b[39m",
  "##[error]Process completed with exit code 1.",
  "##[group]Run rm -f ~/.ssh/deploy_key",
  "##[endgroup]",
  "Post job cleanup.",
];

test("cleanLog: no byte order mark, times, or colours; the text itself stays", () => {
  assert.deepEqual(cleanLog(github("\u001b[36;1mnpm ci\u001b[0m", "  \u001b[31merror\u001b[39m at 2026-01-02T03:04:05Z here", "")), ["npm ci", "  error at 2026-01-02T03:04:05Z here", ""]);
  assert.deepEqual(cleanLog("\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 \u001b[2K\u001b[1Gdone\u001b(B"), ["link done"]);
  assert.deepEqual(cleanLog("a\u0000b\u202ec\td"), ["abc\td"]);
  assert.deepEqual(cleanLog(""), []);
});

test("cleanLog: CRLF and progress bars become one clean line", () => {
  assert.deepEqual(cleanLog("one\r\ntwo\r\n"), ["one", "two"]);
  assert.deepEqual(cleanLog(github("10%\r 50%\r100% done", "20%\r40%\r", "failed\r      \r")), ["100% done", "40%", "failed"]);
});

test("cleanLog: a line has at most 2,000 characters and no half character", () => {
  assert.deepEqual(cleanLog(`${"x".repeat(1999)}😀 end\nnext`), ["x".repeat(1999), "next"]);
  assert.equal(cleanLog("y".repeat(5000))[0]?.length, 2000);
});

test("failedStepLines: only the step that failed", () => {
  assert.deepEqual(failedStepLines(cleanLog(github(...STEPS))), ["##[group]Run npm test", "npm test", "##[endgroup]", "1 failed", "##[error]Process completed with exit code 1."]);
});

test("failedStepLines: a log that starts in the middle of the step, or has no marks at all", () => {
  assert.deepEqual(failedStepLines(cleanLog(github(...STEPS.slice(9)))), ["##[endgroup]", "1 failed", "##[error]Process completed with exit code 1."]);
  assert.deepEqual(failedStepLines(["a", "b"]), ["a", "b"]);
  assert.deepEqual(failedStepLines(["##[group]Run npm test", "b"]), ["##[group]Run npm test", "b"]);
  assert.deepEqual(failedStepLines([]), []);
});

test("secretMasker: values of .env, from 4 characters for a secret name and from 8 for others", () => {
  const mask = masker({ env: { DB_PASSWORD: "ab9d", APP_ENV: "production", DEBUG: "true", PIN: "12345", NOTE: "seven77", MAILBOX: "k8Zq-2Lm9", REDIS_PASSWORD: "null", API_TOKEN: "xyz" } });
  assert.equal(mask("login ab9d failed in production, debug true null xyz 12345 seven77"), `login ${MASK} failed in production, debug true null xyz 12345 seven77`);
  assert.equal(mask("box k8Zq-2Lm9!"), `box ${MASK}!`);
});

test("secretMasker: paths, domains, and addresses without a password stay readable", () => {
  const env = {
    APP_URL: "https://toko.example.com", DB_HOST: "127.0.0.1", DATABASE_PATH: "/srv/apps/toko/shared/data/app.db", DATABASE_FILE: "file:./data/app.db",
    REDIS_URL: "redis://localhost:6379/0", SITE: "toko.example.com", MAIL_HOST: "smtp.example.net:587", UPLOADS: "storage/app/public",
  };
  const text = Object.values(env).join(" ");
  assert.equal(masker({ env, domains: ["toko.example.com"] })(text), text);
  const hooks = { DISCORD_WEBHOOK_URL: "https://discord.example/api/webhooks/123456789012345678/aB3dE5fG7hJ9kL1mN3pQ5", FEED: "https://example.com/feed?sig=8f2c" };
  assert.equal(masker({ env: hooks })(Object.values(hooks).join(" ")), `${MASK} ${MASK}`);
});

test("secretMasker: passwords of linked databases, also as they stand in an address or in JSON", () => {
  const mask = masker({ passwords: ["p@ss/w0rd\"x"] });
  assert.equal(mask('raw p@ss/w0rd"x, url p%40ss%2Fw0rd%22x, json "p@ss/w0rd\\"x"'), `raw ${MASK}, url ${MASK}, json "${MASK}"`);
  assert.equal(masker({ env: { DATABASE_URL: "postgres://app:k4t4%21sandi@db/x" } })("password k4t4!sandi or k4t4%21sandi"), `password ${MASK} or ${MASK}`);
});

test("secretMasker: a password in any address", () => {
  const mask = masker();
  assert.equal(mask("connect mysql://u:s4nd1@db/x failed"), `connect mysql://u:${MASK}@db/x failed`);
  assert.equal(mask("redis://:pw@h:6379 amqp://me@example.com:p@ss@h"), `redis://:${MASK}@h:6379 amqp://me@example.com:${MASK}@h`);
  assert.equal(mask("https://0123456789abcdef0123456789abcdef@o1.example.com/2"), `https://${MASK}@o1.example.com/2`);
  assert.equal(mask("http://h:3000/x,mysql://u:s4nd1@db/x"), `http://h:3000/x,mysql://u:${MASK}@db/x`);
  assert.equal(mask("smtp://u:12345@mail"), "smtp://u:12345@mail".replace("12345", MASK));
  const plain = "http://localhost:5173/@vite/client ssh://git@example.com/a.git https://example.com:443 git@example.com:a/b.git";
  assert.equal(mask(plain), plain);
});

test("secretMasker: known shapes of tokens and private keys, without .env", () => {
  const mask = masker();
  const letters = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
  // Put together here, so that a scanner for secrets does not report this file.
  for (const token of [`gh${"p"}_${letters}`, `gh${"s"}_${letters}`, `github${"_pat_"}11AB_${letters}`, `AK${"IA"}ABCDEFGHIJKLMNOP`, `ey${"J"}hbGciOi.${"eyJ"}zdWIiOiIx.${letters}`, `npm${"_"}${letters}`, `sk${"-"}proj-${letters}`, `glpat${"-"}${letters}`]) {
    assert.equal(mask(`use ${token}, please`), `use ${MASK}, please`, token.slice(0, 8));
  }
  assert.equal(mask("Authorization: Bearer abc.def-123"), `Authorization: Bearer ${MASK}`);
  const dashes = "-".repeat(5);
  const key = (/** @type {string} */ sep) => [`${dashes}BEGIN OPENSSH PRIVATE KEY${dashes}`, "b3BlbnNzaC1rZXktdjEAAAAA", "c2VjcmV0IGJvZHk=", `${dashes}END OPENSSH PRIVATE KEY${dashes}`].join(sep);
  assert.equal(mask(`a\n${key("\n")}\nb`), `a\n${MASK}\nb`);
  assert.equal(mask(`a ${key("\\n")} b`), `a ${MASK} b`);
  assert.equal(mask(github("a", ...key("\n").split("\n"), "b")).includes("c2Vj"), false);
  assert.equal(mask(`a\n${key("\n").split("\n").slice(0, 3).join("\n")}`), `a\n${MASK}`);
  assert.equal(mask(`${key("\n").split("\n").slice(1).join("\n")}\nb`), `${MASK}\nb`);
});

test("secretMasker: the strings inside a JSON value, by the same rules as values", () => {
  const json = JSON.stringify({ type: "akun", client_secret: "Zx81penandaJSON", pin_key: "k9x2", id: 7, on: true, mode: "production", token_uri: "https://oauth.example.com/token", nested: [{ note: "catatanku 77" }] });
  for (const value of [json, json.replaceAll('"', '\\"'), `config=${json}`, JSON.stringify({ inner: json })]) {
    const mask = masker({ env: { GOOGLE_CREDENTIALS: value } });
    assert.equal(mask("error: invalid client_secret Zx81penandaJSON, k9x2, catatanku 77"), `error: invalid client_secret ${MASK}, ${MASK}, ${MASK}`, value);
    const plain = "akun 7 true production https://oauth.example.com/token";
    assert.equal(mask(plain), plain, value);
  }
  assert.equal(masker({ env: { API_KEYS: '["k9x2","m4p7"]' } })("k9x2 m4p7"), `${MASK} ${MASK}`);
  assert.equal(masker({ env: { NOTE: `${"[".repeat(20_000)}${"]".repeat(20_000)}` } })("x"), "x");
});

test("secretMasker: user:password: the password alone, and as Basic authorization", () => {
  const basic = (/** @type {string} */ text) => Buffer.from(text).toString("base64");
  const mask = masker({ env: { SMTP_LOGIN_SECRET: "surat:pnd9", AUTH: "admin:penandaBagian99" } });
  assert.equal(mask("login surat with pnd9 refused, admin with penandaBagian99"), `login surat with ${MASK} refused, admin with ${MASK}`);
  assert.equal(mask(`Authorization: Basic ${basic("surat:pnd9")}`), `Authorization: Basic ${MASK}`);
  assert.equal(mask(`Authorization: Basic ${basic("admin:penandaBagian99")}`), `Authorization: Basic ${MASK}`);
  assert.equal(masker({ env: { A_SECRET: "surat:pnd9[1]" } })("x pnd9[1]"), `x ${MASK}`);
  const address = masker({ env: { API_URL: "https://surat:k4t4%21sandi@api.example.com/v1" } });
  assert.equal(address(`k4t4!sandi ${basic("surat:k4t4!sandi")}`), `${MASK} ${MASK}`);
  const plain = "redis:6379 at 6379, 08:30:00, smtp.example.net:587 at 587";
  assert.equal(masker({ env: { REDIS: "redis:6379", START: "08:30", MAIL: "smtp.example.net:587" } })(plain).includes("at 6379, 08:30:00, smtp.example.net:587 at 587"), true);
});

test("secretMasker: each line of a value with several lines", () => {
  const lines = ["MIIEvQIBADANBgkqhkiG", "9w0BAQEFAASCBKcwggSj", "AgEAAoIBAQC7VJTUt9Us"];
  for (const separator of ["\n", "\\n", "\r\n"]) {
    const mask = masker({ env: { SIGNING: ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join(separator) } });
    assert.equal(mask(`[release] ${lines[1]}\n[release] ${lines[2]}\nselesai`), `[release] ${MASK}\n[release] ${MASK}\nselesai`);
    assert.equal(mask(`${lines[2]?.slice(0, 20)} AgEA`), `${MASK} AgEA`);
  }
  // Letters with a / in between look like a path.
  const path = "MIIEvQIBADANBgkqhkiG9w0B/QEFAASCBKcwggSjAgEAAoIB/QC7VJTUt9Us8cKj";
  assert.equal(masker({ env: { SIGNING: `-----BEGIN PRIVATE KEY-----\\n${path}\\nQk==` } })(path), MASK);
  const json = JSON.stringify({ private_key: `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n` });
  assert.equal(masker({ env: { GOOGLE_CREDENTIALS: json } })(`x ${lines[0]}`), `x ${MASK}`);
});

test("secretMasker: a secret as addresses and JSON of other languages write it", () => {
  const mask = masker({ env: { A_KEY: "a/b c!d'e" } });
  for (const written of ["a/b c!d'e", "a%2Fb%20c!d'e", "a%2Fb%20c%21d%27e", "a%2fb%20c%21d%27e", "a%2Fb+c%21d%27e", "a\\/b c!d'e"]) assert.equal(mask(`x ${written} y`), `x ${MASK} y`, written);
});

test("secretMasker: a value inside another, or overlapping it, leaves nothing", () => {
  const mask = masker({ env: { A_KEY: "ab1d", B_KEY: "ab1defgh", C_KEY: "ghij2l" } });
  assert.equal(mask("x ab1defgh y ab1d z ab1defghij2l"), `x ${MASK} y ${MASK} z ${MASK}`);
  assert.equal(masker({ env: { A_KEY: "a1a1" } })("a1a1a1"), MASK);
  assert.equal(masker({ env: { A_KEY: "<rahasia", B_KEY: "hasia>" } })("<rahasia>"), MASK);
});

test("secretMasker: values are text, not patterns", () => {
  const mask = masker({ env: { A_KEY: "$&$1", B_KEY: ".*.*", C_KEY: "a(b[c" } });
  assert.equal(mask("x $&$1 y .*.* z a(b[c everything else"), `x ${MASK} y ${MASK} z ${MASK} everything else`);
});

test("secretMasker: a colour code or an invisible character inside a value does not hide it", () => {
  assert.deepEqual(cleanLog(masker({ env: { A_KEY: "secretvalue" } })("x s\0ecret\u200evalue\r\n")), [`x ${MASK}`]);
  assert.equal(masker({ env: { A_KEY: "secretvalue" } })("x \u001b[32msecret\u001b[1mvalue\u001b[0m y"), `x ${MASK} y`);
});

test("a secret across character 2,000 or 300 leaves no part of it: masking comes first", () => {
  const secret = "Zq7-unique-secret-Kw9";
  const mask = masker({ env: { API_KEY: secret } });
  for (const start of [1990, 290]) {
    const lines = cleanLog(mask(`${"x".repeat(start)}${secret} tail`));
    for (const shown of [lines, evidence(lines, 0)]) for (let n = 4; n < secret.length; n++) assert.equal(shown.join("\n").includes(secret.slice(0, n)), false);
  }
});

test("evidence: 3 lines before and 8 after the cause", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  assert.deepEqual(evidence(lines, 10), lines.slice(7, 19));
  assert.deepEqual(evidence(lines, 1), lines.slice(0, 10));
  assert.deepEqual(evidence(lines, 29), lines.slice(26));
  assert.deepEqual(evidence([], null), []);
});

const CRASH = [
  "[deploy] restart app@toko.service",
  "Started app@toko.service - App toko (Shiplite).",
  "Konfigurasi tidak valid: harga",
  "app@toko.service: Main process exited, code=exited, status=1/FAILURE",
  "app@toko.service: Failed with result 'exit-code'.",
  "app@toko.service: Scheduled restart job, restart counter is at 1.",
  "",
  "Started app@toko.service - App toko (Shiplite).",
  "Konfigurasi tidak valid: harga",
  "app@toko.service: Main process exited, code=exited, status=1/FAILURE",
  "app@toko.service: Failed with result 'exit-code'.",
];

test("evidence without a cause: what the app wrote, not what systemd says about starting and stopping", () => {
  assert.deepEqual(evidence(CRASH, null), ["[deploy] restart app@toko.service", "Konfigurasi tidak valid: harga", "Konfigurasi tidak valid: harga"]);
  // Nothing else is there: better than nothing.
  assert.deepEqual(evidence(CRASH.slice(3, 6).concat(CRASH[1] ?? ""), null), [...CRASH.slice(3, 6), CRASH[1]]);
  const killed = ["app@toko.service: Main process exited, code=killed, status=9/KILL", "app@toko.service: Failed with result 'signal'."];
  assert.deepEqual(evidence(["a", ...killed, "app@toko.service: Consumed 1.150s CPU time."], null), ["a", ...killed]);
  assert.deepEqual(evidence(["", "", ""], null), []);
});

test("evidence without a cause: a program that ended by itself is said when nothing else explains the end", () => {
  const ended = "app@toko.service: Deactivated successfully.";
  const start = "Started app@toko.service - App toko (Shiplite).";
  assert.deepEqual(evidence([start, "siap", ended], null), ["siap", ended]);
  assert.deepEqual(evidence([start, "Error: harga", ended], null), ["Error: harga"]);
  // Stopped by Shiplite.
  assert.deepEqual(evidence([start, "siap", "Stopping app@toko.service - App toko (Shiplite)...", ended, "Stopped app@toko.service - App toko (Shiplite)."], null), ["siap"]);
});

test("evidence: not the script of the step, but the groups of a tool stay", () => {
  const script = ["##[group]Run set -eo pipefail", "  if [ -n \"$BUILD\" ]; then", "  echo error", "shell: /usr/bin/bash -e {0}", "##[endgroup]"];
  assert.deepEqual(evidence([...script, "$ npm run build", "gagal"], null), ["$ npm run build", "gagal"]);
  assert.deepEqual(evidence([...script, "$ npm run build", "gagal"], 6), ["$ npm run build", "gagal"]);
  assert.deepEqual(evidence(["##[group]Installing", "satu", "##[endgroup]", "gagal"], null), ["##[group]Installing", "satu", "##[endgroup]", "gagal"]);
  // The cause can be in it, such as an empty secret; and a group that never ends takes nothing away.
  assert.deepEqual(evidence(script, 2), script);
  assert.deepEqual(evidence(script.slice(0, 3), null), script.slice(0, 3));
  assert.deepEqual(evidence(script, null), script);
});

test("evidence without a cause: the latest 10 lines with a keyword, filled up with the last lines, in their order", () => {
  // A line that has a keyword and is one of the last is there once.
  const lines = Array.from({ length: 100 }, (_, i) => (i < 60 ? `ERROR ${i}` : `ok ${i}`));
  assert.deepEqual(evidence(lines, null), [...lines.slice(50, 60), ...lines.slice(90)]);
  assert.deepEqual(evidence(["a", "Permission denied", "b", "sh: x: not found"], null), ["a", "Permission denied", "b", "sh: x: not found"]);
  assert.deepEqual(evidence(Array.from({ length: 50 }, (_, i) => `error ${i}`), null).length, 20);
  assert.deepEqual(evidence(Array.from({ length: 50 }, (_, i) => `ok ${i}`), null), Array.from({ length: 20 }, (_, i) => `ok ${i + 30}`));
});

test("evidence: 300 characters per line and 3,000 together; the cause itself is always there", () => {
  const long = Array.from({ length: 40 }, (_, i) => `error ${i} ${"x".repeat(1000)}`);
  for (const where of [20, null]) {
    const shown = evidence(long, where);
    assert.ok(shown.every((line) => line.length <= 300));
    assert.ok(shown.join("").length <= 3000);
    assert.ok(shown.some((line) => line.startsWith(where === null ? "error 39 " : "error 20 ")));
  }
});

test("secretMasker: a secret that a tool shortened", () => {
  const mask = masker({ env: { API_KEY: "sq-proj-9dK3mQx7LpZ2vRt8Wb4NcY6hJ1fG5sA0eUuT7iOoPp3", DATABASE_URL: "pgsql://toko:Kw7RahasiaSekali92xQ@127.0.0.1:5432/toko_produksi", PIN_KEY: "k9x2m4" } });
  // PHP, in the arguments of a function; pydantic, a key and an address.
  assert.equal(mask("connect('127.0.0.1', 'toko', 'Kw7RahasiaSekal...')"), `connect('127.0.0.1', 'toko', '${MASK}...')`);
  assert.equal(mask("input_value='sq-proj-9dK3mQx7LpZ2vRt8...cY6hJ1fG5sA0eUuT7iOoPp3', input_type=str"), `input_value='${MASK}...${MASK}', input_type=str`);
  assert.doesNotMatch(mask("input_value='pgsql://toko:Kw7RahasiaS....0.1:5432/toko_produksi'"), /Kw7R|hasia[^>]/);
  assert.doesNotMatch(mask("url pgsql://toko:Kw7R…92xQ@127.0.0.1:5432/toko"), /Kw7R|92xQ/);
  // Less than 4 characters, a short secret, no mark next to it, or only the beginning of any address: that is normal text.
  const plain = "Kw7... k9x2... Kw7Rahasia ...xQ sq-proj- ... pgsql://... memuat...";
  assert.equal(mask(plain), plain);
});

test("secretMasker: other marks of a shortened secret", () => {
  const mask = masker({ env: { DB_PASSWORD: "Kw7RahasiaSekali92xQ" } });
  // Guzzle, and tools that count what they left out.
  assert.equal(mask("isi: Kw7RahasiaSek (truncated...)"), `isi: ${MASK} (truncated...)`);
  assert.equal(mask("isi: Kw7RahasiaSek(truncated 9 bytes)"), `isi: ${MASK}(truncated 9 bytes)`);
  assert.equal(mask("isi: Kw7Raha [...] i92xQ, Kw7Raha[...]i92xQ"), `isi: ${MASK} [...] ${MASK}, ${MASK}[...]${MASK}`);
  assert.equal(mask("isi: Kw7R****92xQ"), `isi: ${MASK}****${MASK}`);
  const plain = "Kw7 (truncated...) Kw7****2xQ Memuat [...] data (truncated) selesai **** Kw7Rahasia (lain) Kw7Rahasia [1]";
  assert.equal(mask(plain), plain);
});

test("secretMasker: a secret that is broken inside a frame", () => {
  const mask = masker({ env: { DB_PASSWORD: "Kw7RahasiaSekali92xQ" } });
  assert.equal(mask("│ x Kw7RahasiaS │\n│ ekali92xQ y   │"), `│ x ${MASK} │\n│ ${MASK} y   │`);
  assert.equal(mask("[release] │  Kw7Raha\n[release] │  siaSekali92xQ"), `[release] │  ${MASK}\n[release] │  ${MASK}`);
  // In the middle of a line it is a border between two columns.
  const plain = "x Kw7Raha │ siaSekali\n92xQ";
  assert.equal(mask(plain), plain);
});

test("secretMasker: a secret that is broken over two lines", () => {
  const mask = masker({ env: { DB_PASSWORD: "Kw7RahasiaSekali92xQ", PHRASE_SECRET: "kuda baterai Staples 9", PIN_KEY: "k9x2m4" } });
  const symfony = "[release]   Koneksi ditolak untuk alamat pgsql://toko:Kw7RahasiaSek  \n[release]   ali92xQ@127.0.0.1:5432/toko_produksi saat migrasi";
  assert.equal(mask(symfony), `[release]   Koneksi ditolak untuk alamat pgsql://toko:${MASK}  \n[release]   ${MASK}@127.0.0.1:5432/toko_produksi saat migrasi`);
  assert.deepEqual(cleanLog(mask(github("x Kw7RahasiaS", "  ekali92xQ y"))), [`x ${MASK}`, `  ${MASK} y`]);
  assert.equal(mask("x Kw7Raha\r\n siaSekal\n i92xQ y"), `x ${MASK}\r\n ${MASK}\n ${MASK} y`);
  assert.equal(mask("x kuda baterai\n  Staples 9 y"), `x ${MASK}\n  ${MASK} y`);
  const plain = "x Kw7RahasiaSek\nlain k9x\n2m4 x";
  assert.equal(mask(plain), plain);
});

test("secretMasker: Basic authorization and the login of a mail server, also without the user", () => {
  const base64 = (/** @type {string} */ text) => Buffer.from(text).toString("base64");
  const mask = masker();
  assert.equal(mask(`'Authorization: Basic ${base64("SB-Mid-server-Qk39:")}\\r\\n'`), `'Authorization: Basic ${MASK}\\r\\n'`);
  assert.equal(mask(`authorization: basic ${base64("surat:kata")}`), `authorization: basic ${MASK}`);
  assert.equal(mask(`send: 'AUTH PLAIN ${base64("\0toko\0sandiku9")}\\r\\n'`), `send: 'AUTH PLAIN ${MASK}\\r\\n'`);
  assert.equal(mask(`AUTH LOGIN ${base64("toko")}`), `AUTH LOGIN ${MASK}`);
  const plain = "Basic Authentication required; WWW-Authenticate: Basic realm=\"toko\"; 250-AUTH LOGIN PLAIN; basic understanding of Basic programming";
  assert.equal(mask(plain), plain);
  const known = masker({ env: { SERVER_KEY: "SB-Mid-server-Qk39", PIN_KEY: "k9x2" } });
  for (const secret of ["SB-Mid-server-Qk39", "SB-Mid-server-Qk39:", "k9x2", "k9x2:"]) assert.equal(known(`x ${base64(secret)} y`).includes(base64(secret).replace(/=+$/, "")), false, secret);
});

test("secretMasker: a token in the place of the user of an address", () => {
  const token = "0123456789abcdef0123456789abcdef01234567";
  for (const rest of ["@", ":@", ":***@", ":x-oauth-basic@"]) assert.equal(masker()(`ls-remote https://${token}${rest}git.example.com/a.git`).includes("0123"), false, rest);
  const plain = "https://registry-internal.example.com:4873/@acme%2finti http://localhost:3000/@vite";
  assert.equal(masker()(plain), plain);
});

test("secretMasker: more known shapes, without .env", () => {
  const letters = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
  const mask = masker();
  for (const token of [`AI${"za"}${letters}`, `xo${"xb"}-12-${letters}`, `AS${"IA"}ABCDEFGHIJKLMNOP`, `S${"G."}${letters.slice(0, 22)}.${letters}`, `123456789:${"AA"}${letters.slice(0, 33)}`]) {
    assert.equal(mask(`use ${token}, please`), `use ${MASK}, please`, token.slice(0, 5));
  }
  assert.equal(mask(`https://api.telegram.org/bot123456789:${"AA"}${letters.slice(0, 33)}/getMe`), `https://api.telegram.org/bot${MASK}/getMe`);
  assert.equal(mask("GET /v1?access_token=k9x2m4&page=2"), `GET /v1?access_token=${MASK}&page=2`);
  assert.equal(mask("//registry.npmjs.org/:_authToken=k9x2m4p7"), `//registry.npmjs.org/:_authToken=${MASK}`);
  const plain = "_authToken=${NPM_TOKEN} 12:30:45 SG.toko 2026-01-02 1234567890:ok";
  assert.equal(mask(plain), plain);
  const dashes = "-".repeat(5);
  assert.equal(mask(`a\n${dashes}BEGIN PGP PRIVATE KEY BLOCK${dashes}\n\nlQOYBGWk\n=ab12\n${dashes}END PGP PRIVATE KEY BLOCK${dashes}\nb`), `a\n${MASK}\nb`);
});

test("secretMasker: names of variables that hold a secret", () => {
  for (const name of ["DB_PASSWORD", "SMTP_PWD", "APP_SECRET", "BOT_TOKEN", "API_KEY", "MAIL_CREDENTIAL", "SENTRY_DSN"]) assert.equal(masker({ env: { [name]: "k9x2" } })("x k9x2"), `x ${MASK}`, name);
  assert.equal(masker({ env: { PLACE: "k9x2" } })("x k9x2"), "x k9x2");
  // A domain that is in a variable with such a name is known to everybody.
  assert.equal(masker({ env: { TOKEN_HOST: "toko.example.com" }, domains: ["toko.example.com"] })("x toko.example.com"), "x toko.example.com");
  assert.equal(masker({ env: { TOKEN_HOST: "toko.example.com" } })("x toko.example.com"), `x ${MASK}`);
});

test("secretMasker: a weak value is hidden only where a secret stands", () => {
  const text = 'cd /srv/apps/toko/current; password authentication failed for user "toko"; Access denied for user \'toko\'@\'localhost\'; port 2026';
  for (const weak of ["toko", "2026", "deploy", "error"]) {
    const mask = masker({ env: { DB_PASSWORD: weak } });
    assert.equal(mask(text), text, weak);
    const places = [`pgsql://toko:${weak}@db/x`, `password=${weak}`, `DB_PASSWORD=${weak}`, `pass: ${weak}`, `"token": "${weak}"`, `connect('127.0.0.1', 'x', '${weak}')`, `login("${weak}")`];
    for (const place of places) assert.equal(mask(`x ${place} y`), `x ${place.replace(/^(pgsql:\/\/toko:)?(.*)/, (_, head = "", rest) => head + rest.replace(weak, MASK))} y`, place);
    assert.equal(mask(`password=${weak}lain password=${weak}-9`), `password=${weak}lain password=${weak}-9`);
  }
  assert.equal(masker({ env: { DB_PASSWORD: "password" } })('password authentication failed for user "toko"'), 'password authentication failed for user "toko"');
  // The name of the app, however long it is, and whatever the variable is called.
  const named = masker({ env: { DB_PASSWORD: "toko-buku-kita", APP_NAME: "toko-buku-kita" }, name: "toko-buku-kita" });
  assert.equal(named("/srv/apps/toko-buku-kita/ password=toko-buku-kita"), `/srv/apps/toko-buku-kita/ password=${MASK}`);
  // Everything else is hidden everywhere: letters and digits, a long word, the password of a linked database.
  const strong = masker({ env: { A_KEY: "kucing9", B_KEY: "abcdefghijklmnop", C_KEY: "Kucing" }, passwords: ["gajah"] });
  assert.equal(strong("kucing9 abcdefghijklmnop Kucing gajah"), `${MASK} ${MASK} ${MASK} ${MASK}`);
});

test("secretMasker: the time in front of a line is no place for a secret", () => {
  const mask = masker({ env: { ADMIN_KEY: "2026-01", TTL_TOKEN: "0000001Z" } });
  assert.deepEqual(cleanLog(mask(github("a", "b 2026-01", "2026-01"))), ["a", `b ${MASK}`, MASK]);
  // It stays, so that cleanLog takes away this one, and not that of the program itself as well.
  const both = "2026-01-02T03:04:05.0000001Z 2026-01-02T03:04:04Z WARN x";
  assert.deepEqual(cleanLog(masker()(both)), ["2026-01-02T03:04:04Z WARN x"]);
});

test("secretMasker: nothing is hidden in the sample logs, which have no secrets, with the .env of a usual app", () => {
  const env = {
    APP_NAME: "toko", APP_KEY: "base64:q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=", DATABASE_URL: "postgresql://toko:Kw7RahasiaSekali92xQ@127.0.0.1:5432/toko_produksi", REDIS_URL: "redis://:p4ssR3dis99@localhost:6379/0",
    JWT_SECRET: "npm-super-secret-value-2026", SMTP_PASSWORD: "abcd efgh ijkl mnop", ADMIN_PASSWORD: "2026", DB_PASSWORD: "password", TTL_TOKEN: "3600", SESSION_SECRET: "deploy",
    GOOGLE_KEY: JSON.stringify({ type: "service_account", private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\nAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----\n" }),
  };
  const mask = masker({ env, name: "toko" });
  for (const dir of ["failed", "ok", "unknown"]) {
    const folder = new URL(`./fixtures/failures/${dir}/`, import.meta.url);
    for (const file of fs.readdirSync(folder)) {
      const text = fs.readFileSync(new URL(file, folder), "utf8");
      assert.deepEqual(cleanLog(mask(text)), cleanLog(text), file);
    }
  }
});

test("secretMasker: memory and time have a limit that does not depend on .env", () => {
  // In a process of its own: only there the peak says something.
  const peak = (/** @type {number} */ count, /** @type {number} */ length) => {
    const code = `
      import crypto from "node:crypto";
      import { secretMasker } from ${JSON.stringify(new URL("../lib/failure-log.js", import.meta.url).href)};
      const text = "error: baris log aplikasi yang biasa saja\\n".repeat(12_800);
      const env = Object.fromEntries(Array.from({ length: ${count} }, (_, i) => ["KEY_" + i, crypto.randomBytes(${length}).toString("base64").slice(0, ${length})]));
      const start = process.cpuUsage();
      let isKnown = true;
      try { secretMasker({ env, passwords: [], domains: [] })(text); } catch { isKnown = false; }
      const { user, system } = process.cpuUsage(start);
      console.log(JSON.stringify({ isKnown, ms: (user + system) / 1000, mb: process.resourceUsage().maxRSS / 1024 }));`;
    const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    assert.equal(stderr, "");
    return /** @type {{ isKnown: boolean, ms: number, mb: number }} */ (JSON.parse(stdout));
  };
  const usual = peak(40, 60);
  assert.equal(usual.isKnown, true);
  // Three keys of a service and as much as one request of the panel can bring; the most the panel ever sent; far more than that.
  for (const [count, length, isKnown] of /** @type {const} */ ([[10, 3200, true], [60, 8000, false], [200, 8000, false], [2000, 8000, false]])) {
    const big = peak(count, length);
    assert.equal(big.isKnown, isKnown, `${count} x ${length}`);
    assert.ok(big.mb - usual.mb < 100 + (count * length) / 1024 / 1024 * 3, `${count} x ${length}: ${big.mb.toFixed(0)} MB, usually ${usual.mb.toFixed(0)}`);
    assert.ok(big.ms < 1000, `${count} x ${length}: ${big.ms.toFixed(0)} ms`);
  }
});

test("a secret that comes again costs nothing: the limit counts only new ones", (t) => {
  const list = JSON.stringify(Array(740).fill("kunci-ulang-1"));
  // Every secret is also written as base64, so these calls count how often one was worked on.
  const calls = t.mock.method(Buffer, "from").mock;
  /** @type {[string, Record<string, string>][]} */
  const CASES = [
    ["8 MB of lists", Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`DAFTAR_${i}`, list]))],
    ["one value with many lines", { DAFTAR: "kunci-ulang-1\n".repeat(700) }],
    ["one value with many addresses", { DAFTAR: "a://budi:kunci-ulang-1@h ".repeat(300) }],
  ];
  for (const [name, env] of CASES) {
    const input = { env, passwords: [], domains: [] };
    calls.resetCalls();
    assert.equal(secretMasker(input)("error: kunci-ulang-1"), "error: <rahasia>", name);
    assert.equal(sharesSecret(input, ["harga"]), false, name);
    // The addresses also give the login of each one.
    assert.ok(calls.callCount() < 1000, `${name}: ${calls.callCount()} times`);
  }
});

test("512 KB: each under 250 ms of processor time, whatever it is made of", () => {
  const size = 512 * 1024;
  const fill = (/** @type {string} */ part) => part.repeat(Math.ceil(size / part.length)).slice(0, size);
  const env = {
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`KEY_${i}`, `value-${i}-aaaa`])),
    // One inside another, and all of them in a log of nothing but this letter.
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`LONG_KEY_${i}`, "b".repeat(i * 100 + 9)])),
    URL: "mysql://u:abababababababab@db/x",
  };
  const mask = masker({ env, passwords: ["aaaa"] });
  const dashes = "-".repeat(5);
  // The beginning of every expression in failure-log.js, whole and broken off at every place.
  const beginnings = [
    "2026-01-02T03:04:05.1234567Z ", "\u001b[36;1m", "\u001b]8;;x\u0007", "\u001b(B", "://aaaaaaaaaaaaaaaa:b@", "gh" + "p_aaaaaaaaaaaaaaaa", "github" + "_pat_aaaaaaaaaaaaaaaa", "AK" + "IAAAAAAAAAAAAAAAAA", "AI" + "zaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "ey" + "Jaaaaa.a.a", "npm" + "_aaaaaaaaaaaaaaaaaaaa", "sk" + "-aaaaaaaaaaaaaaaa", "xo" + "xb-aaaaaaaaaaaaaaaa", "Bearer aaaa", "Basic aaaaaaa1", "Authorization: Basic aaaa", "AUTH PLAIN aaaaaaa1", "S" + "G.aaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaa",
    `123456789:${"a".repeat(35)}`, "access_token=aaaa", "_authToken=aaaa", "password='toko'", "('toko', ", `${dashes}BEGIN PGP PRIVATE KEY BLOCK${dashes}`, `${dashes}END OPENSSH PRIVATE KEY${dashes}`, "app@toko.service: Main process", "Started app@", "[release]   a", "a@", "a...", "…", "a****", "a [...]", "a (truncated", "│ a", "│", "value-1-", "abab", "ab", "b",
  ];
  const parts = new Set([...beginnings.flatMap((beginning) => Array.from({ length: beginning.length }, (_, i) => beginning.slice(0, i + 1))), "ey" + "Jaaaaa-", "SG" + ".a-", " ", "\r", "\n", " \n", "'", '"', "a\n"]);
  /** @type {string[]} */
  const slow = [];
  const measure = (/** @type {string} */ name, /** @type {string} */ text) => {
    // Not the time on the clock: other tests run at the same time.
    const start = process.cpuUsage();
    const lines = cleanLog(mask(text));
    evidence(failedStepLines(lines), null);
    const { user, system } = process.cpuUsage(start);
    const ms = (user + system) / 1000;
    if (ms >= 250) slow.push(`${JSON.stringify(name)}: ${ms.toFixed(0)} ms`);
  };
  for (const part of beginnings) for (const text of [fill(part), fill(`${part}-`), part + fill("a"), part + fill(" ")]) measure(part, text);
  // Broken off at every place; an eighth is enough to see that the time does not grow with the length.
  for (const part of parts) for (const text of [fill(part), fill(`${part}-`)]) measure(part, text.slice(0, size / 8));
  assert.deepEqual(slow, []);
});
