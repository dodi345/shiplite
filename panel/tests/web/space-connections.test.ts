import { describe, expect, it } from "vitest";
import type { DnsStatus, SpaceNotifications } from "../../web/src/api";
import { keyFileName, setupCommand } from "../../web/src/lib/backup-key";
import { asksDoors, conflictText, serverAddress } from "../../web/src/lib/dns-words";
import {
  channelCards,
  seesAccess,
  startsClosed,
  usesServerText,
} from "../../web/src/lib/space-channels";

describe("which notification channels a person sees", () => {
  const cards = (role: "manager" | "member", shared: boolean, space: string) =>
    channelCards({ role, shared }, space);
  it("a server with one space has only those of the server, as in 0.5", () => {
    expect(cards("manager", false, "main")).toEqual({ server: true, own: false });
  });
  it("those of the server are for managers in the main space", () => {
    expect(cards("manager", true, "main")).toEqual({ server: true, own: true });
    expect(cards("manager", true, "s3f9k2")).toEqual({ server: false, own: true });
    expect(cards("member", true, "main")).toEqual({ server: false, own: true });
    expect(cards("member", true, "s3f9k2")).toEqual({ server: false, own: true });
  });
  it("the same holds for Cloudflare Access", () => {
    expect(seesAccess({ role: "manager" }, "main")).toBe(true);
    expect(seesAccess({ role: "manager" }, "s3f9k2")).toBe(false);
    expect(seesAccess({ role: "member" }, "main")).toBe(false);
  });
});

describe("the main space without channels of its own", () => {
  const none: SpaceNotifications = {
    telegram: "off",
    discord: "off",
    chatId: null,
    usesServer: true,
  };
  it("shows one line instead of two empty rows", () => {
    expect(startsClosed(none)).toBe(true);
    expect(startsClosed({ ...none, usesServer: false })).toBe(false);
    // A token without a chat still needs its row.
    expect(startsClosed({ ...none, telegram: "no-chat" })).toBe(false);
  });
  it("says that nothing is sent if the server has no channel either", () => {
    const state = (telegram: "none" | "ok", discord: "none" | "ok") => ({
      telegram: { state: telegram },
      discord: { state: discord },
    });
    expect(usesServerText(state("ok", "none"))).toMatch(/memakai saluran server/);
    expect(usesServerText(state("none", "none"))).toMatch(/hanya tampil di panel/);
    // Not read yet: no promise that something is sent.
    expect(usesServerText(null)).toMatch(/memakai saluran server/);
  });
});

describe("the address for a manual record", () => {
  it("comes from the DNS state, for every role", () => {
    const off: DnsStatus = { configured: false, serverIp: "192.0.2.10" };
    expect(serverAddress(off)).toBe("192.0.2.10");
    expect(serverAddress({ configured: false, serverIp: null })).toBeNull();
    expect(serverAddress({ configured: false })).toBeNull();
    expect(serverAddress(null)).toBeNull();
  });
  it("a manager asks for the address itself if the DNS state cannot be read, as in 0.5", () => {
    const failed = "Cloudflare tidak menjawab";
    expect(asksDoors("manager", null, failed)).toBe(true);
    // Not read yet, or known already.
    expect(asksDoors("manager", null, null)).toBe(false);
    expect(asksDoors("manager", { configured: false, serverIp: "192.0.2.10" }, failed)).toBe(false);
    // The doors of the server are not for members.
    expect(asksDoors("member", null, failed)).toBe(false);
  });
  it("is the one saved with Cloudflare if there is one", () => {
    const on = { configured: true as const, zones: [], outside: [] };
    expect(serverAddress({ ...on, originIp: "192.0.2.20", serverIp: "192.0.2.10" })).toBe(
      "192.0.2.20",
    );
  });
});

it("a domain used in another space is explained without naming its app", () => {
  expect(conflictText("dipakai app lain")).toBe(conflictText("dipakai aplikasi lain"));
  expect(conflictText("dipakai app lain")).toMatch(/aplikasi lain di server ini.*pengelola server/);
});

describe("the file of the backup key", () => {
  const publicKey = `spb-pub-${"Ab3".repeat(15).slice(0, 43)}`;
  const start = publicKey.slice(8, 20);
  it("is called as in 0.5 on a server with one space", () => {
    expect(keyFileName(publicKey, "2026-12-23", null)).toBe(
      `kunci-privat-cadangan-${start}-2026-12-23.txt`,
    );
  });
  it("names the space on a shared server, safely for every file system", () => {
    expect(keyFileName(publicKey, "2026-12-23", "Toko Budi / 2")).toBe(
      `kunci-privat-cadangan-toko-budi-2-${start}-2026-12-23.txt`,
    );
    expect(keyFileName(publicKey, "2026-12-23", "店")).toBe(
      `kunci-privat-cadangan-${start}-2026-12-23.txt`,
    );
  });
});

it("only a manager is told to set up the storage in the terminal, for the space they are in", () => {
  expect(setupCommand("manager", "main")).toBe("sudo shiplite backup-setup");
  expect(setupCommand("manager", "s3f9k2")).toBe("sudo shiplite backup-setup --space s3f9k2");
  expect(setupCommand("member", "main")).toBeNull();
});
