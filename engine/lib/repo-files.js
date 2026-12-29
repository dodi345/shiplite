// @ts-check
// Files, workflow and secret with which one app is deployed from its repository. A repository with one app keeps the names
// it has always had; apps that share a repository each have their own.
import fs from "node:fs";
import { filterText } from "./app-admin.js";
import { DeployError } from "./errors.js";
import { NAME_RE } from "./manifest.js";

const APP_WORKFLOW = new URL("../templates/caller-workflow-app.yml", import.meta.url);

/** @typedef {{ manifest: string, workflow: string, workflowName: string, keySecret: string }} RepoFiles */

/** The name becomes part of paths and of YAML. @param {string} name */
function checkName(name) {
  if (!NAME_RE.test(name)) throw new DeployError(`nama aplikasi tidak valid: ${JSON.stringify(name)}`);
}

/**
 * @param {string} name
 * @param {boolean} separate the app has its own files, beside those of other apps in the repository
 * @returns {RepoFiles}
 */
export function repoFiles(name, separate) {
  checkName(name);
  const workflowName = separate ? `deploy-${name}.yml` : "deploy.yml";
  return {
    manifest: separate ? `.shiplite/${name}.json` : "deploy.json",
    workflow: `.github/workflows/${workflowName}`,
    workflowName,
    keySecret: separate ? `DEPLOY_SSH_KEY_${secretPart(name)}` : "DEPLOY_SSH_KEY",
  };
}

/** @param {string} name */
const secretPart = (name) => name.toUpperCase().replaceAll("-", "_");

/**
 * Patterns for `paths` that match this folder or file. Only a name with a dot can be a file here (package-lock.json); it
 * can be a folder as well, so it gets both patterns, unless a slash at the end says that it is a folder.
 * @param {string} entry
 */
function pathPatterns(entry) {
  const name = entry.replace(/\/$/, "");
  if (name.split("/").some((part) => part === "" || part === "." || part === "..")) throw new DeployError(`nama folder tidak valid: ${JSON.stringify(entry)}`);
  const text = filterText(name, "nama folder");
  const maybeFile = name === entry && name.slice(name.lastIndexOf("/") + 1).includes(".");
  return maybeFile ? [text, `${text}/**`] : [`${text}/**`];
}

/**
 * Content of the workflow of one app beside others: it starts on a push to `branch` that changes one of `folders`, the
 * app's deployment file, or the workflow itself.
 * @param {string} branch
 * @param {string} name
 * @param {string[]} folders folders and files of the repository; empty = every push
 * @returns {string}
 */
export function appWorkflow(branch, name, folders) {
  checkName(name);
  const patterns = [...new Set(folders.flatMap(pathPatterns))];
  /** @type {Record<string, string>} */
  const values = { "{branch}": filterText(branch, "nama branch"), "{name}": name, "{NAME}": secretPart(name) };
  let template = fs.readFileSync(APP_WORKFLOW, "utf8").replace(/^(?:#.*\n)+/, "");
  if (patterns.length === 0) template = template.replace(/^ {4}paths:\n(?: {6}- .*\n)+/m, "");
  // In one pass, so that text which was filled in is never filled in again.
  return template.replace(/^ {6}- '\{folder\}\/\*\*'\n|\{(?:branch|name|NAME)\}/gm, (found) => values[found] ?? patterns.map((pattern) => `      - '${pattern}'\n`).join(""));
}
