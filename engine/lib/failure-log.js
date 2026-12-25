// @ts-check
// The log of a failed build or deployment, made ready to be compared (failure-rules.js) and shown: without secrets,
// colours, and times, only the step that failed, and of that only a few lines. A log is text that anybody may have
// written; every step here takes linear time.

const MASK = "<rahasia>";
const MAX_LINE = 2000;
const EVIDENCE_LINE = 300;
const EVIDENCE_TOTAL = 3000;
const EVIDENCE_LINES = 20;

/** Colours, cursor movements, and links of a terminal. */
const TERMINAL_RE = /\x1b(?:\[[0-?]{0,60}[ -/]{0,5}[@-~]|\][^\x07\x1b\n]{0,2000}(?:\x07|\x1b\\)|[()][A-Z0-9]|[=>78])/g;
/** Control characters except tab, new line, and return, and characters that turn the direction of the text. */
const INVISIBLE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z ?/;
const TIMES_RE = new RegExp(TIME_RE.source, "gm");
/** In front of every line that the release command writes. */
const RELEASE = "[release] ";

/** The first `max` characters, without half a character at the end. @param {string} text @param {number} max */
const cut = (text, max) => (text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, ""));

/** What a terminal shows of a line in which a progress bar went back to the start. @param {string} line */
function lastShown(line) {
  if (!line.includes("\r")) return line;
  const parts = line.split("\r");
  return parts.findLast((part) => part.trim() !== "") ?? "";
}

/**
 * @param {string} text
 * @returns {string[]}
 */
export function cleanLog(text) {
  const lines = text.replace(TERMINAL_RE, "").replace(INVISIBLE_RE, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line === "" ? "" : cut(lastShown(line.replace(TIME_RE, "")), MAX_LINE)));
}

/**
 * The step that failed, of the log of a job on GitHub: steps that run afterwards all the same are left out.
 * @param {string[]} lines of cleanLog
 */
export function failedStepLines(lines) {
  const end = lines.findLastIndex((line) => line.startsWith("##[error]"));
  if (end === -1) return lines;
  const start = lines.findLastIndex((line, i) => i < end && line.startsWith("##[group]Run "));
  return lines.slice(Math.max(start, 0), end + 1);
}

const SECRET_NAME_RE = /PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|DSN/i;
const SECRET_MIN = 4;
const OTHER_MIN = 8;
/** Values that say nothing, but would make a log unreadable if they were hidden everywhere. */
const PLAIN_WORDS = new Set(["true", "false", "null", "none", "undefined", "production", "development", "localhost", "database", "postgres", "postgresql"]);
/** Secrets that are a word of every log: hidden everywhere, they would hide what went wrong and be easy to guess. */
const WEAK_RE = /^(?:[a-z]{1,7}|password|\d{1,7})$/;
/** Where such a value is the secret after all: after a name such as password=, or as an argument in quotes. */
const LABEL_RE = /(?:pass(?:word|wd|phrase)?|pwd|sandi|secret|token|key)["']?\s{0,3}[:=]\s{0,3}["']?/gi;
const ARGUMENT_RE = /[(,]\s{0,3}(["'])([a-z\d-]{1,64})\1(?=\s{0,3}[,)])/dg;
const WORD_RE = /[a-z\d-]{1,64}(?![\w-])/y;
/** No part of a path or address that is long enough to be a key itself. */
const PATH_RE = /^(?:[a-z]{2,10}:)?(?:\.{0,2}\/)?(?:[\w.@-]{1,31}\/)*[\w.@-]{0,31}$/i;
const ADDRESS_RE = /^(?:[a-z][a-z0-9+.-]{0,20}:\/\/)?(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,63}|(?<=:\/\/)[a-z0-9-]{1,63})(?::\d{1,5})?(?:\/[\w.@/-]{0,200})?$/i;
const LONG_PART_RE = /[^/]{16}/;

/** Is it a path, the name of a server, or an address without a password? @param {string} value */
function isPublic(value) {
  if (value.includes("/") && !value.includes("://") && PATH_RE.test(value)) return true;
  if (!ADDRESS_RE.test(value)) return false;
  const path = value.replace(/^[^/]*\/\//, "").replace(/^[^/]*/, "");
  return !LONG_PART_RE.test(path);
}

/** @param {string} text */
function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The ways in which a value is written in an address or in JSON, by JavaScript and by PHP. @param {string} value */
function spellings(value) {
  const encoded = encodeURIComponent(value.toWellFormed());
  const strict = encoded.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const json = JSON.stringify(value).slice(1, -1);
  const lower = (/** @type {string} */ text) => text.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase());
  return [value, decoded(value), encoded, strict, lower(encoded), lower(strict), strict.replaceAll("%20", "+"), json, json.replaceAll("/", "\\/")];
}

/** The object or list that a text is, or has in it; else null. @param {string} text @returns {object | null} */
function jsonIn(text) {
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (start === -1 || end <= start) return null;
  const part = text.slice(start, end + 1);
  for (const candidate of [part, part.replaceAll('\\"', '"')]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Not JSON in this form.
    }
  }
  return null;
}

/**
 * The place of the password in every address of a text, such as mysql://user:password@host. The port in
 * http://host:3000/@vite is none.
 * @param {string} text
 * @returns {[start: number, end: number][]}
 */
function urlPasswords(text) {
  /** @type {[number, number][]} */
  const found = [];
  if (!text.includes("://") || !text.includes("@")) return found;
  for (const { 0: word, index } of text.matchAll(/[^\s"'<>]+/g)) {
    // To the last @, because a password can have one as well.
    const end = word.lastIndexOf("@");
    for (let at = word.indexOf("://"); at !== -1 && at < end; at = word.indexOf("://", at + 1)) {
      let colon = at + 3;
      while (colon < end && word[colon] !== ":" && word[colon] !== "/") colon++;
      if (word[colon] !== ":" || colon + 1 >= end || /^\d{1,5}\//.test(word.slice(colon + 1, colon + 7))) continue;
      found.push([index + colon + 1, index + end]);
      break;
    }
  }
  return found;
}

/**
 * Secrets that are known by their shape. The part in a group is hidden, or all of it.
 * @type {RegExp[]}
 */
const SHAPES = [
  /:\/\/([^\s:/@"'<>]{16,200})(?::[^\s/@]*)?@/dg,
  /\bgh[a-z]_[A-Za-z0-9_.-]{16,}/dg,
  /\bgithub_pat_\w{16,}/dg,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/dg,
  /\bAIza[\w-]{30,}/dg,
  // Not \b in front: a - is a border as well, and then every eyJ in a long word would look at the rest of it.
  /(?<![\w-])eyJ[\w-]{5,}\.[\w-]+\.[\w-]*/dg,
  /\bnpm_[A-Za-z0-9]{20,}/dg,
  /\b(?:sk|pk|rk|glpat|xox[a-z])[-_][\w-]{16,}/dg,
  /\bSG\.[\w-]{16,64}\.[\w-]{16,}/dg,
  // The bot of Telegram; in an address it stands directly after the word bot.
  /(?<!\d)\d{6,12}:[\w-]{35}(?![\w-])/dg,
  /(?:access_token|_authToken)=([\w.~+/%=-]{4,})/dg,
  /\bBearer +([\w.~+/=-]{4,})/dgi,
  /\bAuthorization["']?: ?["']?Basic +([\w+/=-]{4,})/dgi,
  // Without that name in front only what no word looks like: Basic and AUTH LOGIN are in normal sentences as well.
  /\b(?:Basic|AUTH (?:PLAIN|LOGIN)) +((?=[\w+/-]{0,200}(?:[\d=]|[a-z][A-Z]))[\w+/=-]{8,})/dg,
];
const KEY_BEGIN_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END_RE = /-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g;
/** A private key is not longer than this; its begin or its end can be missing in a log that was cut. */
const KEY_MAX = 10_000;

/** Private keys, over several lines. @param {string} text @param {(start: number, end: number) => void} hide */
function hideKeys(text, hide) {
  if (!text.includes("PRIVATE KEY")) return;
  const begins = [...text.matchAll(KEY_BEGIN_RE)].map((match) => match.index);
  const ends = [...text.matchAll(KEY_END_RE)].map((match) => match.index + match[0].length);
  let next = 0;
  for (const begin of begins) {
    while (next < ends.length && /** @type {number} */ (ends[next]) <= begin) next++;
    hide(begin, Math.min(ends[next] ?? text.length, begin + KEY_MAX, text.length));
  }
  const first = ends[0];
  if (first !== undefined && first <= KEY_MAX && !(begins[0] !== undefined && begins[0] < first)) hide(0, first);
}

/** A part of a secret is only known from this length on, and only of a secret that is not short itself. */
const PART_MIN = 4;
const BROKEN_MIN = 8;
/** What every address begins with is no part of its secret. */
const SCHEME_RE = /^[a-z][a-z\d+.-]{0,20}:(?:\/\/)?/i;

/**
 * Finds many words in one look at a text (the way of Aho and Corasick). The time does not depend on how many words there
 * are, or on how much one looks like another: an app chooses both its secrets and its log. A state is the longest beginning
 * of any word that the text ends with at this place.
 */
class Words {
  /** @param {Iterable<string>} words */
  constructor(words) {
    const list = [...words];
    const size = list.reduce((sum, word) => sum + word.length, 1);
    this.fail = new Int32Array(size);
    /** Length of the longest word that ends in this state. */
    this.whole = new Int32Array(size);
    /** Length of the longest beginning in this state that says enough to be hidden without the rest. */
    this.part = new Int32Array(size);
    this.parent = new Int32Array(size);
    this.code = new Uint16Array(size);
    /** Where a state is found by the one before it and the next character; 0 = none. @type {Int32Array} */
    this.slots = new Int32Array(2 ** Math.ceil(Math.log2(size * 2 + 1)));
    const depth = new Int32Array(size);
    let count = 1;
    for (const word of list) {
      const min = word.length < BROKEN_MIN ? Infinity : (SCHEME_RE.exec(word)?.[0].length ?? 0) + PART_MIN;
      let state = 0;
      for (let i = 0; i < word.length; i++) {
        const slot = this.slotOf(state, word.charCodeAt(i));
        if (this.slots[slot] === 0) {
          this.parent[count] = state;
          this.code[count] = word.charCodeAt(i);
          depth[count] = i + 1;
          this.slots[slot] = count++;
        }
        state = this.slots[slot] ?? 0;
        if (i + 1 >= min) this.part[state] = i + 1;
      }
      this.whole[state] = word.length;
    }
    // The shorter ones first: each needs the answer of a shorter one.
    const places = new Int32Array(list.reduce((max, word) => Math.max(max, word.length), 0) + 2);
    for (let state = 1; state < count; state++) {
      const next = (depth[state] ?? 0) + 1;
      places[next] = (places[next] ?? 0) + 1;
    }
    for (let i = 1; i < places.length; i++) places[i] = (places[i] ?? 0) + (places[i - 1] ?? 0);
    const order = new Int32Array(count);
    for (let state = 1; state < count; state++) {
      const own = depth[state] ?? 0;
      const place = places[own] ?? 0;
      order[place] = state;
      places[own] = place + 1;
    }
    for (const state of order.subarray(0, count - 1)) {
      const before = this.parent[state] ?? 0;
      const shorter = before === 0 ? 0 : this.next(this.fail[before] ?? 0, this.code[state] ?? 0);
      this.fail[state] = shorter;
      this.whole[state] ||= this.whole[shorter] ?? 0;
      this.part[state] ||= this.part[shorter] ?? 0;
    }
  }

  /** @param {number} state @param {number} code @returns {number} */
  slotOf(state, code) {
    const mask = this.slots.length - 1;
    let slot = (Math.imul(state, 0x9e3779b1) ^ Math.imul(code, 0x85ebca6b)) >>> 7 & mask;
    for (let at = this.slots[slot]; at !== 0; at = this.slots[slot]) {
      if (this.parent[at ?? 0] === state && this.code[at ?? 0] === code) break;
      slot = (slot + 1) & mask;
    }
    return slot;
  }

  /** The state after one more character. @param {number} state @param {number} code @returns {number} */
  next(state, code) {
    for (let from = state; ; from = this.fail[from] ?? 0) {
      const found = this.slots[this.slotOf(from, code)] ?? 0;
      if (found !== 0 || from === 0) return found;
    }
  }
}

/** @param {string} text */
const reversed = (text) => text.split("").reverse().join("");
/** How tools say that they left out a part, such as Guzzle: (truncated...). */
const MARKS = ["…", "...", "****", "[...]", " [...]", "(truncated", " (truncated"];
/** The ones that the end of a secret can follow. */
const MARKS_BEFORE = ["…", "...", "****", "[...]", "[...] "];
/** @param {string} text @param {number} at Does such a mark begin here? */
const isShortened = (text, at) => MARKS.some((mark) => text.startsWith(mark, at));
/** @param {string} text @param {number} at Does such a mark end here? */
const wasShortened = (text, at) => MARKS_BEFORE.some((mark) => at + 1 >= mark.length && text.startsWith(mark, at + 1 - mark.length));

/**
 * Secrets that a tool shortened, such as "abcd...wxyz": the beginning in front of the mark and the end behind it.
 * @param {string} text
 * @param {Words} words
 * @param {Words} backwards the same words, each reversed
 * @param {(start: number, end: number) => void} hide
 */
function hideShortened(text, words, backwards, hide) {
  if (!MARKS.some((mark) => text.includes(mark))) return;
  let state = 0;
  for (let i = 0; i < text.length; i++) {
    const length = words.part[state] ?? 0;
    if (length > 0 && isShortened(text, i)) hide(i - length, i);
    state = words.next(state, text.charCodeAt(i));
  }
  state = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const length = backwards.part[state] ?? 0;
    if (length > 0 && wasShortened(text, i)) hide(i + 1, i + 1 + length);
    state = backwards.next(state, text.charCodeAt(i));
  }
}

/** The left or right side of a frame around a message: nothing but spaces is between it and that end of the line. */
const FRAME = 0x2502; // │
/** @param {number} code */
const isSpace = (code) => code === 32 || code === 13 || code === 9;

/** Is there only space from here to the end of the line? @param {string} text @param {number} at */
function isLineEnd(text, at) {
  while (at < text.length && isSpace(text.charCodeAt(at))) at++;
  return at === text.length || text[at] === "\n";
}

/**
 * Secrets that go on in the next line, because a tool or a terminal broke a long line. Spaces do not count: one of them
 * can have become the break. What is between the parts stays, and so do the lines.
 * @param {string} text
 * @param {Words} words those with spaces also without
 * @param {(start: number, end: number) => void} hide
 */
function hideBroken(text, words, hide) {
  if (!text.includes("\n")) return;
  /** Place in the text of every character that counts, the line it is in, and where a secret starts (+1) and ends (-1). */
  const places = new Int32Array(text.length);
  const lineOf = new Int32Array(text.length);
  const edges = new Int32Array(text.length + 1);
  let count = 0;
  let state = 0;
  let isFirst = true;
  for (let i = text.startsWith(RELEASE) ? RELEASE.length : 0, line = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      line++;
      isFirst = true;
      if (text.startsWith(RELEASE, i + 1)) i += RELEASE.length;
    }
    if (code === 10 || isSpace(code)) continue;
    const isFrame = code === FRAME && (isFirst || isLineEnd(text, i + 1));
    isFirst = false;
    if (isFrame) continue;
    places[count] = i;
    lineOf[count++] = line;
    state = words.next(state, code);
    const length = words.whole[state] ?? 0;
    const first = count - length;
    if (length < BROKEN_MIN || lineOf[first] === line) continue;
    edges[first] = (edges[first] ?? 0) + 1;
    edges[count] = (edges[count] ?? 0) - 1;
  }
  for (let i = 0, depth = 0, start = -1; i <= count; i++) {
    if (start !== -1 && (depth + (edges[i] ?? 0) === 0 || lineOf[i] !== lineOf[start])) {
      hide(places[start] ?? 0, (places[i - 1] ?? 0) + 1);
      start = -1;
    }
    depth += edges[i] ?? 0;
    if (depth > 0 && start === -1) start = i;
  }
}

/**
 * Weak values, where they are the secret.
 * @param {string} text
 * @param {Set<string>} weak
 * @param {(start: number, end: number) => void} hide
 */
function hideWeak(text, weak, hide) {
  if (weak.size === 0) return;
  for (const match of text.matchAll(LABEL_RE)) {
    WORD_RE.lastIndex = match.index + match[0].length;
    const word = WORD_RE.exec(text)?.[0] ?? "";
    if (weak.has(word)) hide(WORD_RE.lastIndex - word.length, WORD_RE.lastIndex);
  }
  for (const match of text.matchAll(ARGUMENT_RE)) {
    const [start, end] = /** @type {[number, number]} */ (match.indices?.[2]);
    if (weak.has(match[2] ?? "")) hide(start, end);
  }
}

/** All the ways to write the secrets of an app together may be this long: about 64 KB of .env. More would cost too much memory. */
const SECRETS_MAX = 512 * 1024;
/** How much of them sharesSecret looks at. */
const LOOK_MAX = 16 * 1024 * 1024;
/** Pieces of this length say that a text has a part of a secret in it. */
const SHARED_MIN = 8;

/** An app has more secrets than can be hidden. */
export class TooManySecrets extends Error {}

/**
 * @typedef {object} SecretInput
 * @property {Record<string, string>} env
 * @property {string[]} passwords
 * @property {string[]} domains
 * @property {string} [name] of the app
 */

/**
 * Every way to write a secret of an app. The same one can come more than once.
 * @param {SecretInput} input
 * @param {(secret: string, isWeak: boolean) => void} take
 */
function eachSecret({ env, passwords, domains, name: app }, take) {
  // Only new secrets count towards a limit, so the same one again must cost nothing: a list can have it a million times.
  /** @type {Set<string>} */
  const added = new Set();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} value @param {number} min @param {{ isStrong?: boolean }} [options] */
  const add = (value, min, { isStrong = false } = {}) => {
    const key = `${isStrong} ${value}`;
    if (value.length < min || added.has(key) || PLAIN_WORDS.has(value.toLowerCase()) || domains.includes(value)) return;
    added.add(key);
    // Also as a program sends a key that has no user, or no password (Basic).
    for (const login of [value, `${value}:`]) {
      const encoded = Buffer.from(login).toString("base64");
      const bare = encoded.replace(/=+$/, "");
      take(bare.length < BROKEN_MIN ? encoded : bare, false);
    }
    if (!isStrong && (WEAK_RE.test(value) || value === app)) take(value, true);
    else for (const spelling of new Set(spellings(value))) if (spelling.length >= SECRET_MIN) take(spelling, false);
  };
  /** The password alone, and both as a program sends them (Basic). @param {string} user @param {string} password @param {number} min */
  const addLogin = (user, password, min) => {
    add(password, min);
    if (password.length >= min) add(Buffer.from(`${user}:${password}`).toString("base64"), OTHER_MIN);
  };
  // A list instead of recursion: JSON can be nested deeper than calls can.
  /** @type {{ name: string, value: unknown, inJson: boolean }[]} */
  const values = Object.entries(env).map(([name, value]) => ({ name, value, inJson: false }));
  for (let next = values.pop(); next !== undefined; next = values.pop()) {
    const { name, value, inJson } = next;
    const isSecret = SECRET_NAME_RE.test(name);
    const min = isSecret ? SECRET_MIN : OTHER_MIN;
    if (typeof value === "object" && value !== null) {
      // The strings of a list belong to the name of the list.
      for (const [key, inner] of Object.entries(value)) values.push({ name: Array.isArray(value) ? name : key, value: inner, inJson: true });
      continue;
    }
    if (typeof value === "number" && isSecret) add(String(value), min);
    if (typeof value !== "string") continue;
    const key = `${isSecret} ${inJson} ${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // The name of a variable says that all of it is secret; the keys of a service account also have addresses.
    if ((isSecret && !inJson) || !isPublic(value)) add(value, min);
    for (const [start, end] of urlPasswords(value)) {
      const user = value.slice(value.lastIndexOf("://", start) + 3, start - 1);
      addLogin(decoded(user), decoded(value.slice(start, end)), SECRET_MIN);
      add(value.slice(start, end), SECRET_MIN);
    }
    const json = jsonIn(value);
    if (json !== null) values.push({ name, value: json, inJson: true });
    if (json !== null && /^\s*[{[]/.test(value)) continue;
    // A log can begin in the middle of a key. Its lines can look like paths, so no line is an exception.
    const lines = value.split(/\r?\n|(?:\\r)?\\n/);
    if (lines.length > 1) for (const line of lines) add(line.trim(), OTHER_MIN);
    const login = isPublic(value) ? null : /^([^\s:/]{1,200}):(?!\/\/)(\S+)$/.exec(value);
    if (login !== null) addLogin(login[1] ?? "", login[2] ?? "", min);
  }
  for (const password of passwords) add(password, SECRET_MIN, { isStrong: true });
}

/**
 * Is a secret of the app, or a part of one, in a short text? For when there are too many of them for secretMasker.
 * @param {SecretInput} input
 * @param {string[]} texts
 */
export function sharesSecret(input, texts) {
  /** @type {Set<string>} */
  const pieces = new Set();
  for (const text of texts) {
    if (text.length >= PART_MIN && text.length < SHARED_MIN) pieces.add(text);
    for (let i = 0; i + SHARED_MIN <= text.length; i++) pieces.add(text.slice(i, i + SHARED_MIN));
  }
  if (pieces.size === 0) return false;
  const words = new Words(pieces);
  let looked = 0;
  let isShared = false;
  eachSecret(input, (secret, isWeak) => {
    if (isShared || isWeak) return;
    looked += secret.length;
    isShared = looked > LOOK_MAX || texts.some((text) => text.includes(secret));
    for (let i = 0, state = 0; !isShared && i < secret.length; i++) {
      state = words.next(state, secret.charCodeAt(i));
      isShared = (words.whole[state] ?? 0) > 0;
    }
  });
  return isShared;
}

/**
 * A function that hides the secrets of an app. Call it before cleanLog: a secret that a long line was cut in would not be
 * recognised any more. The answer has no colours or invisible characters, because inside a secret they would hide it.
 * @param {SecretInput} input
 * @returns {(text: string) => string}
 * @throws {TooManySecrets}
 */
export function secretMasker(input) {
  /** @type {Set<string>} */
  const secrets = new Set();
  /** @type {Set<string>} */
  const weak = new Set();
  let length = 0;
  const add = (/** @type {string} */ secret) => {
    if (secrets.has(secret)) return;
    secrets.add(secret);
    length += secret.length;
    if (length > SECRETS_MAX) throw new TooManySecrets("rahasia aplikasi terlalu banyak untuk disamarkan");
  };
  eachSecret(input, (secret, isWeak) => {
    if (isWeak) {
      weak.add(secret);
      return;
    }
    add(secret);
    // For a break in the middle of it: there a space cannot be told from the break.
    const unspaced = secret.replace(/\s/g, "");
    if (unspaced.length >= BROKEN_MIN) add(unspaced);
  });
  const words = new Words(secrets);
  const backwards = new Words([...secrets].filter((secret) => secret.length >= BROKEN_MIN).map(reversed));

  return (raw) => {
    // The times in front of the lines are set aside: a secret can look like a part of one, and they stand between the parts
    // of a broken one.
    /** @type {{ at: number, time: string }[]} */
    const times = [];
    let removed = 0;
    const text = raw.replace(TERMINAL_RE, "").replace(INVISIBLE_RE, "").replace(TIMES_RE, (time, /** @type {number} */ at) => {
      times.push({ at: at - removed, time });
      removed += time.length;
      return "";
    });
    // +1 where a secret starts and -1 where it ends: secrets can overlap, and what is left of one is a secret as well.
    const edges = new Int32Array(text.length + 1);
    let found = false;
    const hide = (/** @type {number} */ start, /** @type {number} */ end) => {
      edges[start] = (edges[start] ?? 0) + 1;
      edges[end] = (edges[end] ?? 0) - 1;
      found = true;
    };
    for (let i = 0, state = 0; i < text.length; i++) {
      state = words.next(state, text.charCodeAt(i));
      const length = words.whole[state] ?? 0;
      if (length > 0) hide(i + 1 - length, i + 1);
    }
    hideShortened(text, words, backwards, hide);
    hideBroken(text, words, hide);
    hideWeak(text, weak, hide);
    for (const [start, end] of urlPasswords(text)) hide(start, end);
    for (const shape of SHAPES) {
      for (const match of text.matchAll(shape)) {
        const [start, end] = /** @type {[number, number]} */ (match.indices?.[1] ?? match.indices?.[0]);
        hide(start, end);
      }
    }
    hideKeys(text, hide);
    let result = "";
    let nextTime = 0;
    /** Text that stays, with its times. @param {number} from @param {number} to */
    const keep = (from, to) => {
      for (; nextTime < times.length; nextTime++) {
        const { at = 0, time = "" } = times[nextTime] ?? {};
        if (at > to) break;
        if (at < from) continue; // in the middle of a secret
        result += text.slice(from, at) + time;
        from = at;
      }
      result += text.slice(from, to);
    };
    let depth = 0;
    let from = 0;
    for (let i = 0; found && i <= text.length; i++) {
      const edge = edges[i];
      if (!edge) continue;
      if (depth === 0) {
        keep(from, i);
        result += MASK;
      }
      depth += edge;
      if (depth === 0) from = i;
    }
    keep(from, text.length);
    return result;
  };
}

const PROBLEM_RE = /error|fatal|exception|failed|cannot|denied|not found/i;
/** What systemd writes about every start and stop. A process that was killed is not among it: that says something. */
const SYSTEMD_RE = /^(?:(?:Started|Starting|Stopping|Stopped|Failed to start) app(?:-worker)?@|app(?:-worker)?@\S+: (?:Main process exited, code=exited,|Failed with result 'exit-code'|Scheduled restart job|Start request repeated|Deactivated successfully|Consumed |Service has no ExecStart))/;
const ENDED_RE = /^app@\S{1,80}: Deactivated successfully\.$/;
const STOPPING_RE = /^Stopping app@/;

/** The script of a step, which GitHub writes above its output. @param {string[]} lines @returns {Set<number>} */
function scriptLines(lines) {
  /** @type {Set<number>} */
  const script = new Set();
  let start = -1;
  lines.forEach((line, i) => {
    if (line.startsWith("##[group]")) start = line.startsWith("##[group]Run ") ? i : -1;
    if (line !== "##[endgroup]" || start === -1) return;
    for (let n = start; n <= i; n++) script.add(n);
    start = -1;
  });
  return script;
}

/** Lines with a problem in the evidence of a cause that is not known; the rest are the last lines. */
const PROBLEM_LINES = 10;

/**
 * The lines to show with a failure.
 * @param {string[]} lines of cleanLog
 * @param {number | null} at index of the line with the cause; null = not known
 * @returns {string[]}
 */
export function evidence(lines, at) {
  const script = scriptLines(lines);
  if (at === null) {
    const inOutput = lines.filter((line, i) => line.trim() !== "" && !script.has(i));
    const filled = inOutput.length > 0 ? inOutput : lines.filter((line) => line.trim() !== "");
    const written = filled.filter((line) => !SYSTEMD_RE.test(line));
    // Nothing went wrong in what the app wrote: then this is what explains the end.
    const ended = written.some((line) => PROBLEM_RE.test(line)) ? -1 : filled.findLastIndex((line, i) => ENDED_RE.test(line) && !STOPPING_RE.test(filled[i - 1] ?? ""));
    const own = filled.filter((line, i) => i === ended || !SYSTEMD_RE.test(line));
    const latest = (own.length > 0 ? own : filled).reverse();
    /** @type {Set<number>} */
    const chosen = new Set();
    latest.forEach((line, i) => {
      if (chosen.size < PROBLEM_LINES && PROBLEM_RE.test(line)) chosen.add(i);
    });
    for (let i = 0; i < latest.length && chosen.size < EVIDENCE_LINES; i++) chosen.add(i);
    return fitting(latest.filter((_, i) => chosen.has(i))).reverse();
  }
  const before = fitting(lines.slice(Math.max(at - 3, 0), at).filter((_, i) => script.has(at) || !script.has(Math.max(at - 3, 0) + i)));
  return [...before, ...fitting(lines.slice(at, at + 9), before.join("").length)];
}

/** As many lines from the first on as may be stored. @param {string[]} lines @param {number} [used] characters */
function fitting(lines, used = 0) {
  /** @type {string[]} */
  const result = [];
  let total = used;
  for (const line of lines) {
    const short = line.length > EVIDENCE_LINE ? `${cut(line, EVIDENCE_LINE - 1)}…` : line;
    total += short.length;
    if (total > EVIDENCE_TOTAL) break;
    result.push(short);
  }
  return result;
}
