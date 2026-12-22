import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { githubReturn, type ReturnStep } from "../lib/github-return";
import { Card, Crumb, Empty, PageHead, Spinner } from "../ui/controls";
import { Outside } from "./connections/Guide";

/** A message of the engine as a sentence; the addresses in it can be opened. */
const withLinks = (text: string) =>
  (text.charAt(0).toUpperCase() + text.slice(1)).split(/(https:\/\/\S+)/).map((part, i) =>
    i % 2 ? (
      <Outside key={part} href={part}>
        {part}
      </Outside>
    ) : (
      part
    ),
  );

/** Where GitHub returns to after the App is created. Finished or not, the next step is on the GitHub page. */
export function GithubReturnPage() {
  const [step, setStep] = useState<ReturnStep | null>(null);
  const navigate = useNavigate();
  const alive = useRef(false);
  const run = useCallback(async () => {
    setStep(null);
    const next = await githubReturn.run();
    if (!alive.current) return;
    if (next.at === "connected") navigate("/connections/github", { replace: true });
    // signed-out: the login page has already replaced this page.
    else setStep(next);
  }, [navigate]);
  useEffect(() => {
    alive.current = true;
    void run();
    return () => {
      alive.current = false;
    };
  }, [run]);

  const problem = step?.at === "problem" ? step : null;
  return (
    <div className="wiz">
      <Crumb to="/connections" label="Sambungan" current="GitHub" />
      <PageHead title="Hubungkan GitHub" />
      <Card>
        {/* One live region for both, so that the result is announced as well. */}
        <div role="status">
          {problem ? (
            <Empty
              title={problem.title}
              action={
                problem.next === "retry" ? (
                  <button type="button" className="btn go" onClick={run}>
                    Coba lagi
                  </button>
                ) : (
                  <Link className="btn go" to="/connections/github">
                    {problem.next === "leave" ? "Lihat sambungan" : "Mulai lagi"}
                  </Link>
                )
              }
            >
              {withLinks(problem.text)}
            </Empty>
          ) : (
            <div className="empty">
              <Spinner />
              <h2>Menyelesaikan sambungan</h2>
              <p>Biasanya hanya beberapa detik. Jangan tutup halaman ini.</p>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
