import type { Build } from "../../api";
import { durationBetween } from "../../format";
import { githubAddress } from "../../lib/failure-action";
import { Spinner } from "../../ui/controls";
import { Outside } from "../connections/Guide";
import { versionTitle } from "./actions";

/** What GitHub is doing with this commit, and since when. */
export function buildWords({ status, startedAt }: Build, now: number) {
  const since = durationBetween(startedAt, new Date(now).toISOString());
  const title = status === "queued" ? "Menunggu giliran di GitHub" : "Sedang dibangun di GitHub";
  return { title, since: `sudah ${since}` };
}

export function BuildLink({ build }: { build: Build }) {
  const address = githubAddress(build.url);
  return (
    address && (
      <Outside className="btn sm" href={address}>
        Lihat di GitHub
      </Outside>
    )
  );
}

export function Building({ build }: { build: Build }) {
  const { title, since } = buildWords(build, Date.now());
  return (
    <div className="app-failure">
      <div className="alert">
        <span className="tick">
          <Spinner />
        </span>
        <p>
          {/* Only this is read out: the duration changes every minute. */}
          <strong role="status">{title}</strong>
          {versionTitle({ sha: build.sha, title: build.title ?? undefined })}, {since}
        </p>
        <BuildLink build={build} />
      </div>
    </div>
  );
}
