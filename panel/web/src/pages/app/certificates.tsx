import { useCallback, useEffect, useRef, useState } from "react";
import { type AppCertificates, type AppDetail, getAppCertificates } from "../../api";
import {
  type CertificateStage,
  certificateStage,
  isRecentDeploy,
  mayAskAgain,
} from "../../lib/certificates";
import { Notice } from "../../ui/controls";
import { siteUrl } from "./actions";

const EVERY_MS = 5_000;
const START = { stage: "unknown", waited: false, gaveUp: false } as const;

/**
 * Asks every 5 seconds whether the domains of this version can be opened, only while there is something to wait for and
 * the page is visible. `version` null = do not ask. A request without an answer is tried again a few times; `gaveUp` = that
 * did not help, so nothing is known and nothing more is asked.
 */
export function useCertificates(name: string, version: string | null) {
  const [state, setState] = useState<CertificateStage & { waited: boolean; gaveUp: boolean }>(
    START,
  );
  const run = useRef(() => {});
  useEffect(() => {
    if (version === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    let busy = false;
    let done = false;
    let failures = 0;
    let nextAt = 0;
    const plan = () => {
      clearTimeout(timer);
      if (alive && !busy && !done && !document.hidden)
        timer = setTimeout(ask, Math.max(0, nextAt - Date.now()));
    };
    const ask = async () => {
      busy = true;
      let answer: AppCertificates | null = null;
      try {
        answer = await getAppCertificates(name);
      } catch {
        // Not known: asked again.
      }
      if (!alive) return;
      const next = certificateStage(answer);
      failures = answer === null ? failures + 1 : 0;
      done = !mayAskAgain(next, failures) || answer?.domains.length === 0;
      if (answer !== null)
        setState((old) => ({
          ...next,
          waited: old.waited || next.stage === "waiting",
          gaveUp: false,
        }));
      else if (done) setState({ ...START, gaveUp: true });
      busy = false;
      nextAt = Date.now() + EVERY_MS;
      plan();
    };
    run.current = () => {
      done = false;
      failures = 0;
      plan();
    };
    setState(START);
    plan();
    document.addEventListener("visibilitychange", plan);
    return () => {
      alive = false;
      clearTimeout(timer);
      run.current = () => {};
      document.removeEventListener("visibilitychange", plan);
    };
  }, [name, version]);
  const again = useCallback(() => run.current(), []);
  return { ...state, again };
}

/** Why a browser may still refuse the address. */
export const CERTIFICATE_WAIT =
  "Biasanya selesai dalam beberapa menit. Sampai saat itu, peramban dapat menampilkan galat keamanan saat situs dibuka.";

/** On the page of an app, only for a while after a deployment: nothing is said when all was ready from the start. */
export function CertificateNotice({ app }: { app: AppDetail }) {
  const { name, current, domains } = app;
  const site = siteUrl(app);
  const recent = name !== "panel" && domains.length > 0 && isRecentDeploy(current?.at, Date.now());
  const state = useCertificates(name, recent ? (current?.release ?? null) : null);
  if (state.stage === "waiting")
    return (
      <div className="app-stale">
        <Notice status="off" title="Menyiapkan sertifikat HTTPS">
          {CERTIFICATE_WAIT}
        </Notice>
      </div>
    );
  if (state.stage === "failed")
    return (
      <div className="app-stale">
        <CertificateFailed state={state} again={state.again} />
      </div>
    );
  if (state.stage !== "ready" || !state.waited || site === null) return null;
  return (
    <div className="app-stale">
      <Notice status="ok" title="Siap dibuka">
        Sertifikat HTTPS sudah terpasang.
      </Notice>
    </div>
  );
}

export const CertificateFailed = ({
  state,
  again,
}: {
  state: Extract<CertificateStage, { stage: "failed" }>;
  again: () => void;
}) => (
  <Notice
    status="warn"
    title={`Sertifikat HTTPS ${state.domains.join(", ")} belum siap`}
    action={
      <button type="button" className="btn sm" onClick={again}>
        Periksa lagi
      </button>
    }
  >
    {state.reason}
  </Notice>
);
