// @ts-check
import assert from "node:assert/strict";
import net from "node:net";
import { it } from "node:test";
import { realSystem } from "../lib/system.js";

it("realSystem memberi server yang jauh waktu untuk tersambung (bawaan Node 250 ms per percobaan)", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  realSystem();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 3000);
});
