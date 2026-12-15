/**
 * npm run audit:export -- [--period YYYY-MM] [--out DIR] [--allow-open-period]
 *
 * Writes the period's audit events (default: last month, UTC) to DIR (default ./audit-export) as
 *   audit-events-YYYY-MM.ndjson.gz   one JSON line per event
 *   audit-events-YYYY-MM.manifest.json   counts, id range and hashes per tenant, sha256 of the body
 * Read-only against the database. Refuses to write anything if the period's rows do not chain.
 * The upload to write-once storage is done by .github/workflows/audit-export.yml, not here, so the
 * application and this script never hold cloud storage credentials.
 *
 * Connects with DATABASE_URL_UNPOOLED if set, else DATABASE_URL.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { Pool } from "pg";
import { buildAuditExport, monthBounds, periodIsClosed, previousMonth, retainUntil } from "../src/lib/db/audit-export";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL.");
    process.exit(2);
  }
  const period = arg("--period") || previousMonth();
  const out = arg("--out") || "audit-export";
  const { from, to } = monthBounds(period);
  if (!periodIsClosed(period) && !process.argv.includes("--allow-open-period")) {
    console.error(`${period} is not over yet. An export is sealed for six years, so only finished months are exported (--allow-open-period for a local look).`);
    process.exit(3);
  }
  const pool = new Pool({ connectionString: url, max: 1, ssl: /sslmode=require|neon\.tech/.test(url) ? { rejectUnauthorized: true } : undefined });
  const c = await pool.connect();
  try {
    await c.query("begin read only");
    await c.query("select set_config('app.tenant_id', '*', true)");
    const rows = (await c.query("select id::text, at, tenant_id, actor, action, household_id, reference, detail, prev_hash, hash from audit.events where at >= $1 and at < $2 order by tenant_id, id", [from, to])).rows.map((r) => ({
      id: r.id as string,
      at: new Date(r.at).toISOString(),
      tenantId: r.tenant_id as string,
      actor: r.actor as string,
      action: r.action as string,
      householdId: r.household_id as string | null,
      reference: r.reference as string | null,
      detail: r.detail as string | null,
      prevHash: r.prev_hash as string,
      hash: r.hash as string,
    }));
    await c.query("commit");
    const { body, manifest } = buildAuditExport(rows, period);
    mkdirSync(out, { recursive: true });
    const base = `audit-events-${period}`;
    writeFileSync(path.join(out, `${base}.ndjson.gz`), gzipSync(body));
    writeFileSync(path.join(out, `${base}.manifest.json`), JSON.stringify(manifest, null, 2) + "\n");
    console.log(`period=${period} events=${manifest.events} tenants=${manifest.tenants.length} retain_until=${retainUntil(period)} out=${out}`);
    // For the workflow: the values the upload step needs.
    if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `period=${period}\nretain_until=${retainUntil(period)}\nevents=${manifest.events}\n`, { flag: "a" });
  } finally {
    c.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
