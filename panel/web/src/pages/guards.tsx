import { useState } from "react";
import { Link, Outlet, useLocation, useSearchParams } from "react-router";
import { menuFor } from "../lib/space";
import { useSession } from "../session";
import { Card, Empty, PageHead } from "../ui/controls";
import { JOBS_PATH } from "../ui/jobs";
import { useAppSpace } from "./app/use-app-space";
import { NotFoundPage } from "./NotFound";

/** Pages about the server itself. The server refuses their requests too; this only says why. */
export function ManagerPages() {
  if (useSession().session.role === "manager") return <Outlet />;
  return (
    <>
      <PageHead title="Khusus pengelola" />
      <Card>
        <Empty title="Halaman ini hanya untuk pengelola server">
          Jika ada yang perlu diubah di server, sampaikan kepada pengelola server.
        </Empty>
      </Card>
    </>
  );
}

/** Pages that show the active space. */
export function SpacePages() {
  const { session, space } = useSession();
  const { pathname } = useLocation();
  const manager = session.role === "manager";
  // The jobs of the server are also for a manager who is in no space.
  if (space !== null || (manager && pathname === JOBS_PATH)) return <Outlet />;
  return (
    <>
      <PageHead title="Aplikasi" />
      <Card>
        {manager ? (
          <Empty
            title="Anda belum menjadi anggota ruang mana pun"
            action={
              <Link className="btn" to="/spaces">
                Buka Ruang
              </Link>
            }
          >
            Pilih sebuah ruang, lalu tambahkan akun Anda sebagai anggotanya.
          </Empty>
        ) : (
          <Empty title="Akun Anda belum diberi akses ke aplikasi">
            Minta pengelola server menambahkan Anda. Halaman ini diperbarui otomatis.
          </Empty>
        )}
      </Card>
    </>
  );
}

/** Pages that exist only for someone who has them in the menu. */
export function MenuPages() {
  const { pathname } = useLocation();
  return menuFor(useSession().session).some(({ to }) => to === pathname) ? (
    <Outlet />
  ) : (
    <NotFoundPage />
  );
}

/** Adding an app, which a frozen space refuses. A page that is already open stays: it may show a key only once. */
export function ActiveSpacePages() {
  const frozen = useSession().space?.frozen === true;
  const [closed] = useState(frozen);
  return closed && frozen ? <NoNewApp /> : <Outlet />;
}

function NoNewApp() {
  const [params] = useSearchParams();
  // It may be the setup of an app in another space.
  useAppSpace(params.get("app"));
  return (
    <>
      <PageHead title="Tambah aplikasi" />
      <Card>
        <Empty
          title="Aplikasi belum dapat ditambahkan"
          action={
            <Link className="btn" to="/">
              Lihat daftar aplikasi
            </Link>
          }
        >
          Penambahan dan penyiapan aplikasi dapat dilanjutkan setelah ruang ini dicairkan.
        </Empty>
      </Card>
    </>
  );
}
