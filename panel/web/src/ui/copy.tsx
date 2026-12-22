import { useToast } from "../toast";

/**
 * Tombol Salin. `what` = nama yang disalin, untuk pembaca layar dan notifikasi; isinya tidak pernah ditampilkan. `value`
 * berupa fungsi jika teksnya besar dan baru perlu disusun saat disalin.
 */
export function CopyButton({ what, value }: { what: string; value: string | (() => string) }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof value === "string" ? value : value());
      toast.show({ tone: "ok", title: `${what} telah disalin` });
    } catch {
      // Ditolak peramban, atau panel dibuka tanpa HTTPS.
      toast.show({
        tone: "bad",
        title: `${what} tidak dapat disalin`,
        description: "Peramban menolak akses papan klip. Pilih teksnya, lalu salin secara manual.",
      });
    }
  };
  return (
    <button type="button" className="btn sm" onClick={copy}>
      Salin<span className="sr-only"> {what}</span>
    </button>
  );
}
