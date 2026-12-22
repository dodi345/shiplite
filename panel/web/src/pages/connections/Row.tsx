import type { ReactNode } from "react";
import { IconActivity, IconBackup, IconDomain, IconShield } from "../../icons";
import type { Words } from "../../lib/connection-words";
import { LogoArt, Pill } from "../../ui/controls";
import { ACCOUNT_LOGOS } from "../../ui/logos";

/** The account's logo, or a neutral icon if there is no single brand or its logo may not be used. */
const MARKS = {
  github: <LogoArt logo={ACCOUNT_LOGOS.github} />,
  discord: <LogoArt logo={ACCOUNT_LOGOS.discord} />,
  telegram: <LogoArt logo={ACCOUNT_LOGOS.telegram} />,
  cloudflare: <IconDomain />,
  storage: <IconBackup />,
  healthchecks: <IconActivity />,
  access: <IconShield />,
};

/** One connection inside <ul className="list">. `children` = its buttons. */
export function ConnectionRow({
  mark,
  name,
  words,
  children,
}: {
  mark: keyof typeof MARKS;
  name: string;
  words: Words;
  children: ReactNode;
}) {
  return (
    <li className="connection">
      <span className="av" aria-hidden="true">
        {MARKS[mark]}
      </span>
      <div>
        <div className="connection-name">
          <strong>{name}</strong>
          <Pill status={words.status}>{words.label}</Pill>
        </div>
        <p className="dim">{words.text}</p>
      </div>
      <div className="acts">{children}</div>
    </li>
  );
}
