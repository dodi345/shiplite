// @ts-check
// While packages are updated, systemd can start itself again. For a moment systemctl then has no answer, about services
// that run as before.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { realRun } from "../lib/system.js";

/** What systemctl 255 wrote while systemd started itself again. */
const LOST = [
  "Failed to retrieve unit state: Transport endpoint is not connected",
  "Failed to get properties: Message recipient disconnected from message bus without replying",
  "Failed to get load state of app@toko.service: Connection reset by peer",
  "Warning! D-Bus connection terminated.\nFailed to wait for response: Connection reset by peer",
  "Reload daemon failed: Transport endpoint is not connected",
];

describe("systemctl while systemd starts itself again", () => {
  /** @type {string} */
  let dir;
  const { PATH } = process.env;
  const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
  /**
   * A command that fails some times and then answers.
   * @param {string} name @param {number} failures @param {string} message
   */
  const command = (name, failures, message) => {
    fs.writeFileSync(path.join(dir, "message"), `${message}\n`);
    fs.writeFileSync(
      path.join(dir, name),
      `#!/bin/sh\necho "$*" >> "${dir}/calls"\nif [ "$(wc -l < "${dir}/calls")" -le ${failures} ]; then cat "${dir}/message" >&2; exit 1; fi\necho active\n`,
      { mode: 0o755 },
    );
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "systemctl-"));
    process.env.PATH = `${dir}:${PATH}`;
  });
  afterEach(() => {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true });
  });

  for (const message of LOST) {
    it(`asks again after: ${message.split("\n").at(-1)}`, () => {
      command("systemctl", 2, message);
      assert.deepEqual(realRun("systemctl", ["is-active", "app@toko.service"]), { status: 0, stdout: "active\n", stderr: "" });
      assert.deepEqual(calls(), Array(3).fill("is-active app@toko.service"));
    });
  }

  it("does not repeat a command that failed for another reason", () => {
    command("systemctl", 1, "Job for app@toko.service failed because the control process exited with error code.");
    assert.equal(realRun("systemctl", ["restart", "app@toko.service"]).status, 1);
    assert.equal(calls().length, 1);
  });

  it("does not repeat other programs", () => {
    command("curl", 1, "curl: (56) Recv failure: Connection reset by peer");
    assert.equal(realRun("curl", ["http://127.0.0.1"]).status, 1);
    assert.equal(calls().length, 1);
  });

  it("gives up when the answer does not come back", (t) => {
    const pause = t.mock.method(Atomics, "wait", () => "timed-out");
    command("systemctl", 1000, LOST[0]);
    const { status, stderr } = realRun("systemctl", ["is-active", "app@toko.service"]);
    assert.equal(status, 1);
    assert.match(stderr, /Transport endpoint/);
    assert.ok(pause.mock.callCount() >= 10);
    assert.equal(calls().length, pause.mock.callCount() + 1);
  });
});
