import { ApiError, finishGithub, type GithubStatus, getGithub } from "../api";
import { followed, sentence } from "../format";
import { answerLost } from "./backup-outcome";

// Back from GitHub at /github/callback?code=…&state=…. Both are removed from the address at once and exist only in the
// memory of this page until the server gives a definite answer. `state` belongs to the session that started, so both are
// dropped when that session has ended.

export const RETURN_PATH = "/github/callback";
export type Returned = { code: string; state: string };

/** `next`: retry = send or check again on this page; restart = start again from the GitHub page; leave = go there. */
export type ReturnStep =
  | { at: "connected" | "signed-out" }
  | { at: "problem"; title: string; text: string; next: "retry" | "restart" | "leave" };

/** null = not the return page, or opened without code and state. */
export function takeFromAddress(
  { pathname, search }: Pick<Location, "pathname" | "search">,
  history: Pick<History, "state" | "replaceState">,
): Returned | null {
  if (pathname !== RETURN_PATH || search === "") return null;
  history.replaceState(history.state, "", RETURN_PATH);
  const params = new URLSearchParams(search);
  const code = params.get("code");
  const state = params.get("state");
  return code === null && state === null ? null : { code: code ?? "", state: state ?? "" };
}

const LOST: ReturnStep = {
  at: "problem",
  title: "Jawaban server tidak diterima",
  text: "Belum diketahui apakah GitHub sudah terhubung. Periksa koneksi Anda, lalu coba lagi.",
  next: "retry",
};
const NOTHING: ReturnStep = {
  at: "problem",
  title: "Tidak ada sambungan yang sedang berjalan",
  text: "GitHub belum terhubung dengan server ini.",
  next: "restart",
};
/** The engine names the App that was made for nothing, and where it can be deleted (engine/lib/github-admin.js). */
const NAMES_UNUSED = /dapat dihapus di https:\/\//;
/** `unused`: it is certain that no App is stored and that no earlier request can still store the new one. */
const refused = (reason: string, unused: boolean): ReturnStep => ({
  at: "problem",
  title: "GitHub belum terhubung",
  text:
    unused && !NAMES_UNUSED.test(reason)
      ? followed(reason, "App yang baru dibuat tidak terpakai dan dapat dihapus di GitHub.")
      : sentence(reason),
  next: "restart",
});
/** Another App is connected and goes on working; only the new one is left over. */
const leftOver = (reason: string): ReturnStep => ({
  at: "problem",
  title: "GitHub App yang baru tidak dipakai",
  text: sentence(reason),
  next: "leave",
});
const unread = (reason: string): ReturnStep => ({
  at: "problem",
  title: "Sambungan GitHub belum dapat dipastikan",
  text: followed(reason, "Keadaan GitHub di server ini belum dapat dibaca."),
  next: "retry",
});

export function createGithubReturn({
  finish,
  read,
}: {
  finish: (body: Returned) => Promise<GithubStatus>;
  read: () => Promise<GithubStatus>;
}) {
  let held: Returned | null = null;
  /** The previous answer was lost: that request may already have used `state`. */
  let lost = false;
  let running: Promise<ReturnStep> | null = null;

  const forget = () => {
    held = null;
    lost = false;
  };
  const settle = (step: ReturnStep) => {
    forget();
    return step;
  };
  /** The real state: the step if no App is stored, if it cannot be read, and if an App is stored. */
  const actual = async (
    none: () => ReturnStep,
    failed: () => ReturnStep = () => LOST,
    stored: () => ReturnStep = () => ({ at: "connected" }),
  ): Promise<ReturnStep> => {
    try {
      return (await read()).state === "none" ? none() : settle(stored());
    } catch (error) {
      return error instanceof ApiError && error.status === 401
        ? settle({ at: "signed-out" })
        : failed();
    }
  };

  const step = async (): Promise<ReturnStep> => {
    if (held === null) return actual(() => NOTHING);
    try {
      await finish(held);
      return settle({ at: "connected" });
    } catch (error) {
      if (answerLost(error)) {
        lost = true;
        return actual(() => LOST);
      }
      const { status, message } = error as ApiError;
      if (status === 401) return settle({ at: "signed-out" });
      if (status === 429)
        return {
          at: "problem",
          title: "Terlalu banyak percobaan",
          text: "Tunggu satu menit, lalu coba lagi.",
          next: "retry",
        };
      // A forged or old link is refused too, also while GitHub works: only the real state tells what this means.
      const unused = !lost;
      forget();
      return actual(
        () => refused(message, unused),
        () => unread(message),
        () => (NAMES_UNUSED.test(message) ? leftOver(message) : { at: "connected" }),
      );
    }
  };

  return {
    capture(value: Returned | null): void {
      held = value;
    },
    /** A code still has to be sent. */
    waiting: () => held !== null,
    /** The session has ended. true = a code was waiting. */
    drop(): boolean {
      const waited = held !== null;
      forget();
      return waited;
    },
    /** Two calls at the same time share one request: `state` is valid only once. */
    run(): Promise<ReturnStep> {
      running ??= step().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

export const githubReturn = createGithubReturn({ finish: finishGithub, read: getGithub });
