// Buat admin panel, atau ganti password + 2FA admin yang sudah ada (semua sesinya keluar).
// Di server: sudo shiplite exec panel node dist/cli/user.js --username <nama>
// Password diketik dua kali tanpa tampil; secret 2FA dicetak sekali untuk aplikasi authenticator.
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../auth/password.js";
import { generateSecret, otpauthUri } from "../auth/totp.js";
import { openStore } from "../store.js";

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = process.stdout.write.bind(process.stdout);
    let muted = false;
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) =>
      muted ? true : write(chunk, ...rest)) as typeof process.stdout.write;
    rl.question(question, (answer) => {
      process.stdout.write = write;
      process.stdout.write("\n");
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

const { values } = parseArgs({ options: { username: { type: "string" } } });
const username = values.username?.trim() ?? "";
if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
  console.error("Pemakaian: node dist/cli/user.js --username <nama> (3–32 huruf/angka/._-)");
  process.exit(1);
}
if (!process.stdin.isTTY) {
  console.error(
    "Jalankan di terminal (password diketik tanpa tampil): sudo shiplite exec panel node dist/cli/user.js --username …",
  );
  process.exit(1);
}

const password = await askHidden("Password baru: ");
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Password minimal ${MIN_PASSWORD_LENGTH} karakter.`);
  process.exit(1);
}
if ((await askHidden("Ulangi password: ")) !== password) {
  console.error("Password tidak sama.");
  process.exit(1);
}

const secret = generateSecret();
const store = openStore(process.env.DATABASE_PATH || "data/panel.db");
try {
  store.upsertUser(username, await hashPassword(password), secret);
} finally {
  store.close();
}
console.log(`
Admin "${username}" disimpan. Semua sesi lama keluar.

Tambahkan 2FA di aplikasi authenticator (Google Authenticator, Aegis, 1Password, dll.):
  - pilih "masukkan kunci penyiapan" / "enter setup key", akun: ${username}, kunci:
      ${secret}
  - atau tempel URI ini ke aplikasi yang mendukungnya:
      ${otpauthUri(secret, username)}

Secret ini tidak ditampilkan lagi. Hapus layar terminal setelah selesai (clear).
`);
