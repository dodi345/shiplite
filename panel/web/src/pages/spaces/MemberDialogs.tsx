import { useCallback, useState } from "react";
import {
  type AddedMember,
  addSpaceMember,
  api,
  type DoorsView,
  removeSpaceMember,
  type SetupCode,
  type SpaceMember,
  type SpaceView,
} from "../../api";
import { dateTime } from "../../format";
import {
  invitationText,
  type LeaveChoice,
  leaveChoices,
  panelAddress,
} from "../../lib/space-words";
import { Field, Notice } from "../../ui/controls";
import { CopyButton } from "../../ui/copy";
import { Dialog } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { BAD_USERNAME, USERNAME } from "../settings/Users";

/** A code for a new member. It is shown once, and exists only in the state of the page. */
export type Invited = { space: string; username: string; setup: SetupCode };

/** The code, a message with everything the new member needs, and what the manager still has to do. */
export function Invitation({ space, username, setup: { code, expiresAt } }: Invited) {
  const { data: doors } = useLive(
    useCallback(() => api<DoorsView>("GET", "/api/doors"), []),
    null,
  );
  const until = dateTime(expiresAt);
  const address = panelAddress(doors, window.location.origin);
  const message = invitationText({ space, username, code, until, address });
  return (
    <>
      <div className="command">
        <code className="setup-code">{code}</code>
        <CopyButton what="Kode" value={code} />
      </div>
      <p className="dim">
        Berlaku untuk satu kali penggunaan, sampai {until}. Kode ini tidak dapat ditampilkan lagi.
        Jika hilang, tambahkan {username} sekali lagi di halaman ruangnya.
      </p>
      <p className="dim">
        Kode sebelumnya untuk {username} tidak berlaku lagi, termasuk undangan ke ruang lain.
        Setelah akunnya dibuat, tambahkan {username} ke ruang tersebut.
      </p>
      <div className="invite-head">
        <h3>Pesan untuk {username}</h3>
        <CopyButton what="Pesan" value={message} />
      </div>
      <pre className="log-wrap invite">{message}</pre>
      {doors?.access != null && (
        <Notice status="warn" title="Cloudflare Access sedang aktif">
          Izinkan juga email {username} di Cloudflare. Tanpa itu, halaman panel tidak dapat dibuka.
        </Notice>
      )}
    </>
  );
}

export function InvitationDialog({ invited, onClose }: { invited: Invited; onClose: () => void }) {
  return (
    <Dialog
      title={`Kode untuk ${invited.username}`}
      keepOpen
      onClose={onClose}
      actions={
        <button type="button" className="btn go" onClick={onClose}>
          Sudah saya salin
        </button>
      }
    >
      <Invitation {...invited} />
    </Dialog>
  );
}

const ROLES = [
  {
    role: "member",
    title: "Anggota",
    text: "Hanya melihat dan mengurus ruang ini.",
  },
  {
    role: "manager",
    title: "Pengelola server",
    text: "Juga mengurus ruang, jatah, runtime, dan akses panel.",
  },
] as const;

export function AddMemberDialog({
  space,
  onAdded,
  onClose,
}: {
  space: SpaceView;
  /** `username` = as typed. */
  onAdded: (added: AddedMember, username: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [role, setRole] = useState<SpaceMember["role"]>("member");
  const username = name.trim();
  return (
    <FormDialog
      title="Tambah anggota"
      text="Semua anggota memiliki kuasa yang sama di ruang ini."
      action="Tambahkan"
      code
      hold
      check={() => {
        if (!USERNAME.test(username)) throw new FieldProblem("username", BAD_USERNAME);
        if (
          space.members.some((member) => member.username.toLowerCase() === username.toLowerCase())
        )
          throw new FieldProblem("username", `${username} sudah menjadi anggota ruang ini.`);
      }}
      run={async ({ code }) => {
        // An existing account keeps its role unless it is made a manager here.
        const change = role === "manager" ? { role } : {};
        onAdded(await addSpaceMember(space.id, { username, ...change, code }), username);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <Field
            label="Nama pengguna"
            hint="Yang sudah memiliki akun langsung mendapat akses. Yang belum mendapat kode sekali pakai."
          >
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={32}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("username")}
            />
          </Field>
          <fieldset className="app-choice">
            <legend className="sr-only">Peran</legend>
            {ROLES.map((item) => (
              <label key={item.role} className="c">
                <input
                  type="radio"
                  name="role"
                  checked={role === item.role}
                  onChange={() => setRole(item.role)}
                />
                <span>
                  {item.title}
                  <small>{item.text}</small>
                </span>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </FormDialog>
  );
}

/** Takes someone out. The last member cannot just go: something has to happen to the space. */
export function LeaveDialog({
  space,
  member,
  others,
  onLeaving,
  onLeft,
  onRemoveSpace,
  onClose,
}: {
  space: SpaceView;
  member: SpaceMember;
  /** Other spaces that could take the apps. */
  others: number;
  /** Before the request, and `false` when it failed. */
  onLeaving: (leaving: boolean) => void;
  /** `choice` null = other members remain. */
  onLeft: (member: SpaceMember, choice: LeaveChoice["id"] | null) => void;
  onRemoveSpace: () => void;
  onClose: () => void;
}) {
  const { username } = member;
  const last = space.members.length === 1;
  const [choice, setChoice] = useState<LeaveChoice["id"]>("freeze");
  const { begin } = useJob();
  const removes = last && choice === "remove";
  const freezes = last && !space.frozen;
  return (
    <FormDialog
      title={`Keluarkan ${username}?`}
      text={
        last
          ? `${username} adalah anggota terakhir ${space.name}. Pilih apa yang terjadi dengan ruangnya.`
          : `${username} langsung kehilangan akses ke ${space.name}. Aplikasi dan datanya tetap.`
      }
      action={removes ? "Lanjutkan" : freezes ? "Bekukan dan keluarkan" : "Keluarkan"}
      danger={!removes}
      code={!removes}
      run={async ({ code }) => {
        // After this dialog is gone: it would close the next one too.
        if (removes) return void setTimeout(onRemoveSpace);
        onLeaving(true);
        try {
          const request = removeSpaceMember(space.id, member.id, { freeze: freezes, code });
          if (freezes)
            await begin(
              request.then(({ job }) => {
                if (job === null) throw new Error("Ruang tidak dibekukan. Muat ulang halaman ini.");
                return { job };
              }),
            );
          else await request;
        } catch (error) {
          onLeaving(false);
          throw error;
        }
        onLeft(member, last ? choice : null);
      }}
      onClose={onClose}
    >
      {() =>
        last ? (
          <fieldset className="app-choice">
            <legend className="sr-only">Yang terjadi dengan ruang ini</legend>
            {leaveChoices(space, others).map(({ id, title, text }) => (
              <label key={id} className="c">
                <input
                  type="radio"
                  name="choice"
                  checked={choice === id}
                  onChange={() => setChoice(id)}
                />
                <span>
                  {title}
                  <small>{text}</small>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <p className="space-note">
            Sambungan ruang ini mungkin memakai akun {username}. Setelah ini, anggota yang tersisa
            perlu memeriksa Sambungan dan mengganti kunci yang diketahui {username}.
          </p>
        )
      }
    </FormDialog>
  );
}
