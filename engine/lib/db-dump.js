// @ts-check
// A database as one file, and that file into another, empty database. Both run as the owner of the database in a unit
// without rights (lib/db-run.js), never as the administrator, and the content is never in memory as a whole.
// Neither trusts the end of a stream: a process that was killed looks the same as one that is done.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import { connectionArgs, runClient } from "./db-run.js";
import { clientTools, toolProblem } from "./db-service.js";
import { DeployError } from "./errors.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Context} Context */
/** @typedef {"pg-archive" | "sql"} DumpFormat */
/** @typedef {{ bytes: number, tables: number, warnings: string[], format: DumpFormat, server: { product: "postgres" | "mariadb" | "mysql", version: string } }} Dump */

/** For the content of a database, and for a question about it. */
const WORK_SEC = 2 * 3600;
/** In the terminal its owner decides how long it may take. This only ends what stayed behind. */
const TERMINAL_WORK_SEC = 7 * 24 * 3600;
/** @param {Context & { isTerminal?: boolean }} ctx */
const workSec = ({ isTerminal = false }) => (isTerminal ? TERMINAL_WORK_SEC : WORK_SEC);
const ASK_SEC = 60;
const ANALYZE_SEC = 1800;
const READ_BYTES = 256 * 1024;
/** The most that the programs of MariaDB and MySQL allow for one row; their default is less than a server may have. */
const MAX_PACKET = "--max-allowed-packet=1G";
const CHARSET = "--default-character-set=utf8mb4";
const MAX_CAUSE = 300;
const MAX_NAMES = 10;
const MAX_NAME = 64;
/** pg_restore --list connects to nothing, but every unit has a connection. @type {Connection} */
const NOWHERE = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "none", user: "none", password: "", tls: "off", ca: null, options: "" };

// ---- SQL of mariadb-dump and mysqldump ----------------------------------------------------

/**
 * More than a statement needs until the end of its DEFINER: the names of a user and a host are at most 1 KB, twice that
 * when quoted. Nothing is decided with less than this at hand, so it does not matter where a chunk ends.
 */
const LOOK_AHEAD = 8 * 1024;
const NAME = '(?:`(?:[^`]|``)*`|"(?:[^"]|"")*")';
/** A routine; a trigger or an event; a view. The user in it is the owner of the database that was dumped. */
const DEFINER_RE = new RegExp(
  `((?:CREATE |/\\*!5\\d{4} CREATE\\*/ /\\*!5\\d{4} |/\\*!5\\d{4} CREATE ALGORITHM=\\w+ \\*/\\n/\\*!5\\d{4} )DEFINER=)${NAME}(?:@${NAME})?`,
  "y",
);
const SPACE_RE = /[ \t\r\n]+/y;
const LINE_COMMENT_RE = /#|--(?=[ \t\r\n])/y;
const TRAILER_RE = /-- Dump completed/y;
const SOURCE_RE = /-- Host: [^\n]*? {4}Database: ([^\n]*)/y;
const DELIMITER_RE = /DELIMITER[ \t]+([^\s]+)[^\n]*/iy;
const TABLE_RE = new RegExp(`CREATE TABLE (${NAME}) \\(`, "y");
const INSERT_RE = new RegExp(`INSERT INTO (${NAME}) (\\(|VALUES)`, "y");
/** What a dump has between a table and its rows. Behind every other statement its columns may be others. */
const KEEPS_RE = new RegExp(
  `(?:/\\*M?!\\d*\\s*)?(?:(?:INSERT|LOCK|UNLOCK|COMMIT|SET(?!\\s+STATEMENT\\b))\\b|ALTER\\s+TABLE\\s+${NAME}\\s+(?:DISABLE|ENABLE)\\s+KEYS\\s*(?:\\*/)?\\s*(?![\\s,#*]|/\\*|--))`,
  "iy",
);
const SQL_MODE_RE = /(?:\/\*M?!\d*\s*)?SET [^;'"`]*?(?<![@\w])sql_mode\s*=\s*(?:'([^']*)'|@)/iy;
/** The default of a column that uses a sequence of MariaDB: the only place where a dump names its own database. */
const SEQUENCE = "(?:next|last)val\\((?=`)";

/**
 * What counts outside of strings and comments. first: for each character, 1 = counts by itself, 2 = when `pattern` fits
 * there. A dump can have a billion characters, so the pattern is only asked where it has to be.
 * @typedef {{ first: Uint8Array, pattern: RegExp }} Tokens
 */
/** @param {string} alone @param {string} begins @param {string} pattern @returns {Tokens} */
function tokens(alone, begins, pattern) {
  const first = new Uint8Array(256);
  for (const char of begins) first[char.charCodeAt(0)] = 2;
  for (const char of alone) first[char.charCodeAt(0)] = 1;
  return { first, pattern: new RegExp(pattern, "y") };
}
/** Where a comment begins, and the end of a statement. @param {string} delimiter */
const ends = (delimiter) => `--(?=[ \\t\\r\\n])|/\\*(?!M?!)|${delimiter.replace(/[^\w]/g, "\\$&")}`;
/** @param {string} delimiter */
const bodyTokens = (delimiter) => tokens("'\"`#", `-/nl${delimiter.charAt(0)}`, `${ends(delimiter)}${delimiter === ";" ? `|${SEQUENCE}` : ""}`);
/** What separates columns and values. The last two: a column that the server calculates, and a comment that only some versions read. @param {string} delimiter */
const partTokens = (delimiter) => tokens("'\"`(),#", `-/*nlG${delimiter.charAt(0)}`, `${ends(delimiter)}|${SEQUENCE}|GENERATED ALWAYS AS \\(|/\\*M?!|\\*/`);
const BACKSLASH = 92;
/** No token is longer. */
const MAX_TOKEN = 32;
/** In front of the name of a column. A dump has only spaces there, but a file can have been changed by hand. */
const GAP_RE = /(?:[ \t\r\n]+|(?:#|--(?=[ \t\r\n]))[^\n]*(?=\n)|\/\*(?!M?!)(?:[^*]|\*(?!\/))*\*\/|\/\*M?!\d*|\*\/)*/y;
const COLUMN_RE = new RegExp(`${NAME}|[\\w$\\x80-\\xff]+`, "y");
/** Only some versions read what is in it, so nobody can say here which columns and values there are. */
const VERSION_RE = /\/\*M?!/;
const NO_COLUMN_RE = /^(?:PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN|FULLTEXT|SPATIAL|CHECK|PERIOD|LIKE)$/i;
const QUALIFIER_RE = /`((?:[^`]|``)+)`\.(?=`)/y;
/** Only the client of a recent MariaDB knows it, and an older one stops at it. */
const SANDBOX_RE = /^\/\*M?!999999\\- [^\n]*\n/;

const SEQUENCE_RE = new RegExp(`CREATE SEQUENCE (${NAME})`, "y");
/** What the servers allow in one table. */
const MAX_COLUMNS = 4096;

// ---- The name of the dumped database in a program object ----------------------------------

/** A trigger, routine, event, or view is held as a whole, so its size has a limit. */
const MAX_PROGRAM = 4 * 1024 ** 2;
const KIND_RE = /^(?:TRIGGER|PROCEDURE|FUNCTION|PACKAGE|EVENT|VIEW)$/i;
/** @type {Record<string, string>} */
const KIND_WORDS = { TRIGGER: "trigger", PROCEDURE: "prosedur", FUNCTION: "fungsi", PACKAGE: "paket", EVENT: "event", VIEW: "view" };
/** What sql_mode changes in the way a statement is read. @typedef {{ noBackslash: boolean, ansi: boolean, oracle: boolean }} SqlMode */
/** @typedef {{ kind: string, name: string }} ProgramObject kind: the word in SQL */

/** @param {string} text one byte per character */
const asBytes = (text) => Buffer.from(text, "utf8").toString("latin1");
/** @param {string} bytes */
const asText = (bytes) => Buffer.from(bytes, "latin1").toString("utf8");

const SKIP_RE = /[ \t\r\n\f\v]+|--(?=[ \t\r\n])[^\n]*|#[^\n]*|\/\*M?!\d*|\*\//y;
const WORD_RE = /[\w$\x80-\xff]+/y;

/**
 * The words and signs of a statement, without spaces and comments. Strings are not left to a pattern: one without an end
 * would keep it busy for ever.
 * @param {string} statement
 * @param {SqlMode} mode
 */
function wordsOf(statement, { noBackslash, ansi }) {
  /** @type {{ text: string, at: number, name: string | null, string: boolean }[]} */
  const words = [];
  /** Behind the quote that ends what begins at `from`. @param {number} from */
  const quotedEnd = (from) => {
    const quote = statement.charCodeAt(from);
    const isString = quote === 39 || (quote === 34 && !ansi);
    let at = from + 1;
    for (; at < statement.length; at += 1) {
      const code = statement.charCodeAt(at);
      if (code === BACKSLASH && isString && !noBackslash) at += 1;
      else if (code === quote && statement.charCodeAt(at + 1) === quote) at += 1;
      else if (code === quote) return at + 1;
    }
    return statement.length;
  };
  for (let at = 0; at < statement.length; ) {
    const skipped = matchAt(SKIP_RE, statement, at)?.[0];
    if (skipped !== undefined) {
      at += skipped.length;
      continue;
    }
    if (statement.startsWith("/*", at)) {
      const end = statement.indexOf("*/", at + 2);
      at = end < 0 ? statement.length : end + 2;
      continue;
    }
    const char = statement.charAt(at);
    const quoted = char === "'" || char === '"' || char === "`";
    const text = quoted ? statement.slice(at, quotedEnd(at)) : (matchAt(WORD_RE, statement, at)?.[0] ?? char);
    const string = char === "'" || (char === '"' && !ansi);
    const name = string || (!quoted && (/^\d+$/.test(text) || !/^[\w$\x80-\xff]/.test(text))) ? null : quoted ? text.slice(1, -1).replaceAll(char + char, char) : text;
    words.push({ text, at, name, string });
    at += text.length;
  }
  return words;
}

/**
 * The kind and name of an object, and which words are names in its head: they can only be the object itself, its database,
 * and the table of a trigger.
 * @param {ReturnType<typeof wordsOf>} words
 */
function headOf(words) {
  const head = new Set();
  let at = words.findIndex(({ text }) => KIND_RE.test(text));
  const kind = (words[at]?.text ?? "").toUpperCase();
  const isWord = (/** @type {number} */ index, /** @type {string} */ word) => words[index]?.text.toUpperCase() === word;
  /** One name, with or without its database. @returns {string} */
  const take = () => {
    if (words[at + 1]?.text === ".") head.add(at), (at += 2);
    head.add(at);
    at += 1;
    return words[at - 1]?.name ?? "";
  };
  at += 1;
  if (kind === "PACKAGE" && isWord(at, "BODY")) at += 1;
  if (isWord(at, "IF")) at += 3; // NOT EXISTS
  const name = take();
  // BEFORE INSERT ON
  if (kind === "TRIGGER" && isWord(at + 2, "ON")) {
    at += 3;
    take();
  }
  return { kind, name, head };
}

/**
 * Put the name of the new database in the place of the old one, wherever that name stands for a database. A name in front
 * of a dot may also be a table, an alias, or a variable. Those are named somewhere in the same statement without a dot
 * behind them; if the name of the database is, only what can be nothing else is changed. Not named anywhere are the rows
 * OLD and NEW of a trigger (also between quotes), a package (ORACLE), a key cache or component of the server behind SET,
 * and the table of TYPE OF.
 * @param {string} statement
 * @param {SqlMode} mode
 * @param {string} database @param {string | null} target both as bytes; null = change nothing
 * @returns {{ text: string, moves: number, object: ProgramObject, unsure: Set<string>, certain: boolean }} unsure: what stands behind the
 *   dot where nobody can tell, and in strings, which may be run as statements; certain: one of those is surely about a
 *   database or a package
 */
function moveProgram(statement, mode, database, target) {
  const words = wordsOf(statement, mode);
  const { kind, name, head } = headOf(words);
  /** @type {Set<string>} */
  const unsure = new Set();
  const inString = new RegExp(`(?<![\\w$.@\\x80-\\xff])\`?${database.replace(/[^\w]/g, "\\$&")}\`?\\s*\\.\\s*\`?([\\w$\\x80-\\xff]+)`, "g");
  /** @type {number[]} */
  const found = [];
  let certain = false;
  let taken = mode.oracle || (kind === "TRIGGER" && /^(?:old|new)$/i.test(database));
  /** A word that is no name between quotes. @param {number} index @param {RegExp} pattern */
  const isWord = (index, pattern) => pattern.test(words[index]?.text ?? "");
  for (const [index, word] of words.entries()) {
    if (word.string) for (const [, member = ""] of word.text.matchAll(inString)) unsure.add(member);
    if (word.name === null || word.name.toLowerCase() !== database.toLowerCase() || words[index - 1]?.text === "@") continue;
    if (words[index - 1]?.text !== "." && words[index + 1]?.text === "." && (words[index + 2]?.name ?? null) !== null) found.push(index);
    else if (!head.has(index)) taken = true;
    // GRANT ... ON database.*
    if (words[index + 1]?.text === "." && words[index + 2]?.text === "*" && isWord(index - 1, /^ON$/i)) {
      unsure.add("*");
      certain = true;
    }
  }
  let text = "";
  let copied = 0;
  let moves = 0;
  for (const index of found) {
    const word = words[index];
    const behind = words[index + 3]?.text;
    if (word === undefined) continue;
    const call = behind === "(" || isWord(index - 1, /^CALL$/i);
    // With one dot these are a column, or a variable of the server. ROW TYPE OF has a table there.
    const isType = isWord(index - 1, /^OF$/i) && isWord(index - 2, /^TYPE$/i) && !isWord(index - 3, /^ROW$/i);
    const isSet = behind === "=" || behind === ":" || isWord(index - 1, /^(?:GLOBAL|SESSION|LOCAL|PERSIST|PERSIST_ONLY)$/i);
    const free = !taken && !isType && !isSet;
    if (word.name === database && (free || head.has(index) || behind === "." || (call && !mode.oracle))) {
      if (target === null) continue;
      text += `${statement.slice(copied, word.at)}\`${target.replaceAll("`", "``")}\``;
      copied = word.at + word.text.length;
      moves += 1;
    } else {
      unsure.add(words[index + 2]?.name ?? "");
      certain ||= call;
    }
  }
  return { text: text + statement.slice(copied), moves, object: { kind, name: asText(name) }, unsure, certain };
}

/** @param {RegExp} pattern sticky @param {string} text @param {number} at */
export const matchAt = (pattern, text, at) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** The sql_mode that a statement at `at` sets; null = it sets none. @param {string} text @param {number} at @returns {SqlMode | null} */
export function sqlModeAt(text, at) {
  const found = matchAt(SQL_MODE_RE, text, at);
  if (found === null) return null;
  const value = (found[1] ?? "").toUpperCase();
  return { noBackslash: value.includes("NO_BACKSLASH_ESCAPES"), ansi: value.includes("ANSI_QUOTES"), oracle: value.includes("ORACLE") };
}

/**
 * Where the reader is in a list between parentheses. list: the columns of a table, the names in front of VALUES, or a row.
 * order: for each value of a row, is it calculated? inVersion: in a comment that only some versions read; isUnsure: a
 * column or value stands in one, so no value is changed
 * @typedef {{ list: "columns" | "names" | "row" | "after", depth: number, index: number, order: boolean[], inVersion: boolean, isUnsure: boolean }} Parts
 */

/**
 * Reads a dump as the client does: strings, comments, and the delimiter of statements. So what looks like a command inside
 * a row or a routine stays as it is. Changed is only what would not work in another database of another user:
 * - DEFINER=`old`@`host` of a view, trigger, routine, or event becomes CURRENT_USER, who is the owner of the new database.
 *   Another name needs rights that no owner has, and would stop working when the old user goes.
 * - nextval(`old`.`sequence`) in the default of a column loses the name of the database.
 * - In a view, trigger, routine, or event the name of the old database becomes that of the new one (moveProgram).
 * - The value of a column that the server calculates becomes DEFAULT. mariadb-dump writes the value, which MySQL refuses.
 * It works on bytes: one character of the text is one byte, whatever the character set.
 * @param {string | null} [target] name of the new database; null = the dump is only looked at
 */
export function sqlReader(target = null) {
  /** What was not read yet. */
  let text = "";
  /** Bytes in front of `text`. */
  let before = 0;
  let delimiter = ";";
  /** What the current string or comment ends with; "" = in neither. */
  let until = "";
  /** Before the first word of a statement, where only comments were seen since the last one. */
  let atStart = true;
  let begin = 0;
  /** @type {SqlMode} */
  let mode = { noBackslash: false, ansi: false, oracle: false };
  /** The view, trigger, routine, or event that is being read. @type {string[] | null} */
  let program = null;
  /** Those with the name of the old database in a place where it may be something else. @type {(Pick<ReturnType<typeof moveProgram>, "object" | "unsure" | "certain">)[]} */
  const doubtful = [];
  /** Everything in the dump that can stand behind the name of a database. @type {Set<string>} */
  const names = new Set();
  /** Routines have no upper and lower case, and tables not on every server. @param {string} bytes */
  const plainName = (bytes) => asText(bytes).toLowerCase();
  /** @param {string} [quoted] */
  const addName = (quoted = "") => names.add(plainName(quoted.slice(1, -1).replaceAll("``", "`")));
  let first = true;
  let trailer = false;
  /** @type {string | null} */
  let database = null;
  let tables = 0;
  let longest = 0;
  /** The columns of the last table, in order. @type {{ name: string, columns: { name: string, generated: boolean }[] }} */
  let table = { name: "", columns: [] };
  /** Inside CREATE TABLE, or INSERT into a table with calculated columns; otherwise nobody has to count. @type {Parts | null} */
  let parts = null;
  /** A value that is left out. */
  let dropping = false;
  let body = bodyTokens(delimiter);
  let inParts = partTokens(delimiter);
  /** What became DEFAULT, and where the name of the old database was. */
  let values = 0;
  let moves = 0;
  let hasEnded = false;

  /**
   * The next token at or behind `from`. A function of its own, because its loops run for every character.
   * @param {string} all `text`
   * @param {number} from
   * @returns {{ token: string, at: number }} token: "" = there is none, and `at` is where to look again when more has come
   */
  function nextToken(all, from) {
    const none = { token: "", at: Math.max(from, all.length - MAX_TOKEN) };
    if (until === "\n" || until === "*/") {
      const at = all.indexOf(until, from);
      return at < 0 ? none : { token: until, at };
    }
    if (until !== "") {
      const quote = until.charCodeAt(0);
      const backslash = mode.noBackslash || until === "`" ? -1 : BACKSLASH;
      for (let at = from; at < all.length; at += 1) {
        const code = all.charCodeAt(at);
        if (code === quote) return { token: until, at };
        if (code !== backslash) continue;
        // The character behind it never ends the string, and may not be here yet.
        if (at + 1 === all.length) return { token: "", at };
        at += 1;
      }
      return { token: "", at: all.length };
    }
    const { first: kinds, pattern } = parts === null ? body : inParts;
    for (let at = from; at < all.length; at += 1) {
      const kind = kinds[all.charCodeAt(at)];
      if (kind === 0) continue;
      const token = kind === 1 ? all.charAt(at) : matchAt(pattern, all, at)?.[0];
      if (token !== undefined) return { token, at };
    }
    return none;
  }

  /**
   * The next column or value begins at `at`. @param {Parts} state @param {number} at
   * @returns {boolean} it has to be left out
   */
  function nextPart(state, at) {
    const gap = state.list === "row" && state.order[state.index] !== true ? "" : (matchAt(GAP_RE, text, at)?.[0] ?? "");
    if (VERSION_RE.test(gap)) state.isUnsure = true;
    if (state.list === "row") return state.order[state.index] === true && !state.isUnsure;
    if (state.index >= MAX_COLUMNS) throw new DeployError(`isi cadangan tidak dapat dibaca: ada tabel dengan lebih dari ${MAX_COLUMNS} kolom`);
    const from = at + gap.length;
    const written = matchAt(COLUMN_RE, text, from)?.[0];
    if (written === undefined && hasEnded && /^(?:$|[`"/-])/.test(text.slice(from, from + 1))) return false; // cut off: it is not complete
    // Which value belongs to which column is never guessed.
    if (written === undefined) throw new DeployError("isi berkas tidak dapat dibaca: nama kolom tidak ditemukan di dalam CREATE TABLE atau INSERT; mungkin ada komentar yang sangat panjang di depannya");
    const name = (/^[`"]/.test(written) ? written.slice(1, -1).replaceAll(written.charAt(0).repeat(2), written.charAt(0)) : written).toLowerCase();
    if (state.list === "names") state.order.push(table.columns.some((column) => column.name === name && column.generated));
    else if (!NO_COLUMN_RE.test(written)) table.columns.push({ name, generated: false });
    return false;
  }

  /**
   * One token of partTokens. @param {Parts} state @param {string} token @param {number} at behind it
   * @returns {boolean} a value begins that has to be left out
   */
  function countPart(state, token, at) {
    if (state.inVersion && (state.depth <= 1 || token.startsWith("GENERATED"))) state.isUnsure = true;
    if (token === ")") {
      state.depth -= 1;
      if (state.depth === 0 && state.list === "columns" && state.isUnsure) table = { name: "", columns: [] };
      if (state.depth === 0) state.list = state.list === "columns" ? "after" : "row";
      return false;
    }
    if (token === ",") {
      if (state.depth !== 1 || state.list === "after") return false;
      state.index += 1;
      return nextPart(state, at);
    }
    state.depth += 1;
    if (state.list === "after") return false;
    if (state.depth === 1) {
      state.index = 0;
      return nextPart(state, at);
    }
    const column = table.columns.at(-1);
    if (token.startsWith("GENERATED") && state.depth === 2 && column !== undefined) column.generated = true;
    return false;
  }

  /** @returns {string} the program object as it goes to the new database */
  function endProgram() {
    const statement = program?.join("") ?? "";
    program = null;
    if (database === null) return statement;
    const { text: moved, moves: here, object, unsure, certain } = moveProgram(statement, mode, database, target === null ? null : asBytes(target));
    names.add(object.name.toLowerCase());
    moves += here;
    if (unsure.size > 0) doubtful.push({ object, unsure, certain });
    return moved;
  }

  /** @param {boolean} last nothing follows `text` @returns {Buffer} */
  function read(last) {
    /** @type {string[]} */
    const out = [];
    let at = 0;
    let copied = 0;
    /** Everything up to `from`, and `by` for what is between `from` and `to`. */
    const replace = (/** @type {number} */ from, /** @type {number} */ to, /** @type {string} */ by) => {
      (program ?? out).push(text.slice(copied, from), by);
      copied = to;
    };
    if (first && (last || text.length >= LOOK_AHEAD)) {
      first = false;
      at = SANDBOX_RE.exec(text)?.[0].length ?? 0;
      replace(0, at, "");
    }
    while (at < text.length && (last || text.length - at >= LOOK_AHEAD)) {
      if (until !== "" || !atStart) {
        const { token, at: found } = nextToken(text, at);
        at = token === "" && last ? text.length : found;
        if (token === "" || (!last && text.length - at < LOOK_AHEAD)) break;
        if (dropping && until === "" && parts?.depth === 1 && (token === "," || token === ")")) {
          dropping = false;
          copied = at;
        }
        at += token.length;
        if (parts !== null && until === "" && (token === "," || token === ")" || token.endsWith("(")) && countPart(parts, token, at)) {
          out.push(text.slice(copied, at), "DEFAULT");
          values += 1;
          dropping = true;
        }
        if (until !== "") until = "";
        else if (token === delimiter) {
          longest = Math.max(longest, before + at - begin);
          atStart = true;
          parts = null;
          if (program !== null) {
            replace(at, at, "");
            out.push(endProgram());
          }
        } else if (token.endsWith("val(")) {
          const qualifier = matchAt(QUALIFIER_RE, text, at);
          if (qualifier !== null && qualifier[1]?.replaceAll("``", "`") === database) {
            replace(at, at + qualifier[0].length, "");
            moves += 1;
            at += qualifier[0].length;
          }
        } else if (parts !== null && (token === "*/" || VERSION_RE.test(token))) {
          parts.inVersion = token !== "*/";
          if (parts.list !== "columns" && parts.inVersion) parts.isUnsure = true;
        } else if (token === "/*") until = "*/";
        else if (token === "#" || token === "--") until = "\n";
        else if (token === "'" || token === '"' || token === "`") until = token;
        continue;
      }
      const space = matchAt(SPACE_RE, text, at);
      if (space !== null) {
        at += space[0].length;
        continue;
      }
      if (matchAt(LINE_COMMENT_RE, text, at) !== null) {
        trailer = matchAt(TRAILER_RE, text, at) !== null;
        database ??= matchAt(SOURCE_RE, text, at)?.[1] ?? null;
        until = "\n";
        continue;
      }
      trailer = false;
      if (text.startsWith("/*", at) && !VERSION_RE.test(text.slice(at, at + 4))) {
        at += 2;
        until = "*/";
        continue;
      }
      const command = matchAt(DELIMITER_RE, text, at);
      if (command !== null) {
        delimiter = command[1] ?? ";";
        body = bodyTokens(delimiter);
        inParts = partTokens(delimiter);
        at += command[0].length;
        continue;
      }
      atStart = false;
      begin = before + at;
      const definer = matchAt(DEFINER_RE, text, at);
      if (definer === null && matchAt(KEEPS_RE, text, at) === null) table = { name: "", columns: [] };
      const create = matchAt(TABLE_RE, text, at);
      const insert = matchAt(INSERT_RE, text, at);
      if (create !== null) {
        tables += 1;
        addName(create[1]);
        table = { name: create[1] ?? "", columns: [] };
        parts = { list: "columns", depth: 0, index: 0, order: [], inVersion: false, isUnsure: false };
        at += create[0].length - 1;
      } else if (insert !== null) {
        const calculated = insert[1] === table.name && table.columns.some(({ generated }) => generated);
        if (calculated) parts = { list: insert[2] === "(" ? "names" : "row", depth: 0, index: 0, order: insert[2] === "(" ? [] : table.columns.map(({ generated }) => generated), inVersion: false, isUnsure: false };
        at += insert[0].length - 1;
      }
      const sequence = matchAt(SEQUENCE_RE, text, at);
      if (sequence !== null) addName(sequence[1]);
      mode = sqlModeAt(text, at) ?? mode;
      if (definer !== null) {
        const end = at + definer[0].length;
        replace(at, at, "");
        program = [];
        replace(at + (definer[1] ?? "").length, end, "CURRENT_USER");
        at = end;
      }
    }
    at = Math.min(at, text.length);
    if (!dropping) (program ?? out).push(text.slice(copied, at));
    if (program !== null && (last || before + at - begin > MAX_PROGRAM)) {
      // Too long to be held: it goes on as it is, and only its head is read.
      const { kind, name } = headOf(wordsOf(program.join("").slice(0, LOOK_AHEAD), mode));
      names.add(plainName(name));
      if (database !== null) doubtful.push({ object: { kind, name: asText(name) }, unsure: new Set(), certain: true });
      out.push(...program);
      program = null;
    }
    text = text.slice(at);
    before += at;
    return Buffer.from(out.join(""), "latin1");
  }

  return {
    /** @param {Buffer} chunk @returns {Buffer} what can be passed on */
    push(chunk) {
      // Not with "+": the loops of nextToken are faster on a string that is in one piece.
      text = Buffer.concat([Buffer.from(text, "latin1"), chunk]).toString("latin1");
      return read(false);
    },
    end() {
      hasEnded = true;
      return read(true);
    },
    /**
     * After end(). complete: the dump program wrote its last line, outside of any statement; longest: bytes of the longest
     * statement; adapt: objects that name the old database where nobody can tell that it is one.
     */
    result: () => ({
      adapt: doubtful.filter(({ unsure, certain }) => certain || [...unsure].some((name) => names.has(plainName(name)))).map(({ object }) => object),
      complete: trailer && atStart && delimiter === ";" && (until === "" || until === "\n"), tables, longest, bytes: before, values, moves }),
  };
}

/** @param {string} file */
async function readSql(file) {
  const reader = sqlReader();
  for await (const chunk of fs.createReadStream(file, { highWaterMark: READ_BYTES })) reader.push(chunk);
  reader.end();
  return reader.result();
}

/**
 * A dump for the client of a database, and behind it a statement that answers with the token. That answer proves that the client had
 * the whole dump and that every statement worked: it stops at the first that fails.
 * @param {string} file
 * @param {string} database
 * @param {string} token
 */
async function* sqlWithToken(file, database, token) {
  const reader = sqlReader(database);
  for await (const chunk of fs.createReadStream(file, { highWaterMark: READ_BYTES })) yield reader.push(chunk);
  yield reader.end();
  if (!reader.result().complete) throw new DeployError("isi cadangan tidak lengkap: baris penutupnya tidak ada");
  yield Buffer.from(`\nSELECT '${token}';\n`);
}

// ---- What went wrong ----------------------------------------------------------------------

/** One line, without characters that a terminal or a page would obey. @param {string} text @param {number} max */
function oneLine(text, max) {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return [...line].length > max ? `${[...line].slice(0, max).join("")}…` : line;
}

/** The first that fits. @type {[RegExp, string][]} */
const CAUSES = [
  [/No space left on device|errno:? 28\b/i, "Ruang disk habis."],
  [/^ERROR 1419\b/m, "Layanan MySQL ini hanya mengizinkan admin membuat trigger dan fungsi. Admin layanan itu perlu menyalakan log_bin_trust_function_creators."],
  [/max_allowed_packet/i, "Ada baris yang lebih besar daripada yang diterima layanan database (max_allowed_packet)."],
  [/^ERROR 2006\b/m, "Sambungan ke layanan database terputus. Mungkin layanannya berhenti, atau ada baris yang lebih besar daripada yang diterimanya (max_allowed_packet)."],
  [/permission denied to create extension/, "Ada ekstensi yang hanya dapat dipasang admin layanan database."],
  [/insuffici?ent privileges to SHOW CREATE/, "Ada fungsi atau prosedur milik pengguna lain yang tidak boleh dibaca pengguna database ini."],
  [/invalid command \\restrict/, "Alat PostgreSQL 16 di server ini belum memiliki pengaman untuk berkas dari luar. Perbarui paket postgresql-client-16 (paling sedikit 16.10)."],
  [/references invalid table/, "Ada view yang memakai tabel, kolom, atau fungsi yang sudah tidak ada. Perbaiki atau hapus view itu."],
  [/input file is too short|unexpected end of file|could not read from input file|could not find block|does not appear to be a valid archive/, "Isi cadangan tidak lengkap atau rusak."],
];

const WARNING_RE = /^(?:[\w-]+: )?\[?warning\b/i;
/** Lines of PostgreSQL that hold a row or a statement. */
const DETAIL_RE = /^(?:[\w-]+: )?(?:detail|context|hint|statement|query|line \d+|command was)\b.*?:/i;
/** From the most certain: the client of MariaDB repeats a statement in front of the error, and that may have any text. */
const ERROR_RES = [/^ERROR \d+ \(/, /^(?:pg_dump|pg_restore|mariadb-dump|mysqldump): /, /^[\w-]+:.*? (?:error|ERROR|FATAL): /];

/** An error without the value that it is about, which may be cut off at the end of a line. @param {string} line */
const withoutValues = (line) =>
  line
    .replace(/(Duplicate entry ')(?:.*(?=' for key )|.*)/, "$1…")
    .replace(/( near ').*/, "$1…")
    .replace(/( value: ')(?:.*(?=' for (?:column|function) )|.*(?=')|.*)/, "$1…")
    // PostgreSQL puts a value behind a colon, and the name of a table or file does not stand there.
    .replace(/((?:ERROR|FATAL): .*?: ").*/, '$1…"')
    .replace(/(\binvalid value ").*(" for ")/, "$1…$2")
    .replace(/(\bvalue ").*(" is out of range)/, "$1…$2");

/**
 * @param {string} what
 * @param {import("./db-run.js").ClientResult} result
 * @param {Connection} connection
 * @param {number} limitSec
 * @param {{ hasLines?: boolean }} [options] hasLines: the statements are those of a file that the user has, so its line helps
 */
function failure(what, { status, stderr }, { host }, limitSec, { hasLines = false } = {}) {
  if (status === "timeout") return new DeployError(`${what}: melewati batas waktu ${limitSec >= 3600 ? `${limitSec / 3600} jam` : `${limitSec} detik`}.`);
  if (status === "out-of-memory") return new DeployError(`${what}: RAM untuk pekerjaan ini habis. Mungkin jatah RAM ruang ini sudah terpakai oleh aplikasinya.`);
  const lines = stderr.split("\n").filter((line) => line.trim() !== "" && !WARNING_RE.test(line) && !DETAIL_RE.test(line));
  const line = ERROR_RES.map((pattern) => lines.find((text) => pattern.test(text))).find((text) => text !== undefined) ?? lines.at(-1) ?? "";
  // pg_dump itself only says which table failed.
  const fromServer = /^pg_dump: detail: Error message from server: (.*)/m.exec(stderr)?.[1] ?? "";
  const causeIn = (/** @type {string} */ text) => CAUSES.find(([pattern]) => pattern.test(withoutValues(text)))?.[1];
  const known = causeIn(line) ?? causeIn(fromServer);
  const at = hasLines ? /^(?:psql:<stdin>:|ERROR (?:\d+ \(\w+\) )?at line )(\d+)/.exec(line)?.[1] : undefined;
  const own = withoutValues(line).replace(/^psql:<stdin>:\d+: /, "").replace(/^[\w-]+: (?:error: )?/, "").replace(/connection to server at "[^"]*"(?: \([^)]*\))?, port \d+ failed: /, "");
  const answer = oneLine((known === undefined ? `${own} ${withoutValues(fromServer)}` : own).replaceAll(host, "<alamat>"), MAX_CAUSE);
  return new DeployError(`${what}: ${[at === undefined ? undefined : `Galat pertama di baris ${at}.`, known, answer === "" ? "prosesnya berhenti di tengah jalan." : `Jawaban aslinya: ${answer}`].filter((part) => part !== undefined).join(" ")}`);
}

// ---- Programs -----------------------------------------------------------------------------

/**
 * @param {Context} ctx
 * @param {Connection["engine"]} engine
 * @param {number | null} [major] of the server of PostgreSQL, or of the pg_dump that made an archive; not given = to ask something
 */
export function requireTools(ctx, engine, major = null) {
  const tools = clientTools(ctx, engine, major);
  if ("missing" in tools) throw new DeployError(toolProblem(tools.missing));
  return tools;
}

/** The versions and the name of the database are in front of everything else in an archive. */
const ARCHIVE_HEAD = 8 * 1024;

/**
 * Which pg_dump made this archive of PostgreSQL? Only a pg_restore of that version or a later one can read it.
 * @param {string} file
 * @returns {number | null} null = it does not say
 */
export function archiveVersion(file) {
  const head = Buffer.alloc(ARCHIVE_HEAD);
  const fd = fs.openSync(file, "r");
  try {
    if (fs.readSync(fd, head, 0, ARCHIVE_HEAD, 0) < 11 || head.toString("latin1", 0, 5) !== "PGDMP") return null;
  } finally {
    fs.closeSync(fd);
  }
  // Behind the magic word: version of the format (3), size of a number, size of an offset, kind; then how it is compressed.
  const [format = 0, minor = 0, , size = 0] = head.subarray(5);
  if (format !== 1 || minor < 12 || size !== 4) return null;
  let at = 11;
  const number = () => {
    const value = at + 5 <= ARCHIVE_HEAD ? head.readUInt32LE(at + 1) * (head[at] === 0 ? 1 : -1) : -1;
    at += 5;
    return value;
  };
  const text = () => {
    const length = Math.max(number(), 0);
    at += length;
    return head.toString("latin1", at - length, at);
  };
  if (minor >= 15) at += 1;
  else number();
  for (let part = 0; part < 7; part++) number(); // when it was made
  text(); // the database
  text(); // the server
  const major = Number(/^\d+/.exec(text())?.[0]);
  return Number.isInteger(major) ? major : null;
}

/**
 * The client program, reading statements from its input.
 * @param {Connection} connection
 * @param {{ dir: string, client?: "mariadb" | "mysql" }} tools
 */
function clientCommand(connection, { dir, client = "mariadb" }) {
  if (connection.engine === "postgres") {
    return [`${dir}/psql`, "--no-psqlrc", "--no-password", "--quiet", "--no-align", "--tuples-only", "--set=ON_ERROR_STOP=1", "--file=-"];
  }
  // In binary mode the client obeys nothing but DELIMITER, and keeps \r\n. The server may ask for a file (LOAD DATA LOCAL).
  // Without --comments MariaDB's client takes them out of routines.
  return [`${dir}/${client}`, ...connectionArgs(connection, client), `--database=${connection.database}`, CHARSET, MAX_PACKET, "--local-infile=0", "--binary-mode", "--comments", "--batch", "--skip-column-names"];
}

/**
 * Lines that the server answers.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {string} what for the error
 * @param {string} sql
 */
async function ask(ctx, space, connection, what, sql) {
  const result = await runClient(ctx, { space, connection, argv: clientCommand(connection, requireTools(ctx, connection.engine)), input: sql, limitSec: ASK_SEC });
  if (result.status !== "ok") throw failure(what, result, connection, ASK_SEC);
  return result.stdout.split("\n").filter((line) => line !== "");
}

const versionOf = (/** @type {string} */ text) => /\d+(?:\.\d+)*/.exec(text)?.[0] ?? "";

/** @param {string[]} names */
function nameList(names) {
  const shown = names.slice(0, MAX_NAMES).map((name) => oneLine(name, MAX_NAME));
  return `${shown.join(", ")}${names.length > MAX_NAMES ? ", dan lainnya" : ""}`;
}

/** @param {ProgramObject[]} objects */
export const objectNames = (objects) => nameList(objects.map(({ kind, name }) => `${KIND_WORDS[kind] ?? "objek"} ${name}`));

/** Tables that a dump of MariaDB or MySQL cannot take as they are at one moment, one per line behind their kind. */
const SPECIAL_TABLES = `SELECT IF(table_type = 'SYSTEM VERSIONED', 'history', 'engine'), table_name FROM information_schema.tables
WHERE table_schema = DATABASE() AND (table_type = 'SYSTEM VERSIONED' OR (table_type = 'BASE TABLE' AND engine <> 'InnoDB')) ORDER BY table_name LIMIT 200;`;

/** LIKE of MariaDB and MySQL. Not as a regular expression: the pattern comes from the server. @param {string} text @param {string} pattern */
function isLike(text, pattern) {
  const parts = [...pattern.matchAll(/\\([^])|([^])/gu)].map(([, literal, char = ""]) => (literal === undefined ? { char, any: char === "%", one: char === "_" } : { char: literal, any: false, one: false }));
  const chars = [...text];
  // How much of the text the parts so far can stand for.
  let ends = new Set([0]);
  for (const { char, any, one } of parts) {
    const from = Math.min(...ends);
    if (any) ends = new Set(ends.size === 0 ? [] : Array.from({ length: chars.length - from + 1 }, (_, i) => from + i));
    else ends = new Set([...ends].filter((end) => end < chars.length && (one || chars[end] === char)).map((end) => end + 1));
  }
  return ends.has(chars.length);
}

const GRANT_RE = /^(GRANT|REVOKE) (.+?) ON (\*|`(?:[^`]|``)*`)\.(\*|`(?:[^`]|``)*`) (?:TO|FROM) /;

/**
 * What a user may do in a whole database, by SHOW GRANTS, which has the roles in use too. What a user may not see is
 * missing in a dump, and MariaDB and MySQL do not say so.
 * @param {string[]} lines as the client writes them
 * @param {string} database
 * @returns {{ has: (right: string) => boolean, routines: boolean } | null} routines: also those of others; null = not known
 */
function rightsOf(lines, database) {
  /** @type {Set<string>} */
  const everywhere = new Set();
  /** @type {Set<string>} */
  const here = new Set();
  let proc = false;
  let known = false;
  for (const line of lines) {
    const [, action, list = "", scope = "", object = ""] = GRANT_RE.exec(line) ?? [];
    if (action === undefined) continue;
    known = true;
    // A right on columns, "SELECT (`a`, `b`)", is none of the words that are looked for.
    const rights = list.split(", ");
    // The client doubles a backslash. In the name "_" and "%" are wildcards, unless there is one in front.
    const name = scope.slice(1, -1).replaceAll("``", "`").replaceAll("\\\\", "\\");
    if (name === "mysql" && ["*", "`proc`"].includes(object)) proc ||= rights.some((right) => right === "SELECT" || right === "ALL PRIVILEGES");
    if (object !== "*" || (scope !== "*" && !isLike(database, name))) continue;
    for (const right of rights) {
      if (action === "GRANT") (scope === "*" ? everywhere : here).add(right);
      else for (const set of [everywhere, here]) set.delete(right);
    }
  }
  if (!known) return null;
  const has = (/** @type {string} */ right) => [everywhere, here].some((set) => set.has(right) || set.has("ALL PRIVILEGES"));
  // With one of the first three all routines are listed, and the dump program itself stops at one that it may not read.
  const routines = ["EXECUTE", "CREATE ROUTINE", "ALTER ROUTINE", "SHOW CREATE ROUTINE", "SHOW_ROUTINE"].some(has) || everywhere.has("SELECT") || proc;
  return { has, routines };
}

/** @param {ReturnType<typeof rightsOf>} rights @param {"mariadb" | "mysql"} product @returns {string[]} */
function rightWarnings(rights, product) {
  if (rights === null) return ["Hak pengguna database ini tidak dapat diperiksa. Tabel, trigger, event, fungsi, dan prosedur yang tidak boleh dilihatnya tidak ikut dicadangkan."];
  const lacks = (/** @type {string} */ right, /** @type {string} */ result) => `Pengguna database ini tidak memiliki hak ${right}, jadi ${result} tidak ikut dicadangkan.`;
  return [
    ...(rights.has("SELECT") ? [] : [lacks("SELECT untuk seluruh database", "tabel yang tidak boleh dilihatnya")]),
    ...(rights.has("TRIGGER") ? [] : [lacks("TRIGGER untuk seluruh database", "trigger yang tidak boleh dilihatnya")]),
    ...(rights.has("EVENT") ? [] : [lacks("EVENT", "event di database ini")]),
    ...(rights.routines ? [] : [lacks(product === "mysql" ? "SHOW_ROUTINE" : "SELECT atas tabel mysql.proc", "fungsi dan prosedur milik pengguna lain")]),
  ];
}

/**
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {string} what
 * @returns {Promise<{ server: Dump["server"], warnings: string[], maxPacket: number, events: boolean }>} events: may this
 *   user read them? If not, the dump program would stop there
 */
async function serverOf(ctx, space, connection, what) {
  if (connection.engine === "postgres") {
    // pg_dump stops at a table that this user may not read, but the options of a user mapping it leaves out without a word.
    const [version = "", ...servers] = await ask(ctx, space, connection, what, "SHOW server_version;\nSELECT DISTINCT srvname FROM pg_user_mappings WHERE umoptions IS NULL ORDER BY 1 LIMIT 200;\n");
    const warnings = servers.length === 0 ? [] : [`Pengguna database ini tidak dapat melihat opsi user mapping untuk server luar berikut, jadi opsinya (misalnya kata sandi) tidak ikut dicadangkan jika ada: ${nameList(servers)}`];
    return { server: { product: "postgres", version: versionOf(version) }, warnings, maxPacket: 0, events: true };
  }
  const [about = "", ...lines] = await ask(ctx, space, connection, what, `SELECT @@max_allowed_packet, VERSION(), @@version_comment;\nSHOW GRANTS;\n${SPECIAL_TABLES}\n`);
  /** @type {"mariadb" | "mysql"} */
  const product = /mariadb/i.test(about) ? "mariadb" : "mysql";
  const rights = rightsOf(lines, connection.database);
  const named = (/** @type {string} */ kind) => lines.flatMap((line) => (line.startsWith(`${kind}\t`) ? [line.slice(kind.length + 1)] : []));
  const [other, versioned] = [named("engine"), named("history")];
  const warnings = rightWarnings(rights, product);
  if (other.length > 0) warnings.push(`Tabel berikut bukan InnoDB, jadi isinya dapat tidak konsisten jika diubah selama pencadangan: ${nameList(other)}`);
  if (versioned.length > 0) warnings.push(`Riwayat perubahan tabel berikut (system versioning) tidak ikut dicadangkan, hanya isinya yang sekarang: ${nameList(versioned)}`);
  const [maxPacket = "", version = ""] = about.split("\t");
  return { server: { product, version: versionOf(version) }, warnings, maxPacket: Number(maxPacket), events: rights?.has("EVENT") ?? true };
}

/** @param {Connection} connection @param {{ dir: string, client?: "mariadb" | "mysql" }} tools @param {boolean} events */
function dumpCommand(connection, { dir, client = "mariadb" }, events) {
  // Replication is no content: a copy that subscribes too would take changes away from the original.
  if (connection.engine === "postgres") return [`${dir}/pg_dump`, "--format=custom", "--no-password", "--no-owner", "--no-acl", "--no-tablespaces", "--no-publications", "--no-subscriptions"];
  return [
    `${dir}/${client === "mysql" ? "mysqldump" : "mariadb-dump"}`,
    ...connectionArgs(connection, client),
    CHARSET,
    MAX_PACKET,
    "--single-transaction",
    "--quick",
    "--routines",
    "--triggers",
    ...(events ? ["--events"] : []),
    "--no-tablespaces",
    "--hex-blob",
    // Nobody else uses the database that it goes into, and under LOCK TABLES a column cannot use its sequence there.
    "--skip-add-locks",
    // Both need rights that an owner does not have, or a table that only MySQL 8 has.
    ...(client === "mysql" ? ["--set-gtid-purged=OFF", "--skip-column-statistics"] : []),
    connection.database,
  ];
}

// ---- Dump and load ------------------------------------------------------------------------

/** @param {Connection["engine"]} engine @returns {DumpFormat} */
export const dumpFormat = (engine) => (engine === "postgres" ? "pg-archive" : "sql");

/**
 * Read a dump without a database, and count its tables. SQL is read to its end, and refused when that is missing. Of an
 * archive only the list at its beginning is read: that a part of the rows is missing shows when it is loaded, or by the
 * checksum of the backup.
 * @param {Context} ctx
 * @param {string} space
 * @param {string} file
 * @param {DumpFormat} format
 * @returns {Promise<{ tables: number, longest: number, adapt: ProgramObject[] }>} longest: bytes of the longest statement, 0
 *   for an archive; adapt: see sqlReader, none in an archive, because PostgreSQL has no names with a database in them
 * @throws {DeployError}
 */
export async function inspectDump(ctx, space, file, format) {
  if (format === "sql") {
    const { complete, tables, longest, bytes, adapt } = await readSql(file);
    if (!complete || bytes !== fs.statSync(file).size) throw new DeployError("isi cadangan tidak lengkap: baris penutupnya tidak ada");
    return { tables, longest, adapt };
  }
  // "215; 1259 16390 TABLE public name owner": 1259 is the catalog of tables, which the line with the rows does not have.
  const tables = await countEntries(ctx, space, file, `${file}.${randomBytes(6).toString("hex")}.list`, /^\d+; 1259 \d+ TABLE /);
  return { tables, longest: 0, adapt: [] };
}

/**
 * How many lines there are of one kind in the list of an archive.
 * @param {Context} ctx
 * @param {string} space
 * @param {string} file
 * @param {string} list a file for it, which does not exist yet: that of a large database does not fit in what runClient keeps
 * @param {RegExp} kind
 */
async function countEntries(ctx, space, file, list, kind) {
  const { dir } = requireTools(ctx, "postgres", archiveVersion(file));
  try {
    const result = await runClient(ctx, { space, connection: NOWHERE, argv: [`${dir}/pg_restore`, "--list"], input: fs.createReadStream(file), output: list, limitSec: ASK_SEC });
    if (result.status !== "ok") throw failure("daftar isi cadangan tidak dapat dibaca", result, NOWHERE, ASK_SEC);
    let count = 0;
    for await (const line of readline.createInterface({ input: fs.createReadStream(list, "latin1") })) if (kind.test(line)) count += 1;
    return count;
  } finally {
    fs.rmSync(list, { force: true });
  }
}

/**
 * Does an archive make the schema public, as one of `pg_dump -n public` does? Every new database has it.
 * @param {Context} ctx
 * @param {string} space
 * @param {string} file
 * @param {string} list see countEntries
 */
export const makesPublic = async (ctx, space, file, list) => (await countEntries(ctx, space, file, list, /^\d+; 2615 \d+ SCHEMA - public /)) > 0;

/**
 * Write a database to a new file. The database can be used while it runs; the content is of the moment when it began.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {string} file does not exist yet; removed again when the dump fails
 * @param {{ signal?: AbortSignal, isCopy?: boolean }} [opts] signal: stops it; its reason is then thrown; isCopy: it goes
 *   into another database at once, so there are no warnings about restoring it (lib/db-import.js has its own)
 * @returns {Promise<Dump>}
 * @throws {DeployError} with the cause, without password and address
 */
export async function dumpDatabase(ctx, space, connection, file, { signal, isCopy = false } = {}) {
  const what = isCopy ? "database sumber tidak dapat disalin" : "database tidak dapat dicadangkan";
  const { server, warnings, maxPacket, events } = await serverOf(ctx, space, connection, what);
  const format = dumpFormat(connection.engine);
  const tools = requireTools(ctx, connection.engine, Number.parseInt(server.version, 10) || null);
  const result = await runClient(ctx, { space, connection, argv: dumpCommand(connection, tools, events), output: file, limitSec: workSec(ctx), signal });
  if (result.status !== "ok") throw failure(what, result, connection, workSec(ctx));
  try {
    const { tables, longest, adapt } = await inspectDump(ctx, space, file, format);
    if (longest > maxPacket && format === "sql" && !isCopy) {
      const mb = (/** @type {number} */ bytes) => Math.ceil(bytes / 1024 ** 2);
      warnings.push(`Baris terbesar menjadi ${mb(longest)} MB di dalam cadangan, lebih besar daripada yang diterima layanan database ini (max_allowed_packet ${mb(maxPacket)} MB). Di layanan yang dipasang Shiplite batas itu dinaikkan sendiri selama pemulihan; di layanan lain, naikkan dahulu sebelum memulihkannya.`);
    }
    if (adapt.length > 0 && !isCopy) {
      const objects = objectNames(adapt);
      warnings.push(`Nama database ini tertulis di dalam objek berikut dan tidak dapat disesuaikan sendiri. Hapus nama database itu dari objeknya sebelum cadangan berikutnya dipulihkan; jika tidak, objek itu gagal atau tetap memakai database yang lama: ${objects}`);
    }
    return { bytes: fs.statSync(file).size, tables, warnings, format, server };
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

/**
 * Put a dump into an empty database, as its owner. In PostgreSQL everything or nothing. MariaDB and MySQL have no
 * transaction around tables: after a failure a part is there, and the caller throws the database away.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection of a database that isEmptyTarget approved: tables with the same name would be replaced
 * @param {string} file
 * @param {DumpFormat} format
 * @param {{ signal?: AbortSignal, what?: string }} [opts] signal: stops it; its reason is then thrown; what: for the errors
 * @returns {Promise<void>}
 * @throws {DeployError} with the cause, without password and address
 */
export async function loadDatabase(ctx, space, connection, file, format, { signal, what = "cadangan tidak dapat dimasukkan ke database" } = {}) {
  if (format !== dumpFormat(connection.engine)) throw new DeployError(`${what}: cadangan ini untuk ${format === "sql" ? "MariaDB atau MySQL" : "PostgreSQL"}`);
  const made = format === "pg-archive" ? archiveVersion(file) : null;
  const tools = requireTools(ctx, connection.engine, made);
  if (format === "pg-archive") {
    // What 17 and 18 write begins with settings that an older server does not know.
    if (made !== null && made > 16) {
      const { version } = (await serverOf(ctx, space, connection, what)).server;
      if (Number.parseInt(version, 10) < made) throw new DeployError(`${what}: isinya dari PostgreSQL ${made}, sedangkan layanan tujuan PostgreSQL ${version}. Pakai tujuan PostgreSQL ${made} atau yang lebih baru`);
    }
    // An archive knows what is in it, so pg_restore itself notices that a part is missing, and nothing is committed.
    // An empty --dbname is the one of the environment (connectionEnv); a name here could be read as an address.
    const argv = [`${tools.dir}/pg_restore`, "--dbname=", "--no-password", "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl", "--no-tablespaces"];
    const result = await runClient(ctx, { space, connection, argv, input: fs.createReadStream(file), limitSec: workSec(ctx), signal });
    if (result.status !== "ok") throw failure(what, result, connection, workSec(ctx));
    return;
  }
  const token = randomBytes(16).toString("hex");
  const result = await runClient(ctx, { space, connection, argv: clientCommand(connection, tools), input: sqlWithToken(file, connection.database, token), limitSec: workSec(ctx), signal });
  if (result.status !== "ok" || !result.stdout.split("\n").includes(token)) throw failure(what, result, connection, workSec(ctx));
}

/**
 * The SQL in an archive of PostgreSQL, for a server that is older than the program that made it. An archive can be small and
 * have very much in it, so the caller watches the disk (signal).
 * @param {Context} ctx
 * @param {string} space
 * @param {string} file
 * @param {string} output does not exist yet
 * @param {{ signal?: AbortSignal }} [opts]
 * @throws {DeployError}
 */
export async function archiveToSql(ctx, space, file, output, { signal } = {}) {
  const { dir } = requireTools(ctx, "postgres", archiveVersion(file));
  const argv = [`${dir}/pg_restore`, "--file=-", "--no-owner", "--no-acl", "--no-tablespaces", "--no-publications", "--no-subscriptions"];
  const result = await runClient(ctx, { space, connection: NOWHERE, argv, input: fs.createReadStream(file), output, limitSec: workSec(ctx), signal });
  if (result.status !== "ok") throw failure("arsip PostgreSQL tidak dapat dibaca", result, NOWHERE, workSec(ctx));
}

/** @param {AsyncIterable<Buffer>} source @param {string} end */
async function* followedBy(source, end) {
  yield* source;
  yield Buffer.from(end);
}

/**
 * Run SQL that somebody else wrote in an empty database, as its owner. It can have any content, and has been through one of
 * lib/db-convert.js. What the client programs could be told to do in it, they refuse themselves: MariaDB's by its options
 * (clientCommand), and psql by \restrict with a word that nobody knows, after which it obeys no command at all.
 * As in loadDatabase, only an answer that comes behind everything else proves that all of it was run.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {AsyncIterable<Buffer>} source when it throws, that is what this throws
 * @param {{ signal?: AbortSignal, hasLines?: boolean }} [opts] hasLines: its lines are those of the file that the user has
 * @throws {DeployError} with the first error, without password and address
 */
export async function loadSql(ctx, space, connection, source, { signal, hasLines = true } = {}) {
  const command = clientCommand(connection, requireTools(ctx, connection.engine));
  const token = randomBytes(16).toString("hex");
  const isPostgres = connection.engine === "postgres";
  const argv = isPostgres ? [...command.slice(0, -1), "--single-transaction", `--command=\\restrict ${randomBytes(16).toString("hex")}`, ...command.slice(-1)] : command;
  // Not as a row in PostgreSQL: a dump has a SELECT for every sequence, and only the start of the answers is kept.
  const end = isPostgres ? `\nSET client_min_messages = warning;\nDO $end$ BEGIN RAISE WARNING '${token}'; END $end$;\n` : `\nSELECT '${token}';\n`;
  const result = await runClient(ctx, { space, connection, argv, input: followedBy(source, end), limitSec: workSec(ctx), signal });
  const isDone = isPostgres ? result.stderr.includes(token) : result.stdout.split("\n").includes(token);
  if (result.status !== "ok" || !isDone) throw failure("isinya tidak dapat dimasukkan ke database", result, connection, workSec(ctx), { hasLines });
}

/**
 * How many tables a database has. Asked as its owner.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @returns {Promise<number>}
 * @throws {DeployError} it could not be asked
 */
export async function countTables(ctx, space, connection) {
  const what = "jumlah tabel tidak dapat diketahui";
  const sql =
    connection.engine === "postgres"
      ? "SELECT count(*) FROM pg_class WHERE relkind IN ('r', 'p', 'f') AND relnamespace IN (SELECT oid FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema');\n"
      : "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type <> 'VIEW';\n";
  const [answer = ""] = await ask(ctx, space, connection, what, sql);
  if (!/^\d+$/.test(answer)) throw new DeployError(`${what}: jawaban layanan database tidak dikenal`);
  return Number(answer);
}

/** What is there apart from the system and extensions; an extension comes back with CREATE EXTENSION IF NOT EXISTS. */
const EMPTY_POSTGRES = `WITH own AS (SELECT oid FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'),
extension AS (SELECT classid, objid FROM pg_depend WHERE deptype = 'e')
SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace IN (SELECT oid FROM own) AND relkind NOT IN ('i', 'I', 't') AND ('pg_class'::regclass, oid) NOT IN (SELECT classid, objid FROM extension))
  AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace IN (SELECT oid FROM own) AND ('pg_proc'::regclass, oid) NOT IN (SELECT classid, objid FROM extension))
  AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace IN (SELECT oid FROM own) AND typtype IN ('d', 'e', 'r') AND ('pg_type'::regclass, oid) NOT IN (SELECT classid, objid FROM extension));
`;
const emptyMariadb = (/** @type {string} */ schema) => `SELECT IF(EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schema})
  OR EXISTS (SELECT 1 FROM information_schema.routines WHERE routine_schema = ${schema})
  OR EXISTS (SELECT 1 FROM information_schema.events WHERE event_schema = ${schema}), 'f', 't');
`;

/**
 * How large a database is on its server, by its own count. Asked as its owner.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @returns {Promise<number>} bytes
 * @throws {DeployError} it could not be asked
 */
export async function databaseSize(ctx, space, connection) {
  const what = "ukuran database tidak dapat diketahui";
  // MySQL 8 otherwise answers with sizes of up to a day ago; MariaDB takes that line for a comment.
  const sql = connection.engine === "postgres" ? "SELECT pg_database_size(current_database());\n" : "/*!80000 SET SESSION information_schema_stats_expiry = 0 */;\nSELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.tables WHERE table_schema = DATABASE();\n";
  const [answer = ""] = await ask(ctx, space, connection, what, sql);
  if (!/^\d+$/.test(answer)) throw new DeployError(`${what}: jawaban layanan database tidak dikenal`);
  return Number(answer);
}

/**
 * Let PostgreSQL look at tables that were just filled. A dump has no statistics, and until autovacuum comes by, every query
 * may read whole tables: an app on a database of 1 GB did not answer in time. MariaDB and MySQL do this by themselves.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {{ signal?: AbortSignal, limitSec?: number }} [opts] signal: stops it; its reason is then thrown
 * @returns {Promise<void>}
 * @throws {DeployError}
 */
export async function analyzeDatabase(ctx, space, connection, { signal, limitSec = ANALYZE_SEC } = {}) {
  if (connection.engine !== "postgres") return;
  const argv = clientCommand(connection, requireTools(ctx, connection.engine));
  const result = await runClient(ctx, { space, connection, argv, input: "ANALYZE;\n", limitSec, signal });
  if (result.status !== "ok") throw failure("statistik tabel tidak dapat dihitung", result, connection, limitSec);
}

/**
 * One line, "t" or "f": are there no tables, views, routines, events, or types in the database? What an extension brought
 * does not count.
 * @param {Connection["engine"]} engine
 * @param {string} [schema] an SQL expression, for MariaDB and MySQL; not given = the database of the session
 */
export const emptySql = (engine, schema = "DATABASE()") => (engine === "postgres" ? EMPTY_POSTGRES : emptyMariadb(schema));

/**
 * Has the database no tables, views, routines, or types yet? Asked as its owner.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @returns {Promise<boolean>}
 * @throws {DeployError} it could not be asked
 */
export async function isEmptyTarget(ctx, space, connection) {
  const what = "isi database tujuan tidak dapat diperiksa";
  const [answer] = await ask(ctx, space, connection, what, emptySql(connection.engine));
  if (answer !== "t" && answer !== "f") throw new DeployError(`${what}: jawaban layanan database tidak dikenal`);
  return answer === "t";
}
