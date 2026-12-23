import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { type AppInfo, errorText, getMovePlan, moveApp, type SpaceName } from "../../api";
import { ActionProblem } from "../../lib/action-problem";
import { findRunning } from "../../lib/job-watch";
import {
  finishState,
  mayFinishMove,
  moveEffects,
  moveOutcome,
  moveRefusal,
  moveTargets,
  NO_ROOM,
  refused,
} from "../../lib/move-words";
import { useSession } from "../../session";
import { Card, Field, Notice } from "../../ui/controls";
import { FormDialog } from "../../ui/form-dialog";
import { useJob, useJobsEnded } from "../../ui/jobs";
import { useLive } from "./use-live";

type Unfinished = { problem: string | null };
/** The interrupted move of this app into its present space, for who may finish it; null = nothing to show. */
export function useUnfinishedMove(app: AppInfo): Unfinished | null {
  const { session, space } = useSession();
  const { name } = app;
  const to = space !== null && mayFinishMove(app, session) ? space.id : null;
  const { data, reload } = useLive(
    useCallback(
      async () => (to === null ? null : finishState(await getMovePlan(name, to).catch((e) => e))),
      [name, to],
    ),
    null,
  );
  useJobsEnded(reload);
  return to === null ? null : data;
}

const useMoving = (name: string) => {
  const { jobs } = useJob();
  return findRunning(jobs, "app-move", name) !== null;
};
const note = (moving: boolean) =>
  moving ? "Aplikasi sedang dipindahkan." : "Memerlukan kode 2FA.";

/** First on the page: until this is done the app may be stopped, or answer with its old settings. */
export function UnfinishedMove({ name, problem }: { name: string } & Unfinished) {
  const { space } = useSession();
  const moving = useMoving(name);
  const [open, setOpen] = useState(false);
  if (space === null) return null;
  return (
    <>
      <Card
        title="Pemindahan belum selesai"
        footer={
          <>
            <span>{note(moving)}</span>
            <button
              type="button"
              className="btn sm"
              disabled={moving || problem !== null}
              onClick={() => setOpen(true)}
            >
              Selesaikan pemindahan
            </button>
          </>
        }
        pad
      >
        <p>
          Aplikasi sudah berada di ruang {space.name}, tetapi pengaturannya di server belum selesai.
        </p>
        {problem !== null && <p className="err">{problem}</p>}
      </Card>
      {open && <FinishDialog name={name} space={space} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Part of the settings of an app, only for someone with more than one space. `waiting` = not now, for another reason. */
export function MoveApp({ name, waiting }: { name: string; waiting: boolean }) {
  const { session, space } = useSession();
  const moving = useMoving(name);
  const [open, setOpen] = useState(false);
  if (space === null || session.spaces.length < 2) return null;
  const targets = moveTargets(session.spaces, space.id);
  return (
    <>
      <Card
        title="Pindahkan ke ruang lain"
        footer={
          <>
            <span>
              {targets.length > 0 ? note(moving) : "Ruang Anda yang lain sedang dibekukan."}
            </span>
            <button
              type="button"
              className="btn sm"
              disabled={waiting || moving || targets.length === 0}
              onClick={() => setOpen(true)}
            >
              Pindahkan
            </button>
          </>
        }
        pad
      >
        <p>Data, variabel, dan kunci deployment ikut pindah.</p>
      </Card>
      {open && (
        <MoveDialog name={name} from={space} targets={targets} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

/** A refusal at the start, in the same words as in the plan. */
async function told<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw refused(error) ? new ActionProblem(moveRefusal(error.message)) : error;
  }
}

export function MoveDialog({
  name,
  from,
  targets,
  onClose,
}: {
  name: string;
  from: SpaceName;
  targets: SpaceName[];
  onClose: () => void;
}) {
  // With several targets the user chooses; a wrong one gives other people the data.
  const [to, setTo] = useState(targets.length === 1 ? (targets[0]?.id ?? "") : "");
  const target = targets.find(({ id }) => id === to);
  const { begin } = useJob();
  const { switchSpace } = useSession();
  const navigate = useNavigate();
  const { data, reload } = useLive(
    useCallback(async () => {
      if (to === "") return null;
      // Which target it is for: the answer for the previous one stays until the next arrives.
      try {
        return { to, plan: await getMovePlan(name, to), problem: null, again: false };
      } catch (error) {
        const no = refused(error);
        const problem = no ? moveRefusal(error.message) : errorText(error);
        return { to, plan: null, problem, again: !no };
      }
    }, [name, to]),
    null,
  );
  const answer = data?.to === to ? data : null;
  const plan = answer?.plan ?? null;
  const problem = answer?.problem ?? (plan?.diskOk === false ? moveRefusal(NO_ROOM) : null);

  return (
    <FormDialog
      title={`Pindahkan ${name}`}
      action="Pindahkan"
      code
      ready={plan !== null && problem === null}
      run={async ({ code }) => {
        if (!plan) return;
        await told(
          begin(moveApp(name, to, code), (job) => {
            // The page of the app moves along; someone who went elsewhere stays there and reads the result.
            const [, section, app] = window.location.pathname.split("/");
            if (job.status !== "ok" || section !== "apps" || app !== name) return false;
            navigate(`/apps/${name}`, { state: { moved: moveOutcome(plan) } });
            switchSpace(to);
            return true;
          }),
        );
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <Field label="Ruang tujuan">
            <select
              value={to}
              onChange={(event) => setTo(event.target.value)}
              name="to"
              aria-describedby={field("to")["aria-describedby"]}
            >
              {to === "" && <option value="">Pilih ruang</option>}
              {targets.map(({ id, name: label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <div role="status" className="move-plan">
            {target && !answer && <p className="dim">Memeriksa akibat pemindahan…</p>}
            {problem !== null && (
              <Notice
                status="bad"
                title="Aplikasi belum dapat dipindahkan"
                action={
                  answer?.again && (
                    <button type="button" className="btn sm" onClick={reload}>
                      Coba lagi
                    </button>
                  )
                }
              >
                {problem}
              </Notice>
            )}
            {plan && target && problem === null && (
              <>
                <ul className="space-effects">
                  {moveEffects(plan, { app: name, from: from.name, to: target.name }).map(
                    (text) => (
                      <li key={text}>{text}</li>
                    ),
                  )}
                </ul>
                {plan.notes.length > 0 && (
                  <details className="move-notes">
                    <summary>Penjelasan lengkap</summary>
                    <ul className="space-effects">
                      {plan.notes.map((text) => (
                        <li key={text}>{text}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>
        </>
      )}
    </FormDialog>
  );
}

/** Of an app that is in `space` already. */
export function FinishDialog({
  name,
  space,
  onClose,
}: {
  name: string;
  space: SpaceName;
  onClose: () => void;
}) {
  const { begin } = useJob();
  return (
    <FormDialog
      title={`Selesaikan pemindahan ${name}`}
      text={`Aplikasi tetap di ruang ${space.name}. Server menyelesaikan pengaturannya, lalu memulai ulang aplikasi satu kali.`}
      action="Selesaikan pemindahan"
      code
      run={async ({ code }) => {
        await told(begin(moveApp(name, space.id, code)));
      }}
      onClose={onClose}
    />
  );
}
