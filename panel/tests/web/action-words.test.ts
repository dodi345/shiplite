import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { jobTitle } from "../../web/src/format";
import { auditTitle } from "../../web/src/lib/audit-words";

// Every action the server writes to the history and every job of the engine must have words: a raw code on the screen
// means a new one was added without them.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const sources = globSync("**/*.ts", { cwd: SRC }).map((file) =>
  readFileSync(`${SRC}/${file}`, "utf8"),
);

/** Names that are put together in the code: the part before or after the changing one, and what it can be. */
const COMPOSED: Record<string, string[]> = {
  "${channel}-test": ["telegram-test", "discord-test"],
  "space-${action}": ["space-freeze", "space-unfreeze", "space-remove"],
  "runtime-${action}": ["runtime-add", "runtime-update", "runtime-remove"],
};
/** Where an action is named: audit(c, "x"), refuseCode(c, "x"), { action: "x" }, { type: "x" } of a job. */
const NAMED = [
  /\b(?:audit|refuseCode)\(\s*c,\s*(["`])(.+?)\1/g,
  /\baction: (["`])([^"`]+)\1(?! \|)/g,
  /\btype: (["`])((?:app|dns|backup|github|runtime|space)-.+?)\1/g,
  /\bconst type = (["`])(.+?)\1/g,
  // A parameter that is one of a few names.
  /(?<=\b(?:action|type): (?:"[a-z-]+" \| )*)(")([a-z]+-[a-z-]+)"/g,
  // The doors of the panel, and what a disconnect is called.
  /(["`])((?:pintu(?:-[a-z]+)?|(?:github|dns|backup)-disconnect))\1/g,
];
const actions = new Set(
  sources.flatMap((text) =>
    NAMED.flatMap((form) => [...text.matchAll(form)].map((match) => match[2] ?? "")),
  ),
);
const jobs = (() => {
  const engine = readFileSync(new URL("../../../engine/lib/jobs.js", import.meta.url), "utf8");
  const kinds = /\nconst KINDS = \{\n([\s\S]+?)\n\};/.exec(engine)?.[1] ?? "";
  return [...kinds.matchAll(/^ {2}"([a-z-]+)": /gm)].map((match) => match[1] ?? "");
})();

it("every action in the history has words", () => {
  const names = [...actions].flatMap((name) => COMPOSED[name] ?? [name]);
  // The reading itself works: names from each form in the code.
  for (const name of ["login", "env-unset", "restart", "app-exec", "backup-now", "pintu-tunnel"])
    expect(names).toContain(name);
  for (const name of ["space-create", "space-freeze", "space-member-add", "user-role", "app-move"])
    expect(names).toContain(name);
  expect(names.filter((name) => name.includes("$"))).toEqual([]);
  expect(names.filter((name) => auditTitle(name) === name)).toEqual([]);
});

it("every job has a title, and words in the history", () => {
  expect(jobs).toContain("app-move");
  expect(jobs.length).toBeGreaterThan(11);
  // The panel starts these; their engine side came later.
  const all = [...jobs, "space-freeze", "space-unfreeze", "space-remove"];
  expect(all.filter((type) => jobTitle({ type, target: null }).startsWith("Proses "))).toEqual([]);
  expect(all.filter((type) => auditTitle(type) === type)).toEqual([]);
});
