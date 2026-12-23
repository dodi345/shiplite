import { useCallback } from "react";
import type { AppType, Runtime } from "../api";
import { changeRuntime, getRuntimes, getSpaces } from "../api";
import { langLabel } from "../format";
import { appsText, joinWords, runtimeActions } from "../lib/runtime-rules";
import { restartsText } from "../lib/space-words";
import { useSession } from "../session";
import { Card, Empty, LangMark, PageHead } from "../ui/controls";
import { useConfirm } from "../ui/dialog";
import { JobButton, useJob, useJobsEnded } from "../ui/jobs";
import { useLive } from "./app/use-live";
import { RetryNotice } from "./Backups";

type Spec = Pick<Runtime, "lang" | "version">;

/** Sama dengan runtimeLabel di engine, supaya cocok dengan `target` pekerjaannya. */
const nameOf = ({ lang, version }: Spec) => {
  const name = lang === "go" ? "Go" : langLabel({ type: lang });
  return version === null ? name : `${name} ${version}`;
};
const markOf = (lang: string): AppType => (lang === "go" ? "binary" : (lang as AppType));
const keyOf = ({ lang, version }: Spec) => `${lang}:${version}`;

export function RuntimesPage() {
  const { begin, jobs } = useJob();
  const confirm = useConfirm();
  const { data, error, loading, reload } = useLive(getRuntimes, null);
  const { shared } = useSession().session;
  // The update restarts apps of others too: say of which spaces before it is agreed to.
  const { data: list, reload: reloadSpaces } = useLive(
    useCallback(() => (shared ? getSpaces() : Promise.resolve(null)), [shared]),
    null,
  );
  useJobsEnded(() => {
    reload();
    reloadSpaces();
  });

  const installed = data?.installed ?? [];
  const available = (data?.available ?? []).filter(
    (item) => !installed.some((have) => keyOf(have) === keyOf(item)),
  );

  const update = (runtime: Runtime, to: string) => {
    const { lang, version, full, apps } = runtime;
    const restarted = apps.filter((app) => !app.endsWith(" (sebelumnya)"));
    const back = `versi ${full}`;
    confirm({
      title: `Perbarui ${nameOf(runtime)} ke ${to}?`,
      text: [
        restarted.length > 0
          ? `${
              list
                ? restartsText(restarted, list.spaces)
                : `Aplikasi berikut dimulai ulang satu per satu: ${joinWords(restarted)}.`
            } Jika salah satunya gagal, semua dikembalikan ke ${back}.`
          : "Tidak ada aplikasi yang perlu dimulai ulang.",
        list && restarted.length > 0 ? "Ruang yang terkena mendapat pemberitahuan." : "",
        // Panel sendiri memakai Node.
        lang === "node" ? "Panel dapat terputus selama beberapa detik." : "",
      ]
        .filter(Boolean)
        .join(" "),
      action: "Perbarui",
      run: async () => {
        await begin(changeRuntime("update", lang, version));
      },
    });
  };
  const remove = (runtime: Runtime) =>
    confirm({
      title: `Hapus ${nameOf(runtime)}?`,
      text: "Tidak ada aplikasi yang menggunakannya. Runtime dapat dipasang kembali kapan saja.",
      action: "Hapus",
      danger: true,
      run: async () => {
        await begin(changeRuntime("remove", runtime.lang, runtime.version));
      },
    });

  return (
    <>
      <PageHead
        title="Runtime"
        text="Bahasa pemrograman yang tersedia untuk aplikasi di server ini."
      />
      {error !== null && (
        <RetryNotice title="Daftar runtime tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && loading && <p className="page-state">Memuat…</p>}
      {data && (
        <>
          <Card title="Terpasang">
            {installed.length === 0 ? (
              <Empty title="Belum ada runtime">
                {available.length > 0
                  ? "Pilih bahasa yang dibutuhkan aplikasi Anda di bawah ini, lalu pasang."
                  : "Daftar pilihannya juga kosong. Perbarui Shiplite, lalu buka lagi halaman ini."}
              </Empty>
            ) : (
              <ul className="list">
                {installed.map((runtime) => {
                  const { update: to, remove: removable, notes } = runtimeActions(runtime);
                  return (
                    <li key={keyOf(runtime)}>
                      <LangMark type={markOf(runtime.lang)} />
                      <div>
                        <strong>{nameOf(runtime)}</strong>
                        <p className="dim">
                          {runtime.full !== null && `Versi ${runtime.full}, `}
                          {runtime.full === null
                            ? sentenceCase(appsText(runtime.apps))
                            : appsText(runtime.apps)}
                        </p>
                        {notes.map((note) => (
                          <p key={note} className="dim sm-t">
                            {note}
                          </p>
                        ))}
                      </div>
                      <div className="acts">
                        {to !== null && (
                          <button
                            type="button"
                            className="btn sm"
                            disabled={jobs.length > 0}
                            onClick={() => update(runtime, to)}
                          >
                            Perbarui ke {to}
                          </button>
                        )}
                        {removable && (
                          <button
                            type="button"
                            className="btn sm risk"
                            disabled={jobs.length > 0}
                            aria-label={`Hapus ${nameOf(runtime)}`}
                            onClick={() => remove(runtime)}
                          >
                            Hapus
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
          {available.length > 0 && (
            <Card
              title="Tersedia untuk dipasang"
              text="Versi yang disediakan oleh Shiplite yang terpasang di server ini."
            >
              <ul className="list">
                {available.map((item) => (
                  <li key={keyOf(item)}>
                    <LangMark type={markOf(item.lang)} />
                    <div>
                      <strong>{nameOf(item)}</strong>
                    </div>
                    <JobButton
                      type="runtime-add"
                      target={nameOf(item)}
                      start={() => changeRuntime("add", item.lang, item.version)}
                      what={nameOf(item)}
                    >
                      Pasang
                    </JobButton>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </>
  );
}

const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
