// @ts-check
// SQL of another server, made fit for a database here: what is about the old server, its owners, and its database goes, and
// collations that MariaDB does not know get one that it has. An uploaded file can have any content, so:
// - It is a stream of bytes (one character of the text is one byte), and what is held does not grow with the length of a
//   line, a row, or a statement.
// - Strings, comments, rows, and bodies between dollar quotes are followed as the client programs follow them, and are
//   never changed.
// - Line breaks of what is left out stay, so the line in an error of the server is the line of the file.
// - A command of psql is refused. psql itself refuses it too (loadSql in lib/db-dump.js), in case both read a file differently.
import { isUtf8 } from "node:buffer";
import { Transform } from "node:stream";
import { matchAt, sqlModeAt } from "./db-dump.js";
import { DeployError } from "./errors.js";

/** @typedef {{ collations: number, owners: number, skipped: number, schemas: number }} Changes owners: statements and clauses about owners and rights; skipped: about the old server or its database; schemas: public, which is there already */
/** @typedef {Transform & { changes: Changes, longest: number }} Converter longest: bytes of the longest statement so far */

/** Nothing is decided with less than this at hand, unless it is the end. More than a head of a statement or an owner needs. */
const LOOK_AHEAD = 8 * 1024;
/** Of a setting, up to the name that matters. */
const NAME = '(?:`(?:[^`]|``)*`|"(?:[^"]|"")*"|\'(?:[^\']|\'\')*\'|[\\w$.%\\x80-\\xff-]+)';
const SPACE_RE = /[ \t\r\n\f\v]+/y;
const WORD_RE = /[\w$\x80-\xff]+/y;
const MAX_SHOWN = 40;
const BACKSLASH = 92;
const LINE_BREAK = 10;

/** @param {string} text @param {number} [from] @param {number} [to] */
function linesIn(text, from = 0, to = text.length) {
  let count = 0;
  for (let at = from; at < to; at += 1) if (text.charCodeAt(at) === LINE_BREAK) count += 1;
  return count;
}

/** A name of the file in a message. @param {string} bytes */
function shown(bytes) {
  const text = Buffer.from(bytes, "latin1").toString("utf8").replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "");
  return [...text].length > MAX_SHOWN ? `${[...text].slice(0, MAX_SHOWN).join("")}…` : text;
}

/** @param {string} name with or without quotes */
const unquoted = (name) => (/^[`"']/.test(name) ? name.slice(1, -1).replaceAll(name.charAt(0).repeat(2), name.charAt(0)) : name);

/** 1 = has to be looked at. @param {string} chars @param {boolean} [words] */
function marks(chars, words = false) {
  const table = new Uint8Array(256);
  for (const char of chars) table[char.charCodeAt(0)] = 1;
  if (words) for (let code = 0; code < 256; code += 1) if (/[\w$\x80-\xff]/.test(String.fromCharCode(code))) table[code] = 1;
  return table;
}

/**
 * What both languages share: the text at hand, what goes out, and where strings and comments end.
 *
 * mode: "start" = in front of a statement; "code" = in one that may be changed; "data" = in one that may not; "drop" = in
 * one that is left out; "rows" = lines behind COPY.
 */
class Reader {
  text = "";
  at = 0;
  /** Up to here `text` went out. */
  copied = 0;
  /** Lines in front of `text`. */
  lines = 0;
  /** Bytes in front of `text`, and where the statement began. */
  before = 0;
  began = 0;
  last = false;
  /** @type {"start" | "code" | "data" | "drop" | "rows"} */
  mode = "start";
  /** What the string or comment ends with; "" = in neither. */
  until = "";
  /** In that string a backslash hides the next character. */
  escapes = false;
  /** Comments in the comment. */
  depth = 0;
  /** The word before goes on in the next chunk. */
  isInWord = false;
  /** The program that made the file says so at its beginning, and then also at its end. */
  needsTrailer = false;
  hasTrailer = false;
  /** @type {string | null} */
  database = null;
  longest = 0;
  /** @type {Changes} */
  changes = { collations: 0, owners: 0, skipped: 0, schemas: 0 };
  /** @type {string[]} */
  out = [];

  /** Everything up to `to` goes out, or only its line breaks. @param {number} to */
  flush(to) {
    if (this.mode === "drop") this.out.push("\n".repeat(linesIn(this.text, this.copied, to)));
    else if (to > this.copied) this.out.push(this.text.slice(this.copied, to));
    this.copied = to;
  }

  /** `by` instead of the next `length` bytes. @param {number} length @param {string} by */
  replace(length, by) {
    this.flush(this.at);
    this.out.push(by);
    this.at += length;
    this.copied = this.at;
  }

  /** @param {"owners" | "skipped"} why */
  drop(why) {
    this.flush(this.at);
    this.mode = "drop";
    this.changes[why] += 1;
  }

  endStatement() {
    this.flush(this.at);
    this.mode = "start";
    this.longest = Math.max(this.longest, this.before + this.at - this.began);
  }

  /** @param {string} message @returns {never} */
  fail(message) {
    throw new DeployError(`baris ${this.lines + linesIn(this.text, 0, this.at) + 1}: ${message}`);
  }

  /** @param {string} name with or without quotes */
  oneDatabase(name) {
    const plain = unquoted(name);
    this.database ??= plain;
    if (plain !== this.database) this.fail(`berkas ini berisi lebih dari satu database (${shown(this.database)} dan ${shown(plain)}); ekspor satu database saja, lalu impor berkas itu`);
  }

  /** @param {string} name of a character set in which a byte of a letter can look like a quote or a backslash */
  refuseEncoding(name) {
    this.fail(`berkas ini memakai penyandian ${name}, yang tidak dapat dibaca dengan aman; ekspor lagi dengan penyandian UTF-8`);
  }

  /** Is what follows too short to decide on? @param {number} [at] */
  isShort(at = this.at) {
    return !this.last && this.text.length - at < LOOK_AHEAD;
  }

  /** Go to the end of the string or comment; false = it is not at hand. */
  skipQuoted() {
    const { text, until } = this;
    if (this.escapes) {
      const quote = until.charCodeAt(0);
      const { length } = text;
      let { at } = this;
      for (; at < length; at += 1) {
        const code = text.charCodeAt(at);
        if (code === quote) break;
        if (code !== BACKSLASH) continue;
        // The character behind it never ends the string, and may not be here yet.
        if (at + 1 === length) {
          this.at = this.last ? length : at;
          return false;
        }
        at += 1;
      }
      this.at = at;
      return at < length;
    }
    const found = text.indexOf(until, this.at);
    this.at = found >= 0 ? found : Math.max(this.at, text.length - (this.last ? 0 : until.length - 1));
    return found >= 0;
  }

  /** @param {string} until @param {boolean} [escapes] */
  open(until, escapes = false) {
    this.until = until;
    this.escapes = escapes;
  }

  /** Behind the end of the string or comment. */
  close() {
    this.at += this.until.length;
    this.until = "";
  }

  /** @param {number} at */
  goTo(at) {
    this.at = at;
  }

  /** @param {string} _word @returns {number} where a delimiter begins inside of it; -1 = nowhere */
  endOfWord(_word) {
    return -1;
  }

  /** The word at `at`, or the rest of one, which has no limit. */
  nextWord() {
    const word = matchAt(WORD_RE, this.text, this.at)?.[0] ?? "";
    const end = this.endOfWord(word);
    return end < 0 ? word : word.slice(0, end);
  }

  finishWord() {
    this.at += this.nextWord().length;
    this.isInWord = this.at === this.text.length && !this.last;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    this.text = Buffer.concat([Buffer.from(this.text, "latin1"), chunk]).toString("latin1");
    return this.read();
  }

  end() {
    this.last = true;
    const bytes = this.read();
    const isOpen = this.mode !== "start" || !["", "\n"].includes(this.until);
    if (isOpen) this.fail("berkas berakhir di tengah perintah; mungkin berkasnya terpotong, atau tanda ; di belakang perintah terakhir tidak ada");
    if (this.needsTrailer && !this.hasTrailer) this.fail("berkas ini terpotong: baris penutup dari program yang membuatnya tidak ada");
    return Buffer.concat([bytes, Buffer.from(this.closing(), "latin1")]);
  }

  read() {
    while (this.at < this.text.length && !this.isShort()) {
      const { at, mode, until } = this;
      this.step();
      // Nothing more can be done with what is at hand.
      if (this.at === at && this.mode === mode && this.until === until) break;
    }
    this.flush(this.at);
    this.endChunk();
    this.lines += linesIn(this.text, 0, this.at);
    this.text = this.text.slice(this.at);
    this.before += this.at;
    this.at = 0;
    this.copied = 0;
    const bytes = Buffer.from(this.out.join(""), "latin1");
    this.out = [];
    return bytes;
  }

  /** Go on by at least one character, or change the state. */
  step() {}

  /** What was read of `text` is about to go. */
  endChunk() {}

  /** Behind the last statement. */
  closing() {
    return "";
  }
}

/** @param {Reader} reader @returns {Converter} */
function asTransform(reader) {
  /** @param {() => Buffer} read @param {import("node:stream").TransformCallback} done */
  const answer = (read, done) => {
    let bytes;
    try {
      bytes = read();
    } catch (error) {
      done(/** @type {Error} */ (error));
      return;
    }
    done(null, bytes);
  };
  const transform = new Transform({
    transform: (chunk, _encoding, done) => answer(() => reader.push(chunk), done),
    flush: (done) => answer(() => reader.end(), done),
  });
  Object.defineProperty(transform, "longest", { get: () => reader.longest });
  return /** @type {Converter} */ (Object.assign(transform, { changes: reader.changes }));
}

// ---- MySQL and MariaDB --------------------------------------------------------------------

/** A statement can stand in a comment that only some versions read. */
const OPENING = "(?:/\\*M?!\\d*\\s*)?";
const head = (/** @type {string} */ words) => new RegExp(`${OPENING}${words}`, "iy");
const MYSQL = {
  delimiter: /DELIMITER[ \t]+([^\s]+)/iy,
  rows: head("(?:INSERT|REPLACE)\\b"),
  use: head(`USE\\s+(${NAME})`),
  create: head(`CREATE\\s+(?:DATABASE|SCHEMA)\\s+(?:/\\*!\\d*\\s*)?(?:IF\\s+NOT\\s+EXISTS\\s*)?(?:\\*/\\s*)?(${NAME})`),
  database: head("(?:CREATE|ALTER|DROP)\\s+(?:DATABASE|SCHEMA)\\b"),
  server: head("SET\\s[^;'\"]{0,1000}?\\b(?:GTID_PURGED|SQL_LOG_BIN)\\b"),
  set: head("SET\\b"),
  /** The first of the settings, or one behind others. A value that begins with @ was kept before. */
  encoding: head(
    "SET\\s(?:[^;'\"]|'(?:[^'\\\\]|\\\\[^])*'|\"(?:[^\"\\\\]|\\\\[^])*\"){0,1000}?(?<![@\\w])(?:NAMES\\s|CHARACTER\\s+SET\\s|CHARSET\\s|(?:@@(?:(?:SESSION|LOCAL)\\.)?)?(character_set_client)\\s*:?=)\\s*['\"]?(@|\\w+)",
  ),
  owned: head("(?:CREATE|ALTER)\\b"),
};
/** In these a byte of a letter can look like a quote or a backslash. */
const UNSAFE_RE = /^(?:gbk|gb18030|big5|sjis|cp932)$/i;
const OBJECT_RE = /^(?:TRIGGER|PROCEDURE|FUNCTION|PACKAGE|EVENT|VIEW|TABLE)$/i;
const DEFINER_RE = new RegExp(`DEFINER\\s*=\\s*(?:CURRENT_USER(?:\\s*\\(\\s*\\))?|${NAME}(?:\\s*@\\s*${NAME})?)[ \\t]*`, "iy");
/** Only MySQL 8 has them. */
const COLLATION_RE = /^utf8mb4_(?:[a-z_]+_)?0900_(?:bin|a[is]_c[is](?:_ks)?)$/i;
const COLLATE_RE = /(?:COLLATE\s*=?|collation_\w+\s*:?=)\s*(['"`])(\w+)\1/iy;
const SETTING_RE = /^collation_(?:connection|database|server)$/i;
/** The beginning of a letter of which the rest is not here yet. */
const CUT_LETTER_RE = /(?:[\xc2-\xf4]|[\xe0-\xf4][\x80-\xbf]|[\xf0-\xf4][\x80-\xbf]{2})$/;
const LINE_COMMENT_RE = /#|--(?=[ \t\r\n]|$)/y;
/** Also behind a line that begins like a comment: these are looked for at its beginning. */
const DUMPED_RE = /-- (?:MySQL|MariaDB) dump /y;
const COMPLETED_RE = /-- Dump completed/y;

class MysqlReader extends Reader {
  delimiter = ";";
  noBackslash = false;
  /** In the head of CREATE, in front of the word for what is made: only there DEFINER= is the owner. */
  isInHead = false;
  /** The file says in which encoding it is. */
  hasEncoding = false;
  /** Did it before it set character_set_client? The dump programs do that around a table, and then put the old one back. */
  hadEncoding = true;
  isSetting = false;
  /** Up to here `text` was checked, and the beginning of a letter in front of it. */
  checked = 0;
  cut = "";
  data = marks("'\"`#-/;");
  code = marks("'\"`#-/;", true);

  /** @param {boolean} collations change them */
  constructor(collations) {
    super();
    this.collations = collations;
  }

  step() {
    if (this.until !== "") {
      if (this.skipQuoted()) this.close();
    } else if (this.mode === "start") this.begin();
    else this.scan();
  }

  /**
   * Text in another encoding than UTF-8 would arrive as question marks, without an error. When the file names an encoding,
   * the server reads it in that one, and bytes that are no text can stand in a column for them.
   * @param {number} to @param {boolean} [isWhole] false = the last letter may go on behind `to`
   */
  check(to, isWhole = true) {
    const { text, checked } = this;
    this.checked = to;
    if (this.hasEncoding || to <= checked) return;
    const read = this.cut + text.slice(checked, to);
    this.cut = isWhole ? "" : (CUT_LETTER_RE.exec(read.slice(-3))?.[0] ?? "");
    const whole = read.slice(0, read.length - this.cut.length);
    if (isUtf8(Buffer.from(whole, "latin1"))) return;
    const line = whole.split("\n").findIndex((part) => !isUtf8(Buffer.from(part, "latin1")));
    this.at = checked;
    for (let left = line; left > 0; left -= 1) this.at = text.indexOf("\n", this.at) + 1;
    this.fail("ada teks yang bukan UTF-8, sedangkan berkas ini tidak menyebutkan penyandiannya (SET NAMES); ekspor lagi dengan mysqldump --set-charset --hex-blob, atau tulis SET NAMES yang sesuai di awal berkas");
  }

  /**
   * A setting at `at`.
   * @param {string} name begins with "@" when it is the one of before
   * @param {boolean} isClient only character_set_client
   */
  encoding(name, isClient) {
    if (UNSAFE_RE.test(name)) this.refuseEncoding(name);
    if (/^default$/i.test(name)) return;
    this.check(this.at);
    if (name === "@") {
      this.hasEncoding &&= this.hadEncoding;
      return;
    }
    if (isClient) this.hadEncoding = this.hasEncoding;
    this.hasEncoding = true;
  }

  /** Nothing of a comment is loaded. */
  isInComment() {
    return this.until === "\n" || this.until === "*/";
  }

  /** @param {string} until @param {boolean} [escapes] */
  open(until, escapes) {
    super.open(until, escapes);
    if (this.isInComment()) this.check(this.at);
  }

  close() {
    const isComment = this.isInComment();
    super.close();
    if (isComment) this.checked = this.at;
  }

  endChunk() {
    if (!this.isInComment()) this.check(this.at, this.last);
    this.checked = 0;
  }

  /** @returns {boolean} a comment begins here */
  comment() {
    const { text, at } = this;
    if (matchAt(LINE_COMMENT_RE, text, at) !== null) this.open("\n");
    else if (text.startsWith("/*", at) && !/^\/\*M?!/.test(text.slice(at, at + 4))) {
      this.open("*/");
      this.at += 2;
    } else return false;
    return true;
  }

  begin() {
    const { text, at } = this;
    const space = matchAt(SPACE_RE, text, at);
    if (space !== null) {
      this.at += space[0].length;
      return;
    }
    if (text.startsWith(this.delimiter, at)) {
      this.at += this.delimiter.length;
      return;
    }
    if (matchAt(DUMPED_RE, text, at) !== null) this.needsTrailer = true;
    if (matchAt(COMPLETED_RE, text, at) !== null) this.hasTrailer = true;
    if (this.comment()) return;
    const command = matchAt(MYSQL.delimiter, text, at);
    if (command !== null) {
      this.delimiter = command[1] ?? ";";
      this.data = marks(`'"\`#-/${this.delimiter.charAt(0)}`);
      this.code = marks(`'"\`#-/${this.delimiter.charAt(0)}`, true);
      // As sqlReader and every client know it.
      this.replace("DELIMITER".length, "DELIMITER");
      this.open("\n");
      return;
    }
    this.hasTrailer = false;
    this.began = this.before + at;
    this.isInHead = false;
    this.mode = "code";
    const is = (/** @type {RegExp} */ pattern) => matchAt(pattern, text, at);
    if (is(MYSQL.rows) !== null) {
      this.mode = "data";
      return;
    }
    this.isSetting = is(MYSQL.set) !== null;
    const [, client, encoding] = is(MYSQL.encoding) ?? [];
    if (encoding !== undefined) this.encoding(encoding, client !== undefined);
    const database = (is(MYSQL.use) ?? is(MYSQL.create))?.[1];
    if (database !== undefined) this.oneDatabase(database);
    if (database !== undefined || is(MYSQL.database) !== null || is(MYSQL.server) !== null) {
      this.drop("skipped");
      return;
    }
    this.noBackslash = sqlModeAt(text, at)?.noBackslash ?? this.noBackslash;
    this.isInHead = is(MYSQL.owned) !== null;
  }

  scan() {
    if (this.isInWord) {
      this.finishWord();
      return;
    }
    const { text, delimiter } = this;
    const table = this.mode === "code" ? this.code : this.data;
    let { at } = this;
    while (at < text.length && table[text.charCodeAt(at)] === 0) at += 1;
    this.at = at;
    if (at === text.length || this.isShort()) return;
    const char = text.charAt(at);
    if (text.startsWith(delimiter, at)) {
      this.at += delimiter.length;
      this.endStatement();
    } else if (char === "'" || char === '"' || char === "`") {
      this.open(char, char !== "`" && !this.noBackslash);
      this.at += 1;
    } else if (this.comment()) return;
    else if (this.mode === "code" && /[\w$\x80-\xff]/.test(char)) this.word(this.nextWord());
    else this.at += 1;
  }

  /** END$$ @param {string} word */
  endOfWord(word) {
    return word.indexOf(this.delimiter);
  }

  /** @param {string} word */
  word(word) {
    if (this.isInHead && OBJECT_RE.test(word)) this.isInHead = false;
    const definer = this.isInHead && /^DEFINER$/i.test(word) ? matchAt(DEFINER_RE, this.text, this.at) : null;
    const collate = this.collations && (/^COLLATE$/i.test(word) || (this.isSetting && SETTING_RE.test(word))) ? matchAt(COLLATE_RE, this.text, this.at) : null;
    if (definer !== null) {
      this.changes.owners += 1;
      this.replace(definer[0].length, "");
    } else if (collate !== null && COLLATION_RE.test(collate[2] ?? "")) {
      const [whole, quote = "", name = ""] = collate;
      this.at += whole.length - name.length - quote.length;
      this.collation(name);
      this.at += quote.length;
    } else if (this.collations && COLLATION_RE.test(word)) this.collation(word);
    else this.finishWord();
  }

  /** @param {string} name at `at` */
  collation(name) {
    this.changes.collations += 1;
    this.replace(name.length, /^utf8mb4_0900_bin$/i.test(name) ? "utf8mb4_bin" : "utf8mb4_unicode_520_ci");
  }

  closing() {
    return this.delimiter === ";" ? "" : "\nDELIMITER ;\n";
  }
}

/**
 * SQL of mysqldump, mariadb-dump, or phpMyAdmin.
 * @param {{ collations?: boolean }} [options] collations: false = the target is a MySQL, which has them all
 * @returns {Converter}
 */
export const convertMysql = ({ collations = true } = {}) => asTransform(new MysqlReader(collations));

// ---- PostgreSQL ---------------------------------------------------------------------------

/** ALTER ... OWNER TO, and nothing else in the statement. Its parts: what it is about, its name, and its arguments. */
const PG_NAME = '(?:"(?:[^"]|"")*"|[\\w$\\x80-\\xff]+)';
const PG_KIND =
  "(?:(?:FOREIGN\\s+)?TABLE|(?:MATERIALIZED\\s+)?VIEW|SEQUENCE|INDEX|FUNCTION|PROCEDURE|ROUTINE|AGGREGATE|TYPE|DOMAIN|SCHEMA|COLLATION|CONVERSION|(?:PROCEDURAL\\s+)?LANGUAGE|LARGE\\s+OBJECT|OPERATOR(?:\\s+(?:CLASS|FAMILY))?|STATISTICS|TEXT\\s+SEARCH\\s+(?:DICTIONARY|CONFIGURATION)|SERVER|FOREIGN\\s+DATA\\s+WRAPPER|EVENT\\s+TRIGGER|PUBLICATION|SUBSCRIPTION)";
/** Not a comment, in which anything can stand. */
const PG_PLAIN = "(?!--|/\\*)";
const PG_ARGUMENTS = `\\((?:${PG_PLAIN}[^()"';]|"(?:[^"]|"")*"|\\((?:${PG_PLAIN}[^()"';])*\\))*\\)`;
const PG_OWNER_RE = new RegExp(
  `ALTER\\s+${PG_KIND}\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${PG_NAME}(?:\\s*\\.\\s*(?:${PG_NAME}|(?:${PG_PLAIN}[-+*/<>=~!@#%^&|\`?])+))*\\s*(?:\\*\\s*)?(?:${PG_ARGUMENTS}\\s*)?(?:USING\\s+${PG_NAME}\\s+)?(?<![\\w$\\x80-\\xff])OWNER\\s+TO\\s+${PG_NAME}\\s*;`,
  "iy",
);
const PG = {
  /** Those of pg_dump. */
  command: /\\(connect|c|restrict|unrestrict)(?![^\s])[ \t]*([^\n]*)/y,
  rights: /(?:GRANT|REVOKE|ALTER\s+DEFAULT\s+PRIVILEGES|SET\s+SESSION\s+AUTHORIZATION)\b/iy,
  create: new RegExp(`CREATE\\s+DATABASE\\s+(${NAME})`, "iy"),
  database: /(?:(?:CREATE|ALTER|DROP)\s+DATABASE|COMMENT\s+ON\s+DATABASE)\b/iy,
  server: /SET\s+transaction_timeout\b/iy,
  strings: /SET\s+standard_conforming_strings\s*(?:=|TO)\s*'?(on|off|true|false|1|0)\b/iy,
  encoding: /SET\s+client_encoding\s*(?:=|TO)\s*'?(SJIS|SHIFT_JIS_2004|SHIFTJIS|MSKANJI|WIN932|WINDOWS932|BIG5|WIN950|WINDOWS950|GBK|WIN936|WINDOWS936|GB18030|UHC|WIN949|WINDOWS949|JOHAB)\b/iy,
  copy: /COPY\b/iy,
  schema: /(CREATE\s+SCHEMA\s+)(?:public|"public")\s*;/iy,
};
const TAG_RE = /\$(?:[A-Za-z_\x80-\xff][\w\x80-\xff]*)?\$/y;
/** A string goes on behind a line break, in the same kind of quotes. */
const GOES_ON_RE = /'[ \t\r\f\v]*\n[ \t\r\n\f\v]*'/y;
const BEHIND_COPY_RE = /[ \t\r]*(?:--[^\n]*)?\n/y;
const END_OF_ROWS_RE = /\\\.\r?(?:\n|$)/y;
const LETTER_RE = /[A-Za-z_\x80-\xff]/;
const PG_DUMPED_RE = /-- PostgreSQL database dump\r?\n/y;
const PG_COMPLETED_RE = /-- PostgreSQL database dump complete/y;
const PG_CLUSTER_RE = /-- PostgreSQL database cluster dump/y;

class PostgresReader extends Reader {
  marks = marks("'\"$-/\\;", true);
  /** Strings have escapes without an E in front. */
  oldStrings = false;
  isCopy = false;
  /** COPY ... FROM stdin. */
  hasRows = false;
  isAtLine = false;
  /** The word before, in lower case. */
  wordBefore = "";

  step() {
    if (this.mode === "rows") this.rows();
    else if (this.until === "*/") this.nested();
    else if (this.until !== "") this.quoted();
    else if (this.mode === "start") this.begin();
    else this.scan();
  }

  quoted() {
    if (!this.skipQuoted()) return;
    const { text, at, until } = this;
    if (until === "'" || until === '"') {
      if (this.isShort()) return;
      // Two of them are one inside the string.
      if (text.charAt(at + 1) === until) {
        this.at += 2;
        return;
      }
      const more = until === "'" ? matchAt(GOES_ON_RE, text, at) : null;
      if (more !== null) {
        this.at += more[0].length;
        return;
      }
    }
    this.close();
  }

  /** A comment, which can have others inside. */
  nested() {
    const { text } = this;
    for (; this.at < text.length; this.at += 1) {
      const char = text.charCodeAt(this.at);
      if (char !== 42 && char !== 47) continue;
      if (this.at + 1 === text.length && !this.last) return;
      const pair = text.substr(this.at, 2);
      if (pair === "/*") this.depth += 1;
      else if (pair === "*/") this.depth -= 1;
      else continue;
      if (this.depth === 0) {
        this.close();
        return;
      }
      this.at += 1;
    }
  }

  /** Lines behind COPY, up to one that is only \. */
  rows() {
    const { text } = this;
    const end = this.isAtLine ? matchAt(END_OF_ROWS_RE, text, this.at) : null;
    this.isAtLine = false;
    if (end !== null) {
      this.at += end[0].length;
      this.mode = "start";
      return;
    }
    const found = text.indexOf("\n\\.", this.at);
    if (found >= 0) {
      this.goTo(found + 1);
      this.isAtLine = true;
    } else this.goTo(Math.max(this.at, text.length - (this.last ? 0 : 2)));
  }

  /** @returns {boolean} a comment begins here */
  comment() {
    if (this.text.startsWith("--", this.at)) this.open("\n");
    else if (this.text.startsWith("/*", this.at)) {
      this.open("*/");
      this.depth = 1;
      this.at += 2;
    } else return false;
    return true;
  }

  /** @returns {never} */
  refuseCommand() {
    const name = /^\\(?:[A-Za-z]+|.)/.exec(this.text.slice(this.at, this.at + 24))?.[0] ?? "\\";
    this.fail(`perintah psql "${shown(name)}" tidak diizinkan di dalam berkas impor`);
  }

  begin() {
    const { text, at } = this;
    const space = matchAt(SPACE_RE, text, at);
    if (space !== null) {
      this.at += space[0].length;
      return;
    }
    if (text.charAt(at) === ";") {
      this.at += 1;
      return;
    }
    if (matchAt(PG_CLUSTER_RE, text, at) !== null) this.fail("berkas ini berisi semua database sebuah server (pg_dumpall); ekspor satu database saja dengan pg_dump, lalu impor berkas itu");
    if (matchAt(PG_DUMPED_RE, text, at) !== null) this.needsTrailer = true;
    if (matchAt(PG_COMPLETED_RE, text, at) !== null) this.hasTrailer = true;
    if (this.comment()) return;
    if (text.charAt(at) === "\\") {
      const command = matchAt(PG.command, text, at);
      if (command === null) this.refuseCommand();
      if (/^c/.test(command[1] ?? "")) {
        this.connected(command[2]?.trim() ?? "");
        this.changes.skipped += 1;
      }
      this.replace(command[0].length, "");
      return;
    }
    this.hasTrailer = false;
    this.began = this.before + at;
    this.wordBefore = "";
    this.hasRows = false;
    this.mode = "code";
    const is = (/** @type {RegExp} */ pattern) => matchAt(pattern, text, at);
    const encoding = is(PG.encoding)?.[1];
    if (encoding !== undefined) this.refuseEncoding(encoding);
    const database = is(PG.create)?.[1];
    if (database !== undefined) this.oneDatabase(database);
    if (is(PG.rights) !== null || is(PG_OWNER_RE) !== null) this.drop("owners");
    else if (is(PG.database) !== null || is(PG.server) !== null) this.drop("skipped");
    const strings = is(PG.strings)?.[1];
    if (strings !== undefined) this.oldStrings = /^(?:off|false|0)$/i.test(strings);
    this.isCopy = is(PG.copy) !== null;
    const schema = is(PG.schema)?.[1];
    if (schema !== undefined) {
      this.changes.schemas += 1;
      this.replace(schema.length, `${schema}IF NOT EXISTS `);
    }
  }

  /** @type {string | null} */
  target = null;
  /** @param {string} name what \connect goes to; CREATE DATABASE may write it in another way */
  connected(name) {
    this.target ??= name;
    if (name !== this.target) this.fail(`berkas ini berisi lebih dari satu database (${shown(this.target)} dan ${shown(name)}); ekspor satu database saja, lalu impor berkas itu`);
  }

  scan() {
    if (this.isInWord) {
      this.finishWord();
      return;
    }
    const { text } = this;
    let { at } = this;
    while (at < text.length && this.marks[text.charCodeAt(at)] === 0) at += 1;
    this.at = at;
    if (at === text.length || this.isShort()) return;
    const char = text.charAt(at);
    const word = this.wordBefore;
    if (LETTER_RE.test(char)) {
      this.wordBefore = this.nextWord().slice(0, 16).toLowerCase();
      if (this.isCopy && word === "from" && this.wordBefore === "stdin") this.hasRows = true;
      this.finishWord();
      // Directly in front of the quote.
      if (this.wordBefore === "e" && text.charAt(this.at) === "'") {
        this.open("'", true);
        this.at += 1;
      }
      return;
    }
    if (this.comment()) return;
    if (char === "\\") this.refuseCommand();
    if (char === ";") {
      this.at += 1;
      const isCopied = this.hasRows;
      this.endStatement();
      if (!isCopied) return;
      const rest = matchAt(BEHIND_COPY_RE, text, this.at);
      if (rest === null) this.fail("di belakang COPY … FROM stdin; harus ada baris baru; mungkin berkasnya terpotong");
      this.at += rest[0].length;
      this.mode = "rows";
      this.isAtLine = true;
      return;
    }
    const tag = char === "$" ? matchAt(TAG_RE, text, at)?.[0] : undefined;
    this.wordBefore = "";
    if (tag !== undefined) this.open(tag);
    else if (char === "'" || char === '"') this.open(char, char === "'" && this.oldStrings);
    this.at += tag?.length ?? 1;
  }
}

/** SQL of pg_dump, or of pg_restore. @returns {Converter} */
export const convertPostgres = () => asTransform(new PostgresReader());
