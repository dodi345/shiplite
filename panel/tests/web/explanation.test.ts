import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import type { AppInfo, Failure, Session } from "../../web/src/api";
import { SessionProvider } from "../../web/src/session";
import { Explanation, ReportDialog } from "../../web/src/ui/explanation";

// Its provider cannot be drawn without a browser.
vi.mock("../../web/src/toast", () => ({ useToast: () => ({}) }));

const app = {
  name: "toko",
  type: "php",
  runtime: null,
  workers: [],
  domains: [],
  current: { release: "r1", sha: "0000000", at: "2026-12-24T08:00:00.000Z" },
  repo: { id: 7, fullName: "contoh/toko" },
} as unknown as AppInfo;
const failure: Failure = {
  id: "f1",
  at: "2026-12-25T08:00:00.000Z",
  source: "github",
  sha: "a1b2c3d4e5f6",
  commitTitle: "Perbarui paket",
  branch: "main",
  known: true,
  title: "Versi PHP tidak cocok",
  text: "Paket itu hanya mendukung PHP 8.4.",
  fix: "Pasang PHP 8.6 di server.",
  action: { kind: "runtime", value: "PHP 8.6", manager: true },
  step: "Pasang paket",
  run: { id: 12, attempt: 1, url: "https://github.com/contoh/toko/actions/runs/12" },
  count: 1,
  evidence: ['<img src=x onerror="alert(1)">', "https://jahat.example.com/klik"],
};
const html = (
  change: Partial<Failure> = {},
  {
    role = "manager",
    ...props
  }: Partial<Parameters<typeof Explanation>[0]> & {
    role?: Session["role"];
  } = {},
) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionProvider, {
        session: {
          username: "budi",
          cfEmail: null,
          entry: "ip",
          doorWarning: null,
          notice: null,
          role,
          spaces: [{ id: "main", name: "Utama", frozen: false }],
          shared: true,
        },
        active: "main",
        onSwitch: () => {},
        // biome-ignore lint/correctness/noChildrenProp: a .ts file has no JSX
        children: createElement(Explanation, {
          failure: { ...failure, ...change },
          app,
          served: true,
          ...props,
        }),
      }),
    ),
  );
const buttons = (text: string) => text.match(/class="btn[^"]*go"/g)?.length ?? 0;

it("says what happened, what to do, and what visitors see, with one main button", () => {
  const text = html();
  for (const part of [
    "Deployment gagal",
    failure.title,
    failure.text,
    "Yang perlu dilakukan",
    failure.fix,
    'href="/runtimes"',
    "Pasang PHP 8.6",
    "Salin laporan",
    "Lihat bukti (2 baris log)",
    "Versi sebelumnya tetap melayani pengunjung.",
  ])
    expect(text, part).toContain(part);
  expect(buttons(text)).toBe(1);
  expect(text).not.toContain("<details open");
  expect(text).not.toContain(" kali");
  expect(html({ count: 3 })).toContain("sudah 3 kali");
});

it("log lines are only text", () => {
  const text = html();
  expect(text).not.toContain("<img");
  expect(text).not.toContain('href="https://jahat');
  expect(text).toContain("&lt;img");
});

it("a member is told who can do it, after the advice and only if that does not say so", () => {
  const who = "Langkah ini hanya dapat dilakukan oleh pengelola server.";
  const member = (change: Partial<Failure> = {}) =>
    html({ run: null, ...change }, { role: "member" });
  const text = member();
  expect(text.indexOf(who)).toBeGreaterThan(text.indexOf(failure.fix));
  expect(text).not.toContain('href="/runtimes"');
  expect(buttons(text)).toBe(0);
  const fix = "Hapus data yang tidak dipakai, atau minta pengelola server menambah jatah.";
  const quota = member({ fix, action: { kind: "disk", value: null, manager: true } });
  expect(quota).toContain(fix);
  expect(quota.match(/pengelola server/g)).toHaveLength(1);
  expect(buttons(quota)).toBe(0);
  expect(html()).not.toContain(who);
});

it("a cause that is in the log of the app: the evidence is that log while its page has none", () => {
  const logs = { action: { kind: "logs", value: null, manager: false } } as Partial<Failure>;
  const first = { app: { ...app, current: null }, served: false };
  expect(html(logs)).toContain('href="/apps/toko/logs"');
  expect(html(logs)).not.toContain("<details open");
  const text = html(logs, first);
  expect(text).not.toContain("/logs");
  expect(text).toContain("<details open");
  expect(buttons(text)).toBe(0);
  // Nothing on the card: then the build is all there is.
  expect(buttons(html({ ...logs, evidence: [] }, first))).toBe(1);
  // One that is over stays closed.
  expect(html(logs, { ...first, compact: true, past: true })).not.toContain("<details open");
});

it("the build can be reached from every card that has one, without opening the evidence", () => {
  const link = 'href="https://github.com/contoh/toko/actions/runs/12"';
  const outside = (text: string) => text.replace(/<details.*?<\/details>/gs, "");
  for (const text of [
    html(),
    html({ evidence: [] }),
    html({}, { compact: true }),
    html({}, { compact: true, past: true }),
    html({ action: { kind: "open-run", value: null, manager: false } }),
  ])
    expect(outside(text).split(link)).toHaveLength(2);
  expect(html({ run: null })).not.toContain("github.com/contoh/toko/actions");
});

it("a cause that is not recognised: the step, and the whole log at GitHub", () => {
  const text = html({ known: false, title: "Penyebabnya belum dikenali", action: null });
  expect(text).toContain("Pasang paket");
  expect(text).toContain('href="https://github.com/contoh/toko/actions/runs/12"');
  expect(buttons(text)).toBe(1);
  expect(
    html({ known: false, action: null, run: { id: 1, attempt: 1, url: "https://example.com/" } }),
  ).not.toContain("https://example.com/");
});

it("without a log there is no evidence to open", () => {
  expect(html({ evidence: [] })).not.toContain("<details");
});

it("one that is over has no advice for now: no button, and nothing about visitors", () => {
  const text = html({}, { compact: true, past: true });
  expect(buttons(text)).toBe(0);
  expect(text).not.toContain("melayani pengunjung");
  expect(text).not.toContain("Yang perlu dilakukan");
  expect(text).toContain("Salin laporan");
});

it("the report is shown before it is copied, with what to look out for", () => {
  const text = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(ReportDialog, { text: "ISI <b>", onClose() {} }),
    ),
  );
  expect(text).toContain("ISI &lt;b&gt;</pre>");
  expect(text).toContain("Rahasia yang dikenal sudah ditutup. Baca isinya sebelum membagikannya");
});
