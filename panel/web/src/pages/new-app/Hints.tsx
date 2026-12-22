import type { PlacedWarning } from "../../lib/inspection";
import { Notice } from "../../ui/controls";

/** Below one input: what must be done stands out, advice does not. */
export function Hints({ items }: { items: PlacedWarning[] }) {
  return items.map(({ code, text, action }) =>
    action ? (
      <div key={code} className="new-gap new-action">
        <Notice status="warn">{text}</Notice>
      </div>
    ) : (
      <p key={code} className="new-hint">
        {text}
      </p>
    ),
  );
}

/** Above the form: one notice for everything that needs an action, and one quiet list of advice. */
export function TopHints({ items }: { items: PlacedWarning[] }) {
  const actions = items.filter(({ action }) => action);
  const advice = items.filter(({ action }) => !action);
  return (
    <>
      {actions.length > 0 && (
        <div className="new-gap">
          <Notice status="warn" title="Perlu Anda perhatikan">
            {actions.map(({ code, text }) => (
              <span key={code} className="new-line">
                {text}
              </span>
            ))}
          </Notice>
        </div>
      )}
      {advice.length === 1 && <Hints items={advice} />}
      {advice.length > 1 && (
        <ul className="new-advice">
          {advice.map(({ code, text }) => (
            <li key={code}>{text}</li>
          ))}
        </ul>
      )}
    </>
  );
}
