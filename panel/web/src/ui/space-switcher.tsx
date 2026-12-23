import { useLocation, useNavigate } from "react-router";
import { IconUpDown } from "../icons";
import { placeAfterSwitch } from "../lib/space";
import { askToLeave } from "../pages/new-app/key-guard";
import { useSession } from "../session";
import { Menu } from "./menu";

const Mark = ({ name }: { name: string }) => (
  <span className="space-mark" aria-hidden="true">
    {[...name][0]?.toUpperCase()}
  </span>
);

/** Shown only to someone with more than one space. */
export function SpaceSwitcher() {
  const { session, space, switchSpace } = useSession();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  if (space === null || session.spaces.length < 2) return null;

  const open = (id: string) =>
    askToLeave(() => {
      const place = placeAfterSwitch(pathname + search);
      if (place !== null) navigate(place);
      switchSpace(id);
    });
  return (
    <Menu
      label={`Ganti ruang, sekarang ${space.name}`}
      className="space-switch"
      wide
      icon={
        <>
          <Mark name={space.name} />
          <span className="cut">{space.name}</span>
          <IconUpDown />
        </>
      }
      items={session.spaces.map(({ id, name, frozen }) => ({
        id,
        label: name,
        note: frozen ? "Dibekukan" : undefined,
        icon: <Mark name={name} />,
        checked: id === space.id,
        onSelect: () => {
          if (id !== space.id) open(id);
        },
      }))}
    />
  );
}
