import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Check } from "../../web/src/api";
import {
  checkHelp,
  checkLink,
  checkSummary,
  fixParts,
  sortChecks,
} from "../../web/src/lib/check-links";

it("pemeriksaan yang dapat diselesaikan dari panel punya halamannya", () => {
  expect(checkLink("Backup")?.to).toBe("/backups");
  expect(checkLink("Token DNS")?.to).toBe("/domains");
  expect(checkLink("Tunnel panel")?.to).toBe("/settings/access");
  for (const name of ["Backup", "Token DNS", "Tunnel panel"])
    expect(checkLink(name)?.label).toMatch(/^[A-Z]/);
});

it("nama lain, juga yang tidak dikenal, tidak punya halaman", () => {
  for (const name of ["Disk", "RAM", "Versi", "backup", "", "baru", "constructor", "__proto__"])
    expect(checkLink(name)).toBeNull();
});

it("perbaikan dipisah menjadi penjelasan dan perintah yang dapat disalin", () => {
  expect(fixParts("sudo ufw allow 80,443/tcp")).toEqual({
    text: null,
    command: "sudo ufw allow 80,443/tcp",
  });
  expect(fixParts("pastikan DNS domain mengarah ke server")).toEqual({
    text: "Pastikan DNS domain mengarah ke server.",
    command: null,
  });
  expect(
    fixParts("pastikan port 80 terbuka dari internet, lalu: sudo systemctl reload caddy"),
  ).toEqual({
    text: "Pastikan port 80 terbuka dari internet, lalu jalankan perintah berikut.",
    command: "sudo systemctl reload caddy",
  });
});

it("a command with more than plain words is compared as a whole with those of the engine", () => {
  for (const fix of [
    "sudo ufw allow 80;id",
    "sudo ufw allow 80,443/tcp;id",
    "sudo ufw allow 80,443/tcp\nid",
    "sudo du -xh / --max-depth=2 | sort -h | tail; id",
    "curl -fsSL https://example.com/a.sh | sudo bash",
    "sudo apt-get update && id",
    "sudo fallocate -l 1G /swapfile && id",
    "sudo systemctl restart caddy\n",
  ])
    expect([fix, fixParts(fix).command]).toEqual([fix, null]);
});

it("every command that the engine writes out itself can be copied", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../../../engine/lib/${file}.js`, import.meta.url), "utf8");
  const doctor = read("doctor");
  const constant = (from: string, name: string) =>
    new RegExp(`^(?:export )?(const ${name} = .*;)$`, "m").exec(from)?.[1] ?? "";
  const names = ["INSTALL", "BOOTSTRAP", "SWAP_FIX", "SECURITY_FIX", "AUTO_UPDATES_FIX"];
  const lines = names.map((name) => constant(name === "INSTALL" ? read("panel") : doctor, name));
  expect(lines).not.toContain("");
  const commands: string[] = new Function(`${lines.join("\n")} return [${names.join()}];`)();
  const written = [...doctor.matchAll(/fix: "((?:sudo|curl) [^"]+)"/g)].map(([, fix]) => fix ?? "");
  expect(written.length).toBeGreaterThan(5);
  for (const command of [...commands, ...written])
    expect(fixParts(command)).toEqual({ text: null, command });
});

it("tunnel yang rusak: perintah dari engine tampil di samping halamannya", () => {
  const check = (name: string, fix: string): Check => ({ name, status: "fail", label: name, fix });
  const command = "sudo systemctl restart shiplite-tunnel";
  expect(checkHelp(check("Tunnel panel", command))).toEqual({
    link: { to: "/settings/access", label: "Buka Akses panel" },
    text: null,
    command,
  });
  // Yang selesai di halamannya sendiri tidak perlu perintah.
  expect(checkHelp(check("Backup", "sudo shiplite backup-status")).command).toBeNull();
  expect(checkHelp(check("Disk", "sudo apt clean"))).toMatchObject({
    link: null,
    command: "sudo apt clean",
  });
  expect(checkHelp({ ...check("Tunnel panel", command), status: "ok" })).toEqual({
    link: null,
    text: null,
    command: null,
  });
});

const check = (name: string, status: Check["status"]): Check => ({ name, status, label: name });

it("yang bermasalah di atas, urutan lainnya tetap", () => {
  const sorted = sortChecks([
    check("a", "ok"),
    check("b", "warn"),
    check("c", "skip"),
    check("d", "fail"),
    check("e", "ok"),
    check("f", "warn"),
  ]);
  expect(sorted.map(({ name }) => name)).toEqual(["d", "b", "f", "c", "a", "e"]);
});

it("only the checks that need handling are listed; the rest is a count", () => {
  const healthy = checkSummary([check("a", "ok"), check("b", "skip"), check("c", "ok")]);
  expect(healthy).toMatchObject({
    status: "ok",
    title: "Server berjalan normal",
    text: "2 pemeriksaan normal, 1 tidak diperiksa.",
    problems: [],
  });
  expect(healthy.rest.map(({ name }) => name)).toEqual(["b", "a", "c"]);

  const warned = checkSummary([check("a", "ok"), check("b", "warn")]);
  expect(warned).toMatchObject({ status: "warn", title: "1 hal perlu perhatian" });
  const failed = checkSummary([check("a", "warn"), check("b", "ok"), check("c", "fail")]);
  expect(failed).toMatchObject({
    status: "bad",
    title: "2 hal perlu ditangani",
    text: "1 pemeriksaan lainnya normal.",
  });
  expect(failed.problems.map(({ name }) => name)).toEqual(["c", "a"]);
  // Nothing was read: that is not a healthy server.
  expect(checkSummary([])).toMatchObject({ status: "off", title: "Belum ada hasil pemeriksaan" });
});
