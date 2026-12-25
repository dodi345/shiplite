import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { createSpace, type SpaceLimits } from "../../api";
import { sentence } from "../../format";
import { IconConnections, IconServer, IconShield } from "../../icons";
import { answerLost } from "../../lib/backup-outcome";
import { joinWords } from "../../lib/runtime-rules";
import {
  type LimitTexts,
  limitTexts,
  managersNow,
  NEW_SPACE,
  quotaRequest,
  quotaWarning,
  readLimits,
  spaceNameProblem,
  startTexts,
  suggestFor,
  tooLarge,
  usageText,
} from "../../lib/space-words";
import { useSession } from "../../session";
import { Card, Crumb, Field, Notice, PageHead } from "../../ui/controls";
import type { FieldProps } from "../../ui/form-dialog";
import { FormDialog } from "../../ui/form-dialog";
import { RetryNotice } from "../Backups";
import { BAD_USERNAME, USERNAME } from "../settings/Users";
import { Invitation, type Invited } from "./MemberDialogs";
import { BelowUse, QuotaFields, QuotaWarning, typedLimits } from "./Quota";
import { type Listed, useSpaces } from "./use-spaces";

// "Pakai server ini bersama", and later "Tambah ruang": a space, its first member and optional quotas, stored together with
// one 2FA code. What is typed exists only on this page.

type Step = "trust" | "member" | "invite";
const NAMES: Record<Step, string> = {
  trust: "Sebelum berbagi",
  member: "Ruang dan anggota",
  invite: "Undangan",
};
type Made = {
  id: string;
  name: string;
  username: string;
  /** Quotas of other spaces that were refused, with the reason. */
  refused: { names: string[]; reason: string } | null;
  /** null = the account existed already. */
  invited: Invited | null;
};

/** onSpaces: the server has a space more than this session knows. */
export function ShareServerPage({ onSpaces }: { onSpaces: () => void }) {
  const { shared } = useSession().session;
  // The answer to the first sharing changes `shared` while this page is still open.
  const [first] = useState(!shared);
  const steps: Step[] = first ? ["trust", "member", "invite"] : ["member", "invite"];
  const [step, setStep] = useState<Step>(steps[0] ?? "member");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  /** Nothing is limited unless that is chosen here. */
  const [limited, setLimited] = useState(false);
  const [quotas, setQuotas] = useState<Record<string, LimitTexts>>({});
  const [made, setMade] = useState<Made | null>(null);
  const { data, error, reload } = useSpaces();
  useStepStart(step);

  const at = steps.indexOf(step);
  return (
    <div className="wiz">
      {first ? (
        <Crumb to="/settings/users" label="Pengguna" current="Pakai server ini bersama" />
      ) : (
        <Crumb to="/spaces" label="Ruang" current="Tambah ruang" />
      )}
      <PageHead title={first ? "Pakai server ini bersama" : "Tambah ruang"} />
      <ol className="steps many">
        {steps.map((item, i) => (
          <li
            key={item}
            className={i < at ? "done" : undefined}
            aria-current={item === step ? "step" : undefined}
          >
            <span>{NAMES[item]}</span>
          </li>
        ))}
      </ol>
      <p className="steps-now" aria-hidden="true">
        Langkah {at + 1} dari {steps.length}: {NAMES[step]}
      </p>
      {step === "trust" && (
        <TrustStep
          managers={
            data
              ? managersNow(data)
              : error !== null && "Periksa siapa saja yang menjadi pengelola server."
          }
          onNext={() => setStep("member")}
        />
      )}
      {step === "member" && (
        <MemberStep
          first={first}
          spaces={{ list: data, problem: error, reload }}
          name={name}
          username={username}
          limited={limited}
          quotas={quotas}
          onName={setName}
          onUsername={setUsername}
          onLimited={setLimited}
          onQuotas={setQuotas}
          onBack={first ? () => setStep("trust") : null}
          onMade={(result) => {
            setMade(result);
            setStep("invite");
            onSpaces();
          }}
          onUnsure={() => {
            reload();
            onSpaces();
          }}
        />
      )}
      {step === "invite" && made && <InviteStep made={made} />}
    </div>
  );
}

/** Another step starts at its top, also for a screen reader. */
function useStepStart(step: Step) {
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    document.querySelector("main")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [step]);
}

const TRUST: [typeof IconShield, string][] = [
  [
    IconShield,
    "Sebagai pengelola, Anda secara teknis dapat membuka semua yang ada di server ini, termasuk data dan variabel anggota.",
  ],
  [
    IconServer,
    "Semua orang memakai perangkat dan alamat IP yang sama, jadi gangguan pada server mengenai semuanya.",
  ],
  [
    IconConnections,
    "Setiap anggota memerlukan akun GitHub, Cloudflare, dan penyimpanan cadangan miliknya sendiri.",
  ],
];

function TrustStep({
  managers,
  onNext,
}: {
  /** Who manages the server now, if that needs a look; false = not known yet. */
  managers: string | null | false;
  onNext: () => void;
}) {
  return (
    <>
      <Card
        title="Hanya untuk orang yang saling percaya"
        text="Pastikan calon anggota juga mengetahui tiga hal ini."
      >
        <ul className="list trust">
          {TRUST.map(([Icon, text]) => (
            <li key={text}>
              <span className="av">
                <Icon />
              </span>
              <div>{text}</div>
            </li>
          ))}
        </ul>
      </Card>
      {managers && (
        <div className="new-gap">
          <Notice
            status="warn"
            action={
              <Link className="btn sm" to="/settings/users">
                Ubah peran
              </Link>
            }
          >
            {managers}
          </Notice>
        </div>
      )}
      <End>
        <button type="button" className="btn go" disabled={managers === false} onClick={onNext}>
          {managers === false ? "Memeriksa pengelola server…" : "Lanjutkan"}
        </button>
      </End>
    </>
  );
}

const End = ({ children }: { children: ReactNode }) => (
  <div className="acts new-end">{children}</div>
);

const Back = ({ onClick }: { onClick: () => void }) => (
  <button type="button" className="btn" onClick={onClick}>
    Kembali
  </button>
);

type Problem = { field: string; text: string };

/** One problem at a time, on its field, as in FormDialog. */
function useProblem() {
  const [problem, setProblem] = useState<Problem | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const field = problem && form.current?.elements.namedItem(problem.field);
    if (field instanceof HTMLElement) field.focus();
  }, [problem]);
  const field: FieldProps = (name) => ({
    name,
    readOnly: false,
    "aria-invalid": problem?.field === name,
    "aria-describedby": problem?.field === name ? "share-problem" : undefined,
  });
  /** The message below the group with these fields. */
  const message = (...names: string[]) =>
    problem &&
    names.includes(problem.field) && (
      <p className="err" id="share-problem" role="alert">
        {problem.text}
      </p>
    );
  return { form, field, message, setProblem };
}

function MemberStep({
  first,
  spaces: { list, problem, reload },
  name,
  username,
  limited,
  quotas,
  onName,
  onUsername,
  onLimited,
  onQuotas,
  onBack,
  onMade,
  onUnsure,
}: {
  first: boolean;
  /** `list` null = not read yet; the server then checks the name. */
  spaces: { list: Listed | null; problem: string | null; reload: () => void };
  name: string;
  username: string;
  limited: boolean;
  /** Only what was typed; the rest is as it starts. */
  quotas: Record<string, LimitTexts>;
  onName: (name: string) => void;
  onUsername: (username: string) => void;
  onLimited: (limited: boolean) => void;
  onQuotas: (quotas: Record<string, LimitTexts>) => void;
  onBack: (() => void) | null;
  onMade: (made: Made) => void;
  /** Nobody knows whether the space was made. */
  onUnsure: () => void;
}) {
  const { form, field, message, setProblem } = useProblem();
  const [asking, setAsking] = useState(false);
  const spaces = list?.spaces ?? [];
  const typed = { ...startTexts(spaces, list?.suggested ?? null), ...quotas };
  const wanted = { name: name.trim(), username: username.trim() };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const taken = spaceNameProblem(name, spaces);
    if (taken !== null) return setProblem({ field: "name", text: taken });
    if (!USERNAME.test(wanted.username))
      return setProblem({ field: "username", text: BAD_USERNAME });
    // Without the list there is no field to fill in yet.
    if (limited && list === null) return;
    const wrong = limited ? quotaProblem(typed, list) : null;
    if (wrong !== null) return setProblem(wrong);
    setAsking(true);
  };
  const share = async (code: string) => {
    const quota = quotaRequest(limited, spaces, typed);
    try {
      const { id, limitsProblem, member } = await createSpace({
        name: wanted.name,
        ...quota,
        member: wanted.username,
        code,
      });
      const { setup } = member;
      const names = spaces
        .filter((space) => space.id in (quota.limitsOf ?? {}))
        .map((space) => space.name);
      const refused = limitsProblem === null ? null : { names, reason: sentence(limitsProblem) };
      const invited = setup && { space: wanted.name, username: wanted.username, setup };
      onMade({ id, ...wanted, refused, invited });
    } catch (error) {
      if (!answerLost(error)) throw error;
      onUnsure();
      throw new Error(
        "Jawaban server tidak diterima. Ruang mungkin sudah dibuat. Periksa halaman Ruang sebelum mencoba lagi.",
      );
    }
  };
  const main = spaces[0]?.name ?? "Utama";
  return (
    <>
      <form ref={form} onSubmit={submit} onInput={() => setProblem(null)} noValidate>
        <Card
          title="Ruang dan anggota"
          text={
            first
              ? `Ruang berisi aplikasi dan sambungan satu orang atau satu tim. Aplikasi Anda yang sekarang tetap berjalan di ruang ${main}.`
              : "Ruang berisi aplikasi dan sambungan satu orang atau satu tim."
          }
          pad
        >
          <Field label="Nama ruang" hint="Misalnya nama orang, tim, atau proyeknya.">
            <input
              value={name}
              onChange={(event) => onName(event.target.value)}
              maxLength={40}
              autoComplete="off"
              placeholder="Toko Budi"
              {...field("name")}
            />
          </Field>
          {message("name")}
          <Field
            label="Nama pengguna anggota pertama"
            hint="Dipakai untuk masuk ke panel. Kata sandi dan 2FA dibuat sendiri oleh anggotanya."
          >
            <input
              value={username}
              onChange={(event) => onUsername(event.target.value)}
              maxLength={32}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="budi"
              {...field("username")}
            />
          </Field>
          {message("username")}
        </Card>
        <Card>
          <label className="c quota-switch">
            <input
              type="checkbox"
              checked={limited}
              onChange={(event) => onLimited(event.target.checked)}
            />
            <span>
              Batasi RAM dan disk
              <small>
                Tanpa batas, semua ruang berbagi RAM dan disk server, dan satu ruang dapat
                menghabiskannya. CPU selalu dibagi rata saat server sibuk.
              </small>
            </span>
          </label>
          {limited && list === null && problem === null && <p className="pad dim">Memuat…</p>}
          {limited && list === null && problem !== null && (
            <div className="pad">
              <RetryNotice
                title="Daftar ruang tidak dapat dibaca"
                reason={problem}
                onRetry={reload}
              />
            </div>
          )}
          {limited && list && (
            <Quotas
              name={wanted.name || "Ruang baru"}
              list={list}
              typed={typed}
              onChange={(id, texts) => onQuotas({ ...quotas, [id]: texts })}
              field={field}
              message={message}
            />
          )}
        </Card>
        {limited && list && <QuotaWarnings list={list} typed={typed} />}
        <End>
          {onBack && <Back onClick={onBack} />}
          <button type="submit" className="btn go">
            Buat ruang
          </button>
        </End>
      </form>
      {asking && (
        <FormDialog
          title={`Buat ruang ${wanted.name}?`}
          text={`${wanted.username} menjadi anggota pertamanya. Aplikasi yang sudah berjalan tidak dimulai ulang.`}
          action="Buat ruang"
          busyText="Membuat ruang. Tunggu sebentar, kodenya hanya ditampilkan sekali."
          code
          hold
          run={({ code }) => share(code)}
          onClose={() => setAsking(false)}
        />
      )}
    </>
  );
}

/** The first field that cannot be sent. An existing quota that was not changed is not sent, so it is not refused. */
function quotaProblem(typed: Record<string, LimitTexts>, list: Listed | null): Problem | null {
  for (const { id, limits } of [{ id: NEW_SPACE, limits: null }, ...(list?.spaces ?? [])]) {
    const texts = typed[id];
    const own = limitTexts(limits);
    if (texts === undefined) continue;
    if (id !== NEW_SPACE && texts.memory === own.memory && texts.disk === own.disk) continue;
    const read = readLimits(texts, { server: list?.server, before: limits });
    if ("problem" in read) return { field: `${id}-${read.field}`, text: read.problem };
  }
  return null;
}

function Quotas({
  name,
  list: { spaces, server, suggested },
  typed,
  onChange,
  field,
  message,
}: {
  name: string;
  list: Listed;
  typed: Record<string, LimitTexts>;
  onChange: (id: string, texts: LimitTexts) => void;
  field: FieldProps;
  message: (...names: string[]) => ReactNode;
}) {
  const none = limitTexts(null);
  /** The new one first: it is what this page is about. */
  const rows = [{ id: NEW_SPACE, name, limits: null, usage: null }, ...spaces];
  return (
    <ul className="list quota-list">
      {rows.map(({ id, name: label, limits, usage }) => {
        const texts = typed[id] ?? none;
        const large = tooLarge(limits, server);
        const empty = texts.memory === "" && texts.disk === "";
        const offer = id !== NEW_SPACE && empty ? suggestFor(usage, suggested, server) : null;
        return (
          <li key={id}>
            <fieldset>
              <legend>
                {label} {id === NEW_SPACE && <span className="dim">(baru)</span>}
              </legend>
              <QuotaFields
                id={id}
                texts={texts}
                onChange={(next) => onChange(id, next)}
                field={field}
              />
              {message(`${id}-memory`, `${id}-disk`)}
              {id !== NEW_SPACE && (
                <div className="quota-use">
                  <span className="dim">{usageText(usage)}</span>
                  {offer && (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={`Isi usulan untuk ${label}`}
                      onClick={() => onChange(id, offer)}
                    >
                      Isi usulan
                    </button>
                  )}
                </div>
              )}
              {large !== null && (
                <p className="space-note">Jatah yang tersimpan melebihi server. {large}</p>
              )}
            </fieldset>
          </li>
        );
      })}
    </ul>
  );
}

function QuotaWarnings({
  list: { spaces, server },
  typed,
}: {
  list: Listed;
  typed: Record<string, LimitTexts>;
}) {
  const limitsOf = (id: string, before: SpaceLimits | null = null) =>
    typedLimits(typed[id] ?? limitTexts(before), before);
  const all = [limitsOf(NEW_SPACE), ...spaces.map(({ id, limits }) => limitsOf(id, limits))];
  return (
    <div className="new-gap">
      {spaces.map(({ id, name, limits, usage }) => (
        <BelowUse key={id} name={name} limits={limitsOf(id, limits)} usage={usage} />
      ))}
      <QuotaWarning warning={quotaWarning(all, server)} />
    </div>
  );
}

function InviteStep({ made: { id, name, username, refused, invited } }: { made: Made }) {
  return (
    <>
      {refused && (
        <div className="new-gap">
          <Notice status="warn" title={`Jatah ${joinWords(refused.names)} belum tersimpan`}>
            {refused.reason} Atur kembali di halaman ruangnya.
          </Notice>
        </div>
      )}
      <Card
        title={invited ? `Undang ${username}` : `${username} sudah dapat membuka ${name}`}
        text={
          invited
            ? `Ruang ${name} sudah dibuat. Kirimkan pesan berikut melalui percakapan pribadi.`
            : "Akunnya sudah ada, jadi tidak diperlukan kode. Ruang ini tampil di panelnya."
        }
        pad={invited !== null}
      >
        {invited && <Invitation {...invited} />}
      </Card>
      <End>
        <Link className="btn go" to={`/spaces/${id}`}>
          Buka ruang {name}
        </Link>
      </End>
    </>
  );
}
