import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type AccountKind, type GithubStatus, getGithub, startGithub } from "../../api";
import { followed } from "../../format";
import { useToast } from "../../toast";
import { Card, Crumb, Field, Notice, PageHead, Spinner } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";
import { RemoveButton, TestButton, useAccounts } from "./account";
import { Outside, Permissions } from "./Guide";

/** The server reuses one GitHub answer for 5 seconds, so asking more often than this is useless. */
const WAITING_MS = 5_000;
type App = NonNullable<GithubStatus["app"]>;

/** Install page on GitHub; for an installed App, the place to change its repositories. */
const installUrl = ({ url }: App) => `${url}/installations/new`;

/** The state is always read from the server, so a page closed halfway continues from what is really there. */
export function GithubPage() {
  const [everyMs, setEveryMs] = useState(60_000);
  const { data, error, reload } = useLive(getGithub, everyMs);
  const { test, remove, ended } = useAccounts(reload);
  const [starting, setStarting] = useState(false);
  const toast = useToast();
  const state = data?.state;
  const before = useRef(state);
  useEffect(() => {
    setEveryMs(state === "not-installed" ? WAITING_MS : 60_000);
    if (before.current === "not-installed" && state === "ok")
      toast.show({ tone: "ok", title: "GitHub telah terhubung" });
    before.current = state;
  }, [state, toast]);

  return (
    <div className="wiz">
      <Crumb to="/connections" label="Sambungan" current="GitHub" />
      <PageHead
        title="GitHub"
        text="Panel mengisi secret dan membuat pull request di repositori yang Anda pilih."
      />
      {state === "none" && ended}
      {error !== null && (
        <RetryNotice title="Keadaan GitHub tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {state === "none" && <Start onStart={() => setStarting(true)} />}
      {state === "not-installed" && data?.app && (
        <Install app={data.app} onRemove={() => remove("github")} />
      )}
      {(state === "ok" || state === "broken") && data && (
        <>
          {state === "broken" && (
            <Notice status="bad" title="GitHub tidak dapat digunakan">
              {followed(
                data.problem,
                "Jika App sudah dihapus di GitHub, putuskan sambungan ini, lalu hubungkan lagi.",
              )}
            </Notice>
          )}
          <Connected status={data} onTest={test} onRemove={() => remove("github")} />
        </>
      )}
      {starting && <StartDialog onClose={() => setStarting(false)} />}
    </div>
  );
}

function Start({ onStart }: { onStart: () => void }) {
  return (
    <Card
      title="Hubungkan akun GitHub Anda"
      text="Panel memakai GitHub App milik Anda sendiri. Kuncinya hanya disimpan di server ini."
      footer={
        <>
          <span>Tanpa GitHub, secret dan berkas deployment tetap dapat disalin sendiri.</span>
          <button type="button" className="btn go" onClick={onStart}>
            Hubungkan GitHub
          </button>
        </>
      }
      pad
    >
      <ol className="numbered">
        <li>Pilih akun pribadi atau organisasi pemilik repositori Anda.</li>
        <li>
          Di GitHub, pilih <strong>Create GitHub App</strong>. Setelah itu Anda kembali ke panel.
        </li>
        <li>Pasang App tersebut dan pilih repositori yang boleh digunakan.</li>
      </ol>
      <details>
        <summary>Izin yang diminta</summary>
        <Permissions
          rows={[
            ["Contents, Workflows, Pull requests", "Baca dan tulis"],
            ["Secrets", "Baca nama dan tulis"],
            ["Actions, Metadata", "Baca"],
          ]}
        />
        <p className="dim sm-t">Hanya berlaku untuk repositori yang Anda pilih.</p>
      </details>
    </Card>
  );
}

function Install({ app, onRemove }: { app: App; onRemove: () => void }) {
  return (
    <Card
      title="Pasang App dan pilih repositori"
      text={
        <>
          GitHub App <strong>{app.name}</strong> sudah dibuat. Satu langkah lagi di GitHub.
        </>
      }
      footer={
        <>
          <span className="waiting" role="status">
            <Spinner />
            Menunggu pemasangan. Halaman ini diperbarui otomatis.
          </span>
          <div className="acts">
            <RemoveButton kind="github" onRemove={onRemove} />
            <Outside className="btn go" href={installUrl(app)}>
              Pasang di GitHub
            </Outside>
          </div>
        </>
      }
      pad
    >
      <ol className="numbered">
        <li>
          Pilih <strong>Pasang di GitHub</strong>
          {app.owner === null ? "." : `, lalu akun ${app.owner} jika diminta.`}
        </li>
        <li>
          Pilih <strong>Only select repositories</strong>, lalu repositori aplikasi Anda.
        </li>
        <li>
          Pilih <strong>Install</strong>, lalu kembali ke halaman ini.
        </li>
      </ol>
    </Card>
  );
}

function Connected({
  status: { state, app, repos },
  onTest,
  onRemove,
}: {
  status: GithubStatus;
  onTest: (kind: AccountKind) => Promise<void>;
  onRemove: () => void;
}) {
  return (
    <>
      <Card
        title={state === "ok" ? "Terhubung" : "Sambungan saat ini"}
        actions={
          <>
            <TestButton kind="github" onTest={onTest} />
            <RemoveButton kind="github" onRemove={onRemove} />
          </>
        }
        footer={
          state === "ok" &&
          app && (
            <>
              <span>
                {repos === 0
                  ? "Belum ada repositori yang diizinkan. Pilih minimal satu di GitHub."
                  : "Repositori lain dapat ditambahkan kapan saja di GitHub."}
              </span>
              <Outside className="btn sm" href={installUrl(app)}>
                Pilih repositori
              </Outside>
            </>
          )
        }
        pad
      >
        {app && (
          <dl className="facts">
            <div>
              <dt>GitHub App</dt>
              <dd>
                <Outside href={app.url}>{app.name}</Outside>
              </dd>
            </div>
            <div>
              <dt>Akun</dt>
              <dd>{app.owner ?? "Tidak diketahui"}</dd>
            </div>
            {state === "ok" && (
              <div>
                <dt>Repositori yang diizinkan</dt>
                <dd className="num">{repos}</dd>
              </div>
            )}
          </dl>
        )}
      </Card>
      {state === "ok" && repos > 0 && (
        <div className="acts new-end">
          <Link className="btn go" to="/apps/new">
            Tambah aplikasi
          </Link>
        </div>
      )}
    </>
  );
}

/** The same rule as github.ts on the server. */
const OWNER_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

function StartDialog({ onClose }: { onClose: () => void }) {
  const [organization, setOrganization] = useState(false);
  const [owner, setOwner] = useState("");
  return (
    <FormDialog
      title="Hubungkan GitHub"
      text="Pilih akun pemilik repositori Anda. Setelah ini GitHub terbuka di tab ini."
      action="Lanjutkan"
      busyText="Menyiapkan GitHub App…"
      code
      check={() => {
        if (organization && !OWNER_RE.test(owner.trim()))
          throw new FieldProblem(
            "owner",
            "Isi nama organisasi seperti pada alamatnya: github.com/nama-organisasi.",
          );
      }}
      run={async ({ code, signal }) => {
        const { page } = await startGithub(organization ? owner.trim() : null, code);
        // A form page served by the server with its own CSP; not a route of this app.
        if (!signal.aborted) window.location.assign(page);
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <fieldset className="app-choice">
            <legend className="sr-only">Pemilik repositori</legend>
            <label className="c">
              <input
                type="radio"
                name="kind"
                checked={!organization}
                onChange={() => setOrganization(false)}
              />
              <span>Akun pribadi</span>
            </label>
            <label className="c">
              <input
                type="radio"
                name="kind"
                checked={organization}
                onChange={() => setOrganization(true)}
              />
              <span>
                Organisasi <small>Anda harus menjadi pemilik organisasi tersebut.</small>
              </span>
            </label>
          </fieldset>
          {organization && (
            <Field label="Nama organisasi">
              <input
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
                placeholder="nama-organisasi"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                {...field("owner")}
              />
            </Field>
          )}
        </>
      )}
    </FormDialog>
  );
}
