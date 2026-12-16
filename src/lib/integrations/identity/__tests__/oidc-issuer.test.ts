import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createOidcIdentityProvider } from "../oidc";
import type { ProofingSession } from "../types";

const keys = ["CLEAR_CLIENT_ID", "CLEAR_CLIENT_SECRET", "CLEAR_REDIRECT_URI", "CLEAR_ISSUER", "CLEAR_JWKS_URI", "CLEAR_TOKEN_ENDPOINT", "CLEAR_AUTHORIZATION_ENDPOINT"] as const;
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

async function setup(tokenIssuer: string, configuredIssuer: string, jwksUri: string) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const idToken = await new SignJWT({ nonce: "n1" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(tokenIssuer).setAudience("client-1").setSubject("subject-1").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, { CLEAR_CLIENT_ID: "client-1", CLEAR_CLIENT_SECRET: "s", CLEAR_REDIRECT_URI: "https://app.test/cb", CLEAR_ISSUER: configuredIssuer, CLEAR_JWKS_URI: jwksUri });
  vi.stubGlobal("fetch", async (url: string | URL) => {
    const u = String(url);
    if (u === jwksUri) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
    if (u.endsWith("/oauth2/token")) return new Response(JSON.stringify({ id_token: idToken, access_token: "a" }), { headers: { "content-type": "application/json" } });
    return new Response("not found", { status: 404 });
  });
}

const session: ProofingSession = { provider: "clear", state: "st", nonce: "n1", codeVerifier: "v", subject: { kind: "caregiver", caregiverId: "cg_1", householdId: "hh_1" }, returnUrl: "/care/home", startedAt: new Date().toISOString() };

describe("OIDC issuer check", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("accepts a token whose issuer matches the configured one", async () => {
    await setup("https://verified.clearme.com/integrations", "https://verified.clearme.com/integrations", "https://jwks.test/a.json");
    const r = await createOidcIdentityProvider("clear").complete({ params: { code: "c", state: "st" }, session });
    expect(r.ok).toBe(true);
  });

  it("still refuses a mismatched issuer, and says what it got and what it expected", async () => {
    await setup("https://sandbox.issuer.test/integrations", "https://verified.clearme.com/integrations", "https://jwks.test/b.json");
    const r = await createOidcIdentityProvider("clear").complete({ params: { code: "c", state: "st" }, session });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.failureReason).toContain('issuer is "https://sandbox.issuer.test/integrations", expected "https://verified.clearme.com/integrations"');
    expect(r.ok === false && r.failureReason).toContain("CLEAR_ISSUER");
  });
});
