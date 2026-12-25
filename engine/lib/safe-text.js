// @ts-check
// Text that Shiplite did not write itself: from a package, a log, GitHub, or a program. In a terminal some characters are
// commands: they clear the screen, change its title, or write over what root has just read.

/** @typedef {import("./system.js").System} System */

/** Whole commands of a terminal, so that nothing of them stays behind as text. */
const TERMINAL_RE = /\x1b(?:\[[0-?]{0,60}[ -/]{0,5}[@-~]|\][^\x07\x1b\n]{0,2000}(?:\x07|\x1b\\)|[()][A-Z0-9]|[=>78])/g;
/** What cannot be seen, or is half a character. Not a new line, a tab, or what joins the parts of an emoji and of letters. */
const UNSAFE_RE = /(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** @param {string} text */
export const safeText = (text) => text.replace(TERMINAL_RE, "").replace(UNSAFE_RE, "");

/** The first `max` characters, without half a character at the end. @param {string} text @param {number} max */
export const cutText = (text, max) => (text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, ""));

/**
 * The same system, that only logs safe text. For every program whose log somebody reads in a terminal.
 * @param {System} sys
 * @returns {System}
 */
export const withSafeLog = (sys) => ({ ...sys, log: (message) => sys.log(safeText(message)) });
