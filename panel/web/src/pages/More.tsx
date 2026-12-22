import { Link } from "react-router";
import type { Session } from "../api";
import { IconLogout } from "../icons";
import { Card, PageHead } from "../ui/controls";
import { SERVER } from "../ui/shell";

/** Bagian Server dan tombol keluar untuk HP, yang tidak punya sidebar. */
export function MorePage({ session, onLogout }: { session: Session; onLogout: () => void }) {
  return (
    <>
      <PageHead title="Lainnya" />
      <Card>
        <ul className="list">
          {SERVER.map(({ to, label, text, Icon }) => (
            <li key={to}>
              <Icon />
              <div>
                <Link className="row-link" to={to}>
                  <strong>{label}</strong>
                </Link>
                <p className="dim">{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <ul className="list">
          <li>
            <IconLogout />
            <div>
              <strong>{session.username}</strong>
              {session.cfEmail && <p className="dim email">{session.cfEmail}</p>}
            </div>
            <button type="button" className="btn sm" onClick={onLogout}>
              Keluar
            </button>
          </li>
        </ul>
      </Card>
    </>
  );
}
