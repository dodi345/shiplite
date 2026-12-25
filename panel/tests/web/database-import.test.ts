import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DatabaseEngine, DatabaseTest, JobView } from "../../web/src/api";
import {
  importCommand,
  importEffects,
  importSummary,
  importWaits,
  missingVersion,
  newerVersion,
} from "../../web/src/lib/database-words";
import { jobResult } from "../../web/src/lib/job-result";
import { importResult } from "../../web/src/pages/databases/Import";
import { TestResultView, testPassed } from "../../web/src/pages/databases/parts";

const html = (text: unknown) => renderToStaticMarkup(createElement("p", null, text as string));

describe("import, in words", () => {
  it("says before the start what is replaced, kept, restarted and how much room it takes", () => {
    const text = importEffects({ name: "toko", links: [{ app: "kasir", variables: [] }] }).join(
      "\n",
    );
    expect(text).toContain("Isi toko yang sekarang digantikan");
    expect(text).toContain("7 hari");
    expect(text).toContain("dua kali");
    expect(text).toMatch(/kasir .*dimulai ulang/);
    expect(importEffects({ name: "toko", links: [] }).join("\n")).not.toContain("dimulai ulang");
  });

  it("names the command for a large file, with the space unless it is the main one", () => {
    expect(importCommand("dtoko0001", "main")).toBe("sudo shiplite db import dtoko0001 <berkas>");
    expect(importCommand("dtoko0001", "s1toko")).toBe(
      "sudo shiplite db import dtoko0001 <berkas> --space s1toko",
    );
  });

  it("says why an import cannot start, also when the tools for the source are missing", () => {
    const of = (extra: object) =>
      importWaits({ busy: false, way: "copy", file: null, passed: true, missing: null, ...extra });
    expect(of({})).toBeNull();
    expect(of({ busy: true })).toBe("Menunggu proses lain selesai.");
    expect(of({ passed: false })).toBe("Tes koneksi harus berhasil dahulu.");
    expect(of({ missing: 18 })).toBe("Alat PostgreSQL 18 belum terpasang di server.");
    expect(of({ way: "file", file: "sending" })).toBe("Menunggu unggahan selesai.");
    expect(of({ way: "file", file: null })).toBe("Pilih berkasnya dahulu.");
    expect(of({ way: "file", file: "ready", missing: 18 })).toBeNull();
  });

  it("shows what the engine says about a good import", () => {
    const log = "memuat…\nImpor selesai: 42 tabel. 12 aturan urutan huruf disesuaikan.\n";
    expect(importSummary(log)).toBe("42 tabel. 12 aturan urutan huruf disesuaikan.");
    expect(importSummary("lain")).toBeNull();
  });

  it("knows which tools are missing, from a text of the engine and from a tested server", () => {
    const text =
      "Alat PostgreSQL 18 belum terpasang. Pengelola server dapat memasangnya di halaman Database atau dengan: sudo shiplite db tools 18";
    expect(missingVersion(text)).toBe(18);
    expect(missingVersion("Alat PostgreSQL 16 belum terpasang")).toBeNull();
    expect(missingVersion(null)).toBeNull();
    const tested = (product: DatabaseEngine, version: string): DatabaseTest => ({
      steps: [],
      server: { product, version },
      encrypted: null,
    });
    expect(newerVersion(tested("postgres", "17.2"))).toBe(17);
    expect(newerVersion(tested("postgres", "16.4"))).toBeNull();
    expect(newerVersion(tested("postgres", "19.0"))).toBeNull();
    expect(newerVersion(tested("mariadb", "17.0"))).toBeNull();
    expect(newerVersion(null)).toBeNull();
  });

  it("a failed import says that the database in use did not change, with the next step", () => {
    const failed = importResult("toko", "baris 12: relation does not exist");
    expect(failed).toMatchObject({ status: "bad", title: "Impor ke toko tidak selesai" });
    expect(html(failed.text)).toContain("Database yang dipakai tidak berubah");
    expect(importResult("toko", null).title).toBe("Impor ke toko terhenti");
    const job = (extra: Partial<JobView>): JobView => ({
      id: "1",
      type: "db-import",
      target: "toko",
      actor: "budi",
      startedAt: "",
      finishedAt: "",
      status: "failed",
      error: "x",
      ...extra,
    });
    expect(jobResult(job({}))).toMatchObject({
      title: "Impor ke database toko: tidak selesai, database yang dipakai tidak berubah",
    });
    expect(jobResult(job({ status: "ok", error: null })).title).toBe(
      "Impor ke database toko: selesai",
    );
    expect(jobResult(job({ status: "lost" })).description).toContain("mungkin sudah diganti");
  });
});

describe("the source of a copy", () => {
  const step = (name: string, ok: boolean) => ({ step: name, ok, ms: 1, problem: null });
  const readOnly = {
    steps: [
      ...["address", "port", "login", "database"].map((name) => step(name, true)),
      step("create-table", false),
    ],
    server: null,
    encrypted: true,
  } as DatabaseTest;

  it("only has to be readable", () => {
    expect(testPassed(readOnly)).toBe(false);
    expect(testPassed(readOnly, true)).toBe(true);
    const shown = renderToStaticMarkup(
      createElement(TestResultView, { result: readOnly, source: true }),
    );
    expect(shown).toContain("Koneksi berhasil");
    expect(shown).not.toContain("Boleh membuat tabel");
  });
});
