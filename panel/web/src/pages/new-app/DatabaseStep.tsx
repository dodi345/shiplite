import { Link } from "react-router";
import type { Inspection } from "../../api";
import { DatabaseSection } from "./DatabaseSection";
import type { Remember, SetupMemory } from "./database-setup";
import { setupPath } from "./draft";

/** The database of a new app, before its variables. The way on opens after a connection test, or on request. */
export function DatabaseStep({
  app,
  inspection,
  memory,
  remember,
  onNext,
}: {
  app: string;
  inspection: Inspection;
  memory: SetupMemory;
  remember: Remember;
  onNext: () => void;
}) {
  return (
    <DatabaseSection app={app} inspection={inspection} memory={memory} remember={remember} paste>
      {({ ready, linked }) => (
        <div className="acts new-end">
          <Link className="btn" to={setupPath(app, "check")}>
            Kembali
          </Link>
          {!ready && (
            <button type="button" className="btn" disabled={memory.working} onClick={onNext}>
              {linked ? "Lanjutkan tanpa tes" : "Lanjutkan tanpa database"}
            </button>
          )}
          <button type="button" className="btn go" disabled={!ready} onClick={onNext}>
            Lanjutkan
          </button>
        </div>
      )}
    </DatabaseSection>
  );
}
