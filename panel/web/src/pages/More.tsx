import { Link } from "react-router";
import { IconLogout } from "../icons";
import { menuFor } from "../lib/space";
import { useSession } from "../session";
import { Card, PageHead } from "../ui/controls";
import { menuIcon, splitMenu } from "../ui/shell";

/** Menu yang tidak muat di bilah bawah, dan tombol keluar, untuk HP yang tidak punya sidebar. */
export function MorePage({ onLogout }: { onLogout: () => void }) {
  const { session } = useSession();
  const entries = splitMenu(menuFor(session)).more.map((item) => ({
    ...item,
    Icon: menuIcon(item),
  }));
  return (
    <>
      <PageHead title="Lainnya" />
      <Card>
        <ul className="list">
          {entries.map(({ to, label, text, Icon }) => (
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
              <Link to="/settings/account">
                <strong>{session.username}</strong>
              </Link>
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
