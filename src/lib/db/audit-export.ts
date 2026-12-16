/**
 * Monthly audit export: the copy of audit.events kept outside the database, in write-once storage,
 * for the six-year retention period (docs/policies/audit-retention.md).
 *
 * Pure: rows in, file body and manifest out. scripts/export-audit.ts reads the rows and writes the
 * files; .github/workflows/audit-export.yml uploads them under S3 Object Lock.
 *
 * One line of JSON per event, exactly the stored columns, oldest first within each tenant. Because
 * every row carries prev_hash and hash, a month's file can be checked on its own starting from the
 * manifest's `chainsFrom`, and consecutive months link: this month's `chainsFrom` for a tenant is
 * last month's `lastHash`. Like the trail itself, the export holds no PHI.
 */

import { createHash } from "node:crypto";
import { auditHash, type AuditRowForHash } from "./audit-hash";

export type AuditExportRow = AuditRowForHash & { id: string; prevHash: string; hash: string };

export interface AuditExportManifest {
  format: "careshare.audit-export.v1";
  /** YYYY-MM, UTC. */
  period: string;
  generatedAt: string;
  events: number;
  tenants: { tenantId: string; events: number; firstId: string; lastId: string; chainsFrom: string; lastHash: string }[];
  /** sha256 (hex) of the uncompressed NDJSON body. */
  bodySha256: string;
}

export function monthBounds(period: string): { from: string; to: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(`period must be YYYY-MM, got "${period}"`);
  const [y, m] = period.split("-").map(Number);
  return { from: new Date(Date.UTC(y, m - 1, 1)).toISOString(), to: new Date(Date.UTC(y, m, 1)).toISOString() };
}

/** The month before `now`, UTC: what the scheduled run exports. */
export function previousMonth(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** A month is sealed only once it is over; a partial file under Object Lock could never be replaced. */
export function periodIsClosed(period: string, now: Date = new Date()): boolean {
  return new Date(monthBounds(period).to).getTime() <= now.getTime();
}

/** Object Lock retain-until: six years after the end of the period, so every event in the file is covered. */
export function retainUntil(period: string): string {
  const end = new Date(monthBounds(period).to);
  return new Date(Date.UTC(end.getUTCFullYear() + 6, end.getUTCMonth(), end.getUTCDate() + 1)).toISOString();
}

/**
 * `rows` are the period's events for all tenants. Throws if any tenant's rows do not chain, so a
 * broken trail is never sealed into write-once storage as if it were whole.
 */
export function buildAuditExport(rows: AuditExportRow[], period: string, generatedAt: string = new Date().toISOString()): { body: string; manifest: AuditExportManifest } {
  const { from, to } = monthBounds(period);
  const byTenant = new Map<string, AuditExportRow[]>();
  for (const r of rows) {
    if (r.at < from || r.at >= to) throw new Error(`event ${r.id} (${r.at}) is outside ${period}`);
    const list = byTenant.get(r.tenantId) ?? [];
    list.push(r);
    byTenant.set(r.tenantId, list);
  }
  const ordered: AuditExportRow[] = [];
  const tenants: AuditExportManifest["tenants"] = [];
  for (const tenantId of [...byTenant.keys()].sort()) {
    const list = byTenant.get(tenantId)!.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    let prev = list[0].prevHash;
    for (const r of list) {
      if (r.prevHash !== prev || auditHash(prev, r) !== r.hash) throw new Error(`audit chain broken for tenant ${tenantId} at event ${r.id}; nothing exported`);
      prev = r.hash;
    }
    tenants.push({ tenantId, events: list.length, firstId: list[0].id, lastId: list[list.length - 1].id, chainsFrom: list[0].prevHash, lastHash: prev });
    ordered.push(...list);
  }
  const body = ordered.map((r) => JSON.stringify({ id: r.id, at: r.at, tenantId: r.tenantId, actor: r.actor, action: r.action, householdId: r.householdId ?? null, reference: r.reference ?? null, detail: r.detail ?? null, prevHash: r.prevHash, hash: r.hash })).join("\n") + (ordered.length ? "\n" : "");
  return { body, manifest: { format: "careshare.audit-export.v1", period, generatedAt, events: ordered.length, tenants, bodySha256: createHash("sha256").update(body).digest("hex") } };
}
