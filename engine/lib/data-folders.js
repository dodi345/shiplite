// @ts-check
// Which shared folders hold data that is lost without a backup, and which ones the app fills again by itself. One rule
// for the proposal (detect-folders.js) and for what the panel says about the backup of an app (backup-admin.js).

/**
 * Caches, logs, logins and temporary files, by the name of the folder or of one above it: also what Yii (runtime,
 * web/assets), Laravel (storage/framework) and Smarty (templates_c) write.
 */
const MADE_AGAIN_RE = /(?:^|\/)(?:caches?|logs?|tmp|temp|sessions?|sesi|runtime|templates_c|debugbar|clockwork|pail)(?:\/|$)|^storage\/framework(?:\/|$)|(?:^|\/)web\/assets$/i;
const UPLOADS_RE = /(?:^|[/_-])(?:uploads?|uploaded|unggahan|lampiran|attachments?)$/i;

/** Only by its name, so in doubt it is data. @param {string} folder path of a shared folder, or of one in it */
export const isMadeAgain = (folder) => MADE_AGAIN_RE.test(folder) && !UPLOADS_RE.test(folder);

/** @param {string} path @param {string} folder */
const isWithin = (path, folder) => `${path}/`.startsWith(`${folder}/`);

/**
 * Shared folders with data of which nothing is backed up. One that is listed in part was looked at: its other parts are
 * usually caches and logs.
 * @param {string[]} shared
 * @param {string[]} backup
 */
export const notInBackup = (shared, backup) =>
  shared.filter((folder) => !isMadeAgain(folder) && !backup.some((path) => isWithin(path, folder) || isWithin(folder, path)));
