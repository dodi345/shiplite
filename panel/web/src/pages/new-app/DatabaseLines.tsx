import type { ReactNode } from "react";
import { Notice } from "../../ui/controls";
import type { Values } from "./database-setup";

/** Names of the lines that were taken out of a pasted .env, never their values. */
export function DatabaseLines({
  names,
  owned,
  check,
  action,
  onBack,
  children,
}: {
  names: string[];
  /** Filled by a linked database: these cannot become ordinary variables. */
  owned: Values;
  /** The user has something to decide about them. */
  check: boolean;
  action?: ReactNode;
  onBack: (name: string) => void;
  /** What happens with them now. */
  children: ReactNode;
}) {
  if (names.length === 0) return null;
  const free = names.filter((name) => !Object.hasOwn(owned, name));
  return (
    <div className="new-gap new-lines">
      <Notice
        status={check ? "warn" : "ok"}
        title="Baris database dikeluarkan dari variabel"
        action={action}
      >
        <code>{names.join(", ")}</code>
        <span className="new-line">{children}</span>
      </Notice>
      {free.length > 0 && (
        <details>
          <summary>Ada baris yang bukan untuk database?</summary>
          <ul>
            {free.map((name) => (
              <li key={name}>
                <code>{name}</code>
                <button type="button" className="btn sm" onClick={() => onBack(name)}>
                  Jadikan variabel biasa<span className="sr-only"> {name}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
