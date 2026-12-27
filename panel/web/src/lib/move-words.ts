import { ApiError, type MovePlan, type Session, type SpaceName } from "../api";
import { sentence } from "../format";
import { answerLost } from "./backup-outcome";
import { linkCommand } from "./inspection";
import { joinWords } from "./runtime-rules";

// Moving an app to another space, in words: where it can go, what changes, why it is refused. The texts recognised here
// are written by engine/lib/space-admin.js; tests/web/move-words.test.ts checks that.

/** Spaces of the user that can take an app. The engine refuses a frozen one. */
export const moveTargets = (own: SpaceName[], active: string): SpaceName[] =>
  own.filter(({ id, frozen }) => id !== active && !frozen);

/** What the move changes. What stays as it is is left out, except the repository: people ask about it. */
export function moveEffects(
  plan: MovePlan,
  { app, from, to }: { app: string; from: string; to: string },
): string[] {
  const manual = plan.domains.filter(({ mode }) => mode === "manual").map(({ domain }) => domain);
  const databases = (plan.databases ?? []).map(({ name }) => name);
  return [
    `Anggota ruang ${to} dapat membuka aplikasi ini, termasuk data, variabel, dan lognya.`,
    `Anggota ruang ${from} yang bukan anggota ruang ${to} tidak lagi dapat membukanya.`,
    plan.repo === "kept" && "Repositori GitHub tetap terhubung.",
    plan.repo === "unlinked" &&
      plan.repoShared &&
      `Hubungan dengan repositori GitHub terlepas, karena repositori itu juga dipakai aplikasi lain di ruang ${from}. Deployment dari GitHub tetap berjalan.`,
    plan.repo === "unlinked" &&
      !plan.repoShared &&
      `Hubungan dengan repositori GitHub terlepas. Untuk menyambungkannya lagi setelah pindah, hubungkan GitHub di ruang ${to}, lalu pengelola server menjalankan ${linkCommand(app, undefined)}.`,
    manual.length > 0 &&
      `DNS ${joinWords(manual)} menjadi manual, karena zonanya tidak ada di Cloudflare ruang ${to}.`,
    databases.length > 0 && `Database ${joinWords(databases)} ikut pindah.`,
    (plan.backups === "kept-at-old" || databases.length > 0) &&
      `Cadangan lama${databases.length > 0 ? (plan.backups === "kept-at-old" ? " aplikasi dan databasenya" : " databasenya") : ""} tetap di penyimpanan ruang ${from}. Ruang ${to} memulai cadangannya sendiri.`,
    plan.deployed
      ? "Aplikasi dimulai ulang satu kali."
      : "Domain yang sudah dipilih di panel tidak ikut. Pilih lagi setelah pindah.",
    "Kunci deployment lama tetap berlaku. Siapa pun yang memegang repositori lama atau kunci itu tetap dapat men-deploy aplikasi ini dan membaca datanya. Sebaiknya ganti kunci setelah pindah.",
  ].filter((text) => typeof text === "string");
}

/** What the engine says when the plan has `diskOk` false. */
export const NO_ROOM = "jatah disk ruang tujuan tidak cukup untuk aplikasi ini";
const ALREADY_THERE = "aplikasi sudah berada di ruang itu";
/** Refusals with a next step; every other text of the engine already says what is wrong. */
const REFUSALS = new Map([
  [ALREADY_THERE, "Aplikasi ini sudah berada di ruang tersebut."],
  [
    "ruang tujuan sedang dibekukan",
    "Ruang tujuan sedang dibekukan. Pilih ruang lain, atau minta pengelola server mencairkannya.",
  ],
  [
    NO_ROOM,
    "Jatah disk ruang tujuan tidak cukup untuk aplikasi ini. Kurangi pemakaian disk di ruang tersebut, atau minta pengelola server menambah jatahnya.",
  ],
]);

export function moveRefusal(text: string): string {
  // With databases the engine adds that they do not fit either.
  const known = REFUSALS.get(text.replace(/ beserta databasenya$/, ""));
  if (known !== undefined) return known;
  const whole = sentence(text);
  return whole.charAt(0).toUpperCase() + whole.slice(1);
}

// ---- An interrupted move ----------------------------------------------------------------------

/**
 * Is it worth offering to finish the move of this app into its present space? It takes both spaces, or a manager. Where
 * the app came from is not told, so `finishState` has the last word.
 */
export const mayFinishMove = (
  { movePending }: { movePending?: boolean | undefined },
  { role, spaces }: Pick<Session, "role" | "spaces">,
): boolean => movePending === true && (role === "manager" || spaces.length > 1);

/** The engine said no; an answer that never came is something else. */
export const refused = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 424 && !answerLost(error);

/**
 * What the server says about finishing it: the plan for the present space, or why there is none. null = not for this
 * user, or finished in the meantime. `problem` = why it cannot be finished now.
 */
export function finishState(answer: unknown): { problem: string | null } | null {
  if (answer instanceof ApiError && answer.status === 404) return null;
  if (refused(answer))
    return answer.message === ALREADY_THERE ? null : { problem: moveRefusal(answer.message) };
  const full = (answer as Partial<MovePlan>).diskOk === false;
  return { problem: full ? moveRefusal(NO_ROOM) : null };
}

// ---- After the move ---------------------------------------------------------------------------

/** What the page of the app needs to know after the move (`unlinked` = and it can be linked again); it is mounted again in the other space. */
export type MoveOutcome = { unlinked: boolean; manual: boolean };

export const moveOutcome = ({ repo, repoShared, domains }: MovePlan): MoveOutcome => ({
  unlinked: repo === "unlinked" && !repoShared,
  manual: domains.some(({ mode }) => mode === "manual"),
});

/** From the state of the address, which can hold anything; null = the page was not opened by a move. */
export function readOutcome(state: unknown): MoveOutcome | null {
  const moved = (state as { moved?: Partial<MoveOutcome> } | null | undefined)?.moved;
  return typeof moved?.unlinked === "boolean" && typeof moved.manual === "boolean"
    ? { unlinked: moved.unlinked, manual: moved.manual }
    : null;
}

export const moveNextSteps = (
  { unlinked, manual }: MoveOutcome,
  app: string,
): { to: string; label: string }[] => [
  ...(unlinked ? [{ to: "/connections/github", label: "Hubungkan GitHub" }] : []),
  ...(manual ? [{ to: "/domains", label: "Atur DNS" }] : []),
  { to: `/apps/${app}/settings#github`, label: "Perbarui sambungan GitHub" },
];
