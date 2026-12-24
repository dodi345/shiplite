import { useEffect, useState } from "react";
import {
  createDatabase,
  type DatabaseService,
  type DatabaseView,
  errorText,
  getDatabaseName,
  type ServiceEngine,
} from "../../api";
import { databaseNameProblem, namesVisible } from "../../lib/database-words";
import { useSession } from "../../session";
import { Field } from "../../ui/controls";
import { unlessClosed } from "../../ui/dialog";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { BackupNote } from "./BackupNote";
import { ENGINE_LABELS, ServicePicker, serviceReady } from "./parts";

const LOOK_MS = 400;

/** The name on the server, asked for after the typing stops. `of` = the question it is the answer to. */
type RealName = { of: string; database: string | null; problem: string | null };

export function CreateDialog({
  services,
  onChanged,
  onCreated,
  onClose,
}: {
  services: DatabaseService[];
  /** Something changed while no other page is opened: read the services and the list again. */
  onChanged: () => void;
  onCreated: (database: DatabaseView) => void;
  onClose: () => void;
}) {
  const { session } = useSession();
  const [engine, setEngine] = useState<ServiceEngine>(
    !serviceReady(services, "postgres") && serviceReady(services, "mariadb")
      ? "mariadb"
      : "postgres",
  );
  const [typed, setTyped] = useState("");
  const [real, setReal] = useState<RealName | null>(null);
  const name = typed.trim();
  const question = `${engine} ${name}`;
  const ready = serviceReady(services, engine);
  const product = services.find((service) => service.engine === engine)?.product ?? engine;
  const askable = ready && databaseNameProblem(name) === null;

  useEffect(() => {
    if (!askable) return;
    let alive = true;
    const timer = setTimeout(() => {
      getDatabaseName(engine, name).then(
        ({ database }) => alive && setReal({ of: question, database, problem: null }),
        (error: unknown) =>
          alive && setReal({ of: question, database: null, problem: errorText(error) }),
      );
    }, LOOK_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [askable, engine, name, question]);

  const answer = askable && real?.of === question ? real : null;
  const other = answer?.database && answer.database !== name ? answer.database : null;

  return (
    <FormDialog
      title="Buat database"
      text="Pengguna dan kata sandinya dibuat otomatis."
      action="Buat database"
      busyText="Membuat database…"
      ready={ready}
      check={() => {
        const problem = databaseNameProblem(name);
        if (problem !== null) throw new FieldProblem("name", problem);
      }}
      run={async ({ signal }) => {
        // Taken by someone else meanwhile, or not shown yet: the name is seen before it is used.
        const { database } = await unlessClosed(signal, getDatabaseName(engine, name));
        if (database !== name && database !== other) {
          setReal({ of: question, database, problem: null });
          throw new Error("Nama itu sudah dipakai. Periksa nama yang akan digunakan, lalu ulangi.");
        }
        const made = await createDatabase({ engine, name });
        // Closed meanwhile: whoever closed it stays where they are, and finds it in the list.
        if (signal.aborted) onChanged();
        else onCreated(made.database);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <ServicePicker
            engine={engine}
            onEngine={setEngine}
            services={services}
            manager={session.role === "manager"}
            onInstalled={onChanged}
          />
          <Field label="Nama database">
            <input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder="toko"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              {...field("name")}
            />
          </Field>
          <div role="status">
            {other && (
              <p className="db-note">
                Nama {name} sudah dipakai di server ini. Database dibuat dengan nama{" "}
                <strong>{other}</strong>.
              </p>
            )}
            {answer?.problem && <p className="err">{answer.problem}</p>}
          </div>
          {session.shared && namesVisible(engine, services) && (
            <p className="db-note">
              Nama database {ENGINE_LABELS[product]} terlihat oleh pengguna database lain di server
              ini. Isinya tidak.
            </p>
          )}
          <BackupNote />
        </>
      )}
    </FormDialog>
  );
}
