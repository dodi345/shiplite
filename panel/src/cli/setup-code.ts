// Buat kode setup sekali pakai. Dipanggil engine (systemd-run sebagai user panel), keluarannya satu baris JSON.
//   node dist/cli/setup-code.js first | add <nama> [manager | member <id ruang>] | reset <nama>
// Without a role, `add` makes a manager of the main space; on a shared server the role must be named.
// Exit 0 = sukses (stdout: {"code","expiresAt","username"}); 1 = ditolak (stderr: alasan); 2 = argumen salah.
import { pathToFileURL } from "node:url";
import { USERNAME_RE } from "../auth/setup-code.js";
import { type Grant, OWNER, openStore, type Store } from "../store.js";

type Result = { status: 0 | 1 | 2; stdout: string; stderr: string };

const USAGE =
  "pemakaian: setup-code first | add <nama> [manager | member <id ruang>] | reset <nama>";
const fail = (stderr: string, status: 1 | 2 = 1): Result => ({ status, stdout: "", stderr });

export function setupCodeCommand(argv: string[], store: Store): Result {
  const [command, name, ...rest] = argv;
  if (command === "first" && name === undefined) {
    if (store.countUsers() > 0)
      return fail("sudah ada admin; tambah user: sudo shiplite panel-user add <nama>");
    return ok(store.createSetupCode("first", null), null);
  }
  const grant = command === "add" ? parseGrant(rest) : rest.length === 0 ? OWNER : null;
  if ((command === "add" || command === "reset") && name !== undefined && grant !== null) {
    if (!USERNAME_RE.test(name))
      return fail("nama user: huruf, angka, titik, garis bawah, atau strip, 3–32 karakter");
    const exists = store.findUser(name) !== null;
    if (command === "add" && exists)
      return fail(`user ${name} sudah ada; atur ulang: sudo shiplite panel-user reset ${name}`);
    if (command === "reset" && !exists) return fail(`user ${name} tidak ada`);
    if (command === "reset") return ok(store.createSetupCode("reset", name), name);
    const spaces = store.listSpaces();
    if (rest.length === 0 && spaces.length > 1)
      return fail(
        `server ini dipakai bersama; sebutkan perannya: sudo shiplite panel-user add ${name} manager | member <ruang>, atau tambahkan dari panel (menu Ruang)`,
      );
    if (!spaces.some(({ id }) => id === grant.space)) return fail(`ruang ${grant.space} tidak ada`);
    return ok(store.createSetupCode("add", name, "terminal", grant), name);
  }
  return fail(USAGE, 2);
}

function parseGrant([role, space, ...rest]: string[]): Grant | null {
  if (role === undefined || (role === "manager" && space === undefined)) return OWNER;
  if (role !== "member" || space === undefined || rest.length > 0) return null;
  return { role, space };
}

function ok(created: { code: string; expiresAt: string }, username: string | null): Result {
  return {
    status: 0,
    stdout: JSON.stringify({ code: created.code, expiresAt: created.expiresAt, username }),
    stderr: "",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = openStore(process.env.DATABASE_PATH || "data/panel.db");
  let result: Result;
  try {
    result = setupCodeCommand(process.argv.slice(2), store);
  } finally {
    store.close();
  }
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exit(result.status);
}
