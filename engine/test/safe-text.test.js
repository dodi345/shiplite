// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { cutText, safeText, withSafeLog } from "../lib/safe-text.js";
import { fakeSystem } from "./helpers.js";

describe("text that somebody else wrote", () => {
  it("has no commands for a terminal, and no characters that cannot be seen", () => {
    assert.equal(safeText("a\x1b]0;judul palsu\x07b\x1b[2J\x1b[1;1Hc\x1b[31mmerah\x1b[0m\x1b]8;;https://x.example\x1b\\d"), "abcmerahd");
    assert.equal(safeText("a\x9b2Jb\u202ec\x7fd\re\0f\u2028g\ufeffh\x1b"), "a2Jbcdefgh");
    assert.equal(safeText("x\ud83d y\ude00"), "x y");
    const kept = "✗ harga\tkopi\n  naik 10% 👩‍💻 é —";
    assert.equal(safeText(kept), kept);
  });

  it("many beginnings of a command do not take long", () => {
    const started = process.cpuUsage().user;
    for (const part of ["\x1b]", "\x1b[", "\x1b[0;", "\x1b]a"]) safeText(part.repeat(300_000));
    assert.ok(process.cpuUsage().user - started < 3_000_000);
  });

  it("is cut between characters", () => {
    assert.equal(cutText("ab😀", 3), "ab");
    assert.equal(cutText("ab😀", 4), "ab😀");
    assert.equal(cutText("abc", 2), "ab");
  });

  it("does not reach the log", () => {
    const fake = fakeSystem();
    withSafeLog(fake.sys).log("baris\x1b[2J satu\nbaris dua");
    assert.deepEqual(fake.logs, ["baris satu\nbaris dua"]);
  });

  // It runs as root with the real paths, so its text is looked at and not its work.
  it("shiplite-deploy, whose output is the log of GitHub, writes nothing else", () => {
    const source = fs.readFileSync(new URL("../bin/shiplite-deploy", import.meta.url), "utf8");
    assert.match(source, /const sys = withSafeLog\(realSystem\(\)\);/);
    const written = source.split("\n").filter((line) => line.includes("console.") && line.includes("${") || /console\.\w+\([a-z]/.test(line));
    assert.ok(written.length >= 2);
    for (const line of written) assert.match(line, /console\.error\(safeText\(/);
  });
});
