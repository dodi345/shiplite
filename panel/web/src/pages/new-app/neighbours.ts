import type { AppInfo } from "../../api";
import { addressOf } from "../../lib/repo-apps";
import type { Neighbour } from "./BuildValues";
import { readDraft } from "./draft";

/** Its address without https://; before the first deployment the one that was filled in here. null = no domain. */
export function siteOf(app: AppInfo): string | null {
  const form = app.current ? null : readDraft(app.name)?.form;
  return addressOf(form ? { domains: form.domain ? [form.domain] : [], paths: form.paths } : app);
}

/** The running parts from the same repository. Before their first deployment only this browser knows their address. */
export function neighboursOf(repo: number, self: string | null, apps: AppInfo[]): Neighbour[] {
  return apps.flatMap((app) => {
    const draft = readDraft(app.name);
    if (app.name === self || (app.repo ?? draft?.repo)?.id !== repo) return [];
    const { form = null } = draft ?? {};
    if ((app.type ?? form?.type ?? "static") === "static") return [];
    const site = siteOf(app);
    const port = app.port ?? draft?.reserved ?? null;
    return [
      {
        name: app.name,
        site: site === null ? null : `https://${site}`,
        local: port === null ? null : `http://127.0.0.1:${port}`,
      },
    ];
  });
}
