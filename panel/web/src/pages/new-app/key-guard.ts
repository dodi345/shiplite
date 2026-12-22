import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router";
import { useConfirm } from "../../ui/dialog";

/** Pertanyaan halaman yang sedang menampilkan kunci; null = boleh langsung pergi. */
let ask: ((go: () => void) => void) | null = null;

/** Untuk tombol di luar halaman yang membuang isi halaman, yaitu Keluar. */
export const askToLeave = (go: () => void): void => (ask ? ask(go) : go());

/**
 * Selama kunci deployment tampil (`shown`), meninggalkan halaman ditanyakan satu kali: lewat tautan di mana pun,
 * Keluar, menutup tab, atau memuat ulang. Setelah disetujui, `drop` membuang kuncinya. Selama permintaan yang
 * menghasilkan kunci berjalan (`pending`), dialognya sudah menahan halaman; yang tersisa menutup tab dan memuat ulang.
 * Hasilnya untuk tombol di halaman sendiri.
 */
export function useKeyGuard(
  shown: boolean,
  pending: boolean,
  drop: () => void,
): (go: () => void) => void {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const leave = useCallback(
    (go: () => void) =>
      confirm({
        title: "Ketiga secret sudah ada di GitHub?",
        text: "DEPLOY_SSH_KEY tidak dapat ditampilkan lagi setelah ini. Jika belum disalin, pilih Batal dan salin dahulu. Jika nanti hilang, Anda dapat membuat kunci baru.",
        action: "Sudah, lanjutkan",
        run: async () => {
          drop();
          go();
        },
      }),
    [confirm, drop],
  );

  useEffect(() => {
    if (!shown && !pending) return;
    const unload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [shown, pending]);

  useEffect(() => {
    if (!shown) return;
    // BrowserRouter tidak dapat menahan perpindahan, jadi klik pada tautan ditahan sebelum sampai ke React.
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
        return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link?.href || link.target === "_blank" || link.origin !== window.location.origin) return;
      if (link.pathname === window.location.pathname) return;
      event.preventDefault();
      event.stopPropagation();
      leave(() => navigate(link.pathname + link.search));
    };
    ask = leave;
    document.addEventListener("click", click, true);
    return () => {
      ask = null;
      document.removeEventListener("click", click, true);
    };
  }, [shown, leave, navigate]);
  return leave;
}
