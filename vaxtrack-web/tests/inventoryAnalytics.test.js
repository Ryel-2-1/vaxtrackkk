import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ANALYTICS_DISCLAIMER,
  HORIZONS,
  PRIMARY_HORIZON,
  STALE_AFTER_DAYS,
  analyticsConfigPayload,
  configFormFrom,
  forecastRow,
  forecastsByVaccine,
  formatQuantity,
  isStale,
  sortRows,
} from "../src/services/inventoryAnalytics.js";

// Admin › Suggested Orders (web). The page shows only what the server worked
// out (functions/src/suggestedOrders.js); these tests pin that nothing is fabricated, that the empty state
// is honest, and that the web and server agree on every shared rule.

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (...p) => readFileSync(join(root, ...p), "utf8").replace(/\r\n/g, "\n");
const require = createRequire(import.meta.url);
const serverRisk = require("../functions/src/analyticsRisk.js");
const serverAnalytics = require("../functions/src/inventoryAnalytics.js");
const serverRun = require("../functions/src/inventoryAnalyticsRun.js");
const { buildSuggestedOrders } = require("../functions/src/suggestedOrders.js");

const ts = (iso) => ({ toMillis: () => Date.parse(iso) });
const LONG_NAME = "Moderna COVID-19 Vaccine (Bivalent, Original and Omicron BA.4/BA.5) — 0.5 mL multi-dose vial";

/** Run the SERVER's plan and suggestions over the same documents (nothing hand-written). */
function suggest(input) {
  const plan = serverRun.buildAnalyticsPlan(input);
  return buildSuggestedOrders({ ...input, run: plan.run, forecasts: plan.forecasts }).suggestions;
}
const monthOf = (docs, vaccineId) => forecastRow(docs.find((d) => d.vaccineId === vaccineId && d.horizonDays === 30));

function serverForecasts() {
  const line = (q) => ({ productKey: "vacA", quantity: q, reservedQuantity: q, backorderedQuantity: 0 });
  return suggest({
    now: new Date("2026-10-09T04:00:00.000Z"),
    orders: Array.from({ length: 10 }, (_, i) => ({
      id: `o${i}`,
      data: { status: "delivered", requestedDeliveryDate: serverAnalytics.addDays("2026-07-27", 7 * i), items: [line(70)] },
    })),
    batches: [{ id: "b1", data: { vaccineId: "vacA", quantity: 500, reservedQuantity: 0, status: "OK", expiryDate: "2027-12-31", arrivalDate: "2026-07-27" } }],
    vaccines: [
      { id: "vacA", data: { vaccineName: LONG_NAME, internalSku: "MOD-STG-001-BIVALENT-0.5ML" } },
      { id: "vacB", data: { vaccineName: "Hepatitis B Vaccine" } },
    ],
    configs: [],
  });
}

test("the web's shared constants equal the server's", () => {
  assert.deepEqual(HORIZONS, serverAnalytics.HORIZONS);
  assert.equal(PRIMARY_HORIZON, serverAnalytics.PRIMARY_HORIZON);
  assert.equal(ANALYTICS_DISCLAIMER, "Suggested orders are only a guide and never change stock by themselves.");
});

test("31 · rows show only stored figures: a missing value is '—' or its reason, never a number", () => {
  const docs = serverForecasts();
  const b = monthOf(docs, "vacB");
  assert.equal(b.predicted, "—", "insufficient history: no forecast");
  assert.equal(b.insufficient, true);
  assert.equal(b.suggested, "—", "no sales history → no suggested order");
  assert.equal(b.sku, "No SKU");
  assert.equal(b.confidence, "Insufficient data");
  assert.equal(b.riskLabel, "Unknown");

  const a = monthOf(docs, "vacA");
  assert.equal(a.predicted, "300");
  assert.equal(a.free, "500");
  assert.equal(a.suggested, "0", "500 in stock covers the 300 expected");

  // A document with nothing in it renders nothing invented.
  const empty = forecastRow({ vaccineId: "x", stockoutRiskLevel: "bogus" });
  for (const key of ["free", "suggested", "backordered", "predicted", "currentShortage", "totalShortage"]) assert.equal(empty[key], "—", key);
  assert.equal(empty.forecastShortage, "Insufficient history", "no forecast → no forecasted-shortage number");
  assert.equal(empty.risk, "unknown");
  assert.equal(empty.name, "Name not recorded");
  for (const bad of [null, undefined, -1, 1.5, "300", Number.NaN]) assert.equal(formatQuantity(bad), "—", String(bad));
});

test("31 · the page has no sample data and never computes a forecast itself", () => {
  const page = read("src/pages/admin/AiInventoryAnalytics.jsx");
  assert.doesNotMatch(page, /sample(Forecasts?|Data|Rows)|mock|placeholderForecast|fakeForecast|DEMO_/i);
  assert.doesNotMatch(page, /functions\/src|forecastEngine|predict\(/, "no forecasting in the browser");
  assert.match(page, /loadSuggestedOrders\(\)/);
  assert.match(read("src/services/suggestedOrdersService.js"), /httpsCallable\([^\n]*"getSuggestedOrders"\)/);
  const service = read("src/services/inventoryAnalyticsService.js");
  // The only client write is the configuration.
  assert.equal((service.match(/setDoc\(/g) ?? []).length, 1);
  assert.match(service, /setDoc\(doc\(db, CONFIG, vaccineId\)/);
  assert.doesNotMatch(service, /addDoc|updateDoc|deleteDoc|writeBatch|runTransaction/);
});

test("32 · loading, failing and having nothing to show are three different states", () => {
  assert.equal(forecastsByVaccine(serverForecasts()).size, 2);
  assert.equal(forecastsByVaccine([]).size, 0);
  const page = read("src/pages/admin/AiInventoryAnalytics.jsx");
  assert.match(page, /rows\.length === 0/);
  assert.match(page, /\{NO_FORECAST_MESSAGE\}/);
  assert.match(page, /Working out what to order…/);
  assert.match(page, /onClick=\{refresh\}>Try again/);
  // A failed refresh keeps the list and says how old it is; a late answer never replaces a newer one.
  assert.match(page, /The list below was worked out at \{formatCheckedTime\(result\.checkedAtMs\)\}/);
  assert.match(page, /request === requestRef\.current/);
  // Without sales history, only waiting orders are suggested, and the page says so.
  assert.match(page, /\{!history && \(/);
  assert.match(page, /Sales data is old/);
  assert.match(page, /of the 4 weeks of sales needed/);
  const service = read("src/services/suggestedOrdersService.js");
  assert.match(service, /You do not have permission to view suggested orders/);
});

test("33 · full vaccine names and SKUs stay readable — never truncated", () => {
  const docs = serverForecasts();
  const a = monthOf(docs, "vacA");
  assert.equal(a.name, LONG_NAME);
  assert.equal(a.sku, "MOD-STG-001-BIVALENT-0.5ML");
  const css = read("src/pages/admin/AiInventoryAnalytics.css");
  assert.doesNotMatch(css, /text-overflow:\s*ellipsis|line-clamp/);
  const nameRule = css.slice(css.indexOf(".aia-main-table .aia-name"), css.indexOf("}", css.indexOf(".aia-main-table .aia-name")));
  assert.match(nameRule, /white-space: normal/);
  assert.match(nameRule, /overflow-wrap: anywhere/);
});

test("the most urgent vaccine comes first, then whichever runs out soonest", () => {
  assert.deepEqual(sortRows([{ risk: "high", name: "A", lastsDays: 20 }, { risk: "high", name: "B", lastsDays: 3 }]).map((r) => r.name), ["B", "A"]);
  const sorted = sortRows([
    { risk: "low", name: "B" },
    { risk: "high", name: "Z" },
    { risk: "unknown", name: "A" },
    { risk: "medium", name: "C" },
  ]);
  assert.deepEqual(sorted.map((r) => r.risk), ["high", "medium", "unknown", "low"]);
});

test("old sales history is detected", () => {
  const generated = ts("2026-10-01T00:00:00Z");
  assert.equal(isStale(generated, Date.parse("2026-10-07T00:00:00Z")), false);
  assert.equal(isStale(generated, Date.parse(`2026-10-0${1 + STALE_AFTER_DAYS}T00:00:01Z`)), true);
  assert.equal(isStale(null), true, "no time at all is never treated as fresh");
});

test("30 · the busy-season form accepts exactly what the server and rules accept", () => {
  const cases = [
    [{ busyMonths: "", busyMonthlyVials: "" }, true], // no busy season
    [{ busyMonths: "12", busyMonthlyVials: "500" }, true],
    [{ busyMonths: "11,12", busyMonthlyVials: "1" }, true],
    [{ busyMonths: "1,2,3,4,5,6,7,8,9,10,11,12", busyMonthlyVials: "100000000" }, true],
    [{ busyMonths: "12", busyMonthlyVials: "" }, false],
    [{ busyMonths: "12", busyMonthlyVials: "0" }, false],
    [{ busyMonths: "12", busyMonthlyVials: "100000001" }, false],
    [{ busyMonths: "12", busyMonthlyVials: "2.5" }, false],
    [{ busyMonths: "13", busyMonthlyVials: "500" }, false],
    [{ busyMonths: "12,12", busyMonthlyVials: "500" }, false],
  ];
  for (const [form, ok] of cases) {
    const web = analyticsConfigPayload("vacA", form);
    assert.equal(web.ok, ok, JSON.stringify(form));
    if (ok) {
      const stored = { ...web.value, updatedAt: ts("2026-10-09T00:00:00Z"), updatedByUid: "admin1" };
      assert.equal(serverRisk.validateAnalyticsConfig(stored, "vacA").ok, true, JSON.stringify(form));
      assert.deepEqual(configFormFrom(stored), form, "round-trips");
    }
  }
  assert.equal(analyticsConfigPayload("a/b", cases[0][0]).ok, false);
  assert.match(read("firestore.rules"), /d\.busyIncreasePercent >= 0 && d\.busyIncreasePercent <= 300/);
});

test("the page is an Admin route in the persistent shell, linked from the sidebar", () => {
  const app = read("src/App.jsx");
  assert.match(app, /const AiInventoryAnalytics = rolePage\("admin", \(\) => import\("\.\/pages\/admin\/AiInventoryAnalytics"\)\);/);
  assert.match(app, /<Route path="\/admin\/ai-inventory-analytics" element=\{<AiInventoryAnalytics \/>\} \/>/);
  const shell = read("src/components/admin/AdminShell.jsx");
  assert.match(shell, /"\/admin\/ai-inventory-analytics": "Suggested Orders"/);
  // The route's wrapper class lives in the shell's class map (adminShellClasses.js).
  assert.match(read("src/components/admin/adminShellClasses.js"), /"\/admin\/ai-inventory-analytics": "inventory-page adl-root"/);
  const sidebar = read("src/components/admin/AdminSidebar.jsx");
  assert.match(sidebar, /to="\/admin\/ai-inventory-analytics"/);
  assert.match(sidebar, /"\/admin\/ai-inventory-analytics": "aiInventoryAnalytics"/);
  const page = read("src/pages/admin/AiInventoryAnalytics.jsx");
  assert.doesNotMatch(page, /<h1\b|<AdminSidebar|className="inventory-page/, "content only — the shell owns title and sidebar");
  assert.match(page, /\{ANALYTICS_DISCLAIMER\} Nothing is ordered automatically/);
  assert.match(page, /<InfoHint label="About these amounts">\{about\}/, "the explanations sit behind one icon");
});

test("the page names its environment; staging carries the seed/test-data warning", async () => {
  const { environmentNotice, STAGING_DATA_WARNING } = await import("../src/services/inventoryAnalytics.js");
  assert.equal(STAGING_DATA_WARNING, serverRun.STAGING_DATA_WARNING);
  assert.equal(STAGING_DATA_WARNING, "Staging may contain seed or test orders. Forecasts must not be treated as real client demand.");
  assert.deepEqual(environmentNotice("vaxtrack-staging"), { projectId: "vaxtrack-staging", label: "Staging", warning: STAGING_DATA_WARNING });
  assert.deepEqual(environmentNotice("vaxtrack-bef1b"), { projectId: "vaxtrack-bef1b", label: "Production", warning: null });
  assert.equal(environmentNotice("demo-x").warning, null);
  for (const none of [undefined, null, "", "  "]) assert.equal(environmentNotice(none), null);
  const page = read("src/pages/admin/AiInventoryAnalytics.jsx");
  assert.match(page, /environmentNotice\(import\.meta\.env\.VITE_FIREBASE_PROJECT_ID\)/);
  assert.match(page, /environment\?\.warning,/);
});

test("the page separates a current shortage, a forecasted shortage and insufficient forecast history", () => {
  // The staging case: 0 available, 2 backordered, not enough history — built by the SERVER plan.
  const line = (q) => ({ productKey: "vacA", quantity: q, reservedQuantity: q, backorderedQuantity: 0 });
  const docs = suggest({
    now: new Date("2026-10-09T04:00:00.000Z"),
    orders: [
      { id: "d1", data: { status: "delivered", requestedDeliveryDate: "2026-09-29", items: [line(1)] } },
      { id: "open", data: { status: "pending_dispatch", allocationVersion: 2, allocationOpen: true, requestedDeliveryDate: "2026-10-20",
        items: [{ productKey: "vacA", quantity: 2, reservedQuantity: 0, backorderedQuantity: 2 }] } },
    ],
    batches: [{ id: "b1", data: { vaccineId: "vacA", quantity: 0, reservedQuantity: 0, status: "OK", expiryDate: "2027-12-31", arrivalDate: "2026-09-28" } }],
    vaccines: [{ id: "vacA", data: { vaccineName: "Vaccine A", internalSku: "SKU-A" } }],
    configs: [],
  });
  const row = monthOf(docs, "vacA");
  assert.deepEqual(
    [row.risk, row.riskBasisLabel, row.currentShortage, row.hasCurrentShortage, row.forecastShortage, row.predicted, row.confidence, row.suggested],
    ["high", "Current shortage", "2", true, "Insufficient history", "—", "Insufficient data", "2"],
    "the 2 vials an order waits for are suggested, and no future need is made up"
  );
  const page = read("src/pages/admin/AiInventoryAnalytics.jsx");
  // Plain words (2026-11-10), same separation: a shortage from orders already
  // placed is never blended with an estimated one.
  const service = read("src/services/inventoryAnalytics.js");
  assert.match(service, /label: "Short now, for orders already placed"/);
  assert.match(service, /label: `Short in the next \$\{days\} days, if orders come as expected`/);
  assert.match(page, /<th className="aia-num">Short if orders come as expected<\/th>/);
  assert.match(page, /formatQuantity\(c\.forecastShortageQuantity\)/);
  assert.doesNotMatch(page, /totalProjectedShortageQuantity/, "the table never blends the two");
  assert.match(page, /of the 4 weeks of sales needed/);
  assert.match(page, /Orders already placed are short \{row\.currentShortage\}/);
});
