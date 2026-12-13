"use server";

/**
 * All server actions. Every mutation writes an audit entry (ids and outcomes, never clinical
 * content) and revalidates the pages that show it. Pages never mutate directly.
 */

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { AddPatientDraft, Appointment, CareTerm, CareTier, Caregiver, CaregiverAccount, CdrGlobal, ConsentBasis, ContactKind, FastStage, Household, Referral, ResourceCategory, StaffRole, SymptomKind } from "@/lib/domain/types";
import { CLINICAL_LEAD_ROLES, CONSENT_FORM_VERSION } from "@/lib/domain/types";
import { CARE_TERMS, careTerm } from "@/lib/domain/care-terms";
import { buildSelfRegisteredHousehold, patientFactsFromImport, type PatientFacts } from "@/lib/services/self-register";
import { newShareLink } from "@/lib/services/share";
import { ALL_SCOPES, buildConsent, buildMonthlySummary, CADENCE_DAYS, computeSignals, determineTier, hasActiveConsent, phq2Total, primaryCaregiver, supersedeConsents, zbi12Total } from "@/lib/engine";
import { blueButtonMode, getBlueButtonAdapter } from "@/lib/integrations/bluebutton";
import { getDirectoryAdapter } from "@/lib/integrations/directory";
import { getEhrAdapter } from "@/lib/integrations/fhir";
import { getIdentityProvider } from "@/lib/integrations/identity";
import { getSmsAdapter } from "@/lib/integrations/sms";
import { clearCaregiverSession, clearStaffSession, getCaregiverSession, getStaffSession, setCaregiverSession, setFlowSession, setStaffSession } from "@/lib/session";
import { demoAllowed } from "@/lib/env";
import { log } from "@/lib/log";
import { getRepository } from "@/lib/store";

const repo = () => getRepository();
const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const num = (fd: FormData, k: string) => Number(fd.get(k) ?? 0);
let n = 0;
const newId = (p: string) => `${p}_${Date.now().toString(36)}${(++n).toString(36)}`;

function revalidateAll(householdId?: string) {
  revalidatePath("/clinic", "layout");
  revalidatePath("/care", "layout");
  if (householdId) revalidatePath(`/clinic/households/${householdId}`, "layout");
}

async function requireCaregiver(): Promise<{ h: Household; c: Caregiver; asOf: string; accountId?: string }> {
  const s = await getCaregiverSession();
  if (!s) redirect("/care");
  if (!s.householdId || !s.caregiverId) redirect("/care/start");
  const h = await repo().household(s.householdId);
  const c = h?.caregivers.find((x) => x.id === s.caregiverId);
  if (!h || !c) redirect("/care");
  return { h, c, asOf: await repo().asOf(), accountId: s.accountId };
}

async function requireAccount(): Promise<{ a: CaregiverAccount; asOf: string }> {
  const s = await getCaregiverSession();
  if (!s?.accountId) redirect("/care");
  const a = await repo().account(s.accountId);
  if (!a) redirect("/care");
  return { a, asOf: await repo().asOf() };
}

/** Record access requires identity, proxy and a live consent; actions that write to the record check it too. */
function recordOpen(h: Household, c: Caregiver, asOf: string): boolean {
  return c.identity.status === "verified" && c.identity.assurance === "IAL2" && (c.proxy.status === "confirmed" || c.proxy.status === "self_attested") && hasActiveConsent(h, c.id, asOf);
}

/** Request fingerprint for the consent audit trail: truncated IP and user-agent family only. */
async function attestedFrom(): Promise<string> {
  const hd = await headers();
  const ip = (hd.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const ipShort = ip.includes(".") ? ip.split(".").slice(0, 3).join(".") + ".x" : ip ? ip.split(":").slice(0, 3).join(":") + ":…" : "ip-unknown";
  const ua = hd.get("user-agent") ?? "";
  const fam = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "other";
  return `${ipShort} ${fam}`;
}

async function requireStaff(): Promise<string> {
  const s = await getStaffSession();
  if (!s) redirect("/clinic/sign-in");
  return s.staffId;
}

/** Materialize any new signals as open escalations after a mutation (idempotent by key). */
async function refreshEscalations(id: string) {
  const asOf = await repo().asOf();
  await repo().updateHousehold(id, (h) => {
    const existing = new Set(h.escalations.map((e) => e.key));
    for (const s of computeSignals(h, asOf)) {
      if (s.severity === "info" || existing.has(s.key)) continue;
      h.escalations.unshift({ ...s, id: newId("esc"), raisedOn: s.evidenceDate ?? asOf, status: "open" });
    }
  });
}

/**
 * The pickers and the reset exist for the synthetic walkthrough. Where records are real they are
 * refused here, in the action, so hiding the button is never the only control.
 */
async function refuseDemoAction(action: string, back?: string): Promise<boolean> {
  if (demoAllowed()) return false;
  log.warn("demo.refused", { action });
  await repo().audit({ actor: "system", action: "demo.refused", reference: action });
  if (back) redirect(back);
  return true;
}

// ---------------- Caregiver: session ----------------

export async function signInAsCaregiver(fd: FormData) {
  await refuseDemoAction("signInAsCaregiver", "/care");
  const caregiverId = str(fd, "caregiverId");
  const householdId = str(fd, "householdId");
  const h = await repo().household(householdId);
  if (!h || !h.caregivers.some((c) => c.id === caregiverId)) redirect("/care");
  await setCaregiverSession({ caregiverId, householdId });
  await repo().audit({ actor: `caregiver:${caregiverId}`, action: "caregiver.sign_in", householdId });
  redirect("/care/home");
}

export async function signOutCaregiver() {
  await clearCaregiverSession();
  redirect("/care");
}

// ---------------- Caregiver: identity and proxy ----------------

export async function startVerification(fd: FormData) {
  const s = await getCaregiverSession();
  if (!s) redirect("/care");
  const providerId = str(fd, "provider") === "clear" ? "clear" : "idme";
  const asAccount = !!s.accountId && !s.householdId;
  const returnUrl = asAccount ? "/care/start" : "/care/home";
  const subject = asAccount ? ({ kind: "account", accountId: s.accountId! } as const) : ({ kind: "caregiver", caregiverId: s.caregiverId!, householdId: s.householdId! } as const);
  const actor = asAccount ? `account:${s.accountId}` : `caregiver:${s.caregiverId}`;
  let provider: ReturnType<typeof getIdentityProvider>;
  let result: Awaited<ReturnType<typeof provider.start>>;
  try {
    provider = getIdentityProvider(providerId);
    result = await provider.start({ subject, returnUrl });
  } catch (e) {
    const reason = (e as Error).message;
    await repo().audit({ actor, action: "identity.start_failed", householdId: s.householdId, reference: providerId, detail: reason });
    redirect(`${returnUrl}?verify=error&reason=${encodeURIComponent(reason)}`);
  }
  await setFlowSession("proof", result.session);
  if (subject.kind === "account") {
    const a = await repo().account(subject.accountId);
    if (a) {
      a.identity = { ...a.identity, status: "pending", provider: providerId, attempts: a.identity.attempts + 1 };
      await repo().upsertAccount(a);
    }
  } else {
    await repo().updateHousehold(subject.householdId, (d) => {
      const cg = d.caregivers.find((x) => x.id === subject.caregiverId)!;
      cg.identity.status = "pending";
      cg.identity.provider = providerId;
      cg.identity.attempts += 1;
    });
  }
  await repo().audit({ actor, action: "identity.start", householdId: s.householdId, reference: `${providerId}:${provider.mode}:${result.state.slice(0, 8)}` });
  redirect(result.redirectUrl);
}

// ---------------- Caregiver: self-service registration ----------------

/**
 * Registration step 1: identity first. A provisional account is created (or the one in the session is
 * reused), the session points at it, and the person is sent to CLEAR or ID.me. The callback marks the
 * account verified and, when the vendor released them, fills name and date of birth from the verified
 * attributes so the person does not retype what the vendor already checked.
 */
export async function startRegistration(fd: FormData) {
  const providerId = str(fd, "provider") === "clear" ? "clear" : "idme";
  const asOf = await repo().asOf();
  const s = await getCaregiverSession();
  let a = s?.accountId ? await repo().account(s.accountId) : undefined;
  if (!a) {
    a = { id: newId("acct"), givenName: "", familyName: "", birthDate: "", phone: "", localityFips: "", access: { smartphone: true, broadband: "low", preferredChannel: "app" }, identity: { status: "not_started", attempts: 0 }, registeredOn: asOf, householdIds: [] };
    await repo().upsertAccount(a);
    await repo().audit({ actor: `account:${a.id}`, action: "account.registration_started", reference: providerId });
  }
  await setCaregiverSession({ accountId: a.id });
  let provider: ReturnType<typeof getIdentityProvider>;
  let result: Awaited<ReturnType<typeof provider.start>>;
  try {
    provider = getIdentityProvider(providerId);
    result = await provider.start({ subject: { kind: "account", accountId: a.id }, returnUrl: "/care/register" });
  } catch (e) {
    const reason = (e as Error).message;
    await repo().audit({ actor: `account:${a.id}`, action: "identity.start_failed", reference: providerId, detail: reason });
    redirect(`/care/register?verify=error&reason=${encodeURIComponent(reason)}`);
  }
  await setFlowSession("proof", result.session);
  a.identity = { ...a.identity, status: "pending", provider: providerId, attempts: a.identity.attempts + 1 };
  await repo().upsertAccount(a);
  await repo().audit({ actor: `account:${a.id}`, action: "identity.start", reference: `${providerId}:${provider.mode}:${result.state.slice(0, 8)}` });
  redirect(result.redirectUrl);
}

/** Registration step 2, after verification: contact details and county. Name and date of birth are prefilled from the vendor when released. */
export async function completeRegistration(fd: FormData) {
  const { a } = await requireAccount();
  if (a.identity.status !== "verified" || a.identity.assurance !== "IAL2") redirect("/care/register");
  const givenName = str(fd, "givenName") || a.givenName;
  const familyName = str(fd, "familyName") || a.familyName;
  const birthDate = str(fd, "birthDate") || a.birthDate;
  const localityFips = str(fd, "localityFips");
  if (!givenName || !familyName || !birthDate || !localityFips) redirect("/care/register?error=missing");
  const smartphone = str(fd, "smartphone") === "on";
  const broadband = (str(fd, "broadband") as "ok" | "low" | "none") || "low";
  Object.assign(a, {
    givenName,
    familyName,
    birthDate,
    phone: str(fd, "phone") || a.phone || "000-000-0000",
    email: str(fd, "email") || a.email,
    localityFips,
    access: { smartphone, broadband, preferredChannel: smartphone ? (broadband === "none" ? "sms" : "app") : "phone" },
  });
  await repo().upsertAccount(a);
  await repo().audit({ actor: `account:${a.id}`, action: "account.registered", reference: localityFips });
  revalidateAll();
  redirect("/care/start");
}

export async function signInAsAccount(fd: FormData) {
  await refuseDemoAction("signInAsAccount", "/care");
  const accountId = str(fd, "accountId");
  const a = await repo().account(accountId);
  if (!a) redirect("/care");
  const hid = a.householdIds[0];
  const h = hid ? await repo().household(hid) : undefined;
  const cg = h?.caregivers.find((c) => c.accountId === a.id);
  await setCaregiverSession({ accountId: a.id, householdId: cg ? h!.id : undefined, caregiverId: cg?.id });
  await repo().audit({ actor: `account:${a.id}`, action: "caregiver.sign_in", householdId: cg ? h!.id : undefined });
  redirect(cg ? "/care/home" : "/care/start");
}

function readConsentForm(fd: FormData): { basis: ConsentBasis; typedSignature: string; patientSignature?: string; shareDirectory: boolean; shareEvaluator: boolean; attest: boolean } {
  const b = str(fd, "basis");
  return {
    basis: b === "poa_healthcare" || b === "legal_guardian" ? b : "patient",
    typedSignature: str(fd, "typedSignature"),
    patientSignature: str(fd, "patientSignature") || undefined,
    shareDirectory: str(fd, "shareDirectory") === "on",
    shareEvaluator: str(fd, "shareEvaluator") === "on",
    attest: str(fd, "attest") === "on",
  };
}

// ---------------- Caregiver: adding the person she cares for (Medicare first) ----------------

async function requireVerifiedAccount(): Promise<{ a: CaregiverAccount; asOf: string }> {
  const { a, asOf } = await requireAccount();
  if (!a.givenName || !a.localityFips) redirect("/care/register");
  if (a.identity.status !== "verified" || a.identity.assurance !== "IAL2") redirect("/care/start?error=verify_first");
  return { a, asOf };
}

async function saveDraft(a: CaregiverAccount, patch: Partial<AddPatientDraft>) {
  a.pending = { ...(a.pending ?? { startedAt: new Date().toISOString() }), ...patch };
  await repo().upsertAccount(a);
}

/** Step 1: who, in the caregiver's words. Sets the voice for the rest of setup. */
export async function draftWho(fd: FormData) {
  const { a } = await requireVerifiedAccount();
  const term = str(fd, "term") as CareTerm;
  if (!CARE_TERMS.some((t) => t.term === term)) redirect("/care/add-patient?error=term");
  const lives = str(fd, "livesWith") !== "no";
  await saveDraft(a, { term, patientFirstName: str(fd, "patientFirstName") || undefined, livesWith: lives, localityFips: lives ? a.localityFips : str(fd, "localityFips") || a.localityFips });
  redirect("/care/add-patient?step=access");
}

/** Step 2: how we will get their Medicare record. Routes the rest of the flow. */
export async function draftAccess(fd: FormData) {
  const { a } = await requireVerifiedAccount();
  const route = str(fd, "route");
  if (route !== "login" && route !== "card" && route !== "none") redirect("/care/add-patient?step=access&error=route");
  await saveDraft(a, { route });
  redirect(route === "card" ? "/care/add-patient?step=card" : "/care/add-patient?step=consent");
}

/** Step 3: the authorization, signed before anything is pulled. */
export async function draftConsent(fd: FormData) {
  const { a } = await requireVerifiedAccount();
  const form = readConsentForm(fd);
  if (!form.attest || form.typedSignature.length < 3) redirect("/care/add-patient?step=consent&error=signature");
  await saveDraft(a, { consent: { basis: form.basis, typedSignature: form.typedSignature.slice(0, 120), patientSignature: form.patientSignature, signedAt: new Date().toISOString(), shareDirectory: form.shareDirectory, shareEvaluator: form.shareEvaluator, attestedFrom: await attestedFrom() } });
  await repo().audit({ actor: `account:${a.id}`, action: "consent.signed_draft", reference: `${form.basis}:v${CONSENT_FORM_VERSION}` });
  redirect(a.pending?.route === "none" ? "/care/add-patient?step=details" : "/care/add-patient?step=medicare");
}

/** Step 4 (Medicare routes): hand off to Medicare.gov for the account; the callback parks the import on the draft. */
export async function startDraftMedicare() {
  const { a } = await requireVerifiedAccount();
  if (!a.pending?.consent) redirect("/care/add-patient?step=consent");
  const back = "/care/add-patient?step=medicare";
  let adapter: ReturnType<typeof getBlueButtonAdapter>;
  let r: Awaited<ReturnType<typeof adapter.start>>;
  try {
    adapter = getBlueButtonAdapter({ household: (id) => repo().household(id), account: (id) => repo().account(id), asOf: () => repo().asOf() });
    r = await adapter.start({ subject: { kind: "account", accountId: a.id }, returnUrl: back });
  } catch (e) {
    const reason = (e as Error).message;
    await repo().audit({ actor: `account:${a.id}`, action: "medicare.authorize_start_failed", detail: reason });
    redirect(`${back}&medicare=error&reason=${encodeURIComponent(reason)}`);
  }
  await setFlowSession("bb", r.session);
  await repo().audit({ actor: `account:${a.id}`, action: "medicare.authorize_start", reference: adapter.mode });
  redirect(r.redirectUrl);
}

/** Step 4 (no-Medicare route): typed details. */
export async function draftDetails(fd: FormData) {
  const { a } = await requireVerifiedAccount();
  const givenName = str(fd, "givenName");
  const familyName = str(fd, "familyName");
  const birthDate = str(fd, "birthDate");
  if (!givenName || !familyName || !birthDate) redirect("/care/add-patient?step=details&error=missing");
  const coverage = str(fd, "coverage");
  const t = careTerm(a.pending?.term);
  await saveDraft(a, { details: { givenName, familyName, birthDate, sex: (str(fd, "sex") as "F" | "M") || t.sex || "F", coverage: coverage === "medicare_advantage" || coverage === "other" || coverage === "none" ? coverage : "medicare" } });
  redirect("/care/add-patient?step=confirm");
}

/** Step 5: "Is this your mom?" Confirmed → the household exists and the record is open. */
export async function confirmAddPatient() {
  const { a, asOf } = await requireVerifiedAccount();
  const d = a.pending;
  if (!d?.consent) redirect("/care/add-patient?step=consent");
  const t = careTerm(d.term);
  const imported = d.import ? patientFactsFromImport(d.import, t.sex) : undefined;
  const facts: PatientFacts | undefined = imported
    ? { ...imported, ...(d.details ? { givenName: d.details.givenName, familyName: d.details.familyName, birthDate: d.details.birthDate, sex: d.details.sex } : {}) }
    : d.details
      ? { givenName: d.details.givenName, familyName: d.details.familyName, birthDate: d.details.birthDate, sex: d.details.sex, coverage: { partA: d.details.coverage !== "none" && d.details.coverage !== "other", partB: d.details.coverage !== "none" && d.details.coverage !== "other", partC: d.details.coverage === "medicare_advantage", partD: d.details.coverage === "medicare" || d.details.coverage === "medicare_advantage", medicaid: false }, hasDementiaDiagnosis: true }
      : undefined;
  if (!facts) redirect("/care/add-patient?step=medicare");
  const sites = await repo().sites();
  const localityFips = d.localityFips || a.localityFips;
  const site = sites.find((x) => x.localityFips === localityFips) ?? sites.find((x) => x.localityFips === a.localityFips) ?? sites[0];
  const ids = { household: newId("hh"), caregiver: newId("cg"), patient: newId("pt"), consent: newId("cons") };
  const { h, consent } = buildSelfRegisteredHousehold({ ids, account: a, facts, site, asOf, imp: d.import, patientRef: d.import?.patient?.id, mode: blueButtonMode() });
  await repo().addHousehold(h);
  a.householdIds.push(h.id);
  a.pending = undefined;
  await repo().upsertAccount(a);
  await setCaregiverSession({ accountId: a.id, householdId: h.id, caregiverId: ids.caregiver });
  await repo().audit({ actor: `account:${a.id}`, action: "household.self_registered", householdId: h.id, reference: `${site.id}:${d.import ? "medicare_first" : "typed"}` });
  await repo().audit({ actor: `caregiver:${ids.caregiver}`, action: "consent.signed", householdId: h.id, reference: `${consent.id}:${consent.basis}:v${consent.version}`, detail: consent.attestedFrom });
  if (d.import) await repo().audit({ actor: `caregiver:${ids.caregiver}`, action: "medicare.connected", householdId: h.id, reference: `${h.medicare.mode}:${d.import.counts.eobs} claims (${d.import.counts.pde} pde), ${d.import.counts.coverages} coverages` });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
  redirect(d.import ? "/care/medications?welcome=1" : "/care/home?welcome=1");
}

/** "That is not the right person" on the confirmation screen, or start over. */
export async function discardDraftImport() {
  const { a } = await requireVerifiedAccount();
  if (a.pending) {
    a.pending.import = undefined;
    a.pending.details = undefined;
    await repo().upsertAccount(a);
  }
  redirect("/care/add-patient?step=medicare&medicare=wrong_person");
}

export async function cancelDraft() {
  const { a } = await requireVerifiedAccount();
  a.pending = undefined;
  await repo().upsertAccount(a);
  redirect("/care/start");
}

/** Sign the authorization again (first time for clinic-enrolled caregivers, or the 90-day re-affirmation). */
export async function signConsent(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const verified = c.identity.status === "verified" && c.identity.assurance === "IAL2";
  if (!verified) redirect("/care/home");
  const form = readConsentForm(fd);
  if (!form.attest || form.typedSignature.length < 3) redirect("/care/consent?error=signature");
  const consent = buildConsent({ id: newId("cons"), caregiverId: c.id, basis: form.basis, typedSignature: form.typedSignature, patientSignature: form.patientSignature, signedAt: new Date().toISOString(), asOf, shareDirectory: form.shareDirectory, shareEvaluator: form.shareEvaluator, attestedFrom: await attestedFrom() });
  await repo().updateHousehold(h.id, (d) => {
    d.consents = [...supersedeConsents(d.consents ?? [], c.id), consent];
    const cg = d.caregivers.find((x) => x.id === c.id)!;
    if (cg.proxy.status !== "confirmed" && cg.accountId && d.origin === "self_registered") {
      // Self-service household: a verified caregiver's own signature opens her view until the clinic confirms.
      cg.proxy = { ...cg.proxy, status: "self_attested", requestedOn: cg.proxy.requestedOn ?? asOf, consentBasis: form.basis, consentRecordedOn: asOf, scope: ALL_SCOPES };
    } else if (cg.proxy.status === "not_requested" || cg.proxy.status === "revoked") {
      cg.proxy.status = "requested";
      cg.proxy.requestedOn = asOf;
    }
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "consent.signed", householdId: h.id, reference: `${consent.id}:${consent.basis}:v${consent.version}`, detail: consent.attestedFrom });
  revalidateAll(h.id);
  redirect("/care/home?consent=ok");
}

export async function revokeConsent() {
  const { h, c } = await requireCaregiver();
  const now = new Date().toISOString();
  await repo().updateHousehold(h.id, (d) => {
    d.consents = (d.consents ?? []).map((x) => (x.caregiverId === c.id && x.status === "active" ? { ...x, status: "revoked", revokedAt: now } : x));
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "consent.revoked", householdId: h.id });
  revalidateAll(h.id);
  redirect("/care/consent");
}

export async function requestProxy() {
  const { h, c, asOf } = await requireCaregiver();
  await repo().updateHousehold(h.id, (d) => {
    const cg = d.caregivers.find((x) => x.id === c.id)!;
    if (cg.proxy.status === "not_requested" || cg.proxy.status === "revoked") {
      cg.proxy.status = "requested";
      cg.proxy.requestedOn = asOf;
    }
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "proxy.requested", householdId: h.id });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
}

// ---------------- Caregiver: logging ----------------

export async function logSymptom(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  if (c.proxy.status !== "confirmed") return;
  const kind = str(fd, "kind") as SymptomKind;
  const severity = Math.min(3, Math.max(1, num(fd, "severity"))) as 1 | 2 | 3;
  const note = str(fd, "note").slice(0, 400);
  const date = str(fd, "date") || asOf;
  await repo().updateHousehold(h.id, (d) => d.symptomLog.unshift({ id: newId("sy"), date, kind, severity, note, reportedBy: c.id }));
  await repo().audit({ actor: `caregiver:${c.id}`, action: "symptom.logged", householdId: h.id, reference: kind });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
}

export async function addCaregiverMedication(fd: FormData) {
  const { h, c } = await requireCaregiver();
  if (c.proxy.status !== "confirmed") return;
  const name = str(fd, "name").toLowerCase();
  if (!name) return;
  await repo().updateHousehold(h.id, (d) => d.medications.push({ id: newId("med"), name, strength: str(fd, "strength"), sig: str(fd, "sig"), source: "caregiver", status: "active", note: str(fd, "note") || undefined }));
  await repo().audit({ actor: `caregiver:${c.id}`, action: "medication.caregiver_added", householdId: h.id });
  revalidateAll(h.id);
}

export async function submitZbi(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const items = Array.from({ length: 12 }, (_, i) => num(fd, `q${i + 1}`));
  const total = zbi12Total(items);
  await repo().updateHousehold(h.id, (d) => {
    const cg = d.caregivers.find((x) => x.id === c.id)!;
    cg.health.zbi.push({ date: asOf, items, total, context: cg.health.zbi.length ? "check_in" : "baseline" });
    if (cg.isPrimary) {
      const t = determineTier(d.staging, true, total);
      if (t.tier && t.tier !== d.carePlan.tier) {
        d.carePlan.tier = t.tier;
        d.carePlan.tierSetOn = asOf;
        d.carePlan.contactCadenceDays = CADENCE_DAYS[t.tier];
      }
    }
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "checkin.zbi12", householdId: h.id, reference: `total=${total}` });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
  redirect("/care/checkin?done=zbi");
}

export async function submitPhq2(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const items: [number, number] = [num(fd, "p1"), num(fd, "p2")];
  const total = phq2Total(items);
  await repo().updateHousehold(h.id, (d) => d.caregivers.find((x) => x.id === c.id)!.health.phq2.push({ date: asOf, items, total }));
  await repo().audit({ actor: `caregiver:${c.id}`, action: "checkin.phq2", householdId: h.id, reference: total >= 3 ? "positive" : "negative" });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
  redirect("/care/checkin?done=phq2");
}

export async function submitBp(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const systolic = num(fd, "systolic");
  const diastolic = num(fd, "diastolic");
  if (!(systolic > 60 && systolic < 260 && diastolic > 30 && diastolic < 160)) return;
  await repo().updateHousehold(h.id, (d) => {
    const cg = d.caregivers.find((x) => x.id === c.id)!;
    cg.health.bp.push({ date: asOf, systolic, diastolic, source: "home_cuff" });
    cg.health.hasHomeBpCuff = true;
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "checkin.bp", householdId: h.id });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
  redirect("/care/checkin?done=bp");
}

export async function recordOwnVisit(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const date = str(fd, "date") || asOf;
  const when = str(fd, "when"); // "had" | "scheduled"
  await repo().updateHousehold(h.id, (d) => {
    const cg = d.caregivers.find((x) => x.id === c.id)!;
    if (when === "scheduled") cg.health.ownPcpNextScheduled = date;
    else {
      cg.health.ownPcpLastVisit = date;
      cg.health.ownPcpNextScheduled = undefined;
    }
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: when === "scheduled" ? "caregiver.own_visit_scheduled" : "caregiver.own_visit_recorded", householdId: h.id });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
  redirect("/care/checkin?done=visit");
}

export async function caregiverSendMessage(fd: FormData) {
  const { h, c } = await requireCaregiver();
  if (c.proxy.status !== "confirmed") return;
  const body = str(fd, "body").slice(0, 1000);
  if (!body) return;
  await repo().updateHousehold(h.id, (d) => d.messages.push({ id: newId("msg"), at: new Date().toISOString(), from: "caregiver", authorId: c.id, authorName: c.givenName, body }));
  await repo().audit({ actor: `caregiver:${c.id}`, action: "message.sent", householdId: h.id });
  revalidateAll(h.id);
}

export async function caregiverTransportRequest(fd: FormData) {
  const { h, c } = await requireCaregiver();
  if (c.proxy.status !== "confirmed") return;
  const apptId = str(fd, "appointmentId");
  await repo().updateHousehold(h.id, (d) => {
    const a = d.appointments.find((x) => x.id === apptId);
    if (a) a.transport.needed = true;
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "appointment.transport_requested", householdId: h.id, reference: apptId });
  await refreshEscalations(h.id);
  revalidateAll(h.id);
}

export async function connectMedicare() {
  const { h, c, asOf } = await requireCaregiver();
  if (!recordOpen(h, c, asOf) || !c.proxy.scope.includes("medicare_records")) redirect("/care/home");
  const back = h.origin === "self_registered" && !h.medicare.connected ? "/care/connect" : "/care/medications";
  let adapter: ReturnType<typeof getBlueButtonAdapter>;
  let r: Awaited<ReturnType<typeof adapter.start>>;
  try {
    adapter = getBlueButtonAdapter({ household: (id) => repo().household(id), account: (id) => repo().account(id), asOf: () => repo().asOf() });
    r = await adapter.start({ subject: { kind: "household", householdId: h.id }, returnUrl: back });
  } catch (e) {
    const reason = (e as Error).message;
    await repo().audit({ actor: `caregiver:${c.id}`, action: "medicare.authorize_start_failed", householdId: h.id, detail: reason });
    redirect(`${back}?medicare=error&reason=${encodeURIComponent(reason)}`);
  }
  await setFlowSession("bb", r.session);
  await repo().audit({ actor: `caregiver:${c.id}`, action: "medicare.authorize_start", householdId: h.id, reference: adapter.mode });
  redirect(r.redirectUrl);
}

export async function caregiverReferral(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  const resourceId = str(fd, "resourceId");
  const status = (str(fd, "status") || "contacted") as Referral["status"];
  const note = str(fd, "note");
  const existingId = str(fd, "referralId");
  await repo().updateHousehold(h.id, (d) => {
    const r = existingId ? d.referrals.find((x) => x.id === existingId) : undefined;
    if (r) {
      r.status = status;
      r.updatedOn = asOf;
      if (note) r.outcomeNote = note;
    } else d.referrals.unshift({ id: newId("ref"), resourceId, suggestedOn: asOf, suggestedBy: "caregiver", status, updatedOn: asOf, outcomeNote: note || undefined });
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "referral.updated", householdId: h.id, reference: `${resourceId}:${status}` });
  revalidateAll(h.id);
}

// ---------------- Caregiver: share with a provider, care circle ----------------

const SHARE_LABELS = ["Emergency department", "Neurologist or memory clinic", "Adult day program", "Home care agency", "Hospital or rehab", "Pharmacy", "Another family member", "Other"];

/** Create a 72-hour, PIN-protected link to the FHIR record for a provider who is not on the platform. */
export async function createShareLink(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  if (!recordOpen(h, c, asOf)) redirect("/care/home");
  const label = SHARE_LABELS.includes(str(fd, "label")) ? str(fd, "label") : str(fd, "labelOther") || "Other";
  const { link, secret, pin } = await newShareLink({ id: newId("shr"), caregiverId: c.id, label, now: new Date() });
  await repo().updateHousehold(h.id, (d) => {
    d.shares = [...(d.shares ?? []), link];
  });
  await setFlowSession("reveal", { shareId: link.id, secret, pin });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "share.created", householdId: h.id, reference: `${link.id}:${label}`, detail: `expires ${link.expiresAt}` });
  revalidateAll(h.id);
  redirect("/care/share?created=1");
}

export async function revokeShareLink(fd: FormData) {
  const { h, c } = await requireCaregiver();
  const id = str(fd, "shareId");
  await repo().updateHousehold(h.id, (d) => {
    const l = (d.shares ?? []).find((x) => x.id === id && x.createdBy === c.id);
    if (l && !l.revokedAt) l.revokedAt = new Date().toISOString();
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "share.revoked", householdId: h.id, reference: id });
  revalidateAll(h.id);
  redirect("/care/share");
}

/** Invite a second caregiver. She registers and verifies herself, then enters this code. Single use, 14 days. */
export async function createInvite(fd: FormData) {
  const { h, c, asOf } = await requireCaregiver();
  if (!recordOpen(h, c, asOf)) redirect("/care/home");
  const givenName = str(fd, "givenName");
  const relationship = (str(fd, "relationship") as Caregiver["relationship"]) || "other";
  if (!givenName) redirect("/care/circle?error=name");
  // Six digits from the platform's CSPRNG, shown as 123-456; unique among open invitations across all households.
  const open = new Set((await repo().households()).flatMap((x) => (x.invites ?? []).filter((i) => !i.usedBy && Date.parse(i.expiresAt) > Date.now()).map((i) => i.code)));
  let code = "";
  do {
    const n = new Uint32Array(2);
    crypto.getRandomValues(n);
    code = `${100 + (n[0] % 900)}-${100 + (n[1] % 900)}`;
  } while (open.has(code));
  await repo().updateHousehold(h.id, (d) => {
    d.invites = [...(d.invites ?? []), { code, givenName, relationship, createdBy: c.id, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 14 * 86400000).toISOString() }];
  });
  await repo().audit({ actor: `caregiver:${c.id}`, action: "circle.invited", householdId: h.id, reference: relationship });
  revalidateAll(h.id);
  redirect("/care/circle?invited=1");
}

/** A verified, registered caregiver joins a household with an invite code; she signs her own authorization next. */
export async function joinWithInvite(fd: FormData) {
  const { a, asOf } = await requireVerifiedAccount();
  const code = str(fd, "code").replace(/\s/g, "");
  if ((a.inviteFailures ?? 0) >= 5) redirect("/care/start?error=invite_locked");
  const hs = await repo().households();
  const now = Date.now();
  const target = hs.find((h) => (h.invites ?? []).some((i) => i.code.replace("-", "") === code.replace("-", "") && !i.usedBy && Date.parse(i.expiresAt) > now));
  if (!target) {
    a.inviteFailures = (a.inviteFailures ?? 0) + 1;
    await repo().upsertAccount(a);
    await repo().audit({ actor: `account:${a.id}`, action: "circle.join_failed", reference: `attempt ${a.inviteFailures}` });
    redirect("/care/start?error=invite");
  }
  const invite = target.invites!.find((i) => i.code.replace("-", "") === code.replace("-", ""))!;
  const cgId = newId("cg");
  await repo().updateHousehold(target.id, (d) => {
    d.caregivers.push({
      id: cgId,
      accountId: a.id,
      givenName: a.givenName,
      familyName: a.familyName,
      birthDate: a.birthDate,
      relationship: invite.relationship,
      livesWithPatient: false,
      localityFips: a.localityFips,
      phone: a.phone,
      email: a.email,
      access: a.access,
      isPrimary: d.caregivers.length === 0,
      identity: a.identity,
      proxy: { status: "requested", requestedOn: asOf, scope: [] },
      health: { phq2: [], bp: [], zbi: [], hasHomeBpCuff: false },
      hoursPerWeek: 10,
    });
    const inv = (d.invites ?? []).find((i) => i.code === invite.code)!;
    inv.usedBy = a.id;
    inv.usedAt = new Date().toISOString();
  });
  a.householdIds.push(target.id);
  a.pending = undefined;
  await repo().upsertAccount(a);
  await setCaregiverSession({ accountId: a.id, householdId: target.id, caregiverId: cgId });
  await repo().audit({ actor: `account:${a.id}`, action: "circle.joined", householdId: target.id, reference: invite.relationship });
  revalidateAll(target.id);
  redirect("/care/consent?joined=1");
}

// ---------------- Staff: session ----------------

export async function signInAsStaff(fd: FormData) {
  await refuseDemoAction("signInAsStaff", "/clinic/sign-in");
  const staffId = str(fd, "staffId");
  const staff = await repo().staff();
  const me = staff.find((s) => s.id === staffId);
  if (!me) redirect("/clinic/sign-in");
  await setStaffSession({ staffId });
  await repo().audit({ actor: `staff:${staffId}`, action: "staff.sign_in" });
  redirect(me.status === "active" ? "/clinic" : "/clinic/pending");
}

/** Clinic staff sign in through CLEAR or ID.me. New subjects land as pending until an admin approves them. */
export async function startStaffVerification(fd: FormData) {
  const providerId = str(fd, "provider") === "clear" ? "clear" : "idme";
  const email = str(fd, "email") || undefined;
  let provider: ReturnType<typeof getIdentityProvider>;
  let result: Awaited<ReturnType<typeof provider.start>>;
  try {
    provider = getIdentityProvider(providerId);
    result = await provider.start({ subject: { kind: "staff", email }, returnUrl: "/clinic/sign-in" });
  } catch (e) {
    const reason = (e as Error).message;
    await repo().audit({ actor: "staff:unknown", action: "identity.start_failed", reference: providerId, detail: reason });
    redirect(`/clinic/sign-in?verify=error&reason=${encodeURIComponent(reason)}`);
  }
  await setFlowSession("proof", result.session);
  await repo().audit({ actor: "staff:unknown", action: "identity.start", reference: `${providerId}:${provider.mode}:${result.state.slice(0, 8)}` });
  redirect(result.redirectUrl);
}

// ---------------- Admin: staff approvals and clinical lead assignment ----------------

async function requireAdmin(): Promise<string> {
  const staffId = await requireStaff();
  const me = (await repo().staff()).find((s) => s.id === staffId);
  if (!me?.isAdmin || me.status !== "active") redirect("/clinic");
  return staffId;
}

export async function approveStaff(fd: FormData) {
  const adminId = await requireAdmin();
  const id = str(fd, "staffId");
  const me = (await repo().staff()).find((s) => s.id === id);
  if (!me) return;
  const role = str(fd, "role") as StaffRole;
  const siteId = str(fd, "siteId");
  const decision = str(fd, "decision");
  if (decision === "disable") {
    me.status = "disabled";
  } else {
    if (role) me.role = role;
    if (siteId) me.siteId = siteId;
    me.credentials = str(fd, "credentials") || me.credentials;
    me.isAdmin = str(fd, "isAdmin") === "on";
    me.status = "active";
    me.approvedBy = adminId;
    me.approvedOn = await repo().asOf();
  }
  await repo().upsertStaff(me);
  await repo().audit({ actor: `staff:${adminId}`, action: decision === "disable" ? "staff.disabled" : "staff.approved", reference: `${me.id}:${me.role}:${me.siteId}` });
  revalidateAll();
}

export async function assignLead(fd: FormData) {
  const adminId = await requireAdmin();
  const householdId = str(fd, "householdId");
  const leadId = str(fd, "leadStaffId");
  const asOf = await repo().asOf();
  const lead = leadId ? (await repo().staff()).find((s) => s.id === leadId) : undefined;
  if (leadId && (!lead || lead.status !== "active" || !CLINICAL_LEAD_ROLES.includes(lead.role))) return;
  await repo().updateHousehold(householdId, (d) => {
    d.assignedLeadStaffId = lead?.id;
    d.assignedOn = lead ? asOf : undefined;
    if (lead && d.siteId !== lead.siteId && str(fd, "moveSite") === "on") d.siteId = lead.siteId;
  });
  await repo().audit({ actor: `staff:${adminId}`, action: lead ? "household.lead_assigned" : "household.lead_cleared", householdId, reference: lead?.id });
  revalidateAll(householdId);
}

export async function signOutStaff() {
  await clearStaffSession();
  redirect("/clinic/sign-in");
}

// ---------------- Staff: proxy and identity ----------------

export async function confirmProxy(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const caregiverId = str(fd, "caregiverId");
  const basis = (str(fd, "basis") || "patient") as "patient" | "poa_healthcare" | "legal_guardian";
  const asOf = await repo().asOf();
  let ok = false;
  await repo().updateHousehold(householdId, (d) => {
    const cg = d.caregivers.find((x) => x.id === caregiverId);
    if (!cg || cg.identity.status !== "verified" || cg.identity.assurance !== "IAL2") return;
    cg.proxy = { status: "confirmed", consentRecordedOn: asOf, consentBasis: basis, requestedOn: cg.proxy.requestedOn ?? asOf, confirmedOn: asOf, confirmedBy: staffId, scope: ALL_SCOPES };
    ok = true;
  });
  await repo().audit({ actor: `staff:${staffId}`, action: ok ? "proxy.confirmed" : "proxy.confirm_refused", householdId, reference: `${caregiverId}:${basis}`, detail: ok ? undefined : "Caregiver is not identity-verified at IAL2." });
  if (ok) await repo().updateHousehold(householdId, (d) => (d.escalations = d.escalations.filter((e) => e.rule !== "PROXY_NOT_CONFIRMED" || e.status === "resolved")));
  revalidateAll(householdId);
}

export async function revokeProxy(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const caregiverId = str(fd, "caregiverId");
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const cg = d.caregivers.find((x) => x.id === caregiverId);
    if (cg) cg.proxy = { ...cg.proxy, status: "revoked", revokedOn: asOf, scope: [] };
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "proxy.revoked", householdId, reference: caregiverId });
  revalidateAll(householdId);
}

/**
 * In-person identity proofing at the clinic: the enrollment coordinator checks a government ID
 * and a second piece of evidence face to face and attests. This is the rural fallback for
 * caregivers who fail remote proofing; it is a documented proofing event, not a bypass.
 */
export async function recordInPersonVerification(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const caregiverId = str(fd, "caregiverId");
  const attest = str(fd, "attest") === "on";
  if (!attest) return;
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const cg = d.caregivers.find((x) => x.id === caregiverId);
    if (!cg) return;
    cg.identity = { status: "verified", provider: "in_person", assurance: "IAL2", authenticator: "AAL2", verifiedOn: asOf, subject: `in_person|${staffId}|${caregiverId}`, attempts: cg.identity.attempts + 1 };
    d.escalations = d.escalations.filter((e) => e.rule !== "IDENTITY_NOT_VERIFIED");
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "identity.in_person_verified", householdId, reference: caregiverId, detail: "Staff attested to in-person document check (IAL2 supervised remote/in-person equivalent)." });
  await refreshEscalations(householdId);
  revalidateAll(householdId);
}

// ---------------- Staff: contacts, escalations, plan ----------------

export async function logContact(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const asOf = await repo().asOf();
  const kind = str(fd, "kind") as ContactKind;
  const minutes = Math.max(1, num(fd, "minutes"));
  const supports = fd.getAll("supports").map(String) as ("care_management" | "caregiver_training" | "cognitive_assessment")[];
  await repo().updateHousehold(householdId, (d) => {
    d.contacts.push({ id: newId("ct"), date: str(fd, "date") || asOf, kind, byStaffId: staffId, minutes, summary: str(fd, "summary").slice(0, 600), supports: supports.length ? supports : ["care_management"] });
    d.escalations = d.escalations.map((e) => (e.rule === "CADENCE_OVERDUE" && e.status !== "resolved" ? { ...e, status: "resolved", resolvedOn: asOf, resolvedBy: staffId, resolution: "Contact logged." } : e));
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "contact.logged", householdId, reference: `${kind}:${minutes}m` });
  revalidateAll(householdId);
}

export async function snoozeEscalation(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const id = str(fd, "escalationId");
  const days = Math.min(30, Math.max(1, num(fd, "days") || 7));
  const asOf = await repo().asOf();
  const until = new Date(Date.parse(asOf) + days * 86400000).toISOString().slice(0, 10);
  await repo().updateHousehold(householdId, (d) => {
    const e = d.escalations.find((x) => x.id === id);
    if (e && e.status !== "resolved") {
      e.snoozedUntil = until;
      e.snoozedBy = staffId;
    }
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "escalation.snoozed", householdId, reference: `${id}:${days}d` });
  revalidateAll(householdId);
}

export async function acknowledgeEscalation(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const id = str(fd, "escalationId");
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const e = d.escalations.find((x) => x.id === id);
    if (e && e.status === "open") Object.assign(e, { status: "acknowledged", acknowledgedBy: staffId, acknowledgedOn: asOf });
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "escalation.acknowledged", householdId, reference: id });
  revalidateAll(householdId);
}

export async function resolveEscalation(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const id = str(fd, "escalationId");
  const resolution = str(fd, "resolution").slice(0, 400);
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const e = d.escalations.find((x) => x.id === id);
    if (e) Object.assign(e, { status: "resolved", resolvedOn: asOf, resolvedBy: staffId, resolution: resolution || "Resolved." });
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "escalation.resolved", householdId, reference: id });
  revalidateAll(householdId);
}

export async function routePhq2(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const caregiverId = str(fd, "caregiverId");
  const date = str(fd, "date");
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const cg = d.caregivers.find((x) => x.id === caregiverId);
    const p = cg?.health.phq2.find((x) => x.date === date);
    if (p) p.routedOn = asOf;
    d.escalations = d.escalations.map((e) => (e.rule === "PHQ2_POSITIVE" && e.status !== "resolved" ? { ...e, status: "resolved", resolvedOn: asOf, resolvedBy: staffId, resolution: "Warm hand-off to caregiver's own provider / behavioral health recorded." } : e));
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "caregiver.phq2_routed", householdId, reference: caregiverId });
  revalidateAll(householdId);
}

export async function completeReconciliation(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    d.medReconciliationCompletedOn = asOf;
    d.escalations = d.escalations.map((e) => (e.rule === "MED_DISCREPANCY" && e.status !== "resolved" ? { ...e, status: "resolved", resolvedOn: asOf, resolvedBy: staffId, resolution: "Reconciled with caregiver." } : e));
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "medication.reconciliation_completed", householdId });
  revalidateAll(householdId);
}

export async function updateMedication(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const medId = str(fd, "medicationId");
  const op = str(fd, "op"); // confirm | stop | reactivate
  await repo().updateHousehold(householdId, (d) => {
    const m = d.medications.find((x) => x.id === medId);
    if (!m) return;
    if (op === "confirm") {
      m.source = "clinic";
      m.status = "active";
    } else if (op === "stop") m.status = "stopped";
    else if (op === "reactivate") m.status = "active";
  });
  await repo().audit({ actor: `staff:${staffId}`, action: `medication.${op}`, householdId, reference: medId });
  revalidateAll(householdId);
}

export async function addClinicMedication(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const name = str(fd, "name").toLowerCase();
  if (!name) return;
  const staff = (await repo().staff()).find((s) => s.id === staffId);
  await repo().updateHousehold(householdId, (d) => d.medications.push({ id: newId("med"), name, strength: str(fd, "strength"), sig: str(fd, "sig"), source: "clinic", status: "active", prescriber: staff?.name }));
  await repo().audit({ actor: `staff:${staffId}`, action: "medication.added", householdId });
  revalidateAll(householdId);
}

export async function addFillFromClaims(fd: FormData) {
  // Clinic adopts a Medicare-filled drug onto the list after confirming with the caregiver.
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const name = str(fd, "name").toLowerCase();
  const strength = str(fd, "strength");
  await repo().updateHousehold(householdId, (d) => d.medications.push({ id: newId("med"), name, strength, sig: str(fd, "sig") || "as directed", source: "medicare", status: "active", prescriber: str(fd, "prescriber") || "Outside prescriber (confirm)" }));
  await repo().audit({ actor: `staff:${staffId}`, action: "medication.adopted_from_claims", householdId });
  revalidateAll(householdId);
}

export async function updateStaging(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const asOf = await repo().asOf();
  const cdrRaw = str(fd, "cdr");
  const fast = str(fd, "fast") as FastStage | "";
  const npiq = str(fd, "npiq");
  let tier: CareTier | null = null;
  await repo().updateHousehold(householdId, (d) => {
    d.staging = { cdrGlobal: cdrRaw ? (Number(cdrRaw) as CdrGlobal) : undefined, fast: fast || undefined, assessedOn: asOf, assessedBy: staffId, npiqSeverity: npiq ? Number(npiq) : undefined };
    const p = primaryCaregiver(d);
    const t = determineTier(d.staging, !!p, p?.health.zbi.at(-1)?.total);
    tier = t.tier;
    if (t.tier) {
      d.carePlan.tier = t.tier;
      d.carePlan.tierSetOn = asOf;
      d.carePlan.contactCadenceDays = CADENCE_DAYS[t.tier];
    }
    d.escalations = d.escalations.filter((e) => e.rule !== "STAGING_CONFLICT");
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "staging.updated", householdId, reference: `tier=${tier ?? "unset"}` });
  await refreshEscalations(householdId);
  revalidateAll(householdId);
}

export async function reviewCarePlan(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const asOf = await repo().asOf();
  const newGoal = str(fd, "newGoal");
  const owner = (str(fd, "owner") || "shared") as "caregiver" | "clinic" | "shared";
  const respite = str(fd, "respite");
  await repo().updateHousehold(householdId, (d) => {
    if (newGoal) d.carePlan.goals.push({ id: newId("g"), text: newGoal.slice(0, 200), owner, status: "active" });
    if (respite) d.carePlan.respiteArrangement = respite.slice(0, 200);
    d.carePlan.reviewedOn = asOf;
    d.carePlan.reviewedBy = staffId;
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "careplan.reviewed", householdId });
  revalidateAll(householdId);
}

export async function setGoalStatus(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const goalId = str(fd, "goalId");
  const status = str(fd, "status") as "active" | "met" | "dropped";
  await repo().updateHousehold(householdId, (d) => {
    const gl = d.carePlan.goals.find((x) => x.id === goalId);
    if (gl) gl.status = status;
  });
  await repo().audit({ actor: `staff:${staffId}`, action: `careplan.goal_${status}`, householdId, reference: goalId });
  revalidateAll(householdId);
}

export async function scheduleAppointment(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const a: Appointment = {
    id: newId("ap"),
    date: str(fd, "date"),
    time: str(fd, "time") || undefined,
    purpose: str(fd, "purpose") as Appointment["purpose"],
    withName: str(fd, "withName"),
    location: str(fd, "location"),
    status: "scheduled",
    transport: { needed: str(fd, "transportNeeded") === "on", arranged: false },
    forPerson: "patient",
  };
  if (!a.date) return;
  await repo().updateHousehold(householdId, (d) => d.appointments.push(a));
  await repo().audit({ actor: `staff:${staffId}`, action: "appointment.scheduled", householdId, reference: a.purpose });
  await refreshEscalations(householdId);
  revalidateAll(householdId);
}

export async function updateAppointment(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const id = str(fd, "appointmentId");
  const op = str(fd, "op"); // arrange | completed | missed | cancelled
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const a = d.appointments.find((x) => x.id === id);
    if (!a) return;
    if (op === "arrange") {
      a.transport.arranged = true;
      a.transport.provider = str(fd, "provider") || "Arranged by clinic";
      d.escalations = d.escalations.map((e) => (e.key === `TRANSPORT_UNARRANGED:${id}` && e.status !== "resolved" ? { ...e, status: "resolved", resolvedOn: asOf, resolvedBy: staffId, resolution: `Ride arranged: ${a.transport.provider}` } : e));
    } else if (op === "completed" || op === "missed" || op === "cancelled") {
      a.status = op;
      if (op === "completed" && a.purpose === "annual_wellness") d.lastAnnualWellnessOn = a.date;
      if (op === "completed" && a.purpose === "cognitive_assessment") d.lastCognitiveAssessmentOn = a.date;
    }
  });
  await repo().audit({ actor: `staff:${staffId}`, action: `appointment.${op}`, householdId, reference: id });
  await refreshEscalations(householdId);
  revalidateAll(householdId);
}

export async function clinicSendMessage(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const body = str(fd, "body").slice(0, 1000);
  if (!body) return;
  const staff = (await repo().staff()).find((s) => s.id === staffId);
  await repo().updateHousehold(householdId, (d) => {
    d.messages.push({ id: newId("msg"), at: new Date().toISOString(), from: "clinic", authorId: staffId, authorName: staff?.name ?? staffId, body });
    for (const m of d.messages) if (m.from === "caregiver" && !m.readAt) m.readAt = new Date().toISOString();
  });
  await repo().audit({ actor: `staff:${staffId}`, action: "message.sent", householdId });
  revalidateAll(householdId);
}

export async function sendSmsPrompt(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const caregiverId = str(fd, "caregiverId");
  const template = str(fd, "template");
  const h = await repo().household(householdId);
  const cg = h?.caregivers.find((c) => c.id === caregiverId);
  if (!h || !cg) return;
  const body =
    template === "verify"
      ? `CareShare: ${cg.givenName}, here is your verification link to see ${h.patient.givenName}'s care plan. Reply HELP for a phone walk-through.`
      : template === "checkin"
        ? `CareShare check-in: on a scale of 0-4, how stressed have you felt this week caring for ${h.patient.givenName}? Reply with a number.`
        : `CareShare: reminder of ${h.patient.givenName}'s visit. Reply RIDE if you need transportation.`;
  const sms = getSmsAdapter();
  const r = await sms.send({ to: cg.phone, body });
  await repo().audit({ actor: `staff:${staffId}`, action: `sms.${template}`, householdId, reference: r.reference });
  revalidateAll(householdId);
}

export async function linkEhr(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const h = await repo().household(householdId);
  if (!h) return;
  const ehr = getEhrAdapter();
  const m = await ehr.matchPatient({ givenName: h.patient.givenName, familyName: h.patient.familyName, birthDate: h.patient.birthDate });
  if (m) await repo().updateHousehold(householdId, (d) => (d.patient.ehrPatientId = m.ehrPatientId));
  await repo().audit({ actor: `staff:${staffId}`, action: m ? "ehr.linked" : "ehr.no_match", householdId, reference: m?.ehrPatientId });
  revalidateAll(householdId);
}

export async function pushPlanToEhr(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const h = await repo().household(householdId);
  if (!h?.patient.ehrPatientId) return;
  const ehr = getEhrAdapter();
  const text = [`CareShare shared care plan (${h.carePlan.tier ?? "no tier"}).`, ...h.carePlan.goals.filter((g) => g.status === "active").map((g) => `Goal: ${g.text}`), ...h.carePlan.watchFor.map((w) => `Watch for: ${w}`)].join("\n");
  const r = await ehr.writeCarePlan(h.patient.ehrPatientId, text);
  await repo().audit({ actor: `staff:${staffId}`, action: "ehr.careplan_written", householdId, reference: r.reference });
  revalidateAll(householdId);
}

export async function recordEdVisit(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  await repo().updateHousehold(householdId, (d) => d.edVisits.push({ date: str(fd, "date"), reason: str(fd, "reason").slice(0, 120), source: "partner_reported", admitted: str(fd, "admitted") === "on" }));
  await repo().audit({ actor: `staff:${staffId}`, action: "ed_visit.recorded", householdId });
  await refreshEscalations(householdId);
  revalidateAll(householdId);
}

export async function generateSummary(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const month = str(fd, "month");
  const asOf = await repo().asOf();
  await repo().updateHousehold(householdId, (d) => {
    const s = buildMonthlySummary(d, month, asOf);
    d.summaries = [...d.summaries.filter((x) => x.month !== month), s].sort((a, b) => a.month.localeCompare(b.month));
  });
  const h = await repo().household(householdId);
  let ref: string | undefined;
  if (h?.patient.ehrPatientId && str(fd, "toEhr") === "on") {
    const s = h.summaries.find((x) => x.month === month)!;
    ref = (await getEhrAdapter().writeNote(h.patient.ehrPatientId, `CareShare monthly summary ${month}`, `${s.contacts} contacts, ${s.contactMinutes} min; ${s.symptomsLogged} symptoms; ${s.notes}`)).reference;
  }
  await repo().audit({ actor: `staff:${staffId}`, action: "summary.generated", householdId, reference: ref ?? month });
  revalidateAll(householdId);
}

export async function clinicReferral(fd: FormData) {
  const staffId = await requireStaff();
  const householdId = str(fd, "householdId");
  const asOf = await repo().asOf();
  const resourceId = str(fd, "resourceId");
  const existingId = str(fd, "referralId");
  const status = (str(fd, "status") || "suggested") as Referral["status"];
  const note = str(fd, "note");
  const reportBack = str(fd, "reportBack") === "on";
  const resources = await repo().resources();
  const res = resources.find((r) => r.id === resourceId);
  let receipt: string | undefined;
  if (reportBack && res) {
    const h = await repo().household(householdId);
    const dir = getDirectoryAdapter(async () => resources);
    receipt = (await dir.reportOutcome({ listingId: res.directory.listingId, localityFips: h!.patient.localityFips, status, category: res.category as ResourceCategory })).receipt;
  }
  await repo().updateHousehold(householdId, (d) => {
    const r = existingId ? d.referrals.find((x) => x.id === existingId) : undefined;
    if (r) {
      r.status = status;
      r.updatedOn = asOf;
      if (note) r.outcomeNote = note;
      if (receipt) r.reportedBackOn = asOf;
    } else d.referrals.unshift({ id: newId("ref"), resourceId, suggestedOn: asOf, suggestedBy: "clinic", status, updatedOn: asOf, outcomeNote: note || undefined, reportedBackOn: receipt ? asOf : undefined });
  });
  await repo().audit({ actor: `staff:${staffId}`, action: receipt ? "referral.reported_back" : "referral.updated", householdId, reference: receipt ?? `${resourceId}:${status}` });
  revalidateAll(householdId);
}

export async function enrollHousehold(fd: FormData) {
  const staffId = await requireStaff();
  const asOf = await repo().asOf();
  const sites = await repo().sites();
  const localityFips = str(fd, "localityFips");
  const site = sites.find((s) => s.localityFips === localityFips) ?? sites[0];
  const hid = newId("hh");
  const cgName = str(fd, "cgGivenName");
  const h: Household = {
    id: hid,
    siteId: site.id,
    patient: { id: newId("pt"), givenName: str(fd, "givenName"), familyName: str(fd, "familyName"), birthDate: str(fd, "birthDate"), sex: (str(fd, "sex") as "F" | "M") || "F", mbi: "SYNTHETIC", coverage: { partA: true, partB: true, partC: str(fd, "partC") === "on", partD: true, medicaid: str(fd, "medicaid") === "on" }, residence: "family_home", localityFips, diagnoses: [{ code: str(fd, "dxCode") || "F03.90", display: str(fd, "dxDisplay") || "Unspecified dementia" }] },
    caregivers: cgName
      ? [
          {
            id: newId("cg"),
            givenName: cgName,
            familyName: str(fd, "cgFamilyName") || str(fd, "familyName"),
            birthDate: str(fd, "cgBirthDate") || "1965-01-01",
            relationship: (str(fd, "relationship") as Caregiver["relationship"]) || "daughter",
            livesWithPatient: str(fd, "livesWith") === "on",
            localityFips,
            phone: str(fd, "cgPhone") || "000-000-0000",
            access: { smartphone: str(fd, "smartphone") === "on", broadband: (str(fd, "broadband") as "ok" | "low" | "none") || "low", preferredChannel: str(fd, "smartphone") === "on" ? "app" : "sms" },
            isPrimary: true,
            identity: { status: "not_started", attempts: 0 },
            proxy: { status: "not_requested", scope: [] },
            health: { phq2: [], bp: [], zbi: [], hasHomeBpCuff: false },
            hoursPerWeek: 20,
          },
        ]
      : [],
    origin: "clinic_enrolled",
    consents: [],
    assignedLeadStaffId: str(fd, "leadStaffId") || undefined,
    assignedOn: str(fd, "leadStaffId") ? asOf : undefined,
    status: "enrolling",
    enrolledOn: asOf,
    referralSource: (str(fd, "referralSource") as Household["referralSource"]) || "clinic",
    carePlan: { tier: null, contactCadenceDays: 30, goals: [], watchFor: ["Sudden change in confusion", "Fall", "Not drinking or new trouble urinating", "Frightening behavior or trying to leave the house"], whoToCall: [{ label: `${site.orgName} (daytime)`, phone: site.phone }, { label: "Emergency", phone: "911" }] },
    medications: [],
    medicareFills: [],
    medicare: { connected: false },
    symptomLog: [],
    appointments: [],
    messages: [],
    contacts: [],
    referrals: [],
    escalations: [],
    edVisits: [],
    summaries: [],
  };
  if (!h.patient.givenName || !h.patient.familyName || !h.patient.birthDate || !localityFips) return;
  await repo().addHousehold(h);
  await repo().audit({ actor: `staff:${staffId}`, action: "household.enrolled", householdId: hid, reference: localityFips });
  revalidateAll(hid);
  redirect(`/clinic/households/${hid}`);
}

export async function resetDemo() {
  if (await refuseDemoAction("resetDemo")) return;
  await repo().reset();
  await repo().audit({ actor: "system", action: "demo.reset" });
  revalidateAll();
}
