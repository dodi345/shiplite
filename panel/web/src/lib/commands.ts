// Commands that a person copies into a terminal, often as root. Members choose names, hosts and repositories, so a value
// gets in only if the shell can do nothing with it.

const WORD = /^[A-Za-z0-9_][A-Za-z0-9._:/-]*$/;

/** `value` itself, or a place to fill in: "<nama>". */
export const commandWord = (value: string, place: string): string =>
  WORD.test(value) ? value : `<${place}>`;

/** " --space s1toko", or nothing for the main space. */
export const spaceOption = (space: string): string =>
  space === "main" ? "" : ` --space ${commandWord(space, "ruang")}`;

/** Check and restore one backup of an app. */
export function backupCommands(app: string, file: string): [verify: string, restore: string] {
  const what = `${commandWord(app, "aplikasi")} ${commandWord(file, "berkas")}`;
  return [`sudo shiplite backup-verify ${what}`, `sudo shiplite backup-restore ${what}`];
}

/** Opens the panel without any door. */
export const sshCommand = (ip: string | null): string =>
  `ssh -L 4600:127.0.0.1:4600 <pengguna>@${commandWord(ip ?? "", "alamat-server")}`;
