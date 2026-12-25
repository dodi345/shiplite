// @ts-check
// What the server saw of a service that was started just now, to explain why it failed (failures.js). Asked while the old
// version waits to come back, so everything here only reads, has a time limit, and does not throw.
import fs from "node:fs";
import path from "node:path";

/** @typedef {import("./system.js").System} System */

const WITHIN_SEC = 5;
/** Lines of one run of a service that are looked at, and that are kept for its record. */
const READ_LINES = 400;
const KEEP_LINES = 200;

/** Message ids of systemd (sd-messages.h): the text can change, these do not. */
const STARTED = "39f53479d3a045ac8e11786248231fbf";
const NOT_STARTED = "be02cf6855d2428ba40df7e9d022f03d";
const RESTARTS = "5eb03494b6584870a536b337290809b3";
const STOPPING = "de5b426a63be47a7b6ac3eaac82e2f6f";
const NO_ERROR = "7ad2d189f7e94e70a38c781354912448";

/** @param {System} sys @param {string} cmd @param {string[]} args @returns {string} */
const ask = (sys, cmd, args) => sys.run("timeout", [String(WITHIN_SEC), cmd, ...args]).stdout;

/**
 * The end of the journal now. What a service writes from here on is after it, whatever the clock does.
 * @param {System} sys
 * @returns {string | null} null = the journal does not answer
 */
export function journalEnd(sys) {
  try {
    return /^-- cursor: (\S+)$/m.exec(ask(sys, "journalctl", ["-n", "0", "--show-cursor"]))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** One time that systemd started a unit, and what it wrote about it. @typedef {{ id: string, messages: any[] }} Run */

/**
 * The runs of a unit since Shiplite started it: that one, and those that systemd made of it after a crash. An app can write
 * the same words as systemd, but not as process 1.
 * @param {System} sys
 * @param {string} unit
 * @param {string | null} since journalEnd from before the start
 * @returns {Run[]} the oldest first
 */
function runsOf(sys, unit, since) {
  if (since === null) return [];
  const fields = "MESSAGE_ID,INVOCATION_ID,UNIT_RESULT,EXIT_CODE,EXIT_STATUS";
  const text = ask(sys, "journalctl", [`--after-cursor=${since}`, "-o", "json", `--output-fields=${fields}`, "--no-pager", "_PID=1", `UNIT=${unit}`]);
  /** @type {Map<string, any[]>} */
  const byId = new Map();
  for (const line of text.split("\n")) {
    try {
      const message = JSON.parse(line);
      const id = String(message.INVOCATION_ID);
      if (/^[0-9a-f]{32}$/.test(id)) byId.set(id, [...(byId.get(id) ?? []), message]);
    } catch {
      // empty, or cut off
    }
  }
  // The version before only stops here, unless systemd started it once more just before Shiplite did.
  const runs = [...byId].map(([id, messages]) => ({ id, messages })).filter(({ messages }) => messages.some(({ MESSAGE_ID: id }) => id === STARTED || id === NOT_STARTED));
  const own = runs.findLastIndex((_run, i) => !runs[i - 1]?.messages.some(({ MESSAGE_ID: id }) => id === RESTARTS));
  return runs.slice(Math.max(own, 0));
}

/**
 * The last lines of the unit since it was started, and nothing of an earlier version or attempt: of the last run that
 * failed, because the one after it has not come that far yet.
 * @param {System} sys
 * @param {string} unit
 * @param {string | null} since journalEnd from before the start
 * @param {(line: string) => boolean} isWanted
 * @returns {string[]}
 */
export function startLines(sys, unit, since, isWanted) {
  try {
    const runs = runsOf(sys, unit, since);
    const id = (runs.findLast(({ messages }) => messages.some((message) => message.UNIT_RESULT !== undefined)) ?? runs.at(-1))?.id;
    if (id === undefined) return [];
    // By the id of the run: after a cursor, -n gives the first lines and not the last.
    const text = ask(sys, "journalctl", [`_SYSTEMD_INVOCATION_ID=${id}`, "+", "_PID=1", `INVOCATION_ID=${id}`, "-n", String(READ_LINES), "--no-pager", "-o", "cat"]);
    return text === "" ? [] : text.trimEnd().split("\n").filter(isWanted).slice(-KEEP_LINES);
  } catch {
    return [];
  }
}

/**
 * The facts for the rules (failure-rules.js) about a service that did not start well.
 * @param {System} sys
 * @param {string} unit
 * @param {{ since?: string | null, root?: string }} [options] since: journalEnd from before the start; root: of the file
 *   system, another one only in tests
 * @returns {Partial<import("./failure-rules.js").Facts> & { ended?: boolean }} ports: only those on which a process of this
 *   very unit listens; ended: the program stopped by itself, without an error
 */
export function startFacts(sys, unit, { since = null, root = "/" } = {}) {
  try {
    const shown = ask(sys, "systemctl", ["show", "-p", "Result,ExecMainStatus,ControlGroup", unit]);
    const value = (/** @type {string} */ key) => new RegExp(`^${key}=(.*)$`, "m").exec(shown)?.[1] ?? "";
    // systemd starts a service again after some seconds, and forgets the result then. The journal still has it.
    const runs = runsOf(sys, unit, since);
    const messages = runs.flatMap((run) => run.messages);
    const said = (/** @type {string} */ id) => runs.at(-1)?.messages.some((message) => message.MESSAGE_ID === id) ?? false;
    const exited = messages.findLast((message) => message.EXIT_CODE === "exited");
    // For a process that was killed the status is the number of the signal.
    const status = value("Result") === "exit-code" ? value("ExecMainStatus") : exited?.EXIT_STATUS;
    return {
      oom: value("Result") === "oom-kill" || messages.some((message) => message.UNIT_RESULT === "oom-kill"),
      exitCode: Number(status) || null,
      ended: said(NO_ERROR) && !said(STOPPING),
      ports: portsOf(sys, value("ControlGroup"), root),
    };
  } catch {
    return {};
  }
}

/** The processes of a control group and of the groups in it. @param {string} dir @returns {string[]} */
function processesIn(dir) {
  const own = fs.readFileSync(path.join(dir, "cgroup.procs"), "utf8").split("\n").filter(Boolean);
  const inner = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  return [...own, ...inner.flatMap((entry) => processesIn(path.join(dir, entry.name)))];
}

/** @param {System} sys @param {string} group "" = it does not run @param {string} root @returns {number[]} */
function portsOf(sys, group, root) {
  if (!group.startsWith("/") || path.normalize(group) === "/") return [];
  /** @type {Set<string>} */
  let own;
  try {
    own = new Set(processesIn(path.join(root, "sys", "fs", "cgroup", group)));
  } catch {
    return []; // it stopped meanwhile
  }
  const ports = ask(sys, "ss", ["-ltnHp"]).split("\n").flatMap((line) => {
    const port = Number(/^\S+\s+\d+\s+\d+\s+\S*:(\d+)\s/.exec(line)?.[1]);
    // The name before it is chosen by the process, and could look like the number of another one.
    const pids = [...line.matchAll(/",pid=(\d+),fd=\d+\)(?=,\("|\)\s*$)/g)];
    return port > 0 && pids.some(([, pid]) => own.has(pid ?? "")) ? [port] : [];
  });
  return [...new Set(ports)].sort((a, b) => a - b);
}
