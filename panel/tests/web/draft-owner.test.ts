import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AppForm, defaultsFor } from "../../web/src/lib/manifest";
import {
  dropDraft,
  ownDrafts,
  readDraft,
  sameOwner,
  saveSent,
  saveStep,
  startDraft,
} from "../../web/src/pages/new-app/draft";

// An unfinished app belongs to one user in one space; another app may have the same name elsewhere.

const OLD = "panel-new-app:toko";
let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  return () => ownDrafts(null);
});
const as = (username: string, space: string | null, shared = true) =>
  ownDrafts({ username, shared, space });

it("a server with one space keeps using the keys of 0.5", () => {
  as("admin", "main", false);
  saveStep("toko", 3);
  expect([...stored.keys()]).toEqual([OLD]);
  expect(readDraft("toko")?.step).toBe(3);
});

it("a draft is not shown in another space or to another user", () => {
  as("budi", "s3f9k2");
  saveStep("toko", 3);
  for (const [user, space] of [
    ["budi", "s7a1bc"],
    ["budi", "main"],
    ["siti", "s3f9k2"],
    ["budi", null],
  ] as const) {
    as(user, space);
    expect(readDraft("toko"), `${user} ${space}`).toBeNull();
    dropDraft("toko");
  }
  as("budi", "s3f9k2");
  expect(readDraft("toko")?.step).toBe(3);
  dropDraft("toko");
  expect(stored.size).toBe(0);
});

it("a draft from before the server was shared goes on in the main space only", () => {
  as("admin", "main", false);
  saveStep("toko", 3);
  as("admin", "s3f9k2");
  expect(readDraft("toko")).toBeNull();
  as("admin", "main");
  expect(readDraft("toko")?.step).toBe(3);
  saveStep("toko", "progress");
  expect(readDraft("toko")?.step).toBe("progress");
  // Finished: the old one does not come back.
  dropDraft("toko");
  expect(readDraft("toko")).toBeNull();
  expect(stored.size).toBe(0);
});

describe("a space switched while the server was asked", () => {
  const form = { ...defaultsFor("node"), language: "node", name: "toko" } as AppForm;
  /** Another unfinished app of that name, in the space switched to. */
  const elsewhere = () => {
    as("budi", "s7a1bc");
    saveStep("toko", 3);
  };
  const untouched = () => {
    as("budi", "s7a1bc");
    expect(readDraft("toko")).toMatchObject({ step: 3, form: null, sent: null });
  };

  it("undoing a refused registration only touches the draft it started", () => {
    elsewhere();
    as("budi", "s3f9k2");
    const undo = startDraft(form);
    as("budi", "s7a1bc");
    undo();
    untouched();
    as("budi", "s3f9k2");
    expect(readDraft("toko")).toBeNull();

    saveStep("toko", "setup");
    const again = startDraft(form);
    as("budi", "s7a1bc");
    again();
    untouched();
    as("budi", "s3f9k2");
    expect(readDraft("toko")?.step).toBe("setup");
  });

  it("what is stored after the answer belongs to the space that asked", () => {
    elsewhere();
    as("budi", "s3f9k2");
    const mine = sameOwner();
    as("budi", "s7a1bc");
    const sent = { job: "1", manifest: "{}" };
    mine(() => saveSent("toko", sent));
    untouched();
    as("budi", "s3f9k2");
    expect(readDraft("toko")?.sent).toEqual(sent);
    as("budi", "s7a1bc");
    mine(() => dropDraft("toko"));
    untouched();
    // Also if it fails, the space of now stays in use.
    expect(() =>
      mine(() => {
        throw new Error("x");
      }),
    ).toThrow("x");
    untouched();
  });
});
