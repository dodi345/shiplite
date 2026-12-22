import type { ReactNode } from "react";

/** Link to the provider's site; the panel stays open in this tab. */
export function Outside({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a className={className} href={href} target="_blank" rel="noreferrer">
      {children}
      <span className="sr-only"> (tab baru)</span>
    </a>
  );
}

/** The exact permissions to choose at the provider, with the names used there. */
export function Permissions({ rows }: { rows: [name: string, access: string][] }) {
  return (
    <dl className="facts permissions">
      {rows.map(([name, access]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{access}</dd>
        </div>
      ))}
    </dl>
  );
}

// Button and permission names follow the Cloudflare documentation (read 2026-12-22):
// developers.cloudflare.com/fundamentals/api/get-started/create-token and developers.cloudflare.com/r2/api/tokens.

export function CloudflareGuide() {
  return (
    <ol className="numbered">
      <li>
        Buka{" "}
        <Outside href="https://dash.cloudflare.com/profile/api-tokens">
          Cloudflare › API tokens
        </Outside>
        , pilih <strong>Create token</strong>, lalu beri nama.
      </li>
      <li>
        Di <strong>Policies</strong>, pilih <strong>Start from scratch</strong>, lalu{" "}
        <strong>Start with a Zone policy</strong>.
      </li>
      <li>
        Sebagai cakupannya, pilih hanya zona (domain) yang digunakan aplikasi Anda. Jangan pilih All
        zones.
      </li>
      <li>
        Berikan tiga izin berikut:
        <Permissions
          rows={[
            ["Zone › Zone", "Read"],
            ["Zone › Zone Settings", "Read"],
            ["Zone › DNS", "Edit"],
          ]}
        />
      </li>
      <li>
        Pilih <strong>Continue to summary</strong>, lalu <strong>Create token</strong>, dan salin
        tokennya. Cloudflare hanya menampilkannya sekali.
      </li>
    </ol>
  );
}

export function R2Guide() {
  return (
    <ol className="numbered">
      <li>
        Buka{" "}
        <Outside href="https://dash.cloudflare.com/?to=/:account/r2/overview">
          Cloudflare › R2
        </Outside>{" "}
        dan buat satu bucket khusus untuk cadangan.
      </li>
      <li>
        Di halaman <strong>Overview</strong>, bagian <strong>Account Details</strong>, pilih{" "}
        <strong>Manage</strong> di samping API Tokens, lalu{" "}
        <strong>Create Account API token</strong>.
      </li>
      <li>
        Di <strong>Permissions</strong>, pilih <strong>Object Read &amp; Write</strong>, lalu batasi
        token hanya untuk bucket tadi.
      </li>
      <li>
        Salin <strong>Access Key ID</strong> dan <strong>Secret Access Key</strong> ke halaman ini.
        Cloudflare hanya menampilkannya sekali.
      </li>
      <li>
        Isi endpoint dengan <code>https://&lt;account-id&gt;.r2.cloudflarestorage.com</code>.
      </li>
    </ol>
  );
}
