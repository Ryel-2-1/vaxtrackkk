import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FORECAST_STATUS_HELP, forecastAdvice, forecastRow, orderTotals, stockBar, forecastViewCounts, plainDataNote, plainFigures, plainForecastStory, plainSeasonLine, seasonSummary, shortDay } from "../src/services/inventoryAnalytics.js";

const row = (over = {}) => ({ risk: "unknown", suggestedQuantity: null, insufficient: false, hasBackorders: false, backordered: "0", lastsDays: null, expiringQuantity: 0, ...over });

test("a vaccine to order says how many vials and why", () => {
  const a = forecastAdvice(row({ risk: "high", suggestedQuantity: 90, lastsDays: 7, hasBackorders: true, backordered: "10" }));
  assert.deepEqual([a.view, a.status, a.action, a.button], ["attention", "Order now", "Order 90 vials", "See why"]);
  assert.equal(a.why, "10 vials are already promised to waiting orders. Runs out in about 7 days.");
  assert.equal(forecastAdvice(row({ risk: "high", suggestedQuantity: 1 })).action, "Order 1 vial");
  assert.equal(forecastAdvice(row({ risk: "high", suggestedQuantity: 1, lastsDays: 0 })).why, "No stock left for new orders.");
  assert.equal(
    forecastAdvice(row({ risk: "high", suggestedQuantity: 1, lastsDays: 24, endsByExpiry: true, expiringQuantity: 190, expiringBy: "2027-01-09" })).why,
    "190 vials will expire by Jan 9, before they can be used.",
    "stock that ends by expiring does not also claim to run out"
  );
  assert.match(forecastAdvice(row({ risk: "high", suggestedQuantity: 5, lastsDays: 1, expiringQuantity: 80 })).why, /about 1 day\. 80 vials will expire before they can be used\./);
});

test("no quantity is invented: without a figure it asks for a review", () => {
  assert.equal(forecastAdvice(row({ risk: "high" })).action, "Review this vaccine");
});

test("with too little history, the amount is for waiting orders only and says so", () => {
  const a = forecastAdvice(row({ risk: "high", suggestedQuantity: 7, insufficient: true, hasBackorders: true, backordered: "12" }));
  assert.equal(a.why, "12 vials are already promised to waiting orders. Too few weeks of sales to suggest more than that.");
});

test("running low gives an amount too; the other states need nothing", () => {
  const low = forecastAdvice(row({ risk: "medium", suggestedQuantity: 18, lastsDays: 32 }));
  assert.deepEqual([low.view, low.status, low.action, low.why], ["attention", "Running low", "Order 18 vials", "Lasts about 32 days; this brings back a week to spare."]);
  assert.deepEqual(
    [row({ risk: "low", suggestedQuantity: 0 }), row({ insufficient: true })].map((r) => { const a = forecastAdvice(r); return [a.view, a.status, a.action]; }),
    [["enough", "Enough stock", "No order needed"], ["history", "Not enough history", "Nothing to suggest yet"]]
  );
});

test("no stock and no expected sales is not called enough stock", () => {
  const a = forecastAdvice(row({ risk: "low", free: "0", suggestedQuantity: 0 }));
  assert.deepEqual([a.view, a.tone, a.status, a.action], ["enough", "unknown", "No recent sales", "No order needed"]);
  assert.equal(forecastAdvice(row({ risk: "low", free: "5" })).status, "Enough stock");
});

test("the stock bar: need minus usable stock is the shortage, and nothing is invented", () => {
  const bar = (over) => stockBar(forecastRow({ vaccineId: "v", confidenceLevel: "low", predictedDemandQuantity: 88, backorderedQuantity: 12, freeQuantity: 100, availableQuantity: 25, ...over }));
  assert.deepEqual([bar().percent, bar().label], [25, "25 / 100"], "expiring stock is left out; waiting orders are part of the need");
  assert.equal(bar({ availableQuantity: 400 }).percent, 100);
  assert.deepEqual([bar({ predictedDemandQuantity: 0, backorderedQuantity: 0 }).label, bar({ predictedDemandQuantity: 0, backorderedQuantity: 0 }).percent], ["100 in stock", 100]);
  const noHistory = { confidenceLevel: "insufficient", predictedDemandQuantity: null };
  assert.deepEqual(bar({ ...noHistory, backorderedQuantity: 0 }), { known: false, percent: 0, label: "100 in stock", description: "100 in stock." });
  assert.equal(bar({ ...noHistory, availableQuantity: 5 }).label, "5 / 12", "waiting orders are a known need");
  assert.equal(bar({ freeQuantity: null, availableQuantity: null }).label, "Stock not recorded");
});

test("the totals count only vaccines with an amount to order", () => {
  assert.deepEqual(orderTotals([row({ suggestedQuantity: 90 }), row({ suggestedQuantity: 18 }), row({ suggestedQuantity: 0 }), row()]), { vaccines: 2, vials: 108 });
  assert.deepEqual(orderTotals([]), { vaccines: 0, vials: 0 });
});

test("the view counts add up to every vaccine", () => {
  const counts = forecastViewCounts([row({ risk: "high" }), row({ risk: "medium" }), row({ risk: "low" }), row(), row({ insufficient: true })]);
  assert.deepEqual(counts, { attention: 2, enough: 1, history: 2, all: 5 });
});

test("shortDay reads in Manila time and leaves anything else alone", () => {
  assert.equal(shortDay("2026-11-01"), "Nov 1");
  assert.equal(shortDay("not a date"), "not a date");
});

test("the help explains every status the list can show, and nothing else", () => {
  const shown = new Set([
    forecastAdvice(row({ risk: "high" })).status,
    forecastAdvice(row({ risk: "medium" })).status,
    forecastAdvice(row({ risk: "low" })).status,
    forecastAdvice(row({ risk: "low", free: "0" })).status,
    forecastAdvice(row({ insufficient: true })).status,
  ]);
  assert.deepEqual(new Set(FORECAST_STATUS_HELP.map((h) => h.status)), shown);
  for (const h of FORECAST_STATUS_HELP) assert.ok(h.meaning.length < 160, `${h.status}: one short sentence or two`);
});

test("a busy season reads as one plain line", () => {
  assert.equal(seasonSummary(null), null);
  assert.equal(seasonSummary({ busyMonths: [], busyIncreasePercent: 0 }), null);
  assert.equal(seasonSummary({ busyMonths: [12], busyIncreasePercent: 50 }), "Busy in Dec · about 50% more");
  assert.equal(seasonSummary({ busyMonths: [10, 11, 12], busyIncreasePercent: 20 }), "Busy in Oct, Nov and Dec · about 20% more");
  assert.equal(seasonSummary({ leadTimeDays: 14, safetyStockQuantity: 20 }), null, "an old reorder setting is not a season");
});

test("the season is explained in a sentence, and only when it changed the estimate", () => {
  assert.equal(plainSeasonLine({}), null, "older forecasts have no season");
  assert.equal(plainSeasonLine({ seasonAdjustment: { source: "none", percent: 0, busyMonths: [] } }), null);
  assert.equal(
    plainSeasonLine({ seasonAdjustment: { source: "calendar", percent: 50, busyMonths: [12] } }),
    "Dec is a busy month for this vaccine, so about 50% more is expected than usual."
  );
  assert.match(plainSeasonLine({ seasonAdjustment: { source: "calendar", percent: -33, busyMonths: [12, 1] } }), /are ending, so about 33% less/);
  assert.match(plainSeasonLine({ seasonAdjustment: { source: "last_year", percent: 100, busyMonths: [] } }), /Last year these same weeks were busier/);
});

test("the details panel leads with the answer; settings and workings wait to be opened", () => {
  const page = readFileSync(new URL("../src/pages/admin/AiInventoryAnalytics.jsx", import.meta.url), "utf8");
  assert.match(page, /<details className="aia-workings aia-settings">/, "the busy season waits to be opened");
  assert.doesNotMatch(page, /Reorder settings|leadTimeDays|safetyStock/, "the reorder settings are gone");
  assert.match(page, /FORECAST_STATUS_HELP\.find\(/, "each status is explained behind its info icon");
  assert.doesNotMatch(page, /<dt>Reserved<\/dt>/, "reserved stock lives in the workings, not the headline");
  assert.match(page, /<StockBar row=\{row\} advice=\{advice\} large/);
});

const JARGON = /horizon|backorder|baseline|weighted|moving average|lead time|safety stock|confirmed incoming|insufficient|configuration|allocation|projected|engine|model version|training/i;

const forecastDoc = {
  horizonDays: 30,
  usableWeekCount: 6,
  suggestedQuantity: 0,
  freeQuantity: 788,
  expiringQuantity: 0,
  arrivingLaterQuantity: 0,
  seasonAdjustment: { source: "none", percent: 0, busyMonths: [] },
  explanationFactors: [
    { key: "weekly_rate", label: "Weighted weekly demand", value: "4.48 vials per week" },
    { key: "recent_weeks", label: "Weeks used", value: "2026-09-21: 0, 2026-09-28: 1, 2026-10-05: 2, 2026-10-12: 10, 2026-10-19: 2, 2026-10-26: 6" },
  ],
  calculation: {
    predictedDemandQuantity: 19, availableQuantity: 788, backorderedQuantity: 0, currentBackorderShortageQuantity: 0,
    forecastShortageQuantity: 0, totalProjectedShortageQuantity: 0, remainingAfterHorizonQuantity: 769,
    oneWeekDemandQuantity: 5, recommendedReorderQuantity: 0,
  },
};

test("the workings are told in everyday words, from the stored numbers only", () => {
  const story = plainForecastStory(forecastDoc);
  assert.deepEqual(story, [
    "In the last 6 weeks, clinics ordered about 4.5 vials a week (recent weeks count more). That comes to about 19 vials in the next 30 days.",
    "You have 788 vials free to use.",
    "That leaves about 769 vials after 30 days.",
    "No order is needed for the next 30 days.",
  ]);
  for (const line of story) assert.doesNotMatch(line, JARGON, line);
  for (const f of plainFigures(forecastDoc)) assert.doesNotMatch(f.label, JARGON, f.label);
  assert.equal(plainFigures(forecastDoc).find((f) => f.label === "Suggested order").value, "0");
  const busy = {
    ...forecastDoc, suggestedQuantity: 12,
    seasonAdjustment: { source: "calendar", percent: 50, busyMonths: [12] },
    calculation: { ...forecastDoc.calculation, baseDemandQuantity: 13, totalProjectedShortageQuantity: 12 },
  };
  const busyStory = plainForecastStory(busy);
  assert.ok(busyStory.includes("Dec is a busy month for this vaccine, so about 50% more is expected than usual."));
  assert.equal(busyStory.at(-1), "To cover the next 30 days, order 12 vials.");
  for (const line of busyStory) assert.doesNotMatch(line, JARGON, line);
  assert.equal(plainForecastStory({ ...forecastDoc, suggestedQuantity: 4 }).at(-1), "That is less than a week's worth, so order 4 vials to keep a week to spare.");
  const expiring = { ...forecastDoc, expiringQuantity: 80, arrivingLaterQuantity: 20 };
  assert.ok(plainForecastStory(expiring).includes("80 vials of that will expire before they can be used, so they are not counted."));
  assert.ok(plainForecastStory(expiring).includes("Another 20 vials will arrive after these 30 days, so they are not counted."));
  assert.equal(plainFigures(expiring).find((f) => f.label.startsWith("Will expire")).value, "80");
  assert.match(plainForecastStory({ ...forecastDoc, usableWeekCount: 2, calculation: {} })[0], /only 2 weeks of orders/);
});

test("data notes are reworded by code, and unknown ones keep the server's sentence", () => {
  assert.equal(plainDataNote({ code: "cancelled_excluded", count: 12 }), "Cancelled orders are not counted (12).");
  assert.doesNotMatch(plainDataNote({ code: "allocation_may_be_pending" }), JARGON);
  assert.equal(plainDataNote({ code: "something_new", message: "Server text." }), "Server text.");
});

test("the lowered-certainty note says why in plain words", () => {
  const msg = "21% of order lines in this run were excluded for a missing date or product identity, so confidence was lowered one level.";
  assert.equal(
    plainDataNote({ code: "confidence_lowered", message: msg }),
    "21% of order lines had no date or no vaccine and were left out, so this estimate is less sure."
  );
});
