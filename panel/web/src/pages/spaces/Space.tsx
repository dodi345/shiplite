import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  allowSpaceDomain,
  changeSpace,
  disallowSpaceDomain,
  getSpaces,
  type JobView,
  renameSpace,
  type SpaceApp,
  type SpaceMember,
  type SpaceView,
} from "../../api";
import { ago, bytes, percent } from "../../format";
import { jobEnd } from "../../lib/job-result";
import { findRunning } from "../../lib/job-watch";
import type { ExpectedLoss } from "../../lib/space";
import {
  appState,
  freezeWaits,
  leftText,
  spaceNameProblem,
  spaceState,
  unattended,
} from "../../lib/space-words";
import { quotaWords, restartEffect } from "../../lib/usage";
import { useSession } from "../../session";
import { useToast } from "../../toast";
import { Card, Crumb, Empty, Field, Meter, Notice, PageHead, Pill } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useJob } from "../../ui/jobs";
import { type Column, RowLink, Table } from "../../ui/table";
import { FinishDialog, MoveDialog } from "../app/MoveApp";
import { RetryNotice } from "../Backups";
import { type Measured, Quota, useCpu } from "../Usage";
import { AddMemberDialog, InvitationDialog, type Invited, LeaveDialog } from "./MemberDialogs";
import { QuotaDialog } from "./Quota";
import { RemoveSpaceDialog } from "./RemoveSpace";
import { type Listed, useSpaces } from "./use-spaces";

const MAIN = "main";
const MB = 1024 ** 2;

/** One dialog at a time. */
type Open =
  | { is: "rename" | "quota" | "domain" | "add" | "remove" }
  | { is: "invited"; invited: Invited }
  | { is: "leave"; member: SpaceMember }
  | { is: "move" | "finish"; app: string };

export type Left = {
  space: string;
  /** Who did it: nobody else who signs in here later sees it. */
  by: string;
  title: string;
  text: string;
};

/**
 * onSpaces: the spaces of this session may have changed. `left` is kept above this page, because someone who takes
 * themselves out of the active space gets a new page. So does who removes the active space: see ExpectedLoss.
 */
type PageProps = {
  onSpaces: () => Promise<void>;
  left: Left | null;
  onLeft: (left: Left | null) => void;
  onExpectLoss: (loss: ExpectedLoss | null) => void;
};
export function SpacePage(props: PageProps) {
  const { shared } = useSession().session;
  const { id } = useParams();
  const { data, error, reload } = useSpaces();
  const space = data?.spaces.find((item) => item.id === id);
  if (data && space)
    return (
      <Shown
        // Dialogs and notices are of one space.
        key={space.id}
        space={space}
        list={data}
        problem={error}
        reload={reload}
        {...props}
      />
    );
  return (
    <>
      <PageHead title="Ruang" />
      {error !== null && (
        <RetryNotice title="Ruang tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {data && (
        <Card>
          <Empty
            title="Ruang tidak ditemukan"
            action={
              <Link className="btn" to={shared ? "/spaces" : "/settings/users"}>
                {shared ? "Lihat semua ruang" : "Buka Pengguna"}
              </Link>
            }
          >
            Ruang ini mungkin sudah dihapus.
          </Empty>
        </Card>
      )}
    </>
  );
}

function Shown({
  space,
  list,
  problem,
  reload,
  onSpaces,
  left,
  onLeft,
  onExpectLoss,
}: PageProps & {
  space: SpaceView;
  list: Listed;
  problem: string | null;
  reload: () => void;
}) {
  const { id, name, frozen } = space;
  const { session, space: active } = useSession();
  const [open, setOpen] = useState<Open | null>(null);
  /** A removal that ended without removing the space. */
  const [stopped, setStopped] = useState<JobView | null>(null);
  const { begin, jobs } = useJob();
  const confirm = useConfirm();
  const toast = useToast();
  const navigate = useNavigate();
  const close = () => setOpen(null);
  const changed = () => {
    reload();
    onSpaces();
  };
  const mine = session.spaces.some((own) => own.id === id);
  const state = spaceState(space, list.server);
  const waiting = space.usage?.pendingRestart.length ?? 0;
  const targets = list.spaces.filter((other) => other.id !== id && !other.frozen);

  const freeze = () =>
    confirm({
      title: `Bekukan ${name}?`,
      text: "Semua aplikasinya berhenti dan situsnya tidak dapat dibuka. Deployment ditolak. Data dan cadangan tetap tersimpan, dan ruang dapat dicairkan kapan saja.",
      action: "Bekukan ruang",
      danger: true,
      code: true,
      run: async ({ code }) => {
        await begin(changeSpace(id, "freeze", code), onSpaces);
      },
    });
  const unfreeze = () =>
    confirm({
      title: `Cairkan ${name}?`,
      text: "Aplikasi yang tadinya berjalan dinyalakan kembali, dan deployment diterima lagi.",
      action: "Cairkan ruang",
      code: true,
      run: async ({ code }) => {
        await begin(changeSpace(id, "unfreeze", code), onSpaces);
      },
    });
  const withdraw = (domain: string) =>
    confirm({
      title: `Cabut izin ${domain}?`,
      text: `${name} tidak lagi dapat memakai domain ini pada deployment berikutnya.`,
      action: "Cabut izin",
      code: true,
      run: async ({ code }) => {
        await disallowSpaceDomain(id, domain, code);
        toast.show({ tone: "ok", title: `Izin ${domain} telah dicabut` });
        reload();
      },
    });
  /** Is this page of this space still open? A removal can end long after the manager has gone elsewhere. */
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);
  /** The page is drawn again as soon as the active space is lost, and a message shown before that is gone with it. */
  const expectLoss = (title: string | null) => {
    if (active?.id === id) onExpectLoss({ by: session.username, space: id, title });
  };
  const gone = `Ruang ${name} telah dihapus`;
  const removed = (job: JobView) => {
    if (job.status !== "ok") {
      onExpectLoss(null);
      onSpaces();
      setStopped(job);
      // The notice on this page says it, if the page is still open.
      return onPage.current;
    }
    if (active?.id !== id) toast.show({ tone: "ok", title: gone });
    // The panel notices that a space is gone when it reads the list; the session is right only after that.
    // What was expected stays until the session shows the loss: reading it may fail now and work later.
    getSpaces()
      .catch(() => {})
      .then(onSpaces);
    if (window.location.pathname === `/spaces/${id}`)
      // With one space left there is no page about spaces any more.
      navigate(list.spaces.length > 2 ? "/spaces" : "/settings/users");
    return true;
  };

  return (
    <>
      <Crumb to="/spaces" label="Ruang" current={name} />
      <PageHead
        title={name}
        text={
          mine
            ? undefined
            : "Anda bukan anggota ruang ini, jadi variabel, log, dan data aplikasinya tidak dapat Anda buka."
        }
        actions={
          <button type="button" className="btn" onClick={() => setOpen({ is: "rename" })}>
            Ganti nama
          </button>
        }
      />
      {problem !== null && (
        <RetryNotice
          title="Keadaan ruang tidak dapat diperbarui"
          reason={problem}
          onRetry={reload}
        />
      )}
      {stopped && (
        <Notice
          status="bad"
          title="Penghapusan ruang tidak selesai"
          action={
            <button type="button" className="btn sm" onClick={() => setOpen({ is: "remove" })}>
              Coba lagi
            </button>
          }
        >
          {jobEnd(stopped).description}
        </Notice>
      )}
      {left?.space === id && left.by === session.username && (
        <Notice
          status="warn"
          title={left.title}
          action={
            <button type="button" className="btn sm" onClick={() => onLeft(null)}>
              Mengerti
            </button>
          }
        >
          {left.text}
        </Notice>
      )}
      {frozen && (
        <Notice
          status="off"
          title="Ruang ini dibekukan"
          action={
            <button type="button" className="btn sm" disabled={jobs.length > 0} onClick={unfreeze}>
              Cairkan
            </button>
          }
        >
          Aplikasinya berhenti dan deployment ditolak. Data tetap tersimpan.
        </Notice>
      )}
      {unattended(space) && findRunning(jobs, "space-freeze", name) === null && (
        <Notice
          status="warn"
          title="Ruang ini tidak memiliki anggota"
          action={
            id !== MAIN && (
              <button
                type="button"
                className="btn sm"
                disabled={freezeWaits(jobs, space)}
                onClick={freeze}
              >
                Bekukan
              </button>
            )
          }
        >
          Aplikasinya tetap berjalan, tetapi tidak ada yang mengurusnya.
        </Notice>
      )}
      {state.text !== null && (
        <Notice status={state.status} title={state.label}>
          {state.text}
        </Notice>
      )}
      {waiting > 0 && (
        <Notice
          status="warn"
          title="Perlu dimulai ulang"
          action={
            active?.id === id && (
              <Link className="btn sm" to="/usage">
                Buka Pemakaian
              </Link>
            )
          }
        >
          {waiting} aplikasi {restartEffect(space.limits !== null, true)}
          {!mine && " Anggotanya dapat memulai ulang di halaman Pemakaian."}
        </Notice>
      )}
      <Figures space={space} at={list.at} reload={reload} onEdit={() => setOpen({ is: "quota" })} />
      <Apps
        space={space}
        linked={mine}
        onMove={
          frozen && targets.length > 0 && jobs.length === 0
            ? (app) => setOpen({ is: "move", app })
            : null
        }
        onFinish={!frozen && jobs.length === 0 ? (app) => setOpen({ is: "finish", app }) : null}
      />
      <Members
        space={space}
        me={session.username}
        onAdd={() => setOpen({ is: "add" })}
        onLeave={(member) => setOpen({ is: "leave", member })}
      />
      <Card title="Kelola ruang">
        <ul className="list">
          <Row
            title="Izin domain"
            text="Domain di atas atau di bawah domain ruang lain hanya dapat dipakai dengan izin Anda."
          >
            <button type="button" className="btn sm" onClick={() => setOpen({ is: "domain" })}>
              Izinkan domain
            </button>
          </Row>
          {space.allowedDomains.map((domain) => (
            <li key={domain}>
              <div className="mono">{domain}</div>
              <div className="acts">
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`Cabut izin ${domain}`}
                  onClick={() => withdraw(domain)}
                >
                  Cabut izin
                </button>
              </div>
            </li>
          ))}
          {id !== MAIN && !frozen && (
            <Row
              title="Bekukan"
              text="Menghentikan semua aplikasinya untuk sementara. Data tetap tersimpan."
            >
              <button
                type="button"
                className="btn sm"
                disabled={freezeWaits(jobs, space)}
                onClick={freeze}
              >
                Bekukan
              </button>
            </Row>
          )}
          {id !== MAIN && (
            <Row title="Hapus" text="Menghapus aplikasi, data, dan sambungannya secara permanen.">
              <button
                type="button"
                className="btn sm risk"
                disabled={jobs.length > 0}
                onClick={() => setOpen({ is: "remove" })}
              >
                Hapus ruang
              </button>
            </Row>
          )}
        </ul>
      </Card>

      {open?.is === "rename" && (
        <RenameDialog space={space} list={list} onDone={changed} onClose={close} />
      )}
      {open?.is === "quota" && (
        <QuotaDialog space={space} list={list} onDone={reload} onClose={close} />
      )}
      {open?.is === "domain" && <DomainDialog space={space} onDone={reload} onClose={close} />}
      {open?.is === "add" && (
        <AddMemberDialog
          space={space}
          onAdded={({ user, setup }, username) => {
            changed();
            if (setup === null) {
              toast.show({ tone: "ok", title: `${user?.username ?? username} telah ditambahkan` });
              return;
            }
            // After the dialog that asked for it is gone: it would close this one too.
            const invited = { space: name, username, setup };
            setTimeout(() => setOpen({ is: "invited", invited }));
          }}
          onClose={close}
        />
      )}
      {open?.is === "invited" && <InvitationDialog invited={open.invited} onClose={close} />}
      {open?.is === "leave" && (
        <LeaveDialog
          space={space}
          member={open.member}
          others={targets.length}
          onLeaving={(leaving) => {
            if (open.member.username !== session.username) return;
            if (leaving) expectLoss(null);
            else onExpectLoss(null);
          }}
          onLeft={(member, choice) => {
            const hasOther = list.spaces.some(
              (other) => other.id !== id && other.members.some((user) => user.id === member.id),
            );
            const { title, text } = leftText({
              username: member.username,
              space: name,
              self: member.username === session.username,
              rest: space.members
                .filter((user) => user.id !== member.id)
                .map((user) => user.username),
              choice,
              hasOther,
            });
            if (text === null) toast.show({ tone: "ok", title });
            else onLeft({ space: id, by: session.username, title, text });
            changed();
          }}
          onRemoveSpace={() => setOpen({ is: "remove" })}
          onClose={close}
        />
      )}
      {open?.is === "remove" && (
        <RemoveSpaceDialog
          space={space}
          onRemoving={(removing) => (removing ? expectLoss(gone) : onExpectLoss(null))}
          onEnded={removed}
          onClose={() => {
            setStopped(null);
            close();
          }}
        />
      )}
      {open?.is === "move" && (
        <MoveDialog name={open.app} from={space} targets={targets} onClose={close} />
      )}
      {open?.is === "finish" && <FinishDialog name={open.app} space={space} onClose={close} />}
    </>
  );
}

function Row({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <li>
      <div>
        <strong>{title}</strong>
        <p className="dim">{text}</p>
      </div>
      <div className="acts">{children}</div>
    </li>
  );
}

function Figures({
  space: { usage, limits },
  at,
  reload,
  onEdit,
}: {
  space: SpaceView;
  at: number;
  reload: () => void;
  onEdit: () => void;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `at` changes with every measurement, `usage` with it
  const measured = useMemo<Measured | null>(() => (usage === null ? null : { usage, at }), [at]);
  const cpu = useCpu(measured, reload);
  const words = (kind: "memory" | "disk", used?: number | null, limit?: number) =>
    quotaWords(kind, used ?? null, limit ?? null, "manager");
  const diskAt = usage?.diskAt ?? null;
  return (
    <Card
      title="Pemakaian"
      actions={
        <button type="button" className="btn sm" onClick={onEdit}>
          {limits === null ? "Atur jatah" : "Ubah jatah"}
        </button>
      }
    >
      {usage === null ? (
        <p className="pad dim">
          Pemakaian belum dapat dibaca.
          {limits &&
            ` Jatahnya RAM ${bytes(limits.memoryMb * MB)} dan disk ${bytes(limits.diskMb * MB)}.`}
        </p>
      ) : (
        <div className="stats three">
          <Quota
            label="RAM"
            used={usage.memoryMb}
            limit={limits?.memoryMb ?? null}
            words={words("memory", usage.memoryMb, limits?.memoryMb)}
          >
            Seluruh aplikasi yang berjalan
          </Quota>
          <div>
            <span>CPU</span>
            <strong className="num">
              {cpu !== null ? percent(cpu) : usage.cpuUsec === null ? "-" : "…"}{" "}
              <small>dari 1 CPU</small>
            </strong>
            <Meter value={cpu ?? 0} max={1} label="CPU" tone="cpu" />
            <span className="stat-note">Dibagi rata saat server sibuk</span>
          </div>
          <Quota
            label="Disk"
            used={usage.diskMb}
            limit={limits?.diskMb ?? null}
            words={words("disk", usage.diskMb, limits?.diskMb)}
          >
            {diskAt === null ? "Belum diukur" : `Diukur ${ago(diskAt)}`}
          </Quota>
        </div>
      )}
    </Card>
  );
}

function Apps({
  space: { apps, frozen },
  linked,
  onMove,
  onFinish,
}: {
  space: SpaceView;
  /** The user is a member, so the pages of the apps open. */
  linked: boolean;
  /** null = not possible now. */
  onMove: ((app: string) => void) | null;
  /** Finish an interrupted move into this space; null = not possible now. */
  onFinish: ((app: string) => void) | null;
}) {
  const actionOf = ({ name, movePending }: SpaceApp) => {
    if (movePending && onFinish !== null)
      return { label: "Selesaikan pemindahan", run: () => onFinish(name) };
    return onMove && { label: "Pindahkan", run: () => onMove(name) };
  };
  const columns: Column<SpaceApp>[] = [
    {
      label: "Aplikasi",
      cell: ({ name }) =>
        linked ? (
          <RowLink to={`/apps/${name}`}>{name}</RowLink>
        ) : (
          <strong className="n">{name}</strong>
        ),
    },
    {
      label: "Status",
      cell: (app) => {
        const { status, label } = appState(app, frozen);
        return <Pill status={status}>{label}</Pill>;
      },
    },
    {
      label: "Domain",
      cell: ({ domains }) =>
        domains.length === 0 ? (
          <span className="dim">Belum ada</span>
        ) : (
          <span className="space-domains">
            {domains.map((domain) => (
              <span key={domain}>{domain}</span>
            ))}
          </span>
        ),
    },
    { label: "RAM", kind: "num", cell: ({ memory }) => bytes(memory) },
    ...(apps.every((app) => actionOf(app) === null)
      ? []
      : [
          {
            label: "Tindakan",
            kind: "actions" as const,
            cell: (app: SpaceApp) => {
              const action = actionOf(app);
              return (
                action && (
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`${action.label} ${app.name}`}
                    onClick={action.run}
                  >
                    {action.label}
                  </button>
                )
              );
            },
          },
        ]),
  ];
  return (
    <Card title="Aplikasi">
      {apps.length === 0 ? (
        <p className="pad dim">Belum ada aplikasi di ruang ini.</p>
      ) : (
        <Table label="Aplikasi" columns={columns} rows={apps} rowKey={({ name }) => name} />
      )}
    </Card>
  );
}

function Members({
  space: { id, members },
  me,
  onAdd,
  onLeave,
}: {
  space: SpaceView;
  me: string;
  onAdd: () => void;
  onLeave: (member: SpaceMember) => void;
}) {
  // The main space cannot be frozen or removed, so someone has to stay.
  const stays = id === MAIN && members.length === 1;
  return (
    <Card
      title="Anggota"
      actions={
        <button type="button" className="btn sm" onClick={onAdd}>
          Tambah anggota
        </button>
      }
    >
      {members.length === 0 ? (
        <p className="pad dim">
          Belum ada anggota. Yang sudah diundang tampil di sini setelah menggunakan kodenya.
        </p>
      ) : (
        <ul className="list">
          {members.map((member) => {
            const { username, role } = member;
            return (
              <li key={member.id}>
                <div>
                  <strong>
                    {username} {username === me && <span className="dim">(Anda)</span>}
                  </strong>
                  <p className="dim sm-t">{role === "manager" ? "Pengelola server" : "Anggota"}</p>
                </div>
                {!stays && (
                  <button
                    type="button"
                    className="btn sm risk"
                    aria-label={`Keluarkan ${username}`}
                    onClick={() => onLeave(member)}
                  >
                    Keluarkan
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function RenameDialog({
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
  const [name, setName] = useState(space.name);
  return (
    <FormDialog
      title={`Ganti nama ${space.name}`}
      action="Ganti nama"
      code
      check={() => {
        const problem = spaceNameProblem(
          name,
          list.spaces.filter(({ id }) => id !== space.id),
        );
        if (problem !== null) throw new FieldProblem("name", problem);
      }}
      run={async ({ code }) => {
        await renameSpace(space.id, name.trim(), code);
        onDone();
      }}
      onClose={onClose}
    >
      {(field) => (
        <Field label="Nama ruang">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            autoComplete="off"
            {...field("name")}
          />
        </Field>
      )}
    </FormDialog>
  );
}

function DomainDialog({
  space,
  onDone,
  onClose,
}: {
  space: SpaceView;
  onDone: () => void;
  onClose: () => void;
}) {
  const [domain, setDomain] = useState("");
  const toast = useToast();
  return (
    <FormDialog
      title={`Izinkan domain untuk ${space.name}`}
      text="Contoh: ruang lain memakai example.com, dan ruang ini memerlukan blog.example.com. Izinkan hanya jika pemilik domainnya setuju."
      action="Izinkan"
      code
      check={() => {
        if (!/^[^\s/:]+\.[^\s/:]+$/.test(domain.trim()))
          throw new FieldProblem("domain", "Isi nama domain, misalnya blog.example.com.");
      }}
      run={async ({ code }) => {
        const allowed = await allowSpaceDomain(space.id, domain.trim().toLowerCase(), code);
        toast.show({ tone: "ok", title: `${space.name} dapat memakai ${allowed.domain}` });
        onDone();
      }}
      onClose={onClose}
    >
      {(field) => (
        <Field label="Domain">
          <input
            value={domain}
            onChange={(event) => setDomain(event.target.value)}
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="blog.example.com"
            {...field("domain")}
          />
        </Field>
      )}
    </FormDialog>
  );
}
