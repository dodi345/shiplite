// @ts-check
// How a PHP app in "root" mode runs: PHP-FPM and a small Caddy inside the one unit app@<name>.service. The files that do
// this live in the release of the app, so it keeps running when Shiplite itself is replaced by another version.
import { NEVER_PUBLIC, NEVER_SERVED } from "./php-stored.js";

/** @typedef {import("./manifest.js").PhpManifest} PhpManifest */

/** Extensions every PHP app gets, as the names of their packages (php8.4-<name>). */
export const PHP_EXTENSIONS = [
  "bcmath", "bz2", "curl", "gd", "gmp", "intl", "mbstring", "mysql", "opcache", "pgsql", "readline", "redis", "soap",
  "sqlite3", "xml", "zip", "apcu",
];

/** From this version on opcache is part of PHP itself and has no package. */
const OPCACHE_BUILT_IN = "8.5";

/**
 * The apt packages of one PHP version.
 * @param {string} version such as "8.4"
 * @returns {string[]}
 */
export function phpPackages(version) {
  // Versions are "8.<digit>" (manifest.js), so comparing them as text is safe.
  const extensions = PHP_EXTENSIONS.filter((name) => name !== "opcache" || version < OPCACHE_BUILT_IN);
  return ["fpm", "cli", ...extensions].map((name) => `php${version}-${name}`);
}

/**
 * How many requests PHP handles at the same time: about 40 MB each, after 50 MB for Caddy and the PHP-FPM master.
 * More requests than this wait in a queue.
 * @param {string} memory limit of the app, "300M" or "1.5G" (manifest.js)
 * @returns {number}
 */
export function fpmChildren(memory) {
  const megabytes = Number(memory.slice(0, -1)) * (memory.endsWith("G") ? 1024 : 1);
  return Math.max(2, Math.min(20, Math.floor((megabytes - 50) / 40)));
}

const HEADER = (/** @type {string} */ name) => `Shiplite: dibuat otomatis dari deploy.json app "${name}". Jangan diedit manual.`;

/** RuntimeDirectory= of the unit: belongs to the user of the app, and is new at every start. */
const runtimeDir = (/** @type {PhpManifest} */ manifest) => `/run/app-${manifest.name}`;

/**
 * @param {PhpManifest} manifest
 * @returns {string}
 */
export function renderFpmConfig(manifest) {
  const dir = runtimeDir(manifest);
  return `; ${HEADER(manifest.name)}
[global]
; Stays empty: php-serve starts PHP-FPM with -O, so everything goes to the journal. The file must exist all the same,
; because an app may open neither the default log nor /proc/self/fd/2.
error_log = ${dir}/php-fpm.log
log_limit = 8192
; Work that goes on after the answer was sent (fastcgi_finish_request) may finish when the app stops. Without this it is
; cut off at once. Together with grace_period in web.caddy it stays below TimeoutStopSec of the unit.
process_control_timeout = 5s

[app]
listen = ${dir}/php.sock
pm = ondemand
pm.max_children = ${fpmChildren(manifest.memory)}
pm.process_idle_timeout = 30s
clear_env = no
; Those of the service, where a value in .env wins. PHP-FPM itself takes both from /etc/passwd.
env[HOME] = $HOME
env[USER] = $USER
catch_workers_output = yes
decorate_workers_output = no
`;
}

/**
 * Folders with stored data of the app that a visitor can reach through its public folder: their paths from there, each
 * as a regular expression without spaces, quotes, or braces.
 * @typedef {object} Stored
 * @property {string[]} open their files are served, except those of NEVER_SERVED (php-stored.js)
 * @property {string[]} closed nothing in them is served, also when the path is in an open folder too
 */

/**
 * Rules for path_param: what an app gets on Apache from "RewriteRule ^(.*)$ index.php?url=$1 [QSA]" for paths that are no
 * file. They only change the query, so every other rule still sees the path of the visitor. Caddy encodes the value of a
 * placeholder in a query, except the query itself. The path comes last, because PHP takes the last one of two parameters
 * with the same name: a visitor cannot replace it with a parameter of their own.
 *
 * They ask what php_fastcgi asks as well. When a file appears between the two, one request has a parameter too many or
 * too few, nothing else.
 * @param {string} param
 * @param {string} stored regular expression for folders with stored data, "" = none: their index.php never answers
 */
const frontRules = (param, stored) => `
	# The index.php of the app gets the path as a parameter.
	@front {
		path_regexp front ^/(?s:(.*))$
		not {
			file {
				try_files {path} {path}/index.php
				split_path .php
			}
		}
${stored && `		not path_regexp ^/${stored}(?:/|$)\n`}	}
	rewrite @front ?{query}&${param}={re.front.1}
${
  stored &&
  `	@front_stored {
		path_regexp front_stored ^/(?s:(${stored}(?:/.*)?))$
		not file {path}
	}
	rewrite @front_stored ?{query}&${param}={re.front_stored.1}
`
}`;

/**
 * The Caddy of one app: static files from the public folder, everything else to PHP-FPM. The main Caddy has done TLS and
 * passes the Host of the visitor on, so the site address has no host: with http://127.0.0.1:<port> Caddy would only answer
 * requests for that name.
 *
 * The visitor comes from X-Real-IP, which the main Caddy always overwrites with the address it has established itself
 * (render.js). X-Forwarded-For cannot be used for that: behind Cloudflare it starts with whatever the visitor sent. PHP
 * gets the same address in both, so apps that read the header (trustProxies in Laravel) agree with REMOTE_ADDR.
 *
 * What a visitor has uploaded must never run as PHP, nor its source be shown: in a folder with stored data every path
 * that php_fastcgi would take for PHP is 404, in any spelling. So is a database, because people keep SQLite in folders
 * that are open for pictures. php_fastcgi would also run the index.php of such a folder for the address of the folder, so
 * there it only looks for the file itself and then for the index.php of the app. Checking for that index.php first would
 * leave a moment in which it can be uploaded.
 * @param {PhpManifest} manifest
 * @param {string} appDir absolute path of /srv/apps/<name>/current
 * @param {Stored} stored
 * @returns {string}
 */
export function renderWebConfig(manifest, appDir, { open, closed }) {
  // (?s: also a line break in the name of a folder is a character.
  const oneOf = (/** @type {string[]} */ folders) => `(?s:${folders.join("|")})`;
  const below = (/** @type {string[]} */ folders) => `^/${oneOf(folders)}`;
  const php = (/** @type {string} */ matcher, /** @type {string} */ files) => `	php_fastcgi ${matcher}unix/${runtimeDir(manifest)}/php.sock {
${files && `		try_files ${files}\n`}		env HTTPS {visitor_https}
		env SERVER_PORT {visitor_port}
		env REQUEST_SCHEME {visitor_scheme}
		env REMOTE_ADDR {client_ip}
		header_up X-Forwarded-For {client_ip}
		# PHP needs to know the length of a body. One that comes without it is measured here; above this size: 411.
		request_buffers 1MiB
	}
`;
  const all = [...open, ...closed];
  const openRules = `	@stored_open path_regexp ${below(open)}(?:/|$)
${php("@stored_open ", "{path} index.php")}`;
  const closedRules = `	@stored_closed path_regexp ${below(closed)}(?:/|$)
	@stored_closed_file {
		path_regexp ${below(closed)}/
		file {path}
	}
	respond @stored_closed_file 404
${php("@stored_closed ", "index.php")}`;
  // The closed ones come first: the first php_fastcgi that matches answers.
  const storedRules = `
	# Folders with data of the app: PHP files in them are never run, databases never handed out.
	@stored_never path_regexp ${below(all)}/(?is:.*${NEVER_SERVED})
	respond @stored_never 404
${closed.length > 0 ? closedRules : ""}${open.length > 0 ? openRules : ""}	@code not path_regexp ${below(all)}(?:/|$)
`;
  const front = manifest.path_param === null ? "" : frontRules(manifest.path_param, all.length > 0 ? oneOf(all) : "");
  return `# ${HEADER(manifest.name)}
{
	admin off
	auto_https off
	persist_config off
	grace_period 20s
	servers {
		trusted_proxies static 127.0.0.1/32
		client_ip_headers X-Real-IP
	}
}

http://:${manifest.port} {
	bind 127.0.0.1
	root * ${appDir}/${manifest.root}

	# Every path with a part that starts with a dot, except below /.well-known/.
	@hidden not path_regexp ^(/\\.well-known)?(/([^./][^/]*)?)*$
	respond @hidden 404

	# Files that no visitor should get. Without such a file the address belongs to the app.
	@never {
		path_regexp (?is:${NEVER_PUBLIC})
		file {path}
	}
	respond @never 404

	map {header.X-Forwarded-Proto} {visitor_https} {visitor_port} {visitor_scheme} {
		https on 443 https
		default "" 80 http
	}
${front}${all.length > 0 ? storedRules + php("@code ", "") : php("", "")}	file_server
}
`;
}

/**
 * Settings of PHP for every app. The folder php_ini of deploy.json is read after this file and can change them.
 * error_reporting: without deprecations, like PHP's own php.ini-production; they would fill the journal.
 * register_argc_argv: otherwise PHP 8.3 and 8.4 take command line options from the address (/?--env=local, CVE-2024-52301).
 * user_ini.filename: otherwise an uploaded .user.ini can make PHP run an uploaded image.
 * output_buffering: the value of php.ini-production too. Without it the first echo sends status 200, and a page that
 * fails after that is no longer a 500.
 * zend.exception_ignore_args: without it, a stack trace in the log has the values of the arguments, such as a password.
 * session.*: Debian's defaults point to a folder that the app cannot write to and that a cron job cleans.
 */
export const PHP_INI = `; Shiplite: pengaturan PHP bawaan. Untuk mengubahnya, isi php_ini di deploy.json.
display_errors=0
log_errors=1
error_reporting=E_ALL & ~E_DEPRECATED
html_errors=0
register_argc_argv=0
user_ini.filename=
output_buffering=4096
expose_php=0
upload_max_filesize=20M
post_max_size=25M
session.save_path=/tmp
session.gc_probability=1
zend.exception_ignore_args=1
`;

/**
 * The program of the unit. It uses nothing but bash itself, PHP-FPM, and Caddy: PATH may come from the .env of the app.
 */
export const PHP_SERVE = `#!/bin/bash
# php-serve <php-fpm program> <folder with php-fpm.conf, web.caddy, and php.ini>
# Runs PHP-FPM and Caddy as one service. When one of them ends, the service ends, and systemd starts both again: the
# workers of a PHP-FPM that is gone still answer for a while, so nobody else would notice.
# It looks again and again whether both are there: "wait -n" can miss a program that has just ended, and never return.
set -u
program=$1 dir=$2 runtime=$RUNTIME_DIRECTORY
stopping=''
trap 'stopping=1' TERM
exec {clock}<> <(:) # an empty pipe: waiting for data from it is a sleep that needs no program
exec {log}>&2 2>/dev/null # bash itself would report every program that was killed

nap() { read -rt "$1" -u "$clock"; }
alive() { kill -0 "$1"; }
say() { echo "php-serve: $1" >&"$log"; }

# finish <pid> <signal> <seconds>: asks a program to end, and kills it when the time is up. The time is counted in naps,
# because the clock of the server can jump.
finish() {
  local i
  for ((i = 0; i < $3 * 20; i++)); do
    # Again every second: a program that has only just been started can miss a signal.
    ((i % 20)) || kill "-$2" "$1"
    alive "$1" || return
    nap 0.05
  done
  kill -KILL "$1"
}

"$program" -F -O -c "$dir/php.ini" -y "$dir/php-fpm.conf" 2>&"$log" {log}>&- {clock}>&- &
fpm=$!
for ((i = 0; i < 100; i++)); do
  if [[ -n $stopping || -S $runtime/php.sock ]] || ! alive "$fpm"; then break; fi
  nap 0.05
done
if [[ -n $stopping ]]; then
  # Nobody has sent a request yet. Not SIGQUIT: bash starts programs with that one ignored, until they handle it.
  finish "$fpm" TERM 6
  exit 0
fi
if [[ ! -S $runtime/php.sock ]] || ! alive "$fpm"; then
  say "PHP-FPM tidak dapat dimulai."
  finish "$fpm" TERM 1
  exit 1
fi

# Caddy keeps some files of its own; they belong in the runtime folder, not in the data of the app.
XDG_DATA_HOME=$runtime XDG_CONFIG_HOME=$runtime \\
  /usr/bin/caddy run --config "$dir/web.caddy" --adapter caddyfile 2>&"$log" {log}>&- {clock}>&- &
web=$!
while [[ -z $stopping ]] && alive "$fpm" && alive "$web"; do nap 0.2; done

if [[ -z $stopping ]]; then
  name=Caddy ended=$web
  if ! alive "$fpm"; then name=PHP-FPM ended=$fpm; fi
  wait "$ended" # returns at once, with the exit code: this program is gone
  say "$name berhenti (kode $?). Layanan dimulai ulang."
  finish "$web" TERM 1
  finish "$fpm" TERM 1
  exit 1
fi
# First Caddy finishes the requests it has (grace_period), then PHP-FPM the work after them (process_control_timeout).
finish "$web" TERM 21
finish "$fpm" QUIT 6
exit 0
`;

/**
 * The files of one release, for <release>/<platformDir>/.
 * @param {PhpManifest} manifest
 * @param {string} appDir absolute path of /srv/apps/<name>/current
 * @param {Stored} stored
 * @returns {{ name: string, content: string, mode: number }[]}
 */
export function phpFiles(manifest, appDir, stored) {
  return [
    { name: "php-serve", content: PHP_SERVE, mode: 0o755 },
    { name: "php-fpm.conf", content: renderFpmConfig(manifest), mode: 0o644 },
    { name: "web.caddy", content: renderWebConfig(manifest, appDir, stored), mode: 0o644 },
    { name: "php.ini", content: PHP_INI, mode: 0o644 },
  ];
}
