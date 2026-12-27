import { useCallback, useState } from "react";
import { Link } from "react-router";
import { type GithubStatus, getGithub, getRepos, type Repo } from "../../api";
import { ago, sentence } from "../../format";
import { Card, Empty, LogoArt, Notice, Pill } from "../../ui/controls";
import { ACCOUNT_LOGOS } from "../../ui/logos";
import { RowLink } from "../../ui/table";
import { useLive } from "../app/use-live";
import { Outside } from "../connections/Guide";
import { MANUAL_PATH, repoPath } from "./draft";

/** Rows shown at first; the search looks through all of them. */
const SHOWN = 20;

/** Step 1 of a new app: choose its repository, or fill everything in by hand. */
export function RepoStep() {
  const { data, error, reload } = useLive(getGithub, null);
  if (error !== null)
    return (
      <>
        <Failed title="Keadaan GitHub tidak dapat dibaca" reason={error} onRetry={reload} />
        <ByHand />
      </>
    );
  if (!data) return <p className="page-state">Memuat…</p>;
  return data.state === "ok" ? <Repositories app={data.app} /> : <Offer status={data} />;
}

function Failed({
  title,
  reason,
  onRetry,
}: {
  title: string;
  reason: string;
  onRetry: () => void;
}) {
  return (
    <div className="new-gap">
      <Notice
        status="bad"
        title={title}
        action={
          <button type="button" className="btn sm" onClick={onRetry}>
            Coba lagi
          </button>
        }
      >
        {sentence(reason)}
      </Notice>
    </div>
  );
}

const ByHand = () => (
  <div className="acts new-end">
    <p className="dim">Tanpa GitHub, berkas dan secret Anda salin sendiri ke repositori.</p>
    <Link className="btn" to={MANUAL_PATH}>
      Isi manual
    </Link>
  </div>
);

const OFFERS = {
  none: {
    title: "Hubungkan GitHub untuk memulai",
    text: "Pilih repositori, lalu Shiplite mengenali aplikasinya dan menyiapkan deployment. Cukup dilakukan sekali.",
    action: "Hubungkan GitHub",
  },
  "not-installed": {
    title: "Satu langkah lagi di GitHub",
    text: "GitHub App sudah dibuat, tetapi belum dipasang. Pasang dan pilih repositori yang boleh digunakan.",
    action: "Lanjutkan pemasangan",
  },
  broken: {
    title: "GitHub tidak dapat digunakan",
    text: "",
    action: "Periksa sambungan",
  },
};

function Offer({ status: { state, problem } }: { status: GithubStatus }) {
  if (state === "ok") return null;
  const { title, text, action } = OFFERS[state];
  return (
    <Card>
      <div className="empty new-offer">
        <span className="av big" aria-hidden="true">
          <LogoArt logo={ACCOUNT_LOGOS.github} />
        </span>
        <h2>{title}</h2>
        <p>{state === "broken" ? sentence(problem) : text}</p>
        <div className="acts">
          <Link className="btn go" to="/connections/github">
            {action}
          </Link>
          <Link className="btn" to={MANUAL_PATH}>
            Isi manual
          </Link>
        </div>
        <p className="sm-t">
          Dengan cara manual, berkas dan secret Anda salin sendiri ke repositori.
        </p>
      </div>
    </Card>
  );
}

function Repositories({ app }: { app: GithubStatus["app"] }) {
  const { data, error, loading, reload } = useLive(
    useCallback(() => getRepos(), []),
    null,
  );
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const found = (data ?? []).filter(({ fullName }) => fullName.toLowerCase().includes(needle));
  const shown = all ? found : found.slice(0, SHOWN);
  const more = app && (
    <Outside href={`${app.url}/installations/new`}>Pilih repositori di GitHub</Outside>
  );
  return (
    <>
      <Card
        title="Pilih repositori"
        text="Shiplite membaca isinya untuk mengenali jenis aplikasi. Belum ada yang diubah."
        footer={
          data &&
          data.length > 0 && (
            <>
              <span>Repositori tidak ada di daftar? {more}</span>
              <button type="button" className="btn sm" disabled={loading} onClick={reload}>
                Muat ulang
              </button>
            </>
          )
        }
      >
        <div>
          {error !== null && (
            <div className="pad app-key">
              <Failed
                title="Daftar repositori tidak dapat dimuat"
                reason={error}
                onRetry={reload}
              />
            </div>
          )}
          {!data && error === null && <p className="page-state">Memuat…</p>}
          {data?.length === 0 && (
            <Empty
              title="Belum ada repositori yang diizinkan"
              action={
                <div className="acts">
                  {app && (
                    <Outside className="btn go" href={`${app.url}/installations/new`}>
                      Pilih repositori di GitHub
                    </Outside>
                  )}
                  <button type="button" className="btn" disabled={loading} onClick={reload}>
                    Muat ulang
                  </button>
                </div>
              }
            >
              Pilih minimal satu repositori untuk GitHub App Anda, lalu muat ulang daftar ini.
            </Empty>
          )}
          {data && data.length > 0 && (
            <>
              <div className="tools">
                <input
                  type="search"
                  className="search new-search"
                  aria-label="Cari repositori"
                  placeholder="Cari repositori"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              {found.length === 0 ? (
                <Empty title="Tidak ada hasil">
                  Ubah kata kunci, atau izinkan repositorinya di GitHub.
                </Empty>
              ) : (
                <ul className="list new-repos" aria-label="Repositori">
                  {shown.map((repo) => (
                    <Row key={repo.id} repo={repo} />
                  ))}
                </ul>
              )}
              {shown.length < found.length && (
                <div className="pad new-more">
                  <button type="button" className="btn sm" onClick={() => setAll(true)}>
                    Tampilkan {found.length - shown.length} repositori lain
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </Card>
      <ByHand />
    </>
  );
}

function Row({ repo: { id, fullName, private: isPrivate, pushedAt, apps } }: { repo: Repo }) {
  const [owner, name] = fullName.split("/");
  const title = (
    <>
      <span className="dim new-owner">{owner}/</span>
      {name}
    </>
  );
  return (
    <li>
      <div>
        <div className="connection-name">
          <RowLink to={repoPath(id)}>{title}</RowLink>
          {isPrivate && <Pill status="off">Privat</Pill>}
        </div>
        <span className="dim sm-t">
          {pushedAt === null ? "Belum ada push" : `Push terakhir ${ago(pushedAt)}`}
        </span>
      </div>
      {/* Only shows that the row can be chosen: the link in the name covers the whole row. */}
      {apps.length === 0 && (
        <span className="btn sm" aria-hidden="true">
          Pilih
        </span>
      )}
      {apps.length > 0 && (
        <span className="sm-t">
          Dipakai{" "}
          {apps.map((app, i) => (
            <span key={app}>
              {i > 0 && ", "}
              <Link to={`/apps/${app}`}>{app}</Link>
            </span>
          ))}
        </span>
      )}
    </li>
  );
}
