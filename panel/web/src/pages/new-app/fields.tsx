import type { ReactNode } from "react";
import type { AppForm } from "../../lib/manifest";

export type FieldKey = keyof AppForm;
export type Problems = Partial<Record<FieldKey, string>>;

/** Untuk isian yang bukan kalimat: nama, domain, perintah. */
export const PLAIN = { autoComplete: "off", autoCapitalize: "none", spellCheck: false };

/** Atribut bersama setiap isian: `name` dipakai untuk memindahkan fokus, sisanya untuk pembaca layar. */
export const fieldProps = (key: FieldKey, problems: Problems) => ({
  name: key,
  "aria-invalid": problems[key] !== undefined,
  "aria-describedby": problems[key] === undefined ? undefined : `new-${key}`,
});

/** Masalah satu isian, tepat di bawahnya. `children` = jalan keluarnya, misalnya tautan. */
export function Problem({
  field,
  problems,
  children,
}: {
  field: FieldKey;
  problems: Problems;
  children?: ReactNode;
}) {
  if (problems[field] === undefined) return null;
  return (
    <p className="err" id={`new-${field}`}>
      {problems[field]}
      {children}
    </p>
  );
}
