// Freeing disk space on idle desks (#109). A desk keeps its own node_modules and build output between tasks, which
// adds up to gigabytes on a busy floor. A desk that has sat idle longer than settings.trimIdleDesksMin loses them
// (workspace.trimDesk); its next task installs again from the warm npm cache. These are the sweep's pure decisions,
// and what stays when an agent's temp folder is emptied between sessions (#126, workspace.clearMachineTmp).

/** How often the office looks for idle desks to trim. */
export const TRIM_SWEEP_MS = 15 * 60_000;
export const DEFAULT_TRIM_IDLE_MIN = 120;
const MAX_TRIM_IDLE_MIN = 7 * 24 * 60;

/** A desk as the sweep sees it. */
export interface DeskIdle {
  key: string;
  /** Working, preparing, testing or fixing, a live CLI in its terminal, or (the preview desk) a preview running. */
  busy: boolean;
  /** When its current idle stretch began. */
  idleSince: number;
  /** When it was last trimmed; null: not since the office started. */
  trimmedAt: number | null;
}

/**
 * When a desk's idle stretch began: its last session's end or the last time a sweep saw it busy, whichever is later.
 * With neither (it hasn't worked since the office started), the office's start.
 */
export const idleSince = (endedAt: number | null, busyAt: number | null, bootAt: number) => Math.max(endedAt ?? bootAt, busyAt ?? 0);

/** The desks to trim now: idle for longer than `thresholdMin` minutes and not trimmed yet in this idle stretch. 0 = never. */
export function desksToTrim(desks: DeskIdle[], thresholdMin: number, now: number): string[] {
  if (!(thresholdMin > 0)) return [];
  return desks
    .filter((d) => !d.busy && now - d.idleSince > thresholdMin * 60_000 && (d.trimmedAt === null || d.trimmedAt < d.idleSince))
    .map((d) => d.key);
}

/** Clamp the idle time from the settings: whole minutes, 0 (never) to a week; default 120. */
export function clampTrimIdleMin(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_TRIM_IDLE_MIN, n)) : DEFAULT_TRIM_IDLE_MIN;
}

/** "512 bytes", "850 MB", "4.2 GB". */
export function formatBytes(n: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  if (i === 0) return `${Math.round(n)} bytes`;
  return `${v < 9.95 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** The phone message after a sweep that freed something. tmpBytes: how much of it was old temporary files. */
export const freedMessage = (bytes: number, desks: number, tmpBytes = 0) =>
  `🧹 Freed ${formatBytes(bytes)} from ${desks} idle desk${desks === 1 ? '' : 's'}${tmpBytes ? ` (${tmpBytes === bytes ? 'all' : formatBytes(tmpBytes)} of it old temporary files)` : ''}`;

// ---------- temp folders ----------

/** After a session ends its CLI gets this long to exit before its temp files go. */
export const TMP_SETTLE_MS = 5000;
/**
 * A resumable session's temp files stay this long after it ended: long enough for QA and a fix to come round overnight
 * or after a usage limit, short enough that a day's pull requests don't fill the disk.
 */
export const TMP_KEEP_MS = 24 * 60 * 60_000;
/** Files the manager attached are few and small, and may wait for an agent who isn't running. */
export const ATTACHMENT_KEEP_MS = 7 * 24 * 60 * 60_000;
/** Temp files alone ring the phone only once this much was freed; less waits for the next message. */
export const TMP_MESSAGE_BYTES = 2 ** 30;

export interface TmpAgent {
  status: string;
  task: 'issue' | 'qa' | 'fix' | null;
  branch: string | null;
  sessionId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** Their issue or PR closed or merged. */
  over: boolean;
}

/** An open PR's record: the session a fix resumes, and when that was last its author's. */
export interface TmpRecord {
  status: string;
  devSessionId: string | null;
  devSessionAt: number;
}

/** The sessions the office can still resume, whose temp files stay for now. */
export function sessionsToKeep(a: TmpAgent, recs: TmpRecord[], now: number, bootAt: number): string[] {
  const fresh = (at: number) => now - at < TMP_KEEP_MS;
  const keep = new Set<string>();
  // A task that's being prepared starts without a session id, unless it is about to resume that session.
  if (a.sessionId && a.status === 'preparing') keep.add(a.sessionId);
  // As message() decides who can be resumed. One a restart cut off never recorded its end: the restart ended it.
  const ended = a.endedAt !== null && a.endedAt >= (a.startedAt ?? 0) ? a.endedAt : bootAt;
  if (a.sessionId && a.branch && a.task && a.task !== 'qa' && !a.over && fresh(ended)) keep.add(a.sessionId);
  for (const r of recs) if (r.devSessionId && (r.status === 'fixing' || fresh(r.devSessionAt))) keep.add(r.devSessionId);
  return [...keep];
}
