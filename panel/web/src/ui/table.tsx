import { Fragment, type ReactNode, useLayoutEffect, useRef } from "react";
import { Link } from "react-router";

export type Column<Row> = {
  /** Judul kolom; dalam bentuk daftar menjadi label nilainya. */
  label: string;
  cell: (row: Row) => ReactNode;
  /** num: angka rata digit. actions: tombol di ujung baris, judulnya hanya untuk pembaca layar. */
  kind?: "num" | "actions";
};

/**
 * Tabel yang menjadi daftar (satu entri per baris) jika kolomnya tidak muat di tempatnya, dan selalu di bawah 860 px:
 * tidak ada data yang terpotong atau perlu digeser. Lebarnya diukur, bukan ditebak dari lebar layar, karena bergantung
 * pada isi baris dan letak kartunya.
 */
export function TableBox({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  /** thead dan tbody. Setiap td selain kolom pertama diberi data-l = judul kolomnya. */
  children: ReactNode;
}) {
  const ruler = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);

  // Kelasnya dipasang langsung (bukan lewat state): mengukur dan memasang selesai sebelum layar digambar.
  const fit = () => {
    if (!ruler.current || !table.current) return;
    const list = table.current.classList;
    list.remove("stacked");
    const fits = table.current.offsetWidth <= ruler.current.offsetWidth;
    list.toggle("stacked", !fits || window.matchMedia("(width < 860px)").matches);
  };
  // Tanpa daftar dependensi: isi baris dapat berubah di setiap render.
  useLayoutEffect(fit);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fit hanya membaca ref
  useLayoutEffect(() => {
    if (!ruler.current) return;
    // Yang diamati penggaris setinggi 0, bukan tabelnya: tingginya tidak ikut berubah saat bentuk tabel berganti.
    const observer = new ResizeObserver(fit);
    observer.observe(ruler.current);
    void document.fonts.ready.then(fit);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="table-box">
      <div ref={ruler} />
      <table ref={table} className={className ? `table ${className}` : "table"} aria-label={label}>
        {children}
      </table>
    </div>
  );
}

/** Tabel dari daftar kolom. Kolom pertama = identitas baris, tanpa label dalam bentuk daftar. */
export function Table<Row>({
  label,
  columns,
  rows,
  rowKey,
  groupOf,
  className,
}: {
  label: string;
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string | number;
  /** Title above the rows that belong together; they must follow each other. null = the row stands alone. */
  groupOf?: (row: Row) => string | null;
  /** "apps": daftar aplikasi, dengan tombol di pojok kanan atas entri dalam bentuk daftar. */
  className?: string;
}) {
  return (
    <TableBox label={label} className={className}>
      <thead>
        <tr>
          {columns.map(({ label: text, kind }) => (
            <th key={text}>
              {kind === "actions" ? <span className="sr-only">{text}</span> : text}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => {
          const group = groupOf?.(row) ?? null;
          const before = rows[i - 1];
          const isFirst = group !== null && (!before || groupOf?.(before) !== group);
          return (
            <Fragment key={rowKey(row)}>
              {isFirst && (
                <tr className="group">
                  <th colSpan={columns.length} scope="colgroup">
                    {group}
                  </th>
                </tr>
              )}
              <tr className={group === null ? undefined : "grouped"}>
                {columns.map(({ label: text, kind, cell }, index) => (
                  <td
                    key={text}
                    data-l={index === 0 || kind === "actions" ? undefined : text}
                    className={kind === "actions" ? "end" : kind}
                  >
                    {kind === "actions" ? <div className="acts">{cell(row)}</div> : cell(row)}
                  </td>
                ))}
              </tr>
            </Fragment>
          );
        })}
      </tbody>
    </TableBox>
  );
}

/**
 * Tautan di kolom pertama yang membuat seluruh baris dapat diklik. Untuk keyboard tetap satu tautan; tombol dan
 * tautan lain di baris itu tetap berfungsi sendiri.
 */
export function RowLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="n row-link">
      {children}
    </Link>
  );
}
