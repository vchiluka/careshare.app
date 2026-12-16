/**
 * The only place that writes to the console (CI enforces it). One JSON object per line, which is
 * what Vercel's log drains and any SIEM ingest.
 *
 * No PHI in logs (CLAUDE.md non-negotiable 7). A log line is an event name plus a few scalar fields:
 * ids, counts, modes, status codes. Field names that could carry a person's details or a secret are
 * dropped, strings are capped, and objects are not serialized at all, so a household or a token
 * cannot be logged by passing it in.
 */

type Level = "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

const BLOCKED = /name|birth|dob|phone|email|address|token|secret|password|authorization|cookie|mbi|ssn|body|text|note|pin/i;
const MAX = 200;

/** Exported for tests: what survives of the caller's fields. */
export function safeFields(fields: LogFields = {}): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || BLOCKED.test(k)) continue;
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.length > MAX ? `${v.slice(0, MAX)}…` : v;
  }
  return out;
}

function write(level: Level, event: string, fields?: LogFields) {
  const line = JSON.stringify({ at: new Date().toISOString(), level, event, env: process.env.CARESHARE_ENV ?? process.env.VERCEL_ENV ?? "local", ...safeFields(fields) });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const log = {
  info: (event: string, fields?: LogFields) => write("info", event, fields),
  warn: (event: string, fields?: LogFields) => write("warn", event, fields),
  error: (event: string, fields?: LogFields) => write("error", event, fields),
};
