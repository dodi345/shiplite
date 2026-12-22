// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { splitCommand } from "../lib/argv.js";
import { DeployError } from "../lib/errors.js";

describe("splitCommand", () => {
  for (const [text, want] of /** @type {[string, string[]][]} */ ([
    [`node cli.js "a b" 'c d' e\\ f`, ["node", "cli.js", "a b", "c d", "e f"]],
    [`sh -c "a | b"`, ["sh", "-c", "a | b"]],
    ["  a\t b \n", ["a", "b"]],
    [`a "" ''`, ["a", "", ""]],
    [`--nama="Budi S"' x'\\!`, ["--nama=Budi S x!"]],
    // Di dalam "…" garis miring hanya melepas \\ " $ dan `; di dalam '…' tidak punya arti.
    [`echo "a\\"b\\\\c\\$d\\\`e\\nf" 'g\\h'`, ["echo", 'a"b\\c$d`e\\nf', "g\\h"]],
    ["echo a \\\n b \"c\\\nd\"", ["echo", "a", "b", "cd"]],
    ["echo 'baris 1\nbaris 2'", ["echo", "baris 1\nbaris 2"]],
  ])) {
    it(`${JSON.stringify(text)} dipecah sama dengan sh`, () => {
      assert.deepEqual(splitCommand(text), want);
      const sh = spawnSync("sh", ["-c", `printf '%s\\0' ${text.trim()}`], { encoding: "utf8" });
      assert.deepEqual(sh.stdout.split("\0").slice(0, -1), want);
    });
  }

  it("variabel, glob, pipa, dan titik koma tidak punya arti khusus", () => {
    assert.deepEqual(splitCommand("echo $HOME *.js `id` $(id) | cat && x; y > z #k"), [
      "echo", "$HOME", "*.js", "`id`", "$(id)", "|", "cat", "&&", "x;", "y", ">", "z", "#k",
    ]);
  });

  it("kosong, kutip tidak ditutup, '\\' di akhir, dan karakter NUL ditolak", () => {
    for (const text of ["", "  \n", `x "`, "x 'a", `x "a\\"`, "x \\", `"" x`, "a\0b"]) {
      assert.throws(() => splitCommand(text), DeployError, JSON.stringify(text));
    }
  });
});
