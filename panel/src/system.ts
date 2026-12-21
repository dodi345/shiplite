import { existsSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";

// Statistik server dari /proc dan statfs (tanpa hak root).

export type ServerStats = {
  hostname: string;
  cpus: number;
  load: [number, number, number];
  uptimeSeconds: number;
  memory: { totalBytes: number; availableBytes: number };
  swap: { totalBytes: number; freeBytes: number };
  disk: { totalBytes: number; availableBytes: number };
  updatesPending: number | null;
  rebootRequired: boolean;
};

export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (match) out[match[1] as string] = Number(match[2]) * 1024;
  }
  return out;
}

/** "12 updates can be applied immediately." (update-notifier Ubuntu) → 12. */
export function parseUpdates(text: string): number | null {
  const match = /(\d+) (?:updates?|pembaruan) can be applied/i.exec(text) ?? /^(\d+) /m.exec(text);
  return match ? Number(match[1]) : null;
}

export type SystemReader = () => ServerStats;

export function readServerStats(): ServerStats {
  const mem = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
  const [l1 = 0, l5 = 0, l15 = 0] = readFileSync("/proc/loadavg", "utf8").split(" ").map(Number);
  const disk = statfsSync("/");
  let updatesPending: number | null = null;
  try {
    updatesPending = parseUpdates(
      readFileSync("/var/lib/update-notifier/updates-available", "utf8"),
    );
  } catch {
    updatesPending = null;
  }
  return {
    hostname: os.hostname(),
    cpus: os.cpus().length,
    load: [l1, l5, l15],
    uptimeSeconds: Math.round(os.uptime()),
    memory: { totalBytes: mem.MemTotal ?? 0, availableBytes: mem.MemAvailable ?? 0 },
    swap: { totalBytes: mem.SwapTotal ?? 0, freeBytes: mem.SwapFree ?? 0 },
    disk: { totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize },
    updatesPending,
    rebootRequired: existsSync("/var/run/reboot-required"),
  };
}
