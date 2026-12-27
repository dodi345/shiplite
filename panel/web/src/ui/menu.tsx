import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconTick } from "../icons";

export type MenuItem = {
  /** If two items can have the same label. */
  id?: string;
  label: string;
  /** Beside the label. */
  note?: string;
  icon?: ReactNode;
  /** Pilihan satu dari beberapa: `true` = yang sedang dipakai. */
  checked?: boolean;
  danger?: boolean;
  onSelect: () => void;
};

const EDGE = 8;

/**
 * Tombol ikon yang membuka menu kecil. `label` = nama tombol untuk pembaca layar. `wide` = the menu stands below the button,
 * from its left edge and at least as wide.
 */
export function Menu({
  label,
  icon,
  items,
  className = "btn icon",
  wide = false,
}: {
  label: string;
  icon: ReactNode;
  items: MenuItem[];
  className?: string;
  wide?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const list = menu.current;
    const from = button.current?.getBoundingClientRect();
    if (!open || !list || !from) return;
    if (wide) list.style.width = `${Math.max(list.offsetWidth, from.width)}px`;
    const left = Math.min(
      wide ? from.left : from.right - list.offsetWidth,
      window.innerWidth - list.offsetWidth - EDGE,
    );
    const top = Math.min(from.bottom + 4, window.innerHeight - list.offsetHeight - EDGE);
    list.style.left = `${Math.max(EDGE, left)}px`;
    list.style.top = `${Math.max(EDGE, top)}px`;
    (
      list.querySelector<HTMLElement>("[aria-checked=true]") ?? list.querySelector("button")
    )?.focus();

    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!list.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const away = () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", away);
    window.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", away);
      window.removeEventListener("scroll", away, true);
    };
  }, [open, wide]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Tab") {
      // Fokus kembali ke tombol dulu, lalu Tab melanjutkan dari sana.
      close();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const buttons = [...(menu.current?.querySelectorAll("button") ?? [])];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key] ?? 0;
      buttons.at(next % buttons.length)?.focus();
    }
  };

  return (
    <>
      <button
        type="button"
        className={className}
        ref={button}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {icon}
      </button>
      {open &&
        createPortal(
          <div className="menu" role="menu" aria-label={label} ref={menu} onKeyDown={onKeyDown}>
            {items.map((item) => (
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-checked hanya diisi pada menuitemradio
              <button
                key={item.id ?? item.label}
                type="button"
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                tabIndex={-1}
                className={item.danger ? "risk" : undefined}
                onClick={() => {
                  // Fokus kembali ke tombol lebih dulu, supaya dialog yang dibuka tahu harus kembali ke mana.
                  close();
                  item.onSelect();
                }}
              >
                {item.icon}
                <span>
                  {item.label}
                  {item.note && <small>{item.note}</small>}
                </span>
                {item.checked && <IconTick className="end" />}
              </button>
            ))}
          </div>,
          // Behind an open dialog nothing can be clicked, so its menus belong in it.
          button.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
