import { useState } from "react";
import {
  type ServerTotals,
  type SpaceLimits,
  type SpaceUsage,
  type SpaceView,
  saveSpaceLimits,
} from "../../api";
import {
  belowUse,
  type LimitTexts,
  limitTexts,
  quotaWarning,
  readLimits,
  usageText,
} from "../../lib/space-words";
import { useToast } from "../../toast";
import { Field, Notice } from "../../ui/controls";
import { FieldProblem, type FieldProps, FormDialog } from "../../ui/form-dialog";
import type { Listed } from "./use-spaces";

/** RAM and disk of one space. The fields are named `<id>-memory` and `<id>-disk`. */
export function QuotaFields({
  id,
  texts,
  onChange,
  field,
}: {
  id: string;
  texts: LimitTexts;
  onChange: (texts: LimitTexts) => void;
  field: FieldProps;
}) {
  return (
    <div className="quota-pair">
      <Field label="RAM (MB)">
        <input
          value={texts.memory}
          onChange={(event) => onChange({ ...texts, memory: event.target.value })}
          inputMode="numeric"
          autoComplete="off"
          {...field(`${id}-memory`)}
        />
      </Field>
      <Field label="Disk (GB)">
        <input
          value={texts.disk}
          onChange={(event) => onChange({ ...texts, disk: event.target.value })}
          inputMode="decimal"
          autoComplete="off"
          {...field(`${id}-disk`)}
        />
      </Field>
    </div>
  );
}

/** Quota as typed; null = not valid yet, and `quotaWarning` then has nothing to say about it. */
export const typedLimits = (texts: LimitTexts, before: SpaceLimits | null = null) => {
  const read = readLimits(texts, { before });
  return "limits" in read ? read.limits : null;
};

/** Refuses what cannot be read, on its field. */
function checkQuota({ id, limits }: SpaceView, texts: LimitTexts, server: ServerTotals | null) {
  const read = readLimits(texts, { server, before: limits });
  if ("problem" in read) throw new FieldProblem(`${id}-${read.field}`, read.problem);
}

export function QuotaWarning({ warning }: { warning: ReturnType<typeof quotaWarning> }) {
  return (
    warning && (
      <Notice status="warn" title={warning.title}>
        {warning.text}
      </Notice>
    )
  );
}

/** A quota applies at once, so one below the current use stops apps right away. */
export function BelowUse({
  name,
  limits,
  usage,
}: {
  name: string;
  limits: SpaceLimits | null;
  usage: SpaceUsage | null;
}) {
  const text = belowUse(limits, usage);
  return (
    text !== null && (
      <Notice status="bad" title={`Jatah ${name} terlalu kecil`}>
        {text}
      </Notice>
    )
  );
}

export function QuotaDialog({
  space,
  list,
  onDone,
  onClose,
}: {
  space: SpaceView;
  list: Listed;
  onDone: () => void;
  onClose: () => void;
}) {
  const { id, name, limits, usage } = space;
  const [texts, setTexts] = useState(() => limitTexts(limits));
  const toast = useToast();
  const others = list.spaces.filter((other) => other.id !== id).map((other) => other.limits);
  return (
    <FormDialog
      title={`Jatah ${name}`}
      text="Berlaku langsung, tanpa memulai ulang aplikasi. Kosongkan keduanya untuk tanpa batas."
      action="Simpan jatah"
      code
      check={() => checkQuota(space, texts, list.server)}
      run={async ({ code }) => {
        const wanted = typedLimits(texts, limits);
        await saveSpaceLimits({ [id]: wanted }, code);
        const done = wanted === null ? "dihapus" : "disimpan";
        toast.show({ tone: "ok", title: `Jatah ${name} telah ${done}` });
        onDone();
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <QuotaFields id={id} texts={texts} onChange={setTexts} field={field} />
          <p className="space-note">{usageText(usage)}</p>
          <BelowUse name={name} limits={typedLimits(texts, limits)} usage={usage} />
          <QuotaWarning
            warning={quotaWarning([...others, typedLimits(texts, limits)], list.server)}
          />
        </>
      )}
    </FormDialog>
  );
}
