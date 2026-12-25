import { type ReactNode, useState } from "react";
import {
  type DatabaseServiceDetail,
  getDatabaseOverview,
  removeDatabaseService,
  type ServiceEngine,
} from "../../api";
import { bytes, sentence } from "../../format";
import { Card, Pill, type Status } from "../../ui/controls";
import { useConfirm } from "../../ui/dialog";
import { useJob } from "../../ui/jobs";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";
import { capital, ENGINE_LABELS, InstallService, serviceName } from "./parts";

const LABELS: [ServiceEngine, string][] = [
  ["postgres", "PostgreSQL"],
  ["mariadb", "MariaDB (untuk aplikasi MySQL)"],
];

const stateOf = ({ state, running }: DatabaseServiceDetail): [Status, string] =>
  state === "absent"
    ? ["off", "Belum terpasang"]
    : state === "blocked"
      ? ["warn", "Tidak dapat dipasang"]
      : running
        ? ["ok", "Berjalan"]
        : ["bad", "Tidak berjalan"];

/** One service in words: what it is, how much it holds, and its RAM. */
function ServiceRow({
  service,
  children,
}: {
  service: DatabaseServiceDetail;
  children?: ReactNode;
}) {
  const { engine, state, memoryMb, databases, problem } = service;
  const [status, label] = stateOf(service);
  const there = state === "ours" || state === "existing";
  const facts = [
    `${databases} database`,
    memoryMb !== null && `RAM ${bytes(memoryMb * 1024 ** 2)}`,
    state === "existing" && "tidak dipasang oleh Shiplite",
  ].filter(Boolean);
  return (
    <li>
      <div>
        <strong>
          {there ? serviceName(service) : LABELS.find(([value]) => value === engine)?.[1]}
        </strong>
        {there && <p className="dim">{facts.join(", ")}</p>}
        {problem !== null && <p className="dim">{sentence(capital(problem))}</p>}
      </div>
      <Pill status={status}>{label}</Pill>
      {children && <div className="acts">{children}</div>}
    </li>
  );
}

/** For managers, on the Database page: the services of the whole server. */
export function ServicesCard({
  services,
  onChanged,
}: {
  services: DatabaseServiceDetail[];
  onChanged: () => void;
}) {
  const confirm = useConfirm();
  const { begin, jobs } = useJob();
  const [open, setOpen] = useState<ServiceEngine | null>(null);
  const remove = ({ engine }: DatabaseServiceDetail) =>
    confirm({
      title: `Lepas ${ENGINE_LABELS[engine]}?`,
      text: "Tidak ada database di dalamnya. Layanan ini dapat dipasang kembali kapan saja.",
      action: "Lepas layanan",
      danger: true,
      code: true,
      run: async ({ code }) => {
        await begin(removeDatabaseService(engine, code));
      },
    });
  const offered = services.find(({ engine, state }) => engine === open && state === "absent");
  return (
    <Card
      title="Layanan database"
      text="Satu layanan dipakai bersama oleh semua database di server."
    >
      <ul className="list">
        {services.map((service) => (
          <ServiceRow key={service.engine} service={service}>
            {service.state === "absent" ? (
              <button
                type="button"
                className="btn sm"
                aria-expanded={open === service.engine}
                onClick={() => setOpen(open === service.engine ? null : service.engine)}
              >
                {open === service.engine ? "Tutup" : "Pasang"}
                <span className="sr-only"> {ENGINE_LABELS[service.engine]}</span>
              </button>
            ) : service.state === "ours" && service.databases === 0 ? (
              <button
                type="button"
                className="btn sm risk"
                disabled={jobs.length > 0}
                onClick={() => remove(service)}
              >
                Lepas<span className="sr-only"> {ENGINE_LABELS[service.engine]}</span>
              </button>
            ) : null}
          </ServiceRow>
        ))}
      </ul>
      {offered && (
        <div className="pad db-offer">
          <InstallService
            key={offered.engine}
            engine={offered.engine}
            unfinished={offered.problem}
            other={services.some(({ engine, running }) => engine !== offered.engine && running)}
            onInstalled={onChanged}
          />
        </div>
      )}
    </Card>
  );
}

export const useServices = () => useLive(getDatabaseOverview, 60_000);

/** On the page about the server: only what is there, so nothing on a server without databases. */
export function ServerDatabases({
  overview: { data, error, reload },
}: {
  overview: ReturnType<typeof useServices>;
}) {
  const there = data?.services.filter(({ state }) => state === "ours" || state === "existing");
  if (error !== null && !data)
    return (
      <RetryNotice title="Layanan database tidak dapat dibaca" reason={error} onRetry={reload} />
    );
  if (!there || there.length === 0) return null;
  return (
    <Card
      title="Layanan database"
      text="Satu layanan dipakai bersama oleh semua database di server."
    >
      <ul className="list">
        {there.map((service) => (
          <ServiceRow key={service.engine} service={service} />
        ))}
      </ul>
    </Card>
  );
}
