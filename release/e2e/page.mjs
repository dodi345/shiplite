// Whether a page is the one that was meant, for release/e2e-github.sh. The status alone does not tell: before 0.6.1 a page
// with an error of PHP in it, and the error page of an app that catches its errors, could answer 200.
//
//   node page.mjs <title> <text>... < page.html     exit code 1 and the reason when the page is another one
import { text } from "node:stream/consumers";

/** "Fatal error: … on line 3", with or without the tags PHP adds (html_errors). */
const PHP_ERROR = /(?:Fatal error|Parse error|Warning|Notice|Deprecated)(?:<\/b>)?:\s[^]{0,2000}? on line (?:<b>)?\d+/;

/**
 * @param {string} html
 * @param {string} title exactly this
 * @param {string[]} texts each of them must be there, as written in the HTML
 * @returns {string | null} what is wrong
 */
export function pageProblem(html, title, texts) {
  const error = PHP_ERROR.exec(html)?.[0];
  if (error !== undefined) return `error text of PHP in the page: ${error.slice(0, 200)}`;
  const found = /<title>([^<]*)<\/title>/.exec(html)?.[1]?.trim();
  if (found === undefined) return "the page has no title";
  if (found !== title) return `the title is "${found}", not "${title}"`;
  const missing = texts.find((wanted) => !html.includes(wanted));
  return missing === undefined ? null : `a page without "${missing}"`;
}

if (process.argv[1] === import.meta.filename) {
  const [title = "", ...texts] = process.argv.slice(2);
  const problem = pageProblem(await text(process.stdin), title, texts);
  if (problem !== null) {
    console.log(problem);
    process.exitCode = 1;
  }
}
