import { describe, expect, it } from "vitest";
import type { AppCertificates } from "../../web/src/api";
import { certificateStage, isRecentDeploy, mayAskAgain } from "../../web/src/lib/certificates";

const of = (...states: ("ready" | "waiting" | "failed")[]): AppCertificates => ({
  domains: states.map((state, i) => ({
    domain: `d${i}.example.com`,
    state,
    reason: state === "failed" ? "Sertifikat belum terbit." : null,
  })),
});

describe("the certificates of an app", () => {
  it("is ready only when every domain is", () => {
    expect(certificateStage(of("ready", "ready"))).toEqual({ stage: "ready" });
    expect(certificateStage(of("ready", "waiting"))).toEqual({ stage: "waiting" });
    // There is still something to wait for.
    expect(certificateStage(of("failed", "waiting"))).toEqual({ stage: "waiting" });
    expect(certificateStage(of("ready", "failed"))).toEqual({
      stage: "failed",
      domains: ["d1.example.com"],
      reason: "Sertifikat belum terbit.",
    });
    // Not known is not ready.
    expect(certificateStage(null)).toEqual({ stage: "unknown" });
    expect(certificateStage(of())).toEqual({ stage: "unknown" });
  });

  it("is a question only shortly after a deployment", () => {
    const now = Date.parse("2026-12-25T10:00:00Z");
    expect(isRecentDeploy("2026-12-25T09:50:00Z", now)).toBe(true);
    expect(isRecentDeploy("2026-12-25T09:30:00Z", now)).toBe(false);
    // The clock of this computer may be behind that of the server.
    expect(isRecentDeploy("2026-12-25T10:02:00Z", now)).toBe(true);
    expect(isRecentDeploy(undefined, now)).toBe(false);
  });

  it("stops asking after five failures in a row, such as from an engine that does not know it", () => {
    const failed = { stage: "unknown" } as const;
    expect(mayAskAgain(failed, 4)).toBe(true);
    expect(mayAskAgain(failed, 5)).toBe(false);
    expect(mayAskAgain({ stage: "waiting" }, 0)).toBe(true);
    expect(mayAskAgain({ stage: "ready" }, 0)).toBe(false);
    expect(mayAskAgain({ stage: "failed", domains: ["a.example.com"], reason: "" }, 0)).toBe(false);
  });
});
