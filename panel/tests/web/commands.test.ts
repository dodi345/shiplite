import { describe, expect, it } from "vitest";
import type { DatabaseView } from "../../web/src/api";
import { setupCommand } from "../../web/src/lib/backup-key";
import { fixParts } from "../../web/src/lib/check-links";
import { backupCommands, commandWord, sshCommand } from "../../web/src/lib/commands";
import { importCommand, restoreCommands, tunnelCommand } from "../../web/src/lib/database-words";
import { linkCommand } from "../../web/src/lib/inspection";
import { secretsRefusal } from "../../web/src/lib/repo-setup";

// A manager pastes these into a terminal, often as root. A member chooses names, hosts, repositories and domains.

const HOSTILE = [
  "x $(id>/tmp/p) ;",
  "$(id)",
  "`id`",
  "a;id",
  "a|sh",
  "a&id",
  "a>b",
  "a<b",
  "a'b",
  'a"b',
  "a\\b",
  "a\nid",
  "a b",
  "a*",
  "a?",
  "{a,b}",
  "~root",
  "$IFS",
  "a#b",
  "!!",
  "--with-env",
  "-rf",
  "",
  "\u202ea",
];
/** What the shell does nothing with, beside the places that a person fills in. */
const plain = (command: string) =>
  command.replace(/<[a-z- ]+>/g, "X").match(/^[A-Za-z0-9 ._:@/[\]-]+$/) !== null;

const view = (host: string) => ({ engine: "postgres", host, port: 5432 }) as DatabaseView;
const FILE = "2026-12-20T20-00-03Z.tar.gz.spb";

const BUILDERS: [string, (value: string) => string[]][] = [
  ["import, id", (v) => [importCommand(v, "main")]],
  ["import, space", (v) => [importCommand("dtoko0001", v)]],
  ["restore, id", (v) => restoreCommands(v, FILE, "main")],
  ["restore, file", (v) => restoreCommands("dtoko0001", v, "main")],
  ["restore, space", (v) => restoreCommands("dtoko0001", FILE, v)],
  ["restore, new name", (v) => restoreCommands("dtoko0001", FILE, "main", v)],
  ["tunnel, host", (v) => [tunnelCommand(view(v), "192.0.2.10")]],
  ["tunnel, server", (v) => [tunnelCommand(view("127.0.0.1"), v)]],
  ["backup, app", (v) => backupCommands(v, FILE)],
  ["backup, file", (v) => backupCommands("kedai", v)],
  ["ssh to the panel", (v) => [sshCommand(v)]],
  ["link, app", (v) => [linkCommand(v, "contoh/toko")]],
  ["link, repository", (v) => [linkCommand("toko", v), linkCommand("toko", `contoh/${v}`)]],
  ["storage, space", (v) => [setupCommand("manager", v) ?? ""]],
];

describe("commands for the terminal", () => {
  it.each(BUILDERS)("%s: a hostile value never gets in", (_, build) => {
    for (const value of HOSTILE)
      for (const command of build(value)) {
        expect(command).toSatisfy(plain);
        expect(command.split(" ")).not.toContain(value);
      }
  });

  it("a value from an engine text is copied only in the form that the engine writes", () => {
    const refusal = (command: string) =>
      secretsRefusal(
        `repositori sudah memiliki secret DEPLOY_HOST yang bukan dari sambungan ini; jalankan ${command}\nSetelah itu, coba lagi`,
      );
    expect(refusal("sudo shiplite github-link toko contoh/toko")?.command).toBe(
      "sudo shiplite github-link toko contoh/toko",
    );
    for (const value of HOSTILE.filter((v) => v !== "" && !/\s/.test(v))) {
      const { command } = refusal(`sudo shiplite github-link ${value} contoh/toko`) ?? {};
      expect(command ?? "").toSatisfy((text: string) => text === "" || plain(text));
      const other = refusal(`sudo shiplite github-link toko contoh/${value}`) ?? { command: "" };
      expect(other.command).toSatisfy((text: string) => text === "" || plain(text));
    }
  });

  it("a fix of the engine: its own fixed commands, and otherwise only plain words", () => {
    for (const value of HOSTILE.filter((v) => !/^[\w -]*$/.test(v))) {
      expect(fixParts(`sudo shiplite restart ${value}`).command).toBeNull();
      expect(fixParts(`periksa isinya, lalu: sudo rm -r /srv/${value}`).command).toBeNull();
    }
    expect(fixParts("sudo shiplite restart kedai").command).toBe("sudo shiplite restart kedai");
  });

  it("ordinary values stay as they are", () => {
    for (const value of ["kedai-2", "dtoko0001", "toko_2", "db.example.com", FILE, "192.0.2.10"])
      expect(commandWord(value, "nama")).toBe(value);
    expect(commandWord("a b", "nama")).toBe("<nama>");
    expect(backupCommands("kedai", FILE)).toEqual([
      `sudo shiplite backup-verify kedai ${FILE}`,
      `sudo shiplite backup-restore kedai ${FILE}`,
    ]);
    expect(tunnelCommand(view("2001:db8::1"), null)).toBe(
      "ssh -N -L 15432:[2001:db8::1]:5432 <pengguna>@<ip-server>",
    );
    expect(sshCommand(null)).toBe("ssh -L 4600:127.0.0.1:4600 <pengguna>@<alamat-server>");
  });
});
