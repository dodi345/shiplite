import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router";
import { IconClose } from "../icons";
import { setDialogOpen } from "../lib/dialog-open";

/** From this width on the sidebar stands beside the page; the same number as in styles.css. */
const WIDE = "(width >= 860px)";

/**
 * The sidebar over the page, from the left. Closed with X, Esc, a click beside it, or by going to a page. A modal dialog of
 * the browser: the page behind it cannot be reached, and the focus goes back to the button.
 */
export function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { pathname } = useLocation();
  const openedAt = useRef(pathname);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // The page does not move when its scrollbar goes; see `html:has(dialog[open])` in styles.css.
    const page = document.documentElement;
    page.style.setProperty("--scrollbar", `${window.innerWidth - page.clientWidth}px`);
    dialog.showModal();
    setDialogOpen(true);
    return () => {
      dialog.close();
      setDialogOpen(false);
    };
  }, []);

  useEffect(() => {
    const wide = window.matchMedia(WIDE);
    wide.addEventListener("change", onClose);
    return () => wide.removeEventListener("change", onClose);
  }, [onClose]);

  // The Back button; a link closes it by itself, also one to the page that is already shown.
  useEffect(() => {
    if (pathname !== openedAt.current) onClose();
  }, [pathname, onClose]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Esc closes it, and a link is clicked with Enter
    <dialog
      ref={ref}
      className="drawer"
      aria-label="Menu"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (ref.current && !ref.current.open) onClose();
      }}
      onClick={(event) => {
        const target = event.target as Element;
        if (target === ref.current || target.closest("a")) onClose();
      }}
    >
      <div className="side">
        {children}
        <button type="button" className="btn icon x" aria-label="Tutup menu" onClick={onClose}>
          <IconClose />
        </button>
      </div>
    </dialog>
  );
}
