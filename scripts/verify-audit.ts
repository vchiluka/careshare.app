/**
 * npm run audit:verify
 *
 * Walks the audit hash chain for every tenant and exits non-zero if any row was altered or removed.
 * Read-only. Run nightly by .github/workflows/audit-verify.yml against production, and by hand
 * before an audit export. Prints counts and row ids only; the trail itself holds no PHI.
 *
 * Connects with DATABASE_URL_UNPOOLED if set, else DATABASE_URL.
 */

import { Pool } from "pg";
import { verifyChain } from "../src/lib/db/audit-hash";

async function main() {
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL.");
    process.exit(2);
  }
  const pool = new Pool({ connectionString: url, max: 1, ssl: /sslmode=require|neon\.tech/.test(url) ? { rejectUnauthorized: true } : undefined });
  const c = await pool.connect();
  let broken = 0;
  try {
    await c.query("begin read only");
    // '*' is the all-tenants scope the row-level security policy on audit.events allows for.
    await c.query("select set_config('app.tenant_id', '*', true)");
    const tenants = (await c.query("select distinct tenant_id from audit.events order by 1")).rows.map((r) => r.tenant_id as string);
    for (const t of tenants) {
      const rows = (await c.query("select id::text, at, tenant_id, actor, action, household_id, reference, detail, prev_hash, hash from audit.events where tenant_id = $1 order by id", [t])).rows.map((r) => ({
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
      const check = verifyChain(rows);
      const span = rows.length ? `${rows[0].at.slice(0, 10)} to ${rows[rows.length - 1].at.slice(0, 10)}` : "empty";
      console.log(`${check.ok ? "ok    " : "BROKEN"} tenant=${t} events=${check.checked} ${span}${check.brokenAt ? ` first_bad_id=${check.brokenAt}` : ""}`);
      if (!check.ok) broken++;
    }
    if (tenants.length === 0) console.log("ok     no audit events yet");
    await c.query("commit");
  } finally {
    c.release();
    await pool.end();
  }
  if (broken) {
    console.error(`${broken} tenant chain(s) failed verification. See docs/policies/audit-retention.md, "If the verifier fails".`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
