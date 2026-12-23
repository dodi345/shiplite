import { Link } from "react-router";
import type { Session } from "../../api";
import { useOverview } from "../../overview";
import { useSession } from "../../session";
import { Card } from "../../ui/controls";

/** Who is signed in, and to which server. The menu shows only the name. */
export function AccountTab({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const { data } = useOverview();
  const { space } = useSession();
  return (
    <Card
      title="Akun"
      text="Akun yang sedang Anda gunakan di panel ini."
      actions={
        <button type="button" className="btn" onClick={onLogout}>
          Keluar
        </button>
      }
      footer={
        session.role === "manager" ? (
          <span>
            Untuk mengganti kata sandi atau 2FA, pilih Atur ulang di{" "}
            <Link to="/settings/users">Pengguna</Link>.
          </span>
        ) : (
          <span>Untuk mengganti kata sandi atau 2FA, minta kode baru kepada pengelola server.</span>
        )
      }
      pad
    >
      <dl className="facts">
        <div>
          <dt>Nama pengguna</dt>
          <dd>{session.username}</dd>
        </div>
        {session.cfEmail && (
          <div>
            <dt>Email Cloudflare Access</dt>
            <dd className="email">{session.cfEmail}</dd>
          </div>
        )}
        {session.role === "manager" && space !== null && (
          <div>
            <dt>Server</dt>
            <dd className="email">{data?.server?.hostname ?? "Memuat…"}</dd>
          </div>
        )}
      </dl>
    </Card>
  );
}
