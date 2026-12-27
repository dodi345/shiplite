import { useSyncExternalStore } from "react";
import { IconMoon, IconSun, IconSystem } from "../icons";
import { chooseTheme, readTheme, subscribeTheme, type ThemeChoice } from "../lib/theme-choice";
import { Menu } from "./menu";

const THEMES: { choice: ThemeChoice; label: string; Icon: typeof IconSun }[] = [
  { choice: "light", label: "Terang", Icon: IconSun },
  { choice: "dark", label: "Gelap", Icon: IconMoon },
  { choice: "system", label: "Ikuti sistem", Icon: IconSystem },
];

/** Tombol pilihan tema: di kaki sidebar, dan di bilah atas pada layar sempit. */
export function ThemeButton() {
  const current = useSyncExternalStore(subscribeTheme, readTheme);
  const shown = THEMES.find(({ choice }) => choice === current) ?? { label: "", Icon: IconSystem };
  return (
    <Menu
      label={`Tema: ${shown.label}`}
      icon={<shown.Icon />}
      items={THEMES.map(({ choice, label, Icon }) => ({
        label,
        icon: <Icon />,
        checked: choice === current,
        onSelect: () => chooseTheme(choice),
      }))}
    />
  );
}
