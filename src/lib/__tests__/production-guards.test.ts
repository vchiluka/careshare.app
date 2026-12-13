import { afterEach, describe, expect, it, vi } from "vitest";
import { clockDate, demoAllowed, isProduction } from "../env";
import { blueButtonMode } from "../integrations/bluebutton";
import { describeIdentityProviders, identityMode } from "../integrations/identity";
import { log, safeFields } from "../log";
import { contentSecurityPolicy, securityHeaders } from "../security-headers";

const keys = ["CARESHARE_ENV", "VERCEL_ENV", "DEMO_AS_OF", "IDENTITY_CLEAR", "IDENTITY_IDME", "BLUEBUTTON_ADAPTER"] as const;
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
function env(vars: Partial<Record<(typeof keys)[number], string>>) {
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
}

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe("production switches the walkthrough off", () => {
  it("is keyed on CARESHARE_ENV alone, so the public test build keeps its demo", () => {
    env({});
    expect(isProduction()).toBe(false);
    expect(demoAllowed()).toBe(true);
    env({ VERCEL_ENV: "production" });
    expect(demoAllowed()).toBe(true);
    env({ CARESHARE_ENV: "production" });
    expect(isProduction()).toBe(true);
    expect(demoAllowed()).toBe(false);
  });

  it("uses the demo clock outside production and the real date inside it", () => {
    const now = new Date("2027-02-03T15:00:00Z");
    env({ DEMO_AS_OF: "2026-10-24" });
    expect(clockDate("2026-10-01", now)).toBe("2026-10-24");
    env({});
    expect(clockDate("2026-10-01", now)).toBe("2026-10-01");
    expect(clockDate(undefined, now)).toBe("2027-02-03");
    env({ CARESHARE_ENV: "production", DEMO_AS_OF: "2026-10-24" });
    expect(clockDate("2026-10-01", now)).toBe("2027-02-03");
  });

  it("refuses the mock identity and Medicare adapters in production", () => {
    env({});
    expect(identityMode("clear")).toBe("mock");
    expect(blueButtonMode()).toBe("mock");
    env({ CARESHARE_ENV: "production" });
    expect(() => identityMode("clear")).toThrow(/production requires live/);
    expect(() => identityMode("idme")).toThrow(/production requires live/);
    expect(() => blueButtonMode()).toThrow(/production requires live/);
    // Pages still render: the status helper reports the misconfiguration instead of throwing.
    expect(describeIdentityProviders().every((p) => p.configError)).toBe(true);
  });
});

describe("logger", () => {
  it("drops fields that could carry a person's details or a secret, and anything that is not a scalar", () => {
    const out = safeFields({ householdId: "hh_1", count: 3, ok: true, givenName: "Ada", phone: "434", accessToken: "t", detail: "x".repeat(300), nested: { a: 1 } as unknown as string });
    expect(out).toEqual({ householdId: "hh_1", count: 3, ok: true, detail: `${"x".repeat(200)}…` });
  });
  it("writes one JSON line per event", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    log.warn("demo.refused", { action: "resetDemo", patientName: "never" });
    const line = JSON.parse(spy.mock.calls[0][0] as string);
    expect(line).toMatchObject({ level: "warn", event: "demo.refused", action: "resetDemo" });
    expect(line.patientName).toBeUndefined();
  });
});

describe("security headers", () => {
  it("sets the baseline on every response", () => {
    const h = Object.fromEntries(securityHeaders(false).map((x) => [x.key, x.value]));
    expect(h["Strict-Transport-Security"]).toMatch(/max-age=63072000/);
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Referrer-Policy"]).toBe("no-referrer");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });
  it("allows eval only in development and never sets form-action", () => {
    expect(contentSecurityPolicy(false)).not.toContain("unsafe-eval");
    expect(contentSecurityPolicy(true)).toContain("unsafe-eval");
    expect(contentSecurityPolicy(false)).not.toContain("form-action");
  });
});
