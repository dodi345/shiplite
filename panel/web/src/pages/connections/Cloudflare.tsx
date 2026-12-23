import { useState } from "react";
import { Link } from "react-router";
import { getConnections, setupDns } from "../../api";
import { connectionWords } from "../../lib/connection-words";
import { joinWords } from "../../lib/runtime-rules";
import { useToast } from "../../toast";
import { Card, Crumb, Field, PageHead } from "../../ui/controls";
import { FieldProblem, FormDialog } from "../../ui/form-dialog";
import { useLive } from "../app/use-live";
import { RetryNotice } from "../Backups";
import { RemoveButton, TestButton, useAccounts } from "./account";
import { CloudflareGuide } from "./Guide";
import { ConnectionRow } from "./Row";

export function CloudflarePage() {
  const { data, error, reload } = useLive(getConnections, null);
  const { test, remove, ended, reasonOf } = useAccounts(reload);
  const [editing, setEditing] = useState(false);
  const row = data?.cloudflare;
  const connected = row !== undefined && row.state !== "none";
  return (
    <div className="wiz">
      <Crumb to="/connections/domains" label="Sambungan" current="Cloudflare DNS" />
      <PageHead
        title="Cloudflare DNS"
        text="Catatan DNS untuk domain aplikasi Anda dibuat dan diperbarui otomatis."
        actions={
          connected && (
            <Link className="btn" to="/domains">
              Lihat domain
            </Link>
          )
        }
      />
      {!connected && ended}
      {error !== null && (
        <RetryNotice title="Sambungan tidak dapat dibaca" reason={error} onRetry={reload} />
      )}
      {!data && error === null && <p className="page-state">Memuat…</p>}
      {connected && (
        <Card>
          <ul className="list">
            <ConnectionRow
              mark="cloudflare"
              name="Token API"
              words={connectionWords("cloudflare", row, reasonOf("cloudflare", row.lastTest))}
            >
              <TestButton kind="cloudflare" onTest={test} />
              <RemoveButton kind="cloudflare" onRemove={remove} />
            </ConnectionRow>
          </ul>
        </Card>
      )}
      {data && (
        <Card
          title={connected ? "Ganti token" : "Buat token di Cloudflare"}
          text="Token ini hanya dapat membaca zona dan mengubah DNS pada domain yang Anda pilih."
          footer={
            <>
              <span>
                {connected
                  ? "Token yang tersimpan tidak pernah ditampilkan lagi."
                  : "Domain di luar Cloudflare tetap dapat diatur manual."}
              </span>
              <button
                type="button"
                className={connected ? "btn" : "btn go"}
                onClick={() => setEditing(true)}
              >
                {connected ? "Ganti token" : "Hubungkan Cloudflare"}
              </button>
            </>
          }
          pad
        >
          <CloudflareGuide />
        </Card>
      )}
      {editing && (
        <TokenDialog replace={connected} onClose={() => setEditing(false)} onSaved={reload} />
      )}
    </div>
  );
}

function TokenDialog({
  replace,
  onClose,
  onSaved,
}: {
  replace: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [token, setToken] = useState("");
  const [originIp, setOriginIp] = useState("");
  const toast = useToast();
  return (
    <FormDialog
      title={replace ? "Ganti token Cloudflare" : "Hubungkan Cloudflare"}
      text="Token diuji di Cloudflare lebih dahulu. Jika ujinya gagal, tidak ada yang berubah."
      action="Uji dan simpan"
      busyText="Menguji token di Cloudflare…"
      code
      check={() => {
        if (!/^\S+$/.test(token.trim())) throw new FieldProblem("token", "Isi token Cloudflare.");
      }}
      run={async ({ code }) => {
        const { zones } = await setupDns({
          token: token.trim(),
          originIp: originIp.trim() || null,
          code,
        });
        toast.show({
          tone: "ok",
          title: "Token Cloudflare tersimpan",
          description: `Terhubung dengan ${joinWords(zones.map(({ name }) => name))}.`,
        });
        onSaved();
      }}
      onClose={onClose}
    >
      {(field) => (
        <>
          <Field label="Token API">
            <input
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              {...field("token")}
            />
          </Field>
          <Field
            label="Alamat IP server ini"
            hint={
              replace
                ? "Kosongkan untuk tetap memakai alamat yang tersimpan."
                : "Kosongkan untuk dideteksi otomatis."
            }
          >
            <input
              value={originIp}
              onChange={(event) => setOriginIp(event.target.value)}
              placeholder="203.0.113.10"
              autoComplete="off"
              spellCheck={false}
              {...field("originIp")}
            />
          </Field>
        </>
      )}
    </FormDialog>
  );
}
