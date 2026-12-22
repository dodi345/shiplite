import { Children, type ReactNode } from "react";
import type { StepState } from "../../lib/repo-setup";
import { Spinner, Tick } from "../../ui/controls";

const MARKS = { todo: "off", done: "ok", failed: "bad" } as const;
const SPOKEN: Record<StepState, string> = {
  todo: "belum dimulai",
  now: "sedang berjalan",
  done: "selesai",
  failed: "terhenti",
};

/** Work in progress, one row per step. `waiting` = nothing is running; the user or GitHub has to act. */
export function StepRow({
  title,
  text,
  state,
  waiting,
  children,
}: {
  title: string;
  text?: ReactNode;
  state: StepState;
  waiting?: boolean;
  children?: ReactNode;
}) {
  return (
    <li className={state === "todo" ? "todo" : undefined}>
      {state !== "now" ? (
        <Tick status={MARKS[state]} />
      ) : waiting ? (
        <Tick status="warn" />
      ) : (
        <span className="tick">
          <Spinner />
        </span>
      )}
      <div>
        <strong>{title}</strong>
        <span className="sr-only"> ({waiting ? "menunggu Anda" : SPOKEN[state]})</span>
        {text && <p className="dim">{text}</p>}
      </div>
      {Children.toArray(children).length > 0 && <div className="acts">{children}</div>}
    </li>
  );
}
