import { Link } from "react-router";
import { Card, Empty, PageHead } from "../ui/controls";

export const NotFoundPage = () => (
  <>
    <PageHead title="Halaman tidak ditemukan" />
    <Card>
      <Empty
        title="Alamat ini tidak ada"
        action={
          <Link className="btn" to="/">
            Lihat daftar aplikasi
          </Link>
        }
      >
        Periksa kembali alamatnya, atau mulai dari daftar aplikasi.
      </Empty>
    </Card>
  </>
);
