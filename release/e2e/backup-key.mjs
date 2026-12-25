// Bagian peramban dari Cadangan, dengan kode halaman panel yang sama (WebCrypto; Node membaca TypeScript-nya langsung).
//
//   new                          kunci baru: {"publicKey", "privateKey"}
//   file <kunci publik>          kunci untuk satu berkas; stdin: {"privateKey", "header"}
import fs from "node:fs";
import { registerHooks } from "node:module";

// The panel's own imports have no extension: its bundler finds the file, Node does not.
registerHooks({
  resolve: (specifier, context, next) =>
    next(/^\.{1,2}\/(.*\/)?[^./]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
});
const { fileKeyFor, generateKeys } = await import("../../panel/web/src/lib/backup-key.ts");

const [command, publicKey = ""] = process.argv.slice(2);
if (command === "new") {
  console.log(JSON.stringify(await generateKeys()));
} else if (command === "file") {
  const { privateKey, header } = JSON.parse(fs.readFileSync(0, "utf8"));
  console.log(await fileKeyFor(privateKey, publicKey, header));
} else {
  throw new Error("pemakaian: backup-key.mjs new | file <kunci publik>");
}
