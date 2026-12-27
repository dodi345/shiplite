import type { Inspection, JobView, SetupProgress } from "../api";
import { sentence } from "../format";
import { jobNotes } from "./job-result";

// The github-setup job and what follows it at GitHub, in steps for the page. The job only sends log lines;
// tests/web/new-app.test.ts makes sure that the lines recognised here are written by engine/lib/github-setup.js.

/** now = busy or waited for; failed = stopped here. */
export type StepState = "todo" | "now" | "done" | "failed";
export type SetupStepView = { id: "link" | "secrets" | "pull"; title: string; state: StepState };

const LINES: [SetupStepView["id"], string, RegExp][] = [
  ["link", "Memeriksa dan menghubungkan repositori", /^✓ Repositori /m],
  ["secrets", "Menyimpan secret deployment di GitHub", /^✓ Secret tersimpan: /m],
  [
    "pull",
    "Membuat pull request",
    /^✓ (?:Pull request: |.* sudah ada, jadi tidak ada pull request)/m,
  ],
];

export function setupSteps(log: string, status: JobView["status"]) {
  const count = LINES.findIndex(([, , line]) => !line.test(log));
  const done = status === "ok" || count === -1 ? LINES.length : count;
  const steps = LINES.map(([id, title], i): SetupStepView => {
    const current: StepState = status === "running" ? "now" : "failed";
    return { id, title, state: i < done ? "done" : i === done ? current : "todo" };
  });
  return {
    steps,
    /** Things the engine left as they were, or that still need attention. */
    notes: jobNotes(log),
    /** Both files were already in the repository. */
    withoutPull: /sudah ada, jadi tidak ada pull request/.test(log),
  };
}

const REFUSAL =
  /sudah memiliki secret (.+) yang bukan dari sambungan ini; .*?(sudo shiplite github-link [a-z0-9][a-z0-9-]* [A-Za-z0-9][\w.-]*\/[\w.-]+(?: --separate)?)(?!\S)/;

/** The repository has deployment secrets of something else; only the owner of the server may replace them. */
export function secretsRefusal(error: string | null) {
  const [, secrets, command] = REFUSAL.exec(error ?? "") ?? [];
  return secrets && command ? { secrets, command } : null;
}

/** Latest setup of the app with this name. One before the app was removed belonged to another registration. */
export function latestSetup(jobs: JobView[], app: string): JobView | null {
  const [newest] = jobs
    .filter(
      ({ type, target }) => target === app && (type === "github-setup" || type === "app-remove"),
    )
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return newest?.type === "github-setup" ? newest : null;
}

/** The open page shows this setup itself, so the mark in the corner and its notification are left out. */
export function followsSetup(
  { type, target }: Pick<JobView, "type" | "target">,
  { pathname, search }: { pathname: string; search: string },
): boolean {
  const params = new URLSearchParams(search);
  return (
    type === "github-setup" &&
    pathname === "/apps/new" &&
    params.get("app") === target &&
    ["setup", "progress"].includes(params.get("step") ?? "")
  );
}

/** What was sent in the last setup from this browser: the text of deploy.json, never a value of a variable. */
export type SentSetup = { job: string; manifest: string };

/**
 * How long the build has been waited for, in ms. `mergedAt` is the time of GitHub and `now` that of the server. `seen`
 * and `clock` are both of this browser: they serve when the others are missing or contradict each other.
 */
export function waitedMs({
  mergedAt,
  now,
  seen,
  clock,
}: {
  mergedAt: string | null;
  now: string;
  seen: number;
  clock: number;
}): number {
  const own = Math.max(0, clock - seen);
  const since = Date.parse(now) - Date.parse(mergedAt ?? "");
  return since >= 0 ? Math.max(since, own) : own;
}

/**
 * What the user can do now. create = nothing was opened yet; secrets = both files are there, only the secrets are
 * missing; retry = the last attempt failed; reopen = the pull request was closed; update = it holds other settings than
 * the form; unknown = the same, but this browser cannot tell; merged = the files are changed in the repository from now
 * on; ready = nothing left to do here.
 */
export type SetupPlan =
  | "create"
  | "secrets"
  | "retry"
  | "reopen"
  | "update"
  | "unknown"
  | "merged"
  | "ready";

/** Repeating the setup updates an open pull request, and opens a new one if there is none (engine/lib/github-setup.js). */
export function setupPlan({
  job,
  sent,
  manifest,
  pull,
  inspection: { existing },
}: {
  /** The last setup of this app, already ended. */
  job: Pick<JobView, "id" | "status"> | null;
  sent: SentSetup | null;
  /** The deploy.json that would be sent now. */
  manifest: string;
  pull: "open" | "merged" | "closed" | null;
  inspection: Pick<Inspection, "existing">;
}): SetupPlan {
  const filed = existing.deployJson !== null;
  if (job !== null && job.status !== "ok") return "retry";
  if (job === null && pull === null) return filed && existing.workflow ? "secrets" : "create";
  if (filed && existing.workflow) return "merged";
  if (pull === "closed") return "reopen";
  // Nothing is open, and a file is missing: merged and deleted again, or never added.
  if (pull !== "open") return "create";
  // The file in the repository is used, so the form has nothing to add.
  if (filed) return "ready";
  if (job === null || sent?.job !== job.id) return "unknown";
  return sent.manifest === manifest ? "ready" : "update";
}

export type Stage = {
  id: "pull" | "build" | "app";
  title: string;
  text: string;
  state: StepState;
  /** Nothing is running: the user has to act. */
  waiting?: boolean;
  /** The one place to go on. */
  next?: "pull" | "run" | "actions" | "setup" | "deployments";
};
type StageView = Omit<Stage, "id">;

export type Situation = {
  /** The first version is active on the server, which means that its health check passed. */
  running: boolean;
  /** The last deployment that the server refused or stopped since the setup. */
  failure: { sha: string; error?: string } | null;
  /** deploy.yml in the repository does not use Shiplite, so nothing is ever deployed. */
  foreign: boolean;
  /** Merged some minutes ago, and GitHub still knows no run. */
  late: boolean;
};

const PULL: Record<"open" | "merged" | "closed", StageView> = {
  open: {
    title: "Pull request menunggu Anda",
    text: "Periksa isinya di GitHub, lalu gabungkan untuk memulai deployment.",
    state: "now",
    waiting: true,
    next: "pull",
  },
  merged: { title: "Pull request digabungkan", text: "", state: "done" },
  closed: {
    title: "Pull request ditutup tanpa digabungkan",
    text: "Buat pull request baru untuk melanjutkan, atau buka kembali yang lama di GitHub.",
    state: "failed",
    next: "setup",
  },
};

const BUILT: StageView = { title: "Build selesai", text: "", state: "done" };

/** The step of .github/workflows/deploy.yml that hands the package to the server. It is part of the same job. */
const SERVER_STEP = /^Kirim ke server/;

function buildStage({ pull, run }: SetupProgress, { foreign, late }: Situation): StageView {
  const title = "Build di GitHub";
  if (pull && pull.state !== "merged") return { title, text: "", state: "todo" };
  if (run === null) {
    const waiting = { state: "now" as const, waiting: true };
    if (foreign)
      return {
        ...waiting,
        title: "Build belum dapat dimulai",
        text: "deploy.yml di repositori ini tidak memakai Shiplite. Ganti nama berkas itu di GitHub, lalu ulangi penyiapan.",
        next: "setup",
      };
    if (pull === null)
      return {
        ...waiting,
        title: "Build menunggu Anda",
        text: "Kedua berkas sudah ada di repositori. Lakukan push, atau jalankan ulang workflow Deploy di tab Actions.",
        next: "actions",
      };
    if (late)
      return {
        ...waiting,
        title: "Build belum dimulai",
        text: "GitHub belum menjalankan workflow Deploy. Pastikan Actions diizinkan di Settings → Actions → General pada repositori, lalu lakukan push.",
        next: "actions",
      };
    return { title, text: "Menunggu build dimulai.", state: "now" };
  }
  switch (run.status) {
    case "ok":
      return BUILT;
    case "queued":
      return { title, text: "Menunggu giliran.", state: "now", next: "run" };
    case "running":
      return {
        title: "Build berjalan di GitHub",
        text: "Biasanya selesai dalam beberapa menit.",
        state: "now",
        next: "run",
      };
    default:
      if (run.cancelled)
        return {
          title: "Build dibatalkan di GitHub",
          text: "Build dihentikan sebelum selesai. Untuk menjalankannya lagi, buka build itu di GitHub, lalu pilih Re-run all jobs.",
          state: "failed",
          next: "run",
        };
      return run.step === null
        ? {
            title: "Build tidak dapat dimulai",
            text: "GitHub tidak mencatat langkah yang gagal. Penyebabnya tertulis di halaman build itu.",
            state: "failed",
            next: "run",
          }
        : {
            title: "Build gagal di GitHub",
            text: `Berhenti di langkah “${run.step}”. Perbaiki penyebabnya, lalu lakukan push. Halaman ini mengikuti hasilnya.`,
            state: "failed",
            next: "run",
          };
  }
}

/** The deployment that failed at the server; null = none, or it does not belong to the latest run. */
function serverStage({ pull, run }: SetupProgress, { failure }: Situation): StageView | null {
  const title = "Deployment gagal di server";
  const told = failure !== null && (run === null || failure.sha === run.commit) ? failure : null;
  const failed =
    run === null
      ? told !== null && pull?.state !== "open"
      : run.status === "failed" &&
        !run.cancelled &&
        (run.step === null ? told !== null : SERVER_STEP.test(run.step));
  if (!failed) return null;
  if (told) {
    const reason = sentence(told.error);
    return {
      title,
      // A list of problems keeps its lines, so the advice starts a new one.
      text: `${reason}${reason.includes("\n") ? "\n" : " "}Perbaiki penyebabnya, lalu lakukan push.`,
      state: "failed",
      next: "deployments",
    };
  }
  return {
    title,
    text: "Build selesai, tetapi server menolaknya atau tidak dapat dihubungi dari GitHub. Penyebabnya tertulis di langkah terakhir yang gagal.",
    state: "failed",
    next: "run",
  };
}

export function stagesOf(progress: SetupProgress, situation: Situation): Stage[] {
  const { pull } = progress;
  const { running } = situation;
  const refused = running ? null : serverStage(progress, situation);
  const build = running || refused ? BUILT : buildStage(progress, situation);
  const app: StageView = refused ?? {
    title: running ? "Aplikasi berjalan" : "Aplikasi dijalankan di server",
    text: build.state === "done" && !running ? "Menunggu aplikasi menjawab dengan normal." : "",
    state: running ? "done" : build.state === "done" ? "now" : "todo",
  };
  return [
    ...(pull ? [{ id: "pull" as const, ...PULL[running ? "merged" : pull.state] }] : []),
    { id: "build", ...build },
    { id: "app", ...app },
  ];
}
