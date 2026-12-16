import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { buildAuditExport, monthBounds, periodIsClosed, previousMonth, retainUntil, type AuditExportRow } from "../audit-export";
import { GENESIS, auditHash, verifyChain } from "../audit-hash";

function chain(tenantId: string, ats: string[], startId: number, from = GENESIS): AuditExportRow[] {
  let prev = from;
  return ats.map((at, i) => {
    const row = { at, tenantId, actor: "staff:s1", action: "household.viewed", householdId: "hh_1", reference: null, detail: null };
    const hash = auditHash(prev, row);
    const out = { ...row, id: String(startId + i), prevHash: prev, hash };
    prev = hash;
    return out;
  });
}

describe("audit export", () => {
  it("works out the period, the scheduled month and the retain-until date", () => {
    expect(monthBounds("2027-01")).toEqual({ from: "2027-01-01T00:00:00.000Z", to: "2027-02-01T00:00:00.000Z" });
    expect(() => monthBounds("2027-13")).toThrow(/YYYY-MM/);
    expect(previousMonth(new Date("2027-01-02T08:00:00Z"))).toBe("2026-12");
    expect(retainUntil("2027-01")).toBe("2033-02-02T00:00:00.000Z");
  });

  it("only treats a month as exportable once it is over", () => {
    expect(periodIsClosed("2027-01", new Date("2027-01-31T23:59:59Z"))).toBe(false);
    expect(periodIsClosed("2027-01", new Date("2027-02-01T00:00:00Z"))).toBe(true);
  });

  it("writes one line per event, per tenant in id order, with a manifest that matches the body", () => {
    const a = chain("clinic-a", ["2027-01-03T10:00:00.000Z", "2027-01-04T10:00:00.000Z", "2027-01-20T10:00:00.000Z"], 1);
    const b = chain("clinic-b", ["2027-01-05T10:00:00.000Z"], 10);
    const { body, manifest } = buildAuditExport([a[2], b[0], a[0], a[1]], "2027-01", "2027-02-02T07:00:00.000Z");
    const lines = body.trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual(["1", "2", "3", "10"]);
    expect(manifest.events).toBe(4);
    expect(manifest.tenants).toEqual([
      { tenantId: "clinic-a", events: 3, firstId: "1", lastId: "3", chainsFrom: GENESIS, lastHash: a[2].hash },
      { tenantId: "clinic-b", events: 1, firstId: "10", lastId: "10", chainsFrom: GENESIS, lastHash: b[0].hash },
    ]);
    expect(manifest.bodySha256).toBe(createHash("sha256").update(body).digest("hex"));
    // The exported lines are enough to re-verify the chain without the database.
    expect(verifyChain(lines.filter((l) => l.tenantId === "clinic-a"))).toMatchObject({ ok: true, checked: 3 });
  });

  it("links consecutive months: next month chains from this month's last hash", () => {
    const jan = chain("clinic-a", ["2027-01-03T10:00:00.000Z"], 1);
    const feb = chain("clinic-a", ["2027-02-03T10:00:00.000Z"], 2, jan[0].hash);
    const m1 = buildAuditExport(jan, "2027-01").manifest;
    const m2 = buildAuditExport(feb, "2027-02").manifest;
    expect(m2.tenants[0].chainsFrom).toBe(m1.tenants[0].lastHash);
  });

  it("refuses to export a tampered or out-of-period trail, and handles an empty month", () => {
    const a = chain("clinic-a", ["2027-01-03T10:00:00.000Z", "2027-01-04T10:00:00.000Z"], 1);
    expect(() => buildAuditExport([a[0], { ...a[1], action: "forged" }], "2027-01")).toThrow(/chain broken/);
    expect(() => buildAuditExport(a, "2027-02")).toThrow(/outside 2027-02/);
    const empty = buildAuditExport([], "2027-03");
    expect(empty.body).toBe("");
    expect(empty.manifest).toMatchObject({ events: 0, tenants: [] });
  });
});
