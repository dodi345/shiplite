// @ts-check
// The causes of a failed build or deployment that Shiplite knows. One cause is one entry in RULES: how it is recognised,
// and the words for it. A wrong cause is worse than none, so a rule only looks for the sentence of the tool itself, and
// every rule has at least two logs in test/fixtures/failures/failed. A log is text that anybody may have written: every
// expression must take linear time, and nothing of a log becomes an address or a command.
import { isBuiltin } from "node:module";
import { WORKER_NAME_RE } from "./manifest.js";
import { PHP_EXTENSIONS } from "./php.js";
import { readCatalog } from "./runtime.js";

/**
 * What is known besides the log.
 * @typedef {object} Facts
 * @property {string | null} step name of the step that failed on GitHub
 * @property {string | null} error the message with which the server refused or stopped the deployment
 * @property {number[]} ports on which the app listens
 * @property {number | null} port the one in deploy.json
 * @property {boolean} oom systemd says that the memory limit was reached
 * @property {number | null} exitCode
 * @property {boolean} [timedOut] GitHub stopped the job at its time limit
 * @property {number | null} [healthStatus] the last HTTP status of the health check; null = it never answered
 * @property {boolean} [ended] the program stopped by itself, without an error
 */
/** @typedef {"edit-manifest" | "open-run" | "variables" | "runtime" | "logs" | "resources" | "github-link" | "domains" | "database" | "disk"} ActionKind */
/** @typedef {{ kind: ActionKind, value: string | null, manager: boolean }} Action manager: only the manager of the server can do it */
/** @typedef {Record<string, string>} Values */
/**
 * Where a rule was found. `lines` are all lines, `at` is the index of this one, and the rule may look at those from `from`
 * up to `to`.
 * @typedef {{ groups: string[], lines: string[], at: number, from: number, to: number, facts: Facts }} Found
 */
/**
 * In a line: `find` is a part of `re` that is always the same, and only lines that have it are compared. In the message of
 * the server: `error`.
 * @typedef {{ find: string, re: RegExp } | { error: RegExp }} Match
 */
/** @typedef {string | ((values: Values) => string)} Words */
/**
 * @typedef {object} Rule
 * @property {string} id
 * @property {"github" | "server" | "both"} source
 * @property {number} stage 1 connection, 2 tools, 3 packages, 4 build, 5 package, 6 refused by the server, 7 release command, 8 start
 * @property {boolean | ((values: Values) => boolean)} [first] everything else that goes wrong can come from this, or does not matter
 * @property {Match[]} match
 * @property {(found: Found) => (Values & { at?: never }) | null} [values] null = it is something else after all
 * @property {(found: Found) => number} [show] index of the line to show, when that is not the line that was found
 * @property {(facts: Facts) => boolean} [needs]
 * @property {string} title
 * @property {Words} text
 * @property {Words} fix
 * @property {(values: Values) => Action | null} action
 */

const VALUE_MAX = 120;
/** What may become part of a button. */
const SAFE_VALUE_RE = /^[A-Za-z0-9_. ,-]{1,120}$/;

/** @param {ActionKind} kind @param {{ manager?: boolean }} [more] @returns {() => Action} */
const go = (kind, { manager = false } = {}) => () => ({ kind, value: null, manager });
/** @param {string} text */
const isNumber = (text) => /^\d+$/.test(text);

/** Index of the first line from `from` up to `to` that says what went wrong; else `other`. @param {Found} found @param {RegExp} re @param {number} other */
function firstLine({ lines, from, to }, re, other) {
  for (let i = from; i < to; i++) if (re.test(lines[i] ?? "")) return i;
  return other;
}
/** What hasLine found in a log: many lines can ask the same. @type {WeakMap<string[], Map<string, boolean>>} */
const ASKED = new WeakMap();
/** @param {Found} found @param {RegExp} re */
function hasLine(found, re) {
  const known = ASKED.get(found.lines) ?? new Map();
  ASKED.set(found.lines, known);
  const key = `${found.from} ${found.to} ${re.source}`;
  const answer = known.get(key) ?? firstLine(found, re, -1) !== -1;
  known.set(key, answer);
  return answer;
}
/** Index of the last line that matches, wherever the question comes from. @type {WeakMap<string[], Map<string, number>>} */
const LAST = new WeakMap();
/** @param {Found} found @param {RegExp} re @returns {number} -1 = none */
function lastLine({ lines, from, to }, re) {
  const known = LAST.get(lines) ?? new Map();
  LAST.set(lines, known);
  const key = `${from} ${to} ${re.source}`;
  const answer = known.get(key) ?? lines.findLastIndex((line, i) => i >= from && i < to && re.test(line));
  known.set(key, answer);
  return answer;
}
/** Index of the last line that matches; else the one that was found. @param {Found} found @param {RegExp} re */
function lastOr(found, re) {
  const last = lastLine(found, re);
  return last === -1 ? found.at : last;
}
/** A message with which a program ends, or that Laravel writes for a request that failed. */
const ERROR_LINE_RE = /^(?!error: script "[^"]{1,200}" exited with code )(?:NOTICE: PHP message: )?(?:PHP Fatal error: {1,2})?(?:Uncaught )?(?:[\w.\\]{0,80}(?:Error|Exception)|error)(?: \[\w{1,60}\])?: |^\[[^\]]{1,60}\] \w{1,20}\.ERROR: /;
/** No other error came after the last one of this kind: what a program got over is not the cause. @param {Found} found @param {RegExp} re */
function isFinal(found, re) {
  const last = lastLine(found, ERROR_LINE_RE);
  return last <= found.at || last <= lastLine(found, re);
}
const PROBLEM_RE = /\b(?:SQLSTATE|[A-Z]?\w{0,40}(?:Error|Exception)|error|fatal|failed)\b/i;

// ---- PHP versions -----------------------------------------------------------------------------------------------------

/** Does one part of a Composer constraint, such as ^8.1, allow PHP 8.<minor>? Unknown forms do not. @param {string} part @param {number} minor */
function partAllows(part, minor) {
  if (part === "*") return true;
  const [, sign = "", major = "", second = "", third = ""] = /^(\^|~|>=|<=|<|>|=)?v?(\d{1,3})(?:\.(\d{1,3}|\*))?(?:\.(\d{1,3}|\*))?$/.exec(part) ?? [];
  if (major === "") return false;
  const wanted = Number(major) * 1000 + (isNumber(second) ? Number(second) : 0);
  const version = 8000 + minor;
  const isWhole = !isNumber(second);
  if (sign === ">=") return version >= wanted;
  if (sign === ">") return version > wanted;
  if (sign === "<") return version < wanted;
  if (sign === "<=") return isWhole ? Number(major) >= 8 : version <= wanted;
  if (sign === "^" || (sign === "~" && third === "")) return major === "8" && version >= wanted;
  return major === "8" && (isWhole || version === wanted);
}

/** @param {string} constraint @param {number} minor */
const allowsPhp = (constraint, minor) =>
  constraint.split(/\s*\|\|?\s*/).some((choice) => {
    const [, low, high] = /^(\d[\d.]*) - (\d[\d.]*)$/.exec(choice) ?? [];
    const parts = low && high ? [`>=${low}`, `<=${high}`] : choice.trim().split(/[\s,]+/);
    return parts.every((part) => partAllows(part, minor));
  });

const PHP_PACKAGE_RE = /^ {0,8}- (\S{1,100}(?: \S{1,60})?|[^\s[]{1,100}\[[^\]]{1,300}\]) requires? php (.{1,300}?) (?:->|but) your php version \((\d+\.\d+)[\d.]*\) does not satisfy/;

/** The PHP of Shiplite nearest to the one of the build that all packages Composer complains about can run with: a package without a complaint knows the versions close by best. "" = none. @param {Found} found */
function phpForAll({ lines, from, to, groups }) {
  const wanted = lines.slice(from, to).flatMap((line) => PHP_PACKAGE_RE.exec(line)?.[2] ?? []);
  const minorOf = (/** @type {string} */ version) => Number(version.split(".")[1]);
  const now = minorOf(groups[2] ?? "");
  const versions = (readCatalog().php ?? []).filter((version) => wanted.every((constraint) => allowsPhp(constraint, minorOf(version)))).sort((a, b) => minorOf(a) - minorOf(b));
  return versions.find((version) => minorOf(version) > now) ?? versions.at(-1) ?? "";
}

// ---- Modules ----------------------------------------------------------------------------------------------------------

/** Packages of Python that have another name than the module that is in them. @type {Record<string, string>} */
const PYTHON_PACKAGES = {
  yaml: "PyYAML", PIL: "Pillow", cv2: "opencv-python-headless", bs4: "beautifulsoup4", sklearn: "scikit-learn", dotenv: "python-dotenv", dateutil: "python-dateutil", jwt: "PyJWT", MySQLdb: "mysqlclient",
  distutils: "setuptools", pkg_resources: "setuptools",
};

/** What stopped the build of a Python package is in the output above the message of pip. @param {Found} found */
function buildProblem({ lines, from, at }) {
  const start = Math.max(lines.findLastIndex((line, i) => i < at && /^ {0,8}╰─> \[\d{1,6} lines? of output\]$/.test(line)), from);
  const first = (/** @type {RegExp} */ re) => lines.findIndex((line, i) => i > start && i < at && re.test(line));
  return [first(/^ {4,20}\S.{0,300}: fatal error: /), first(/^ {4,20}(?:[\w.]{0,60}(?:Error|Exception)|error|fatal): /), at].find((i) => i !== -1) ?? at;
}

/** A missing module is a file of the project or a package. @param {string} name @param {string} line the message @returns {Values} */
function moduleValues(name, line) {
  if (/\bNo module named /.test(line)) return { module: name, kind: "python", package: PYTHON_PACKAGES[name.split(".")[0] ?? ""] ?? "" };
  const module = name.replace(/^\/home\/runner\/work\/[^/]{1,100}\/[^/]{1,100}\/|^\/srv\/apps\/[^/]{1,40}\/(?:current|releases\/[^/]{1,60})\//, "");
  return { module, kind: module !== name || /^[./]/.test(name) ? "file" : "package" };
}
/** @param {Values} values */
const pythonFix = ({ package: name }) =>
  name
    ? `Tambahkan paket ${name}, yang berisi modul itu, ke requirements.txt, lalu push.`
    : "Jika modul itu bagian dari proyek ini, pastikan berkasnya sudah di-commit. Jika berasal dari paket, tambahkan paketnya ke requirements.txt; namanya dapat berbeda dari nama modul. Setelah itu push.";
/** A part of a package that was made for one system, such as lightningcss.linux-x64-gnu.node. */
const NATIVE_RE = /\blinux[\w.-]{0,60}\.node$|^@rollup\/rollup-linux-/;
/** The next script of package.json began: what was wrong before it did not stop the build. */
const SCRIPT_RE = /^(?:> \S{1,214}@\S{1,60} \S{1,100}$|\$ \S)/;
const LINT_RE = /^✖ \d{1,7} problems? \(/;
/** What Next.js, Vite, Astro, webpack, and Nuxt write when a build went well, with or without warnings. */
const BUILT_RE = /^\s{0,4}✓ Compiled successfully|^ {1,4}Finalizing page optimization|^Route \((?:app|pages)\)|(?:^|\] )✓ built in \d|\[build\] Complete!$|^webpack \d[\d.]{0,20} compiled (?:successfully|with \d{1,6} warnings?) in \d|^◆ Build complete in \d/;

/** Next.js 14 writes the first one also when a page failed; the second one tells. */
const PAGES_RE = /^\s{0,4}✓ Generating static pages/;
const PAGES_FAILED_RE = /^(?:> )?Export encountered /;

/** The build went on after this line. @param {Found} found */
function wentOn(found) {
  const { lines, at } = found;
  if (lastLine(found, BUILT_RE) > at || (lastLine(found, PAGES_RE) > at && !hasLine(found, PAGES_FAILED_RE))) return true;
  // With several workspaces npm goes on to the next one, and says right away that this one failed.
  return lastLine(found, SCRIPT_RE) > at && !lines.slice(at, at + 60).some((line) => line.startsWith("npm error "));
}

/** Something else failed: a tool that ends a build says so, or the shell, or a program that it started. */
const OTHER_FAILURE_RE = /^(?:error during build:|(?:✗|x) Build failed in |Failed to compile\.$|Error occurred prerendering page |npm error Missing script: |npm error code E(?!LIFECYCLE)[A-Z0-9]{1,40}$|(?:bash|sh|\/\S{1,200}): (?:line )?\d{1,6}: |(?:cp|mv|rm|mkdir|cat|ls|cd|chmod|ln|find|tar|zip|unzip|curl|wget|fatal): )|^[^\s():]{1,300}\(\d{1,7},\d{1,7}\): error TS\d/;

/**
 * The build got over this: it went on, or something else failed after the last message of this kind. A command stops at the
 * first thing that fails, unless that was allowed to.
 * @param {Found} found
 * @param {RegExp} own messages of the same kind, and what the tool always writes after them
 */
function isGotOver(found, own) {
  return wentOn(found) || Math.max(lastLine(found, ERROR_LINE_RE), lastLine(found, OTHER_FAILURE_RE)) > Math.max(found.at, lastLine(found, own));
}
/** npm, pnpm, and Yarn stop after these messages: what is not theirs was written by something that ran later. */
const NOT_NPM_RE = /^(?!\s*$|npm (?:error|notice|warn)\b|##\[|info |error |\s?ERR_PNPM_|\s?ELIFECYCLE\b| {2}|Command ")/;
/** What fails when a page needs a database that is not there. Libraries that try again only report it. */
const NO_DATABASE_RE = /^(?!\[ioredis\] Unhandled ).*(?:ECONNREFUSED|Connection refused|connection to server at |Can't reach database server)/;
const PAGE_FAILED_RE = /^Error occurred prerendering page /;
/** Next.js writes why a page failed right below its name. Another page can have got over the same. @param {Found} found @param {RegExp} own */
const isPageError = ({ lines }, own) =>
  lines.some((line, at) => {
    if (!PAGE_FAILED_RE.test(line)) return false;
    const rest = lines.slice(at + 1, at + 100);
    const end = rest.findIndex((next) => PAGE_FAILED_RE.test(next) || /^ {0,3}(?:✓ )?Generating static pages|^> Export encountered /.test(next));
    return rest.slice(0, end === -1 ? undefined : end).some((next) => own.test(next));
  });
/** The form in which ESLint shows one problem; Stylelint has a sign in place of the word. */
const LINT_LINE_RE = /^ {1,8}\d{1,7}:\d{1,7} {1,8}(\S{1,20}) /;

/** TypeScript says the same about a package, a file, an alias of the project, and a part of Node without its types. @param {string} name */
const isPackageName = (name) => /^(?:@[\w.~-]{1,100}\/)?[\w][\w.~-]{0,100}(?:\/|$)/.test(name) && !isBuiltin(name) && !/\.(?:svg|png|jpe?g|gif|webp|css|s[ac]ss|less|json|vue|svelte|astro|mdx?)$/.test(name);
const TS_MODULE_RE = /^[^\s():][^():]{0,300}\.(?:[cm]?tsx?|vue)(?:\(\d{1,7},\d{1,7}\):|:\d{1,7}:\d{1,7} -) error TS2307: Cannot find module '([^']{1,300})' or its corresponding type declarations/;

/** A path in the folder of the version, seen from that folder; "" = somewhere else on the server. @param {string} name */
function insideRelease(name) {
  const inside = name.replace(/^\/home\/runner\/work\/[^/]{1,100}\/[^/]{1,100}\/|^\/srv\/apps\/[^/]{1,40}\/(?:current|releases\/[^/]{1,60})\//, "").replace(/^(?:\.\/)+/, "");
  return /^(?:\/|\.\.\/)/.test(inside) ? "" : inside;
}

// ---- Databases --------------------------------------------------------------------------------------------------------

/** @type {Record<string, string>} */
const DATABASE_PORTS = { 5432: "PostgreSQL", 3306: "MySQL atau MariaDB", 6379: "Redis", 27017: "MongoDB" };

const DATABASE_ERROR_RE = /ECONNREFUSED|Connection refused|password authentication failed|Access denied for user/;
/** It printed an error, in the form of its language or in words of its own. */
const PRINTED_ERROR_RE = new RegExp(`${PROBLEM_RE.source}|${DATABASE_ERROR_RE.source}|\\b(?:gagal|kesalahan)\\b`, "i");
// ioredis gives up with an error of its own, which only says that it tried often enough.
const OTHER_ERROR_RE = /^(?!MaxRetriesPerRequestError)(?:Uncaught )?[\w.]{0,60}(?:Error|Exception)(?: \[\w{1,60}\])?: (?!.*(?:ECONNREFUSED|refused|authentication failed|Access denied))/;
const CONNECTED_RE = /^(?!.*(?:ECONNREFUSED|refused|authentication failed|Access denied)).*(?<!\b(?:not|belum|tidak|gagal) )\b(?:connected|terhubung|tersambung)\b/i;

/** Many programs try again until the database answers: only what they ended with is the cause. @param {Found} found */
function isLastProblem(found) {
  const last = lastLine(found, DATABASE_ERROR_RE);
  return lastLine(found, OTHER_ERROR_RE) < last && lastLine(found, CONNECTED_RE) < last;
}

// ---- The list ---------------------------------------------------------------------------------------------------------

/** The step that sends the package; its script is at the top of its log. */
const DELIVERY = '"deploy@$DEPLOY_HOST" "deploy $GITHUB_SHA';
const DELIVERY_STEP = "Kirim ke server";
const START_ERROR = /^(?:app@\S+ (?:crash|berhenti)|http:\/\/127\.0\.0\.1:\d+\S* (?:tidak menjawab|berhenti menjawab|menjawab HTTP))/;
const NO_ANSWER = /^http:\/\/127\.0\.0\.1:(\d+)(\/\S*) tidak menjawab dalam (\d+) detik/;
const WRONG_ANSWER = /^http:\/\/127\.0\.0\.1:(\d+)(\/\S*) menjawab HTTP (\d{3}), bukan 200 sampai 399/;
/** The health check did not get a good answer from the port in deploy.json. */
const NOT_HEALTHY = /^http:\/\/127\.0\.0\.1:(\d+)\S* (?:tidak menjawab dalam|menjawab HTTP) /;
const ENDED_ERROR = /^(?:app@\S+ berhenti tanpa kesalahan sebelum sehat|http:\/\/127\.0\.0\.1:\d+\S* tidak menjawab dalam )/;
const RELEASE_ERROR = /^perintah release gagal \(kode (\d+)\)/;
const WORKER_ERROR = /^worker (\S{1,40}) berhenti setelah start/;
const RELINK = "Perbarui sambungan GitHub aplikasi ini, lalu jalankan ulang build-nya.";

/** What the app answered to the health check; null = nothing. @param {Facts} facts */
const answerOf = ({ error, healthStatus }) => {
  const status = WRONG_ANSWER.exec(error ?? "")?.[3];
  return status === undefined ? null : (healthStatus ?? Number(status));
};
/** An app that still runs can write about a module that is missing, and go on without it. @param {Facts} facts */
const hasStopped = (facts) => facts.ended === true || (!NO_ANSWER.test(facts.error ?? "") && answerOf(facts) === null);
/** It stopped, or answers every check with an error of its own: what it wrote about that is the cause. @param {Facts} facts */
const isBroken = (facts) => !RELEASE_ERROR.test(facts.error ?? "") && (hasStopped(facts) || (answerOf(facts) ?? 0) >= 500);
/** Another program can answer on that port. @param {Facts} facts */
const isOnPort = ({ ports, port }) => ports.length === 0 || port === null || ports.includes(port);
/** What ESLint found, in the form of Next.js. */
const NEXT_LINT_RE = /^\d{1,7}:\d{1,7} {2}Error: \S/;
/** npm repeats the command of a script, and so does the step itself. */
const MIGRATE_RE = /^[$>] .{0,300}\b(?:prisma (?:migrate|db push)|migrate)\b/;
/** Every missing key of a dictionary of Python says so; this one is about the environment. @param {Found} found */
const isFromEnvironment = ({ lines, at, from }) => lines.slice(Math.max(at - 6, from), at).some((line) => /^ {2}File "<frozen os>", line \d+, in __getitem__$|\bos\.environ\[/.test(line));
/** Node, Vitest, Jest, pytest, PHPUnit, Go, and Rust say at the end how many tests there were. */
const TEST_SUMMARY_RE = /^(?: {0,8}Tests?(?: Files)?:? {1,12}\d|(?:ℹ|#) tests \d|(?:={3,80} )?\d{1,7} (?:passed|failed)\b.{0,200} in \d|test result: |(?:ok|FAIL)\s{1,4}\S{1,300}\s{1,4}[\d.]{1,12}s$)/;
/** Without the name of the database in front of it. @param {Found} found */
const tableOf = ({ groups: [name = ""] }) => name.split(".").at(-1) ?? "";
/** What the release command was: the first line of its output repeats it. @param {Found} found */
const releaseCommand = ({ lines, from }) => /^\[release\] \$ (.+)$/.exec(lines[from] ?? "")?.[1] ?? "release";
/** @param {string} command */
const isMigration = (command) => /\bmigrat(?:e|ion|ions)\b/.test(command);

/** Did gunicorn itself ask for the module, and not a file of the app? @param {string[]} lines @param {number} from @param {number} at */
function isGunicornTarget(lines, from, at) {
  const files = lines.slice(Math.max(at - 40, from), at).filter((line) => /^ {2}File "/.test(line));
  const asked = files.findLastIndex((line) => /\/gunicorn\/util\.py", line \d+, in import_app$/.test(line));
  return asked !== -1 && files.slice(asked + 1).every((line) => /^ {2}File "(?:<frozen |[^"]{1,300}\/importlib\/)/.test(line));
}

/** Folders that hold data in many apps. */
const DATA_FOLDER_RE = /^(?:storage|uploads?|logs?|data|tmp)$/;
/** Packages and results of the build: every version brings its own. */
const BUILT_FOLDER_RE = /^(?:node_modules|vendor|dist|build|out|target|coverage|__pycache__|\..*)$/;
const CODE_FOLDER_RE = /^(?:src|app|lib|bin|public|static|assets|pages|components|views|templates|resources|routes|config|server|client|scripts|tests?|locales?|migrations|prisma|database|bootstrap)$/;

/**
 * The folder that can become one of "shared": a folder that the app wants to make was not in the package, and the others
 * only when their name says that they hold data. "" = none, because code or results of the build would be lost.
 * @param {string} path
 * @param {boolean} isFolder the app wants to make it
 */
function dataFolder(path, isFolder) {
  const parts = isFolder ? path.split("/") : path.split("/").slice(0, -1);
  const [first = ""] = parts;
  if (BUILT_FOLDER_RE.test(first)) return "";
  const data = parts.findIndex((part) => DATA_FOLDER_RE.test(part));
  if (data === 0 || (data > 0 && (isFolder || first === "public"))) return parts.slice(0, data + 1).join("/");
  return isFolder && parts.length === 1 && !CODE_FOLDER_RE.test(first) ? first : "";
}

/** What "shared" in deploy.json accepts. */
const SHARED_FOLDER_RE = /^[A-Za-z][A-Za-z0-9_-]{0,30}(?:\/[A-Za-z][A-Za-z0-9_-]{0,30}){0,2}$/;
/** Files that hold a key or password. */
const SECRET_FILE_RE = /key|kunci|secret|rahasia|credential|service-?account|adminsdk|\.(?:pem|p12|pfx)$|(?:^|\/)\.env/i;

/** @type {Record<string, string>} */
const NO_CONNECTION = {
  "Connection timed out": "server tidak menjawab sampai batas waktu",
  "Connection refused": "server menolak sambungan ke port itu",
  "No route to host": "tidak ada jalur ke alamat itu",
  "Network is unreachable": "jaringan server tidak dapat dicapai",
};

/** Lock files of other tools than those of Node. @type {Record<string, { source: string, command: string }>} */
const LOCK_FILES = {
  "composer.lock": { source: "composer.json", command: "composer update" },
  "uv.lock": { source: "pyproject.toml", command: "uv lock" },
  "go.sum": { source: "go.mod", command: "go mod tidy" },
};

/** @type {Rule[]} */
export const RULES = [
  // 1. Connection to the server
  {
    id: "ssh-secrets-empty",
    source: "github",
    stage: 1,
    match: [
      { find: "  DEPLOY_", re: /^ {2}DEPLOY_(?:HOST|SSH_KEY|HOST_KEY): ?$/ },
      { find: "ssh: Could not resolve hostname", re: /^ssh: Could not resolve hostname ?: / },
    ],
    show: (found) => firstLine(found, /^(?:ssh: |Load key |Host key verification|.{0,80}: Permission denied)/, found.at),
    title: "Secret GitHub untuk server kosong",
    text: "Repositori ini tidak memiliki isi lengkap untuk secret DEPLOY_HOST, DEPLOY_HOST_KEY, dan kunci SSH aplikasi ini (nama secret-nya diawali DEPLOY_SSH_KEY), sehingga GitHub tidak dapat masuk ke server.",
    fix: RELINK,
    action: go("github-link"),
  },
  {
    id: "ssh-key-broken",
    source: "github",
    stage: 1,
    match: [{ find: "Load key ", re: /^Load key "[^"]{1,300}": (?:error in libcrypto|invalid format)/ }],
    title: "Kunci deployment tidak lengkap",
    text: "Isi secret kunci SSH aplikasi ini (namanya diawali DEPLOY_SSH_KEY) tidak dapat dibaca sebagai kunci SSH. Biasanya kunci itu tidak tersalin seluruhnya, termasuk baris pertama dan terakhirnya.",
    fix: RELINK,
    action: go("github-link"),
  },
  {
    id: "ssh-key-refused",
    source: "github",
    stage: 1,
    match: [{ find: "Permission denied (publickey", re: /^(?:deploy@\S{1,255}: )?Permission denied \(publickey/ }],
    title: "Server menolak kunci deployment",
    text: "Kunci SSH di secret aplikasi ini (namanya diawali DEPLOY_SSH_KEY) tidak dikenal server. Biasanya aplikasi didaftarkan ulang atau server diganti setelah secret itu dibuat.",
    fix: RELINK,
    action: go("github-link"),
  },
  {
    id: "ssh-host-key-changed",
    source: "github",
    stage: 1,
    match: [
      { find: "REMOTE HOST IDENTIFICATION HAS CHANGED!", re: /^@ {2,8}WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!/ },
      { find: "host key is known for", re: /^No \S{1,40} host key is known for \S{1,255} and you have requested strict checking/ },
    ],
    title: "Kunci host server tidak cocok",
    text: "Server yang menjawab menunjukkan kunci yang berbeda dari secret DEPLOY_HOST_KEY, sehingga paket tidak dikirim. Hal ini terjadi jika server dipasang ulang atau alamatnya kini milik server lain.",
    fix: "Pastikan alamat itu memang milik server Anda. Setelah itu perbarui sambungan GitHub aplikasi ini, lalu jalankan ulang build-nya.",
    action: go("github-link"),
  },
  {
    id: "ssh-unreachable",
    source: "github",
    stage: 1,
    match: [{ find: "ssh: connect to host ", re: /^ssh: connect to host \S{1,255} port (\d{1,5}|\*{3}): (Connection timed out|Connection refused|No route to host|Network is unreachable)/ }],
    values: ({ groups: [port = "", reason = ""] }) => ({ port: isNumber(port) ? port : "", reason }),
    title: "GitHub tidak dapat menghubungi server",
    text: ({ port, reason = "" }) => `Sambungan SSH${port ? ` ke port ${port}` : ""} gagal: ${NO_CONNECTION[reason] ?? "server tidak dapat dicapai"}.`,
    fix: "Pastikan server menyala dan firewall, juga milik penyedia server, menerima sambungan SSH dari GitHub, lalu jalankan ulang build-nya.",
    action: go("open-run"),
  },

  // 2. deploy.json and tools
  {
    id: "manifest-invalid",
    source: "both",
    stage: 2,
    match: [
      { find: "Error: deploy.json ", re: /^Error: deploy\.json (.{1,300})$/ },
      { find: "Error: ENOENT", re: /^Error: ENOENT: no such file or directory, open 'deploy\.json'$/ },
      { find: "SyntaxError: ", re: /^SyntaxError: .{0,200}\bJSON\b/ },
      { error: /^deploy\.json (?:tidak valid|ditolak):\n {2}- ([^\n]{1,300})/ },
      { error: /^(deploy\.json tidak ada atau bukan JSON valid) di paket$/ },
    ],
    values: ({ groups: [problem], lines, at }) => {
      if (problem?.startsWith("deploy.json tidak ada")) return { problem: "berkasnya tidak ada di paket, atau isinya bukan JSON yang sah" };
      const line = lines[at] ?? "";
      if (line.startsWith("Error: ENOENT")) return { problem: "berkasnya tidak ada di repositori" };
      if (problem !== undefined) return { problem };
      // Any program can fail to read JSON; the excerpt above the message shows that this was deploy.json.
      const isManifest = lines.slice(Math.max(at - 60, 0), at + 8).some((other) => other.includes('JSON.parse(fs.readFileSync("deploy.json"'));
      if (!isManifest) return null;
      const where = /\(line (\d{1,6}) column \d{1,6}\)/.exec(line)?.[1];
      return { problem: `isinya bukan JSON yang sah${where ? `, periksa sekitar baris ${where}` : ""}` };
    },
    title: "deploy.json tidak dapat dipakai",
    text: ({ problem }) => `Masalah pada deploy.json: ${problem}.`,
    fix: "Perbaiki deploy.json, lalu push.",
    action: go("edit-manifest"),
  },
  {
    id: "tool-version-missing",
    source: "github",
    stage: 2,
    match: [
      { find: "##[error]Bun ", re: /^##\[error\](Bun) (\S{1,40}) dari deploy\.json tidak dapat disiapkan/ },
      { find: "could not download nonexistent rust version", re: /^error: could not download nonexistent (rust) version `(\d[\d.]{0,20})/ },
      { find: "##[error]Unable to find Node version", re: /^##\[error\]Unable to find (Node) version '([^']{1,40})'/ },
      { find: "##[error]Unable to find Go version", re: /^##\[error\]Unable to find (Go) version '([^']{1,40})'/ },
      { find: "' was not found for ", re: /^##\[error\]The version '([^']{1,40})' with architecture '[^']{1,20}' was not found for / },
    ],
    values: (found) => {
      const [tool = "", version] = found.groups;
      // Without this answer npm failed for another reason, such as the network.
      if (tool === "Bun" && !hasLine(found, /^npm error notarget No matching version found for bun@/)) return null;
      return version === undefined ? { tool: "Python", version: tool } : { tool: tool === "rust" ? "Rust" : tool, version };
    },
    title: "Versi alat build tidak tersedia",
    text: ({ tool, version }) => `${tool} ${version} yang diminta deploy.json tidak ada.`,
    fix: ({ tool = "" }) => `Ubah "${tool.toLowerCase()}" di deploy.json ke versi yang tersedia, lalu push.`,
    action: go("edit-manifest"),
  },

  // 3. Packages
  {
    id: "composer-php-version",
    source: "github",
    stage: 3,
    match: [{ find: " your php version (", re: PHP_PACKAGE_RE }],
    values: (found) => {
      const [name = "", wants = "", php = ""] = found.groups;
      return { package: name === "Root composer.json" ? "" : (name.split(/[ []/)[0] ?? ""), wants, php, suggest: phpForAll(found) };
    },
    title: "Versi PHP tidak cocok",
    text: ({ package: name, wants, php }) => `${name ? `Paket ${name}` : "composer.json"} meminta PHP ${wants}, sedangkan build memakai PHP ${php}.`,
    fix: ({ suggest }) =>
      suggest
        ? `Ubah "php" di deploy.json menjadi "${suggest}", atau perbarui paketnya, lalu push.`
        : 'Perbarui paketnya dengan composer update, atau samakan "php" di deploy.json dengan versi yang diminta, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "composer-extension-missing",
    source: "github",
    stage: 3,
    match: [{ find: " it is missing from your system.", re: /^ {0,8}- (?:Root composer\.json|([^\s[]{1,100})(?: \S{1,60}|\[[^\]]{1,300}\])) requires? (?:PHP extension )?ext-(\w{1,40}) .{1,60}? (?:->|but) it is missing from your system\./ }],
    values: ({ groups: [name = "", extension = ""] }) => ({ package: name, extension, server: PHP_EXTENSIONS.includes(extension) ? "yes" : "no" }),
    title: "Ekstensi PHP tidak tersedia",
    text: ({ package: name, extension, server }) =>
      `${name ? `Paket ${name}` : "composer.json"} memerlukan ekstensi PHP ${extension}, yang tidak ada saat build. ${server === "yes" ? "Server Shiplite memilikinya." : "Server Shiplite juga tidak memasangnya."}`,
    fix: ({ extension, server }) =>
      server === "yes"
        ? `Tambahkan --ignore-platform-req=ext-${extension} pada perintah composer install di "build" pada deploy.json, lalu push.`
        : `Ganti paket itu dengan yang tidak memerlukan ekstensi ${extension}, lalu push.`,
    action: go("edit-manifest"),
  },
  {
    id: "npm-lock-mismatch",
    source: "github",
    stage: 3,
    match: [
      { find: "can only install packages when your package.json and", re: /^npm error `npm ci` can only install packages when your package\.json and (package-lock\.json) or npm-shrinkwrap\.json are in sync\./ },
      { find: "command can only install with an existing", re: /^npm error The `npm ci` command can only install with an existing (package-lock\.json) or/ },
      { find: "ERR_PNPM_OUTDATED_LOCKFILE", re: /^\s?ERR_PNPM_OUTDATED_LOCKFILE\s.{0,120}because (pnpm-lock\.yaml) is not up to date/ },
      { find: ' "frozen-lockfile" because ', re: /^ {0,8}╰─▶ Cannot .{1,80} "frozen-lockfile" because (?:pnpm-lock\.yaml|the lockfile) is not up to date/ },
      { find: "error: lockfile had changes", re: /^error: lockfile had changes, but lockfile is frozen/ },
      { find: "error Your lockfile needs to be updated", re: /^error Your lockfile needs to be updated, but yarn was run with `--frozen-lockfile`\.$/ },
      { find: "- Required ", re: /^ {0,4}- Required (?:\(in require-dev\) )?package "([\w./-]{1,150})" is not present in the lock file\.$/ },
      { find: "error: The lockfile at `uv.lock`", re: /^error: The lockfile at `uv\.lock` needs to be updated, but `--locked` was provided\.$/ },
      { find: ": missing go.sum entry for ", re: /^\S{1,300}: missing go\.sum entry for (?:module providing package|go\.mod file)/ },
      { find: "YN0028: The lockfile would have been modified", re: /^➤ YN0028: (?:│ )?The lockfile would have been modified by this install, which is explicitly forbidden\.$/ },
    ],
    values: (found) => {
      const { groups, lines, at } = found;
      const line = lines[at] ?? "";
      const other = Object.keys(LOCK_FILES).find((name) => (name === "composer.lock" ? line.includes("- Required ") : line.includes(name)));
      if (other !== undefined) return { file: other, command: other === "composer.lock" ? `composer update ${groups[0]}` : (LOCK_FILES[other]?.command ?? ""), missing: "no" };
      const file = groups[0] ?? (/yarn|YN0028/.test(line) ? "yarn.lock" : line.includes("╰─▶") ? "pnpm-lock.yaml" : "bun.lock");
      // Bun also says so when it is too old to read the file.
      if (file === "bun.lock" && hasLine(found, /Unknown lockfile version|failed to parse lockfile/)) return null;
      const command = { "package-lock.json": "npm install", "pnpm-lock.yaml": "pnpm install", "yarn.lock": "yarn install" }[file] ?? "bun install";
      return { file, command, missing: line.includes("with an existing") ? "yes" : "no" };
    },
    title: "Berkas kunci paket tidak cocok",
    text: ({ file, missing }) => (missing === "yes" ? `Perintah npm ci memerlukan berkas ${file}, tetapi berkas itu tidak ada di repositori atau isinya rusak.` : `Isi berkas ${file} tidak sesuai dengan ${LOCK_FILES[file ?? ""]?.source ?? "package.json"}.`),
    fix: ({ file, command }) => `Jalankan perintah ${command} di komputer Anda, commit berkas ${file}, lalu push.`,
    action: go("open-run"),
  },
  {
    id: "npm-version-missing",
    source: "github",
    stage: 3,
    match: [
      { find: "npm error notarget No matching version found for ", re: /^npm error notarget No matching version found for (\S{1,200}@[^@]{1,100})\.$/ },
      { find: "ERR_PNPM_NO_MATCHING_VERSION", re: /^\s?ERR_PNPM_NO_MATCHING_VERSION\s{1,4}No matching version found for (\S{1,200}@\S{1,100})/ },
      { find: ": No matching version found for ", re: /^ {0,8}╰─▶ .{0,100}: No matching version found for (\S{1,200}@\S{1,100}) while fetching it from / },
      { find: 'error: No version matching "', re: /^error: No version matching "([^"]{1,100})" found for specifier "([^"]{1,200})" \(but package exists\)/ },
    ],
    // The version of a tool in deploy.json has its own rule.
    values: (found) => {
      if (hasLine(found, /^##\[error\]Bun \S{1,40} dari deploy\.json/)) return null;
      const [wanted = "", name] = found.groups;
      return { package: name === undefined ? wanted : `${name}@${wanted}` };
    },
    title: "Versi paket tidak ada",
    text: ({ package: name }) => `Tidak ada versi yang cocok untuk paket ${name} di registri.`,
    fix: "Ubah versinya di package.json ke versi yang sudah terbit, perbarui berkas kuncinya, lalu push.",
    action: go("open-run"),
  },
  {
    id: "npm-peer-conflict",
    source: "github",
    stage: 3,
    match: [{ find: "npm error ERESOLVE ", re: /^npm error ERESOLVE (?:unable to resolve dependency tree|could not resolve)/ }],
    values: (found) => {
      const { lines, at } = found;
      const line = lines.slice(at, at + 40).find((other) => /^npm error (?:peer|peerOptional) /.test(other)) ?? "";
      const [, peer = "", version = "", name = ""] = /^npm error \w{4,12} (@?[^@\s]{1,100})@"([^"]{1,100})" from (\S{1,150})/.exec(line) ?? [];
      return name === "" ? null : { package: name, peer, version };
    },
    title: "Versi paket npm saling bertentangan",
    text: ({ package: name, peer, version }) => `Paket ${name} memerlukan paket ${peer} versi ${version}, tetapi proyek ini memakai versi lain.`,
    fix: ({ peer }) => `Samakan versi paket ${peer} dan paket yang memerlukannya di package.json, jalankan npm install, commit package-lock.json, lalu push.`,
    action: go("open-run"),
  },
  {
    id: "package-private",
    source: "github",
    stage: 3,
    match: [
      { find: "npm error 404 ", re: /^npm error 404 {1,3}(?:The requested resource )?'(@?[^@'\s]{1,200})(?:@[^']{0,100})?' (?:could not be found or you do not have permission|is not in this registry)/ },
      { find: ", it could not be found in any version", re: /^ {0,8}- Root composer\.json requires (\S{1,200}), it could not be found in any version/ },
      { find: " is not in the npm registry, or you have no permission to fetch it.", re: /^(?: {0,8}help: )?(@?[^@'\s]{1,200}) is not in the npm registry, or you have no permission to fetch it\.$/ },
      { find: "could not read Username for ", re: /^(?:npm error |remote: )?fatal: could not read Username for 'https:\/\/(\S{1,100})': / },
    ],
    values: ({ groups: [name = ""], lines, at }) => {
      const line = lines[at] ?? "";
      return line.includes("could not read Username") ? { package: "", source: "git" } : { package: name, source: "registry" };
    },
    title: "Paket tidak ditemukan atau privat",
    text: ({ package: name, source }) =>
      source === "git"
        ? "Build mengambil repositori Git yang tidak ada atau bersifat privat, dan GitHub tidak memiliki izin untuk membacanya."
        : `${name ? `Paket ${name}` : "Satu paket"} tidak ada di registri, atau bersifat privat sehingga build tidak dapat mengunduhnya.`,
    fix: ({ source }) =>
      source === "git"
        ? "Periksa alamat repositorinya. Jika bersifat privat, simpan kodenya di repositori ini, yang juga harus privat, lalu push."
        : "Periksa ejaan namanya. Jika paket itu privat, simpan kodenya di repositori ini, yang juga harus privat, atau pakai paket lain, lalu push.",
    action: go("open-run"),
  },
  {
    id: "registry-unreachable",
    source: "github",
    stage: 3,
    match: [{ find: "npm error code E", re: /^npm error code (?:EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ERR_SOCKET_TIMEOUT)$/ }],
    // Another registry can have a wrong address.
    values: (found) => {
      const { lines, at } = found;
      return lastLine(found, NOT_NPM_RE) < at && lines.slice(at, at + 12).some((line) => /^npm error .{0,60}\bhttps:\/\/registry\.npmjs\.org\//.test(line)) ? {} : null;
    },
    title: "Registri npm tidak dapat dihubungi",
    text: "GitHub tidak dapat mengunduh paket dari registri npm karena gangguan jaringan. Penyebabnya bukan proyek ini.",
    fix: "Jalankan ulang build-nya. Jika terjadi lagi, tunggu sampai gangguan di registri npm selesai.",
    action: go("open-run"),
  },
  {
    id: "python-not-set",
    source: "github",
    stage: 3,
    match: [{ find: "error: externally-managed-environment", re: /^error: externally-managed-environment$/ }],
    values: (found) => (isGotOver(found, /^error: externally-managed-environment$/) ? null : {}),
    title: "Versi Python belum ditulis",
    text: "Build memakai Python bawaan sistem GitHub, yang tidak mengizinkan pip memasang paket.",
    fix: 'Tulis versi Python di deploy.json, misalnya "python": "3.12", agar build memakai Python tersendiri, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "composer-dev-package",
    source: "github",
    stage: 3,
    match: [{ find: 'Class "', re: /^ {0,8}Class "([\w\\]{1,200})" not found\s*$/ }],
    // The app is started without the packages of require-dev, and one of its files still names a class of them.
    values: (found) => {
      const [name = ""] = found.groups;
      if (name.startsWith("App\\") || !hasLine(found, /^Script @php artisan package:discover .{0,60}returned with error code/) || !hasLine(found, /\bcomposer (?:install|update)\b.{0,300} --no-dev\b/)) return null;
      return isGotOver(found, /^ {0,8}Class "/) ? null : { class: name };
    },
    title: "Paket pengembangan dipakai oleh aplikasi",
    text: ({ class: name }) => `Laravel memuat kelas ${name}, tetapi paketnya tidak terpasang, karena build memasang paket tanpa bagian "require-dev".`,
    fix: 'Pindahkan paket itu dari "require-dev" ke "require" di composer.json, atau muat kelas itu hanya di komputer pengembangan, lalu push.',
    action: go("open-run"),
  },
  {
    id: "python-package-missing",
    source: "github",
    stage: 3,
    match: [{ find: "ERROR: No matching distribution found for ", re: /^ERROR: No matching distribution found for (.{1,200})$/ }],
    // With a broken connection pip says the same.
    values: (found) => {
      if (hasLine(found, /^WARNING: Retrying \(/)) return null;
      return { package: found.groups[0] ?? "", versions: (found.lines[found.at - 1] ?? "").endsWith("(from versions: none)") ? "no" : "yes" };
    },
    title: "Paket Python tidak ditemukan",
    text: ({ package: name, versions }) =>
      versions === "no" ? `pip tidak menemukan satu versi pun dari paket ${name} yang dapat dipasang di Linux dengan versi Python ini.` : `pip tidak menemukan paket ${name} untuk versi Python yang dipakai.`,
    fix: ({ versions }) =>
      versions === "no"
        ? "Periksa ejaan namanya. Jika paket itu hanya dibuat untuk Windows atau macOS, hapus barisnya dari requirements.txt, lalu push."
        : 'Periksa nama dan versi paket itu di requirements.txt, atau ubah "python" di deploy.json jika paketnya memerlukan versi lain, lalu push.',
    action: go("open-run"),
  },
  {
    id: "python-package-build",
    source: "github",
    stage: 3,
    match: [
      { find: "error: metadata-generation-failed", re: /^error: metadata-generation-failed$/ },
      { find: " to build wheel did not run successfully.", re: /^× Getting requirements to build wheel did not run successfully\.$/ },
      { find: "ERROR: Failed building wheel for ", re: /^ {0,4}ERROR: Failed building wheel for \S{1,200}$/ },
      { find: "' when getting requirements to build wheel", re: /^ERROR: Failed to build '[^']{1,200}' when getting requirements to build wheel$/ },
    ],
    show: buildProblem,
    // The package is the last one that pip began with.
    values: ({ lines, at, from }) => {
      for (let i = at; i >= from; i--) {
        const name = /^(?:Collecting|ERROR: Failed building wheel for|  ERROR: Failed building wheel for) ([^\s(]{1,200})/.exec(lines[i] ?? "")?.[1];
        if (name !== undefined) return { package: name };
      }
      return null;
    },
    title: "Paket Python gagal dibangun",
    text: ({ package: name }) => `Paket ${name} tidak memiliki versi jadi untuk Python ini, dan pembangunannya dari kode sumber gagal.`,
    fix: ({ package: name = "" }) =>
      /^mysqlclient\b/i.test(name)
        ? "Pakai PyMySQL sebagai pengganti mysqlclient, karena PyMySQL tidak perlu dibangun, lalu push."
        : 'Pakai versi atau varian paket yang sudah jadi (misalnya psycopg2-binary, bukan psycopg2), atau ubah "python" di deploy.json, lalu push.',
    action: go("open-run"),
  },

  // 4. Build
  {
    id: "out-of-memory",
    source: "github",
    stage: 4,
    first: true,
    match: [
      { find: "JavaScript heap out of memory", re: /^FATAL ERROR: .{1,150} - JavaScript heap out of memory/ },
      { find: "(signal: 9, SIGKILL: kill)", re: /^ {0,8}process didn't exit successfully: `.{1,1900}\(signal: 9, SIGKILL: kill\)$/ },
    ],
    values: ({ lines, at }) => ({ tool: lines[at]?.startsWith("FATAL") ? "Node" : "Rust" }),
    title: "RAM habis saat build",
    text: ({ tool }) => (tool === "Node" ? "Node berhenti karena mencapai batas RAM-nya saat build." : "Kompilator Rust dihentikan sistem karena RAM habis saat build."),
    fix: ({ tool }) =>
      tool === "Node"
        ? 'Naikkan batasnya di "build" pada deploy.json, misalnya NODE_OPTIONS=--max-old-space-size=6144 npm run build, lalu push.'
        : 'Kurangi jumlah pekerjaan bersamaan di "build" pada deploy.json, misalnya cargo build --release -j 2, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "typescript-error",
    source: "github",
    stage: 4,
    match: [
      { find: "error TS", re: /^([^\s():][^():]{0,300}\.[cm]?tsx?)(?:\((\d{1,7}),\d{1,7}\):|:(\d{1,7}):\d{1,7} -) error (TS\d{1,6}):/ },
      // Next.js up to 15; the file is in the line before.
      { find: "Type error: ", re: /^Type error: \S/ },
    ],
    values: ({ groups: [file, line, other, code = ""], lines, at }) => {
      if (file !== undefined) return isPackageName(TS_MODULE_RE.exec(lines[at] ?? "")?.[1] ?? "") ? null : { file, line: line ?? other ?? "", code };
      const place = /^\.\/([^\s():][^():]{0,300}\.[cm]?tsx?):(\d{1,7}):\d{1,7}$/.exec(lines[at - 1] ?? "");
      return place === null ? null : { file: place[1] ?? "", line: place[2] ?? "", code };
    },
    title: "Kesalahan TypeScript",
    text: ({ file, line, code }) => `Pemeriksaan tipe gagal di berkas ${file} baris ${line}${code ? ` (${code})` : ""}.`,
    fix: "Perbaiki baris itu, jalankan build di komputer Anda untuk memastikan tidak ada kesalahan lain, lalu push.",
    action: go("open-run"),
  },
  {
    id: "module-not-found",
    source: "github",
    stage: 4,
    match: [
      { find: "Cannot find module '", re: /^(?:Uncaught )?Error: Cannot find module '([^']{1,300})'/ },
      { find: "Cannot find package '", re: /^Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find package '([^']{1,300})'/ },
      { find: ". npm has a bug related to optional dependencies", re: /^Error: Cannot find module (@rollup\/rollup-linux-[\w-]{1,60})\. npm has a bug related to optional dependencies/ },
      { find: "Error: Cannot find native binding. ", re: /^Error: Cannot find native binding\. npm has a bug related to optional dependencies/ },
      { find: "[UNRESOLVED_IMPORT] ", re: /^\[UNRESOLVED_IMPORT\] (?:Error: )?Could not resolve '([^']{1,300})' in / },
      { find: " failed to resolve import ", re: /^(?:Error: )?\[vite\]: \w{1,20} failed to resolve import "([^"]{1,300})" from "/ },
      { find: 'Could not resolve "', re: /^Could not resolve "([^"]{1,300})" from "[^"]{1,300}"$/ },
      { find: "Module not found: Can't resolve '", re: /^(?:Error: )?Module not found: Can't resolve '([^']{1,300})'/ },
      { find: "[ERROR] Could not resolve ", re: /^✘ \[ERROR\] Could not resolve "([^"]{1,300})"/ },
      { find: "error: Could not resolve: ", re: /^error: Could not resolve: "([^"]{1,300})"/ },
      { find: "no required module provides package ", re: /^\S{1,300}: no required module provides package ([^\s;]{1,300}); to add it:/ },
      { find: "ModuleNotFoundError: No module named ", re: /^ModuleNotFoundError: No module named '([^']{1,300})'/ },
      { find: "error TS2307: ", re: TS_MODULE_RE },
    ],
    // pip builds packages in a folder of its own; what is missing there is not missing in the project.
    values: (found) => {
      if (hasLine(found, /[/]pip-build-env-/) || lastLine(found, LINT_RE) > found.at || wentOn(found)) return null;
      // Rolldown and others that are made with NAPI-RS: the name is in the cause below the message.
      const cause = found.lines.slice(found.at, found.at + 40).find((line) => /^ {0,8}\[cause\]: Error: Cannot find module '/.test(line)) ?? "";
      const [name = /'(@?[\w./-]{1,100}-linux-[\w-]{1,40})'/.exec(cause)?.[1] ?? ""] = found.groups;
      if (name === "" || (TS_MODULE_RE.test(found.lines[found.at] ?? "") && !isPackageName(name))) return null;
      if (found.groups[0] === undefined) return { module: name, kind: "native" };
      if (NATIVE_RE.test(name)) return { module: name, kind: "native" };
      // Other files in a package: it is broken, or was not built. Nobody has to add them to the project.
      return /\.node$|(?:^|\/)node_modules\//.test(name) ? null : moduleValues(name, found.lines[found.at] ?? "");
    },
    title: "Modul atau berkas tidak ditemukan",
    text: ({ module, kind }) =>
      kind === "native"
        ? `Build memerlukan ${module}, bagian untuk Linux dari sebuah paket, tetapi bagian itu tidak ikut terpasang.`
        : kind === "file"
          ? `Build memerlukan berkas ${module}, tetapi berkas itu tidak ada.`
          : `Build memerlukan modul ${module}, tetapi modul itu tidak terpasang.`,
    fix: (values) => {
      if (values.kind === "native") return "Hal ini terjadi jika berkas kunci paket dibuat di macOS atau Windows. Hapus folder node_modules dan berkas kunci paket di komputer Anda, pasang ulang paketnya, commit berkas kunci yang baru, lalu push.";
      if (values.kind === "file") return "Periksa ejaan serta huruf besar dan kecil pada nama berkas itu, pastikan berkasnya sudah di-commit, lalu push.";
      if (values.kind === "python") return pythonFix(values);
      return "Tambahkan paket itu ke daftar paket proyek (misalnya package.json atau go.mod), commit, lalu push.";
    },
    action: go("open-run"),
  },
  {
    id: "script-missing",
    source: "github",
    stage: 4,
    match: [
      { find: 'npm error Missing script: "', re: /^npm error Missing script: "([^"]{1,100})"$/ },
      { find: "ERR_PNPM_NO_SCRIPT", re: /^\s?ERR_PNPM_NO_SCRIPT\s{1,4}Missing script: (\S{1,100})$/ },
      { find: 'error Command "', re: /^error Command "([^"]{1,100})" not found\.$/ },
    ],
    values: (found) => (lastLine(found, NOT_NPM_RE) > found.at ? null : { script: found.groups[0] ?? "" }),
    title: "Skrip tidak ada di package.json",
    text: ({ script }) => `Build menjalankan skrip ${script}, tetapi skrip itu tidak ada di package.json.`,
    fix: 'Jika skrip itu tidak diperlukan, hapus perintahnya dari "build" di deploy.json. Jika diperlukan, tambahkan ke "scripts" di package.json. Setelah itu push.',
    action: go("edit-manifest"),
  },
  {
    id: "lint-failed",
    source: "github",
    stage: 4,
    match: [
      { find: " problem", re: /^✖ \d{1,7} problems? \((\d{1,7}) errors?, / },
      { find: "ESLint found too many warnings", re: /^ESLint found too many warnings \(maximum: \d{1,7}\)\.$/ },
      { find: "Treating warnings as errors because process.env.CI = true.", re: /^Treating warnings as errors because process\.env\.CI = true\.$/ },
      // Next.js up to 15, after "Failed to compile."; with only warnings the build goes on.
      { find: "Need to disable some ESLint rules?", re: /^info {1,2}- Need to disable some ESLint rules\?/ },
    ],
    values: (found) => {
      const [count = ""] = found.groups;
      const line = found.lines[found.at] ?? "";
      // Create React App says after it that it could not compile.
      if (count === "0" || isGotOver(found, line.startsWith("Treating") ? /^Failed to compile\.$/ : LINT_RE)) return null;
      const problem = found.lines.slice(Math.max(found.at - 60, found.from), found.at).findLast((other) => LINT_LINE_RE.test(other)) ?? "";
      if (count !== "" && !/^(?:error|warning)$/.test(LINT_LINE_RE.exec(problem)?.[1] ?? "")) return null;
      if (line.startsWith("info")) return lastLine(found, /^Failed to compile\.$/) !== -1 && hasLine(found, NEXT_LINT_RE) ? { count: "", kind: "errors" } : null;
      return { count, kind: line.startsWith("Treating") ? "react" : count === "" ? "warnings" : "errors" };
    },
    show: (found) => {
      if (found.lines[found.at]?.startsWith("Treating")) return found.at;
      return firstLine(found, found.lines[found.at]?.startsWith("info") ? NEXT_LINT_RE : found.groups[0] === undefined ? /^ {1,8}\d{1,7}:\d{1,7} {1,8}warning {2}/ : /^ {1,8}\d{1,7}:\d{1,7} {1,8}error {2}/, found.at);
    },
    title: "Pemeriksaan ESLint gagal",
    text: ({ count, kind }) =>
      kind === "react"
        ? "Create React App menganggap setiap peringatan sebagai kesalahan saat build di GitHub, dan kode ini masih memiliki peringatan."
        : kind === "warnings"
          ? "ESLint menemukan lebih banyak peringatan daripada yang diizinkan oleh perintahnya, sehingga build dihentikan."
          : `ESLint menemukan ${count ? `${count} kesalahan` : "kesalahan"} di dalam kode, sehingga build dihentikan.`,
    fix: ({ kind }) =>
      kind === "react"
        ? 'Perbaiki baris yang tercantum di log. Jika peringatannya boleh diabaikan, tulis CI=false npm run build di "build" pada deploy.json. Setelah itu push.'
        : "Perbaiki baris yang tercantum di log, periksa dengan menjalankan ESLint di komputer Anda, lalu push.",
    action: go("open-run"),
  },
  {
    id: "go-compile-error",
    source: "github",
    stage: 4,
    match: [{ find: ".go:", re: /^(?:\.\/)?([\w./-]{1,200}\.go):(\d{1,7}):\d{1,7}: (?!missing go\.sum|no required module|package |pattern |import cycle|use of internal)\S/ }],
    // go vet and other tools write their remarks in the same form; those of the compiler have "# <package>" above them, or "./".
    values: (found) => {
      const { groups: [file = "", line = ""], lines, at } = found;
      if (isGotOver(found, /^(?:\.\/)?[\w./-]{1,200}\.go:\d{1,7}:\d{1,7}: /)) return null;
      const above = lines.slice(Math.max(at - 12, 0), at).findLast((other) => other.startsWith("# ")) ?? "";
      return above.startsWith("# [") || !(above !== "" || lines[at]?.startsWith("./")) ? null : { file, line };
    },
    title: "Kesalahan kode Go",
    text: ({ file, line }) => `Go tidak dapat mengompilasi berkas ${file} baris ${line}.`,
    // Tests are not a part of the program that go build makes.
    fix: ({ file = "" }) => `Perbaiki baris itu dan baris lain yang tercantum di log, jalankan ${file.endsWith("_test.go") ? "go vet ./..." : "go build"} di komputer Anda, lalu push.`,
    action: go("open-run"),
  },
  {
    id: "module-type",
    source: "both",
    stage: 4,
    match: [{ find: " is not defined in ES module scope", re: /^(?:\[[^\]]{1,60}\] )?(?:Uncaught )?ReferenceError: (require|module|exports|__dirname|__filename) is not defined in ES module scope/ }],
    needs: (facts) => facts.error === null || hasStopped(facts),
    values: (found) => {
      const { groups: [name = ""], lines, at, facts } = found;
      const own = / is not defined in ES module scope/;
      if (facts.error === null ? isGotOver(found, own) : !isFinal(found, own)) return null;
      // Node writes the place above the message, and other tools only in the lines below it.
      const above = lines.slice(Math.max(at - 6, 0), at).findLast((line) => /^file:\/\/\/\S{1,300}:\d{1,7}$/.test(line)) ?? "";
      const below = lines.slice(at + 1, at + 6).find((line) => /^ {4,8}at .{0,200}file:\/\/\//.test(line)) ?? "";
      const file = /file:\/\/(\/[^\s:?]{1,300})/.exec(above || below)?.[1] ?? "";
      // For a .mjs file, or a module that a tool made of another one, package.json is not the reason.
      const isPackage = lines.slice(at + 1, at + 4).some((line) => /^This file is being treated as an ES module because .{1,1500} contains "type": "module"/.test(line));
      return { name, file: insideRelease(file), kind: isPackage ? "package" : "module" };
    },
    title: "Jenis modul JavaScript tidak cocok",
    text: ({ name, file, kind }) => `${file ? `Berkas ${file}` : "Satu berkas"} memakai ${name}, yang tidak ada di ${kind === "package" ? 'sana karena package.json memuat "type": "module"' : "dalam modul ES"}.`,
    fix: ({ name = "", kind }) =>
      name.startsWith("__")
        ? `Ganti ${name} dengan import.meta.${name === "__dirname" ? "dirname" : "filename"}, lalu push.`
        : kind === "package"
          ? 'Ganti akhiran nama berkas itu dari "js" menjadi "cjs", juga di tempat yang memanggilnya, atau tulis ulang dengan import dan export, lalu push.'
          : "Tulis ulang bagian itu dengan import dan export, lalu push.",
    action: go("open-run"),
  },
  {
    id: "build-variable-missing",
    source: "github",
    stage: 4,
    match: [
      { find: "KeyError: '", re: /^KeyError: '([A-Z][A-Z0-9_]{1,60})'$/ },
      { find: "PrismaConfigEnvError: ", re: /\bPrismaConfigEnvError: Cannot resolve environment variable: (\w{1,60})/ },
      { find: "Environment variable not found: ", re: /^(?:error|Error): Environment variable not found: (\w{1,60})\.$/ },
    ],
    values: (found) => {
      const [name = ""] = found.groups;
      if (isGotOver(found, /\bKeyError: '|Cannot resolve environment variable: |Environment variable not found: /) || (found.lines[found.at]?.startsWith("KeyError") && !isFromEnvironment(found))) return null;
      return { name, kind: name === "DATABASE_URL" && hasLine(found, MIGRATE_RE) ? "migration" : "value" };
    },
    title: "Variabel tidak ada saat build",
    text: ({ name }) => `Build memerlukan variabel ${name}. Isi halaman Variabel hanya ada di server, tidak di GitHub saat build.`,
    fix: ({ name, kind }) =>
      kind === "migration"
        ? 'Pindahkan migrasi dari "build" ke "release" di deploy.json. Perintah itu dijalankan di server, yang memiliki variabelnya. Setelah itu push.'
        : `Tulis nilai contoh di depan perintahnya di "build" pada deploy.json, misalnya ${name}=${name === "DATABASE_URL" ? "postgresql://contoh:contoh@localhost/contoh" : "contoh"}, bukan nilai yang sebenarnya, karena berkas itu ada di repositori. Setelah itu push.`,
    action: go("edit-manifest"),
  },
  {
    id: "database-in-build",
    source: "github",
    stage: 4,
    match: [
      { find: "connect ECONNREFUSED ", re: /^(?!\[ioredis\] Unhandled ).*\bconnect ECONNREFUSED \S{1,60}:(5432|3306|6379|27017)\b/ },
      { find: "connection to server at ", re: /\bconnection to server at "[^"]{1,253}"(?: \([^)]{1,60}\))?, port (\d{1,5}) failed: {0,8}(?:Connection refused)?\s*$/ },
      { find: "] Connection refused", re: /\bSQLSTATE\[HY000\] \[2002\] Connection refused/ },
      { find: "Error: P1001: ", re: /^Error: P1001: Can't reach database server at / },
    ],
    // Tests that need a database are another matter: they fail as tests.
    values: (found) => {
      if (isGotOver(found, NO_DATABASE_RE) || hasLine(found, TEST_SUMMARY_RE)) return null;
      const port = found.groups[0] ?? /:(\d{1,5})`?$/.exec(found.lines[found.at]?.trim() ?? "")?.[1] ?? "";
      const isPage = hasLine(found, PAGE_FAILED_RE);
      if (isPage && !isPageError(found, NO_DATABASE_RE)) return null;
      const kind = isPage ? "page" : hasLine(found, MIGRATE_RE) ? "migration" : "other";
      return { database: DATABASE_PORTS[port] ?? "", kind };
    },
    title: "Build memerlukan database",
    text: ({ database, kind }) =>
      `${kind === "page" ? "Next.js membuat halaman saat build, dan halaman itu menghubungi" : "Build menghubungi"} ${database || "database"}, tetapi tidak ada database di GitHub saat build. Database aplikasi berada di server.`,
    // The folder of a version belongs to root: a release command changes the database, and cannot make files there.
    fix: ({ kind }) =>
      kind === "page"
        ? 'Buat halaman itu saat dibuka, bukan saat build: di App Router, tulis export const dynamic = "force-dynamic" pada berkas halamannya; di Pages Router, pakai getServerSideProps sebagai pengganti getStaticProps. Setelah itu push.'
        : `Pindahkan ${kind === "migration" ? "migrasi" : "perintah yang hanya mengubah isi database, seperti migrasi,"} dari "build" ke "release" di deploy.json. Perintah itu dijalankan di server sebelum versi baru dinyalakan.${kind === "migration" ? "" : ' Perintah yang menghasilkan berkas harus tetap di "build" dan berjalan tanpa database.'} Setelah itu push.`,
    action: ({ kind }) => ({ kind: kind === "page" ? "open-run" : "edit-manifest", value: null, manager: false }),
  },
  {
    id: "webpack-openssl",
    source: "github",
    stage: 4,
    match: [{ find: "error:0308010C:digital envelope routines::unsupported", re: /^(?:Uncaught )?Error: error:0308010C:digital envelope routines::unsupported/ }],
    values: (found) => (isGotOver(found, /0308010C/) ? null : {}),
    title: "Versi webpack terlalu lama",
    text: "Alat build ini memakai webpack 4 atau yang lebih lama, yang tidak berjalan di Node versi 17 ke atas.",
    fix: "Perbarui webpack ke versi 5, atau perbarui alat yang memuatnya, misalnya react-scripts ke versi 5, lalu push.",
    action: go("open-run"),
  },
  {
    id: "tests-failed",
    source: "github",
    stage: 4,
    match: [
      { find: " failed", re: /^ {0,8}Tests:? {1,12}(\d{1,7}) failed\b/ },
      { find: " failed", re: /^ {0,8}Test Files {1,4}(\d{1,7}) failed\b/ },
      { find: " fail ", re: /^(?:ℹ|#) fail ([1-9]\d{0,6})$/ },
      { find: " failed", re: /^(?:={3,80} )?(\d{1,7}) failed(?:, \d{1,7} \w{1,12}){0,6} in \d[\d.:]{0,12}s/ },
      { find: "--- FAIL: ", re: /^--- FAIL: \S{1,300} \(/ },
      { find: "test result: FAILED. ", re: /^test result: FAILED\. \d{1,7} passed; (\d{1,7}) failed;/ },
      { find: ", Failures: ", re: /^Tests: \d{1,7}, Assertions: \d{1,7},(?: \w{1,20}: \d{1,7},){0,6} Failures: (\d{1,7})/ },
    ],
    values: ({ groups: [count = ""] }) => ({ count }),
    show: (found) => firstLine(found, /^(?: FAIL |FAIL |FAILED |--- FAIL: |not ok |✖ |  × |test \S{1,300} \.\.\. FAILED|\d{1,4}\) )/, found.at),
    title: "Tes gagal",
    text: ({ count }) => `${count ? `${count} tes` : "Satu tes atau lebih"} tidak lolos, sehingga build dihentikan.`,
    fix: "Jalankan tes di komputer Anda, perbaiki yang gagal, lalu push.",
    action: go("open-run"),
  },
  {
    id: "command-not-found",
    source: "github",
    stage: 4,
    match: [
      { find: ": command not found", re: /^(?:\S{0,200}: line \d{1,6}|bash|\/bin\/bash): (?:line \d{1,6}: )?([\w.+-]{1,60}): command not found$/ },
      { find: ": not found", re: /^(?:sh|\/bin\/sh): \d{1,6}: ([\w.+-]{1,60}): not found$/ },
    ],
    // Scripts often try a command that may be missing; 127 says that this one was needed.
    values: (found) => (hasLine(found, /^##\[error\]Process completed with exit code 127\.$/) ? { command: found.groups[0] ?? "" } : null),
    title: "Perintah tidak ditemukan saat build",
    text: ({ command }) => `Build menjalankan perintah ${command}, tetapi perintah itu tidak terpasang.`,
    fix: 'Pasang alat itu lebih dahulu di "build" pada deploy.json. Jika alatnya termasuk devDependencies, jangan memakai --omit=dev sebelum build selesai, lalu push.',
    action: go("edit-manifest"),
  },
  {
    // Not found in the log: diagnose() decides it by facts.timedOut.
    id: "build-timeout",
    source: "github",
    stage: 4,
    first: true,
    match: [],
    title: "Waktu build habis",
    text: "Build belum selesai setelah 30 menit, sehingga dihentikan oleh GitHub.",
    fix: "Periksa langkah yang terakhir berjalan: perintah yang tidak pernah selesai, seperti server pengembangan, harus dikeluarkan dari build. Setelah itu push.",
    action: go("open-run"),
  },
  {
    id: "disk-full",
    source: "both",
    stage: 4,
    first: true,
    match: [
      { find: "o space left on device", re: /(?:ENOSPC: no|: No|: no) space left on device/ },
      { error: /: (?:No|no) space left on device|ENOSPC: no space left on device/ },
      // What tar says when only a part of a file still fits.
      { error: /^tar: [^\n]{1,300}: Wrote only \d{1,12} of \d{1,12} bytes$/m },
    ],
    // Tests can be about a full disk, and have it in their names and messages.
    values: (found) => (hasLine(found, TEST_SUMMARY_RE) ? null : { where: found.facts.error === null ? "build" : "server" }),
    title: "Disk penuh",
    text: ({ where }) => (where === "server" ? "Disk server penuh, sehingga berkas versi baru tidak dapat ditulis." : "Ruang disk di GitHub habis, sehingga build tidak dapat menulis berkas."),
    fix: ({ where }) =>
      where === "server" ? "Disk server perlu dikosongkan atau diperbesar oleh pengelola server. Setelah itu jalankan ulang deployment." : "Kecilkan isi build dan paketnya, atau hapus berkas sementara di antara langkah-langkahnya, lalu push.",
    action: ({ where }) => (where === "server" ? { kind: "disk", value: null, manager: true } : { kind: "open-run", value: null, manager: false }),
  },

  // 5. Package
  {
    id: "package-path-missing",
    source: "github",
    stage: 5,
    match: [{ find: '##[error]path "', re: /^##\[error\]path "(.{1,300})" di package tidak ada setelah build$/ }],
    values: ({ groups: [path = ""] }) => ({ path }),
    title: "Berkas untuk paket tidak ada",
    text: ({ path }) => `deploy.json menyebut berkas atau folder ${path} di "package", tetapi build tidak menghasilkannya.`,
    fix: 'Samakan "package" di deploy.json dengan folder hasil build yang sebenarnya, lalu push.',
    action: go("edit-manifest"),
  },

  // 6. Refused by the server
  {
    id: "variables-missing",
    source: "server",
    stage: 6,
    match: [{ error: /^env belum diisi: (.{1,2000}) \(sudo shiplite env / }],
    values: ({ groups: [names = ""] }) => ({ names }),
    title: "Variabel belum diisi",
    text: ({ names }) => `Aplikasi ini memerlukan nilai untuk variabel ${names}.`,
    fix: "Isi variabel itu di halaman Variabel, lalu jalankan ulang deployment.",
    action: ({ names = "" }) => ({ kind: "variables", value: names, manager: false }),
  },
  {
    id: "runtime-missing",
    source: "server",
    stage: 6,
    match: [{ error: /^server belum (?:punya|memiliki) ([\w.]{1,20} \d[\d.]{0,10})\. Jalankan: sudo shiplite runtime add / }],
    values: ({ groups: [runtime = ""] }) => ({ runtime }),
    title: "Bahasa belum terpasang di server",
    text: ({ runtime }) => `deploy.json meminta ${runtime}, tetapi versi itu belum terpasang di server.`,
    fix: ({ runtime }) => `Pasang ${runtime} di halaman Runtime, lalu jalankan ulang deployment.`,
    action: ({ runtime = "" }) => ({ kind: "runtime", value: runtime, manager: true }),
  },
  {
    id: "domain-or-port-taken",
    source: "server",
    stage: 6,
    match: [{ error: /^bentrok dengan (?:app|aplikasi) lain:\n {2}- (domain|port|alamat) (\S{1,500}) (?:sudah dipakai|tidak dapat dipakai, karena domain itu)/ }],
    values: ({ groups: [what = "", which = ""] }) => ({ what, [what]: which }),
    title: "Domain atau port sudah dipakai",
    text: (values) => `${values.what === "port" ? `Port ${values.port}` : values.what === "alamat" ? `Alamat ${values.alamat}` : `Domain ${values.domain}`} sudah dipakai di server ini.`,
    fix: ({ what }) => (what === "alamat" ? 'Pakai awalan lain di "paths" pada deploy.json, atau lepaskan alamat itu dari aplikasi yang memakainya, lalu push.' : what === "port" ? 'Ubah "port" di deploy.json ke nomor lain, lalu push.' : 'Pakai domain lain di "domains" pada deploy.json, atau lepaskan domain itu dari aplikasi yang memakainya, lalu push.'),
    action: go("edit-manifest"),
  },
  {
    id: "manifest-name-other",
    source: "server",
    stage: 6,
    match: [{ error: /^deploy\.json berisi name "([^"]{1,31})", padahal (?:key deploy|kunci deployment) ini untuk (?:app|aplikasi) "([^"]{1,31})"/ }],
    values: ({ groups: [found = "", app = ""] }) => ({ found, app }),
    title: "Nama aplikasi di deploy.json berbeda",
    text: ({ found, app }) => `deploy.json memakai nama ${found}, sedangkan repositori ini terhubung ke aplikasi ${app}.`,
    fix: ({ app }) => `Ubah "name" di deploy.json menjadi "${app}", lalu push.`,
    action: go("edit-manifest"),
  },
  {
    id: "shared-folder-shipped",
    source: "server",
    stage: 6,
    match: [
      { error: /^folder "([^"]{1,100})" ada di paket, padahal itu folder shared \(data\)\. Hapus "([^\n]{1,300})" dari repositori/ },
      { error: /^"([^"]{1,100})" di paket bukan folder biasa, padahal itu folder shared \(data\)/ },
    ],
    values: ({ groups: [folder = "", file = folder] }) => ({ folder, file }),
    title: "Folder data ikut di dalam paket",
    text: ({ folder, file }) => `Folder ${folder} menyimpan data aplikasi di server, tetapi paket juga membawa berkas ${file}.`,
    fix: ({ folder, file }) => `Keluarkan berkas ${file} dari repositori atau hasil build, dan simpan berkas bawaan aplikasi di folder selain ${folder}, lalu push.`,
    action: go("edit-manifest"),
  },
  {
    id: "entry-file-missing",
    source: "server",
    stage: 6,
    match: [
      { error: /^file \S{1,40} "([^"]{1,300})" (tidak) (?:ada di paket \((?:cek|periksa) "package"|(?:bisa|dapat) dijalankan \(bukan file executable)/ },
      { error: /^file \S{1,40} "([^"]{1,300})" tidak (?:bisa|dapat) dijalankan user / },
      { error: /^(tidak) ada (\S{1,300}\/index\.(?:html|php)) di paket$/ },
    ],
    values: ({ groups: [first = "", second] }) => {
      const file = first === "tidak" ? (second ?? "") : first;
      return { file: file.replace(/^\.\//, ""), reason: second === undefined ? "mode" : "missing" };
    },
    title: "Berkas utama tidak dapat dipakai",
    text: ({ file, reason }) =>
      reason === "mode" ? `Server memerlukan berkas ${file}, tetapi izin berkas itu tidak mengizinkannya dijalankan.` : `Server memerlukan berkas ${file}, tetapi berkas itu tidak ada di paket.`,
    fix: ({ reason }) =>
      reason === "mode"
        ? 'Tambahkan perintah chmod 755 untuk berkas itu di akhir "build" pada deploy.json, lalu push.'
        : 'Pastikan build menghasilkan berkas itu, dan "package" di deploy.json memuatnya, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "disk-quota",
    source: "server",
    stage: 6,
    match: [{ error: /^jatah disk habis: terpakai \d{1,12} MB dari jatah (\d{1,12}) MB/ }],
    values: ({ groups: [limit = ""] }) => ({ limit }),
    title: "Jatah disk ruang ini habis",
    text: ({ limit }) => `Aplikasi, database, dan data di ruang ini sudah memenuhi jatah ${limit} MB.`,
    fix: "Hapus berkas atau data yang pasti tidak diperlukan lagi, atau tambah jatah disk ruang ini, lalu jalankan ulang deployment. Jatah disk diatur oleh pengelola server.",
    action: go("disk", { manager: true }),
  },
  {
    id: "dns-conflict",
    source: "server",
    stage: 6,
    match: [{ error: /^DNS ditolak:\n {2}- ([^\s:]{1,253}): [^\n]{1,1000}; hapus atau ubah (?:dulu|terlebih dahulu) di Cloudflare/ }],
    values: ({ groups: [domain = ""] }) => ({ domain }),
    title: "Catatan DNS sudah dipakai",
    text: ({ domain }) => `Di Cloudflare sudah ada catatan DNS untuk ${domain} yang tidak dibuat Shiplite, sehingga tidak ditimpa.`,
    fix: "Periksa di Cloudflare untuk apa catatan itu dipakai. Jika memang tidak diperlukan lagi, ubah atau hapus catatan itu, lalu jalankan ulang deployment. Jika masih dipakai, pilih domain lain di deploy.json.",
    action: go("domains"),
  },
  {
    id: "package-too-large",
    source: "server",
    stage: 6,
    match: [{ error: /^paket lebih dari 1 GB$/ }],
    title: "Paket terlalu besar",
    text: "Ukuran paket melebihi 1 GB, batas yang diterima server.",
    fix: 'Keluarkan berkas yang tidak diperlukan saat aplikasi berjalan dari "package" di deploy.json, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "app-busy",
    source: "server",
    stage: 6,
    match: [{ error: /^(?:deploy lain untuk app ini sedang berjalan|deployment lain untuk aplikasi ini sedang berjalan|(?:app|aplikasi) sedang di-deploy|(?:app|aplikasi) sedang dikerjakan \([a-z]{1,20}\)); coba lagi nanti$/ }],
    title: "Pekerjaan lain masih berjalan",
    text: "Pekerjaan lain untuk aplikasi ini masih berjalan, sehingga deployment ini tidak dimulai.",
    fix: "Tunggu sampai pekerjaan itu selesai, lalu jalankan ulang deployment.",
    action: go("open-run"),
  },

  // 7. The release command
  {
    id: "release-command-failed",
    source: "server",
    stage: 7,
    match: [{ error: RELEASE_ERROR }],
    values: (found) => {
      const command = releaseCommand(found);
      return isMigration(command) ? null : { command, code: found.groups[0] ?? "" };
    },
    show: (found) => firstLine(found, PROBLEM_RE, found.at),
    title: "Perintah release gagal",
    text: ({ command, code }) => `Perintah ${command} berhenti dengan kode ${code}, sehingga versi baru tidak dipasang.`,
    fix: 'Baca keluaran perintah itu, perbaiki penyebabnya atau "release" di deploy.json, lalu push.',
    action: go("open-run"),
  },
  {
    id: "table-exists",
    source: "server",
    stage: 7,
    match: [
      { find: '" already exists', re: /(?<! of )\brelation "([^"]{1,100})" already exists/ },
      { find: "' already exists", re: /\bTable '([^']{1,130})' already exists/ },
    ],
    needs: ({ error }) => RELEASE_ERROR.test(error ?? ""),
    values: (found) => (isFinal(found, /\b(?:relation "|Table ').{1,130} already exists/) ? { table: tableOf(found) } : null),
    title: "Tabel sudah ada di database",
    text: ({ table }) => `Migrasi hendak membuat tabel ${table}, tetapi tabel ${table} sudah ada di database.`,
    fix: "Jangan menghapus tabel itu, karena dapat berisi data. Catat migrasinya sebagai sudah dijalankan, atau ubah migrasi itu agar melewati tabel yang sudah ada, lalu push.",
    action: go("open-run"),
  },
  {
    id: "migration-failed",
    source: "server",
    stage: 7,
    match: [{ error: RELEASE_ERROR }],
    values: (found) => {
      const command = releaseCommand(found);
      return isMigration(command) ? { command } : null;
    },
    show: (found) => firstLine(found, PROBLEM_RE, found.at),
    title: "Migrasi database gagal",
    text: ({ command }) => `Perintah ${command} gagal, sehingga versi baru tidak dipasang.`,
    fix: "Baca pesan database di log, perbaiki berkas migrasinya, lalu push.",
    action: go("open-run"),
  },

  // 8. Start
  {
    id: "wrong-port",
    source: "server",
    stage: 8,
    first: true, // seen by the server, not read from the log
    match: [{ error: NOT_HEALTHY }],
    needs: ({ ports }) => ports.length > 0,
    values: ({ groups: [port = ""], facts: { ports, error } }) => {
      if (ports.includes(Number(port))) return null;
      return { port, ports: ports.join(", "), one: ports.length === 1 ? "yes" : "no", variable: /; PORT(?:=\d{1,5})? di shared\/\.env /.test(error ?? "") ? "yes" : "no" };
    },
    title: "Aplikasi memakai port yang salah",
    text: ({ port, ports }) => `Aplikasi mendengarkan di port ${ports}, sedangkan deploy.json menyebut port ${port}.`,
    fix: ({ port, ports, one, variable }) =>
      variable === "yes"
        ? "Hapus variabel PORT di halaman Variabel, karena nilainya menimpa port dari deploy.json, lalu jalankan ulang deployment."
        : `Buat aplikasi membaca port dari variabel PORT${one === "yes" ? `, atau ubah "port" di deploy.json menjadi ${ports}` : `, yang berisi ${port}`}, lalu push.`,
    action: ({ variable }) => (variable === "yes" ? { kind: "variables", value: "PORT", manager: false } : { kind: "edit-manifest", value: null, manager: false }),
  },
  {
    id: "start-out-of-memory",
    source: "server",
    stage: 8,
    first: true,
    match: [{ error: START_ERROR }],
    needs: ({ oom }) => oom,
    show: (found) => firstLine(found, /killed by the OOM killer|result 'oom-kill'/, found.at),
    title: "RAM habis saat dinyalakan",
    text: "Aplikasi melewati batas RAM-nya sehingga dihentikan oleh server.",
    fix: 'Naikkan "memory" di deploy.json, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "start-module-missing",
    source: "server",
    stage: 8,
    needs: hasStopped,
    match: [
      { find: "Cannot find module '", re: /^(?:Uncaught )?Error: Cannot find module '([^']{1,300})'/ },
      { find: "Cannot find package '", re: /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package '([^']{1,300})'/ },
      { find: "Cannot find module '", re: /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '([^']{1,300})'/ },
      { find: "ModuleNotFoundError: No module named ", re: /^ModuleNotFoundError: No module named '([^']{1,300})'/ },
      { find: ": No module named ", re: /^\/\S{1,200}\/python3?(?:\.\d{1,2})?: No module named ([\w.]{1,200})$/ },
    ],
    values: ({ groups: [name = ""], lines, at, from }) => {
      // A worker is started again while the version before is put back, and then misses the files of the new one.
      const release = /^\/srv\/apps\/[^/]{1,40}\/releases\/([^/]{1,60})\//.exec(name)?.[1];
      const isOther = release !== undefined && lines.some((line) => line.startsWith("[deploy] ") && line.includes(": release ")) && !lines.some((line) => line.startsWith("[deploy] ") && line.includes(`: release ${release} `));
      if (isOther) return null;
      if (isGunicornTarget(lines, from, at)) return { module: name, kind: "start" };
      const values = moduleValues(name, lines[at] ?? "");
      // Shiplite looks for packages of Python in vendor/. Nothing of that folder in the log: it was not made or not sent.
      return values.kind === "python" ? { ...values, vendor: lines.slice(from, at).some((line) => line.includes("/vendor/")) ? "yes" : "no" } : values;
    },
    title: "Modul atau berkas tidak ada di server",
    text: ({ module, kind }) =>
      kind === "start"
        ? `Perintah di "start" meminta gunicorn membuka modul ${module}, tetapi modul itu tidak ada di paket.`
        : kind === "file"
          ? `Aplikasi memerlukan berkas ${module}, tetapi berkas itu tidak ada di paket.`
          : `Aplikasi memerlukan modul ${module}, tetapi modul itu tidak ada di paket.`,
    fix: (values) => {
      if (values.kind === "start") return 'Samakan nama modul di "start" pada deploy.json dengan nama berkas Python aplikasi, dan pastikan berkas itu ada di "package", lalu push.';
      if (values.kind === "file") return 'Tambahkan berkas atau foldernya ke "package" di deploy.json, lalu push.';
      if (values.kind === "python" && values.vendor === "no") {
        return `Catat paket${values.package ? ` ${values.package}` : "nya"} di requirements.txt, pasang di "build" dengan python -m pip install --target vendor -r requirements.txt, dan tambahkan "vendor" ke "package" di deploy.json, lalu push. Jika modul itu berkas proyek ini, cukup tambahkan berkasnya ke "package".`;
      }
      if (values.kind === "python") return `${pythonFix(values).replace(/, lalu push\.$|\. Setelah itu push\.$/, "")}. Pastikan juga folder hasil pemasangannya ada di "package" pada deploy.json, lalu push.`;
      return 'Pastikan modul itu tercatat sebagai dependensi (bukan devDependencies), dan folder hasil pemasangannya ada di "package" pada deploy.json, lalu push.';
    },
    action: go("edit-manifest"),
  },
  {
    id: "start-command-missing",
    source: "server",
    stage: 8,
    needs: hasStopped,
    match: [
      { find: ": Failed to execute ", re: /^app(?:-worker)?@\S{1,80}: Failed to execute (\S{1,300}): (No such file or directory|Exec format error)$/ },
      { find: "env: ", re: /^(?:\/usr\/bin\/)?env: ['‘]([\w.+-]{1,60})['’]: (No such file or directory)$/ },
    ],
    values: ({ groups: [command = "", reason = ""] }) => ({ command: command.split("/").at(-1) ?? "", reason: reason !== "Exec format error" ? "missing" : /\.(?:sh|bash|py|js|rb|pl|php)$/.test(command) ? "script" : "format" }),
    title: "Perintah start tidak dapat dijalankan",
    text: ({ command, reason }) =>
      reason === "format"
        ? `Server tidak dapat menjalankan program ${command}, karena program itu dibuat untuk sistem lain, atau berupa skrip tanpa baris pertama #!.`
        : reason === "script"
          ? `Server tidak dapat menjalankan skrip ${command}, karena baris pertamanya tidak menyebut program yang membacanya.`
          : `Server tidak dapat menjalankan program ${command}, karena program itu atau program yang diperlukannya tidak ada.`,
    fix: ({ reason }) =>
      reason === "format"
        ? "Jika berupa program, bangun untuk Linux x86_64. Jika berupa skrip, tulis #!/bin/sh atau program lain yang membacanya di baris pertama. Setelah itu push."
        : reason === "script"
          ? "Tulis #!/bin/sh, atau program lain yang membacanya, di baris pertama skrip itu, lalu push."
          : 'Periksa "start" di deploy.json. Jika berkasnya berupa skrip, periksa juga baris pertamanya (#!), lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "start-variable-missing",
    source: "server",
    stage: 8,
    match: [
      { find: "KeyError: '", re: /^KeyError: '([A-Z][A-Z0-9_]{1,60})'$/ },
      { find: "pydantic_core._pydantic_core.ValidationError: ", re: /^pydantic_core\._pydantic_core\.ValidationError: \d{1,3} validation errors? for / },
      { find: "No application encryption key has been specified.", re: /\bMissingAppKeyException\b|^(?:\[.{1,60}\] )?\w{1,20}\.ERROR: No application encryption key has been specified\./ },
    ],
    values: (found) => {
      const { groups: [name], lines, at, from, facts } = found;
      if (name === undefined && !lines[at]?.startsWith("pydantic_core")) return { names: "APP_KEY", kind: "name" }; // Laravel runs, but answers every request with an error
      if (!hasStopped(facts)) return null;
      if (name !== undefined) return isFromEnvironment(found) ? { names: name, kind: "name" } : null;
      // The settings of the app, and not other data that it checks. Pydantic names the fields, which have the names of the variables.
      if (!lines.slice(Math.max(at - 40, from), at).some((line) => line.includes("/pydantic_settings/"))) return null;
      const fields = lines.slice(at, at + 40).flatMap((line, i, all) => (/^\w{1,60}$/.test(line) && all[i + 1]?.startsWith("  Field required [type=missing") ? [line.toUpperCase()] : []));
      return fields.length === 0 ? null : { names: fields.join(", "), kind: "field" };
    },
    title: "Variabel yang diperlukan belum ada",
    text: ({ names }) => `Aplikasi memerlukan variabel ${names}, tetapi nilainya belum diisi.`,
    fix: ({ names, kind }) => `Isi ${names} di halaman Variabel, lalu jalankan ulang deployment.${kind === "field" ? " Jika aplikasi memakai awalan untuk nama variabelnya, tulis juga awalan itu." : ""}`,
    action: ({ names = "" }) => ({ kind: "variables", value: names, manager: false }),
  },
  {
    id: "database-refused",
    source: "server",
    stage: 8,
    match: [
      { find: "connect ECONNREFUSED ", re: /\bconnect ECONNREFUSED \S{1,60}:(5432|3306|6379|27017)\b/ },
      { find: " failed: Connection refused", re: /\bconnection to server at "[^"]{1,253}"(?: \([^)]{1,60}\))?, port (\d{1,5}) failed: Connection refused/ },
      { find: "] Connection refused", re: /\bSQLSTATE\[HY000\] \[2002\] Connection refused/ },
    ],
    values: (found) => {
      const [port = ""] = found.groups;
      return isLastProblem(found) ? { port, database: DATABASE_PORTS[port] ?? "" } : null;
    },
    title: "Database tidak dapat dihubungi",
    text: ({ port, database }) =>
      `Sambungan ke ${database || "database"}${port ? ` di port ${port}` : ""} ditolak, karena tidak ada database yang menjawab di alamat itu.${database === "MongoDB" ? " Shiplite tidak menyediakan MongoDB." : ""}`,
    fix: ({ database }) =>
      database === "MongoDB"
        ? "Pakai MongoDB dari penyedia layanan database, atau pasang sendiri di server, dan isi alamatnya di halaman Variabel, lalu jalankan ulang deployment."
        : "Pastikan database-nya berjalan dan sudah ditautkan ke aplikasi ini, serta alamatnya di halaman Variabel benar, lalu jalankan ulang deployment.",
    action: ({ database }) => ({ kind: database === "MongoDB" ? "variables" : "database", value: null, manager: false }),
  },
  {
    id: "database-password",
    source: "server",
    stage: 8,
    match: [
      { find: "password authentication failed for user ", re: /\bpassword authentication failed for user "([^"]{1,63})"/ },
      { find: "Access denied for user '", re: /\bAccess denied for user '([^']{1,80})'@'[^']{1,253}' \(using password: (YES|NO)\)/ },
      { find: "(1698, ", re: /\(1698, "Access denied for user '([^']{1,80})'@'[^']{1,253}'"\)/ },
    ],
    values: (found) => (isLastProblem(found) ? { user: found.groups[0] ?? "", password: { YES: "yes", NO: "no" }[found.groups[1] ?? ""] ?? (found.lines[found.at]?.includes("(1698, ") ? "system" : "yes") } : null),
    title: "Database menolak nama pengguna atau sandi",
    text: ({ user, password }) =>
      password === "no"
        ? `Aplikasi masuk ke database sebagai pengguna ${user} tanpa sandi, dan database menolaknya.`
        : password === "system"
          ? `Database menolak pengguna ${user}, karena pengguna itu hanya untuk akun sistem di server, bukan untuk aplikasi.`
          : `Database menolak pengguna ${user}: nama pengguna atau sandinya salah.`,
    fix: ({ password }) =>
      password !== "yes"
        ? "Tautkan database ke aplikasi ini, dan pastikan aplikasi membaca nama pengguna, sandi, serta nama database dari variabel, bukan dari kode, lalu jalankan ulang deployment."
        : "Tautkan ulang database ke aplikasi ini, atau perbaiki sandinya di halaman Variabel, lalu jalankan ulang deployment.",
    action: go("database"),
  },
  {
    id: "database-missing",
    source: "server",
    stage: 8,
    match: [
      { find: '" does not exist', re: /(?:^error: |\bFATAL: {1,2})database "([^"]{1,63})" does not exist/ },
      { find: "Unknown database '", re: /\bUnknown database '([^']{1,64})'/ },
      { find: "' to database '", re: /\bAccess denied for user '[^']{1,80}'@'[^']{1,253}' to database '([^']{1,64})'/ },
    ],
    needs: isBroken,
    values: (found) => (isFinal(found, /database "[^"]{1,63}" does not exist|Unknown database '|' to database '/) ? { schema: found.groups[0] ?? "", kind: found.lines[found.at]?.includes("Access denied") ? "access" : "missing" } : null),
    title: "Database yang diminta tidak ada",
    text: ({ schema, kind }) => (kind === "access" ? `Database ${schema} tidak ada, atau tidak boleh dibuka oleh pengguna yang dipakai aplikasi ini.` : `Layanan database menjawab, tetapi tidak memiliki database ${schema}.`),
    fix: "Tautkan database yang benar ke aplikasi ini, atau samakan nama database di halaman Variabel dengan yang ada di halaman Database, lalu jalankan ulang deployment.",
    action: go("database"),
  },
  {
    id: "table-missing",
    source: "server",
    stage: 8,
    match: [
      { find: 'relation "', re: /(?<! of )\brelation "([^"]{1,100})" does not exist/ },
      { find: "' doesn't exist", re: /\bTable '([^']{1,130})' doesn't exist/ },
      { find: "no such table: ", re: /\bno such table: ([\w.]{1,100})/ },
    ],
    needs: isBroken,
    values: (found) => (isFinal(found, /(?<! of )\brelation ".{1,100}" does not exist|\bTable '.{1,130}' doesn't exist|\bno such table: /) ? { table: tableOf(found) } : null),
    title: "Tabel belum ada di database",
    text: ({ table }) => `Aplikasi memerlukan tabel ${table}, tetapi tabel itu tidak ada di database. Biasanya migrasinya belum dijalankan di server.`,
    fix: 'Tulis perintah migrasi di "release" pada deploy.json, agar dijalankan di server sebelum versi baru dinyalakan, lalu push. Jika sudah ada, pastikan migrasi untuk tabel itu sudah di-commit.',
    action: go("edit-manifest"),
  },
  {
    id: "folder-read-only",
    source: "server",
    stage: 8,
    match: [
      { find: "EROFS: read-only file system, ", re: /^(?:Uncaught )?(?:\[?Error): EROFS: read-only file system, (\w{1,20}) '([^']{1,300})'/ },
      { find: "OSError: [Errno 30] ", re: /^OSError: \[Errno (30)\] Read-only file system: '([^']{1,300})'/ },
      { find: "unable to open database file", re: /^[\w.]{0,80}Error: unable to open database file\b/ },
    ],
    needs: hasStopped,
    values: (found) => {
      const { groups: [action = "", name], lines, at, from } = found;
      if (!isFinal(found, /read-only file system|unable to open database file/i)) return null;
      if (name === undefined) return { path: "", folder: "", kind: "database" };
      const path = insideRelease(name);
      if (path === "") return null;
      const isFolder = action === "mkdir" || (action === "30" && lines.slice(Math.max(at - 6, from), at).some((line) => /\bmkdir|\bmakedirs/.test(line)));
      const folder = dataFolder(path, isFolder);
      return { path, folder: SHARED_FOLDER_RE.test(folder) ? folder : "", kind: isFolder ? "folder" : "file" };
    },
    title: "Folder aplikasi hanya dapat dibaca",
    text: ({ path, kind }) =>
      kind === "database"
        ? "Berkas database SQLite tidak dapat dibuka. Di server, folder versi aplikasi hanya dapat dibaca dan diganti pada setiap deployment, sehingga database tidak dapat disimpan di sana."
        : `Aplikasi hendak menulis ${path}, tetapi folder versi aplikasi di server hanya dapat dibaca dan diganti pada setiap deployment.`,
    fix: ({ folder, kind }) =>
      kind === "database"
        ? 'Tambahkan folder untuk database, misalnya "data", ke "shared" di deploy.json, dan simpan berkas database di folder itu, lalu push.'
        : folder
          ? `Tambahkan ${folder} ke "shared" di deploy.json, dan keluarkan dari "package" jika tercatat di sana, lalu push. Isi folder itu tetap ada setelah deployment berikutnya.`
          : 'Data yang harus tetap ada disimpan di folder yang tercatat di "shared" pada deploy.json. Tambahkan folder khusus untuk itu, misalnya "data", dan ubah aplikasi agar menulis ke sana, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "port-in-use",
    source: "server",
    stage: 8,
    match: [
      { find: "Error: listen EADDRINUSE: ", re: /^(?:Uncaught )?Error: listen EADDRINUSE: address already in use (?:\S{0,60}:)?(\d{1,5})$/ },
      { find: "OSError: [Errno 98] ", re: /^OSError: \[Errno 98\] Address already in use/ },
      { find: "Connection in use: (", re: /^\[.{1,80}\] \[ERROR\] Connection in use: \('[^']{0,60}', (\d{1,5})\)/ },
    ],
    needs: hasStopped,
    values: (found) => {
      const [port = ""] = found.groups;
      return isFinal(found, /address already in use|Connection in use/i) ? { port, own: port === "" ? "unknown" : Number(port) === found.facts.port ? "yes" : "no" } : null;
    },
    title: "Port sudah dipakai",
    text: ({ port, own }) => `Aplikasi hendak membuka port${port ? ` ${port}` : ""}, tetapi port itu sudah dipakai${own === "no" ? " program lain di server" : ", oleh program lain atau oleh aplikasi ini sendiri"}.`,
    fix: ({ own }) =>
      own === "yes"
        ? 'Pastikan aplikasi membuka port itu hanya satu kali. Jika dipakai program lain, ubah "port" di deploy.json ke nomor lain. Setelah itu push.'
        : "Buat aplikasi membaca port dari variabel PORT, yang berisi port dari deploy.json, dan membukanya hanya satu kali, lalu push.",
    action: ({ own }) => ({ kind: own === "yes" ? "edit-manifest" : "open-run", value: null, manager: false }),
  },
  {
    id: "frontend-not-built",
    source: "server",
    stage: 8,
    match: [
      { find: "Vite manifest not found at: ", re: /\bVite manifest not found at: (\/\S{1,300})\/manifest\.json/ },
      { find: "Could not find a production build in the '", re: /\bCould not find a production build in the '([^']{1,300})' directory\./ },
    ],
    needs: isBroken,
    values: (found) => {
      const [folder = ""] = found.groups;
      return isFinal(found, /Vite manifest not found|Could not find a production build/) ? { folder: insideRelease(folder), kind: found.lines[found.at]?.includes("Vite manifest") ? "vite" : "next" } : null;
    },
    title: "Hasil build frontend tidak ada",
    text: ({ folder, kind }) => `${kind === "vite" ? "Laravel" : "Next.js"} memerlukan folder ${folder || "hasil build"}, tetapi folder itu tidak ada di server.`,
    fix: ({ folder }) => `Pastikan "build" di deploy.json menjalankan npm ci dan npm run build, dan "package" memuat ${folder ? `folder ${folder}` : "folder hasilnya"} atau folder induknya, lalu push.`,
    action: go("edit-manifest"),
  },
  {
    id: "file-not-packed",
    source: "server",
    stage: 8,
    match: [
      { find: "Error: ENOENT: no such file or directory, open '", re: /^(?:Uncaught )?Error: ENOENT: no such file or directory, open '([^']{1,300})'/ },
      { find: "FileNotFoundError: [Errno 2] ", re: /^FileNotFoundError: \[Errno 2\] No such file or directory: '([^']{1,300})'/ },
    ],
    needs: hasStopped,
    values: (found) => {
      const { groups: [name = ""], lines, at, from } = found;
      const file = insideRelease(name);
      if (file === "" || !isFinal(found, /ENOENT: no such file or directory, open|\[Errno 2\] No such file/)) return null;
      // Only a file that is read: one that is written is missing for another reason.
      const isRead = lines[at]?.startsWith("File")
        ? lines.slice(Math.max(at - 3, from), at).some((line) => /\bopen\((?!.*["'][rbt+]*[wax][bt+]*["'])/.test(line))
        : lines.slice(at + 1, at + 13).some((line) => /^ {4,8}at .{0,60}\breadFile(?:Sync)?\b/.test(line));
      return isRead ? { file, kind: SECRET_FILE_RE.test(file) ? "secret" : "file" } : null;
    },
    title: "Berkas yang dibaca aplikasi tidak ada",
    text: ({ file }) => `Aplikasi membaca berkas ${file}, tetapi berkas itu tidak ada di server.`,
    fix: ({ kind }) =>
      kind === "secret"
        ? "Berkas ini tampaknya rahasia, sehingga jangan disimpan di repositori. Simpan isinya di halaman Variabel, dan ubah aplikasi agar membacanya dari variabel itu, lalu push."
        : 'Pastikan berkas itu ada di repositori atau dihasilkan oleh build, dan tambahkan ke "package" di deploy.json, lalu push.',
    action: ({ kind }) => ({ kind: kind === "secret" ? "variables" : "edit-manifest", value: null, manager: false }),
  },
  {
    id: "opencv-library",
    source: "server",
    stage: 8,
    match: [{ find: "ImportError: lib", re: /^ImportError: (?:libGL\.so\.1|libgthread-2\.0\.so\.0|libglib-2\.0\.so\.0): cannot open shared object file/ }],
    needs: hasStopped,
    values: (found) => {
      const { lines, at, from } = found;
      if (!isFinal(found, /^ImportError: lib/)) return null;
      return lines.slice(Math.max(at - 40, from), at).some((line) => /^ {2}File "[^"]{1,300}\/cv2\//.test(line) || /^ {4}(?:import cv2|from cv2 )/.test(line)) ? {} : null;
    },
    title: "OpenCV memerlukan pustaka layar",
    text: "Paket OpenCV ini memerlukan pustaka untuk menampilkan jendela, yang tidak ada di server.",
    fix: "Ganti paketnya di requirements.txt dengan varian tanpa layar: opencv-python-headless, atau opencv-contrib-python-headless untuk varian contrib, lalu push.",
    action: go("open-run"),
  },
  {
    id: "health-status",
    source: "server",
    stage: 8,
    // An error of the app itself has a cause in the log; any other answer is the cause, whatever else the app wrote.
    first: ({ status = "" }) => !status.startsWith("5"),
    match: [
      { error: WRONG_ANSWER },
      { find: '"GET ', re: /"GET (\/\S{0,300}) HTTP\/1\.[01]" (4\d\d) / },
      { find: "GET /", re: /^GET (\/\S{0,300}) (4\d\d) \d/ },
    ],
    needs: (facts) => answerOf(facts) !== null && isOnPort(facts),
    // The log also has the visits of others; the health check asks for exactly this path.
    values: ({ groups, facts }) => {
      const path = WRONG_ANSWER.exec(facts.error ?? "")?.[2] ?? "";
      const status = String(answerOf(facts));
      return groups.length === 3 || (groups[0] === path && groups[1] === status) ? { path, status } : null;
    },
    show: (found) => ((answerOf(found.facts) ?? 0) >= 500 ? lastOr(found, ERROR_LINE_RE) : found.at),
    title: "Alamat pemeriksaan menjawab dengan kesalahan",
    text: ({ path, status }) => `Aplikasi berjalan, tetapi alamat ${path} menjawab dengan kode ${status}. Shiplite menunggu jawaban 200 sampai 399.`,
    fix: ({ status = "" }) => {
      if (status.startsWith("5")) return "Buka log untuk melihat kesalahan di dalam aplikasi, perbaiki, lalu push. Jika log tidak memuatnya, periksa pengaturan log aplikasi: pada Laravel, isi variabel LOG_CHANNEL dengan stderr.";
      if (status === "400") return "Buka log untuk melihat alasan penolakannya. Pada Django, tambahkan 127.0.0.1 ke ALLOWED_HOSTS. Setelah itu push.";
      if (status === "404") return 'Ubah "health" di deploy.json ke halaman yang ada di aplikasi dan dapat dibuka tanpa login, lalu push.';
      return 'Ubah "health" di deploy.json ke halaman yang dapat dibuka tanpa login, lalu push.';
    },
    action: ({ status = "" }) => ({ kind: /^(?:5|400)/.test(status) ? "logs" : "edit-manifest", value: null, manager: false }),
  },
  {
    id: "start-ended",
    source: "server",
    stage: 8,
    match: [{ error: ENDED_ERROR }],
    needs: ({ ended, error }) => ended ?? (error ?? "").startsWith("app@"),
    // Many programs print an error and end without a code: main().catch(console.error).
    values: (found) => (hasLine(found, PRINTED_ERROR_RE) ? null : {}),
    show: (found) => lastOr(found, /^app@\S{1,80}: Deactivated successfully\.$/),
    title: "Aplikasi selesai dengan sendirinya",
    text: 'Program di "start" selesai tanpa kesalahan sebelum menjawab, padahal aplikasi harus terus berjalan dan membuka port-nya.',
    fix: 'Pastikan "start" di deploy.json menjalankan berkas yang membuka port, misalnya yang memanggil listen, dan bukan berkas yang hanya menyiapkan aplikasi, lalu push.',
    action: go("edit-manifest"),
  },
  {
    id: "too-slow",
    source: "server",
    stage: 8,
    match: [{ error: NO_ANSWER }],
    needs: ({ ports, ended }) => ports.length === 0 && ended !== true,
    values: (found) => {
      // A program that ends without an error is not started again, and has no ports either.
      if (hasLine(found, /^app@\S{1,80}: Deactivated successfully\.$/)) return null;
      const [port = "", , seconds = ""] = found.groups;
      return { port, seconds };
    },
    title: "Aplikasi belum siap sampai batas waktu",
    text: ({ port, seconds }) => `Setelah ${seconds} detik aplikasi masih berjalan, tetapi belum membuka port ${port}.`,
    fix: 'Periksa log untuk melihat apa yang ditunggu aplikasi. Pindahkan pekerjaan yang lama, seperti migrasi, ke "release" di deploy.json, lalu push.',
    action: go("logs"),
  },
  {
    id: "worker-stopped",
    source: "server",
    stage: 8,
    match: [{ error: WORKER_ERROR }],
    values: ({ groups: [worker = ""] }) => ({ worker }),
    // What it wrote right after it was started; it can be started once more in the version before.
    show: (found) => firstLine(found, /^Started app-worker@/, found.at),
    title: "Proses pendamping berhenti",
    text: ({ worker }) => `Worker ${worker} berhenti tidak lama setelah dinyalakan, sehingga versi baru dibatalkan.`,
    fix: "Buka log worker itu, perbaiki kesalahannya, lalu push.",
    action: ({ worker = "" }) => ({ kind: "logs", value: WORKER_NAME_RE.test(worker) ? worker : null, manager: false }),
  },
];

/** @type {Map<string, Rule>} */
const BY_ID = new Map(RULES.map((rule) => [rule.id, rule]));

// ---- Finding ----------------------------------------------------------------------------------------------------------

/** Lines as one text, to find a fixed part in all of them at once. */
class Haystack {
  /** @param {string[]} lines */
  constructor(lines) {
    this.lines = lines;
    this.text = lines.join("\n");
    this.starts = new Uint32Array(lines.length);
    let at = 0;
    lines.forEach((line, i) => {
      this.starts[i] = at;
      at += line.length + 1;
    });
  }

  /** The line in which a character is. @param {number} offset */
  lineAt(offset) {
    let low = 0;
    let high = this.lines.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (/** @type {number} */ (this.starts[middle]) <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /**
   * The lines from `from` up to `to` that match, each line compared once.
   * @param {string} find
   * @param {RegExp} re
   * @param {number} from
   * @param {number} to
   * @returns {Generator<{ at: number, groups: string[] }>}
   */
  *matches(find, re, from, to) {
    for (let line = from; line < to; line++) {
      const offset = this.text.indexOf(find, this.starts[line]);
      if (offset === -1) return;
      line = this.lineAt(offset);
      if (line >= to) return;
      const match = re.exec(this.lines[line] ?? "");
      if (match !== null) yield { at: line, groups: match.slice(1) };
    }
  }
}

/** @typedef {{ rule: Rule, values: Values, at: number, show: number }} Candidate */

/** A log can repeat a line that the rule itself rejects ten thousand times. */
const MAX_TRIES = 20;

/**
 * @param {Haystack} hay
 * @param {Rule} rule
 * @param {Facts} facts
 * @param {number} from
 * @param {number} to
 * @returns {Candidate | null}
 */
function inLines(hay, rule, facts, from, to) {
  /** @type {Candidate | null} */
  let best = null;
  for (const match of rule.match) {
    if (!("find" in match)) continue;
    let tries = 0;
    for (const { at, groups } of hay.matches(match.find, match.re, from, best === null ? to : best.at)) {
      if (++tries > MAX_TRIES) break;
      const candidate = candidateOf(rule, { groups, lines: hay.lines, at, from, to, facts });
      if (candidate === null) continue;
      best = candidate;
      break;
    }
  }
  return best;
}

/** @param {Rule} rule @param {Found} found @returns {Candidate | null} */
function candidateOf(rule, found) {
  const values = rule.values === undefined ? {} : rule.values(found);
  if (values === null) return null;
  const short = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, shortValue(value)]));
  return { rule, values: short, at: found.at, show: rule.show?.(found) ?? found.at };
}

/** One short line. @param {string} value */
function shortValue(value) {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= VALUE_MAX ? line : `${line.slice(0, VALUE_MAX - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

/** The cause comes before its consequences: no memory or disk first, then the earliest line, then the earliest stage. @param {(Candidate | null)[]} candidates */
function earliest(candidates) {
  /** @type {Candidate | null} */
  let best = null;
  for (const candidate of candidates) {
    if (candidate === null) continue;
    if (best === null || order(candidate, best) < 0) best = candidate;
  }
  return best === null ? null : { rule: best.rule.id, values: best.values, at: best.show };
}
/** @param {Candidate} candidate */
const isFirst = ({ rule: { first = false }, values }) => (typeof first === "function" ? first(values) : first);
/** @param {Candidate} a @param {Candidate} b */
const order = (a, b) => Number(isFirst(b)) - Number(isFirst(a)) || a.at - b.at || a.rule.stage - b.rule.stage;

/**
 * What a unit wrote since this version was started: the log of the server also has the last lines of the version before.
 * @param {string[]} lines
 * @param {RegExp} unit
 * @returns {[number, number]}
 */
function logOf(lines, unit) {
  const head = lines.findLastIndex((line) => line.startsWith("[deploy] log terakhir ") && unit.test(line));
  if (head === -1) return [lines.length, lines.length];
  const next = lines.findIndex((line, i) => i > head && line.startsWith("[deploy] "));
  const to = next === -1 ? lines.length : next;
  // An attempt that failed and had no version before it was only "Stopped"; a restart by systemd itself can say that as well.
  const stopped = lines.findLastIndex(
    (line, i) => i > head && i < to && /^Stopp(?:ing|ed) app(?:-worker)?@/.test(line) && !/: Scheduled restart job, /.test(lines[i - 1] ?? ""),
  );
  return [Math.max(head, stopped) + 1, to];
}

/**
 * @param {string[]} lines
 * @param {Facts} facts
 * @param {number} [begin] the server starts to speak at this line
 */
function diagnoseServer(lines, facts, begin = 0) {
  const { error } = facts;
  if (error === null || error === "") return null;
  const heading = error.split("\n")[0] ?? "";
  const last = Math.max(lines.findLastIndex((line, i) => i >= begin && line.includes(heading)), 0);
  /** @type {[number, number]} */
  let range = [0, 0];
  const worker = WORKER_ERROR.exec(error)?.[1];
  if (worker !== undefined) range = logOf(lines, new RegExp(`:${worker.replace(/[^a-z0-9-]/g, "")}\\.service:$`));
  else if (START_ERROR.test(error)) range = logOf(lines, /^\[deploy\] log terakhir app@/);
  else if (RELEASE_ERROR.test(error)) {
    const start = lines.findIndex((line, i) => i >= begin && line.startsWith("[release] $ "));
    const end = lines.findLastIndex((line) => line.startsWith("[release] "));
    if (start !== -1) range = [start, end + 1];
  }
  const [from, to] = range;
  // The marks of a release command are taken away for the comparison only.
  const hay = new Haystack(RELEASE_ERROR.test(error) ? lines.map((line, i) => (i > from && i < to ? line.replace(/^\[release\] /, "") : line)) : lines);
  return earliest(
    RULES.filter((rule) => rule.source !== "github" && (rule.needs?.(facts) ?? true)).flatMap((rule) => {
      const candidates = [inLines(hay, rule, facts, from, to)];
      for (const match of rule.match) {
        const groups = "error" in match ? match.error.exec(error)?.slice(1) : undefined;
        if (groups !== undefined) candidates.push(candidateOf(rule, { groups, lines: hay.lines, at: last, from, to, facts }));
      }
      return candidates;
    }),
  );
}

/** @param {string[]} lines @param {Facts} facts */
function diagnoseGithub(lines, facts) {
  const script = lines.findIndex((line) => line.includes(DELIVERY));
  const delivery = script === -1 && facts.step?.startsWith(DELIVERY_STEP) ? 0 : script;
  const hay = new Haystack(lines);
  const found = earliest(
    RULES.filter((rule) => rule.source !== "server" && (rule.needs?.(facts) ?? true)).map((rule) => {
      const [from, to] = rule.stage === 1 ? [delivery === -1 ? lines.length : delivery, lines.length] : [0, delivery === -1 ? lines.length : delivery];
      return inLines(hay, rule, facts, from, to);
    }),
  );
  if (found !== null || delivery === -1) return found;
  // The server got the package and refused it, and what it said is in this log.
  const refused = lines.findIndex((line, i) => i > delivery && line.startsWith("[deploy] ✗ "));
  if (refused === -1) return null;
  const end = lines.findIndex((line, i) => i > refused && /^(?:##\[|Error: |\s{4}at )/.test(line));
  const error = lines.slice(refused, end === -1 ? undefined : end).join("\n").slice("[deploy] ✗ ".length);
  return diagnoseServer(lines, { ...facts, error }, delivery);
}

/**
 * The cause of a failure, if it is a known one.
 * @param {"github" | "server"} source
 * @param {string[]} lines of cleanLog, without secrets; from GitHub only the step that failed
 * @param {Facts} facts
 * @returns {{ rule: string, values: Values, at: number | null } | null} at: index of the line to show
 */
export function diagnose(source, lines, facts) {
  if (source === "github" && facts.timedOut) return { rule: "build-timeout", values: {}, at: lines.length > 0 ? lines.length - 1 : null };
  const found = source === "github" ? diagnoseGithub(lines, facts) : diagnoseServer(lines, facts);
  if (found === null) return null;
  return { ...found, at: found.at < lines.length ? found.at : null };
}

// ---- Words ------------------------------------------------------------------------------------------------------------

/** @typedef {{ title: string, text: string, fix: string, action: Action | null }} Description */
/** @type {Readonly<Description>} */
const UNKNOWN = {
  title: "Penyebabnya belum dikenali",
  text: "Shiplite belum mengenali penyebab kegagalan ini.",
  fix: "Baca baris log yang ditampilkan sebagai bukti, atau buka log lengkapnya.",
  action: null,
};

/** Stands in place of a value that is not shown: every sentence says before it what it is. */
const IN_LOG = "yang tercantum di log";
const PACKAGE_RE = /^@?[\w.~-]+(?:\/[\w.~-]+)*(?:\[[\w,-]+\])?(?:(?:@|[=<>!~]=|[<>])[\w.^~<>=*| ,+-]+)?$/;
const VERSIONS_RE = /^[\w.^~<>=*| ,+-]+$/;
const FILE_RE = /^[\p{L}\p{N}_.@()[\]+~$, /-]+$/u;
const COMMAND_RE = /^[\p{L}\p{N}_.@()[\]+~$, /:=-]+$/u;
const NAME_RE = /^[\w.-]+$/;
const NUMBERS_RE = /^\d[\d, ]*$/;
/** A word that a rule chose itself. */
const WORD_RE = /^[A-Za-z][\w .-]*$/;

/**
 * What a value may look like, by its name. `other` is said when it does not; without `other` the cause is shown as not known,
 * because such a value never comes from what a program printed.
 * @type {Record<string, { re: RegExp, other?: string }>}
 */
const SHAPES = {
  package: { re: PACKAGE_RE, other: IN_LOG },
  peer: { re: PACKAGE_RE, other: IN_LOG },
  version: { re: VERSIONS_RE, other: IN_LOG },
  wants: { re: VERSIONS_RE, other: IN_LOG },
  module: { re: FILE_RE, other: IN_LOG },
  file: { re: FILE_RE, other: IN_LOG },
  folder: { re: FILE_RE, other: IN_LOG },
  path: { re: COMMAND_RE, other: IN_LOG },
  command: { re: COMMAND_RE, other: IN_LOG },
  user: { re: NAME_RE, other: IN_LOG },
  found: { re: NAME_RE, other: IN_LOG },
  domain: { re: NAME_RE, other: IN_LOG },
  table: { re: NAME_RE, other: IN_LOG },
  schema: { re: NAME_RE, other: IN_LOG },
  script: { re: /^[\w:.@/-]+$/, other: IN_LOG },
  class: { re: /^[\w\\]+$/, other: IN_LOG },
  problem: { re: /^[\p{L}\p{N}\p{Pd}_.@()[\]+~$, /:;=*^|"'?!→<>…]+$/u, other: "isinya tidak sah, seperti yang tercantum di log" },
  names: { re: /^[\w, ]+$/ },
  name: { re: /^\w+$/ },
  app: { re: NAME_RE },
  worker: { re: NAME_RE },
  extension: { re: /^\w+$/ },
  runtime: { re: SAFE_VALUE_RE },
  php: { re: /^\d+\.\d+$/ },
  suggest: { re: /^\d+\.\d+$/ },
  code: { re: /^(?:TS)?\d+$/ },
  ...Object.fromEntries(["port", "ports", "line", "limit", "seconds", "count", "status"].map((key) => [key, { re: NUMBERS_RE }])),
  ...Object.fromEntries(["tool", "reason", "kind", "server", "missing", "one", "variable", "what", "where", "database", "source", "versions", "vendor", "password", "own"].map((key) => [key, { re: WORD_RE }])),
};
/** What a chat app makes a link or a mention of. The @ of a package name stays: @scope/name and name@1.2.3. */
const LINK_RE = /\/\/|www\.|\]\(|<(?:[@#!:/]|[a-z]{1,10}:)|@(?:everyone|here)\b|(?:^|[^\w./-])(?:[a-z0-9-]+\.)+[a-z]{2,24}\/|(?:^|[\s/(])@(?![\w.~-]+\/|\/)|@[a-z][\w.-]*\.[a-z]{2,24}(?![\w./-])/i;
/** The ends of addresses that no name of a package or file has. */
const HOST_RE = /(?:^|[^\w.-])(?:[a-z0-9-]+\.)+(?:com|net|org|info|biz|xyz|top|site|online|shop|link|click|live|ru|cn|id|co|me|gg)(?![\w.-])/i;

/** May this value be in a sentence? A domain is one of the app itself, from its deploy.json. @param {string} key @param {string} value */
function fits(key, value) {
  const text = value.replace(/…$/, "");
  return SHAPES[key]?.re.test(text) === true && !LINK_RE.test(text) && (key === "domain" || !HOST_RE.test(text));
}

/**
 * The words for a cause.
 * @param {string | null} rule a rule that this version does not know is an unknown cause
 * @param {Values} values
 * @returns {Description}
 */
export function describe(rule, values) {
  const known = rule === null ? undefined : BY_ID.get(rule);
  if (known === undefined) return { ...UNKNOWN };
  let isComplete = true;
  // Another version may have stored other values.
  const shown = (/** @type {boolean} */ inSentence) =>
    new Proxy(values, {
      get: (all, key) => {
        const value = typeof key === "string" && Object.hasOwn(all, key) ? all[key] : undefined;
        if (value === "") return "";
        if (typeof key === "string" && typeof value === "string") {
          // One line first, so that a value with a line break is judged as it would be shown.
          const short = shortValue(value);
          if (!/[\p{Cc}\p{Cf}]/u.test(value) && fits(key, short)) return short;
          const other = SHAPES[key]?.other;
          if (other !== undefined) return inSentence ? other : "";
        }
        isComplete = false;
        return "";
      },
    });
  const say = (/** @type {Words} */ words) => (typeof words === "string" ? words : words(shown(true)));
  const description = { title: known.title, text: say(known.text), fix: say(known.fix), action: known.action(shown(false)) };
  if (!isComplete) return { ...UNKNOWN };
  const { action } = description;
  if (action?.value != null && !SAFE_VALUE_RE.test(action.value)) action.value = null; // also ""
  return description;
}
