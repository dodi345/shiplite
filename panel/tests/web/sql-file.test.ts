import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES } from "../../src/http/uploads";
import { MAX_UPLOAD, sqlFileProblem } from "../../web/src/lib/sql-file";

const file = (...parts: (string | Uint8Array<ArrayBuffer>)[]) => new Blob(parts);
const PG = "--\n-- PostgreSQL database dump\n--\n\nSET statement_timeout = 0;\n";
const MYSQL = "-- MySQL dump 10.13  Distrib 8.4.0\n--\n-- Host: localhost\n";

describe("a chosen SQL file, before it is sent", () => {
  it("fits: text, compressed text and an archive of PostgreSQL", async () => {
    expect(await sqlFileProblem(file(PG), "postgres")).toBeNull();
    expect(await sqlFileProblem(file(new Uint8Array(gzipSync(PG))), "postgres")).toBeNull();
    expect(await sqlFileProblem(file("PGDMP\x01\x10"), "postgres")).toBeNull();
    expect(await sqlFileProblem(file(MYSQL), "mariadb")).toBeNull();
    expect(await sqlFileProblem(file("-- phpMyAdmin SQL Dump\n"), "mariadb")).toBeNull();
    // Not recognised: the server knows more.
    expect(await sqlFileProblem(file("CREATE TABLE a (b int);"), "postgres")).toBeNull();
  });

  it("another kind of database, also when compressed", async () => {
    const mysql = "Berkas ini berasal dari MySQL atau MariaDB, sedangkan database ini PostgreSQL.";
    const postgres = "Berkas ini berasal dari PostgreSQL, sedangkan database ini MariaDB.";
    for (const text of [
      MYSQL,
      "-- MariaDB dump 10.19\n",
      "/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n",
      "-- phpMyAdmin SQL Dump\n",
    ])
      expect(await sqlFileProblem(file(text), "postgres")).toEqual({ text: mysql });
    const large = PG + "x".repeat(300_000);
    for (const blob of [file(PG), file("PGDMP"), file(new Uint8Array(gzipSync(large)))])
      expect(await sqlFileProblem(blob, "mariadb")).toEqual({ text: postgres });
  });

  it("not an export: zip, SQLite, empty", async () => {
    const zip = await sqlFileProblem(file("PK\x03\x04abc"), "postgres");
    expect(zip?.text).toContain("Ekstrak");
    const sqlite = await sqlFileProblem(file("SQLite format 3\0"), "postgres");
    expect(sqlite?.text).toContain("SQLite");
    expect(await sqlFileProblem(file(), "postgres")).toEqual({ text: "Berkas itu kosong." });
    // Damaged after its first bytes: for the server to say.
    expect(await sqlFileProblem(file(new Uint8Array([0x1f, 0x8b, 1, 2])), "postgres")).toBeNull();
  });

  it("too large: the terminal, with the same limit as the server", async () => {
    expect(MAX_UPLOAD).toBe(MAX_UPLOAD_BYTES);
    const large = { size: MAX_UPLOAD + 1, slice: () => file("PK\x03\x04") } as unknown as Blob;
    expect(await sqlFileProblem(large, "postgres")).toEqual({ text: null });
  });
});
