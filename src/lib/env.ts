/**
 * Which environment this process is, and what that switches off.
 *
 * `CARESHARE_ENV=production` is set on exactly one deployment: the one that holds real records
 * (docs/RUNBOOK.md). There, everything that exists only so the synthetic walkthrough works is
 * refused: picking a caregiver or staff member without a credential, resetting the data, the
 * stand-in vendor pages, the mock identity and Medicare adapters, and the demo clock.
 *
 * It is deliberately not keyed on VERCEL_ENV: the public test build is a Vercel "production"
 * deployment of synthetic data and must keep its walkthrough. `/api/health` reports `demo`, and the
 * release smoke test requires `demo: false` before promoting.
 */

export function isProduction(): boolean {
  return process.env.CARESHARE_ENV === "production";
}

/** True wherever the synthetic walkthrough (role pickers, reset, mock vendors) may run. */
export function demoAllowed(): boolean {
  return !isProduction();
}

/**
 * The date the rules engine treats as today. Outside production the demo clock (DEMO_AS_OF, then the
 * seed's date) keeps the synthetic households in a known state; in production it is always the real date.
 */
export function clockDate(seedAsOf?: string, now: Date = new Date()): string {
  const today = now.toISOString().slice(0, 10);
  if (isProduction()) return today;
  return process.env.DEMO_AS_OF ?? seedAsOf ?? today;
}
