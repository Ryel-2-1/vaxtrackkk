# Reports, reorder suggestions and forecasting

## 1. Reports (built: `functions/src/reports.js`, callable `getSalesReport`)

| Report | What it ranks | Default |
|---|---|---|
| Best sellers by SKU | products, keyed by SKU, by the chosen measure | delivered vials, last 30 Manila days |
| Top 5 orders | orders by vials (or VAT-inclusive value for the revenue measure) | same period |
| Top 20 stock-planning shortlist | the top 20 SKUs with free/reserved stock, weekly rate, weeks of cover, earliest expiry | **advisory only**: `advisory: true`, `allocationRule: "pending-client-agreement"` |

Explicit choices (all parameters, so the client's answers are configuration, not rewrites):

- **Measure**: `deliveredUnits` (vials on delivered orders, dated by `deliveredAt`), `revenueCentavos` (VAT-inclusive charged line totals of delivered orders), `orderedUnits` (every non-cancelled order, dated by `createdAt`).
- **Period**: inclusive Manila calendar dates, at most 366 days.
- **Scope** (enforced on the server from the caller's profile): Admin and Dispatcher see all orders and the shortlist; a Med Rep sees only orders they placed (`createdByUid`) and no stock shortlist; riders and inactive or archived accounts are refused.
- **Identity**: SKU first, document ids kept alongside; unresolvable lines are counted (`unresolvedLines`), never guessed.
- **Ties**: by SKU, by order number — the same data always ranks the same.

Tests: `functions/test/reports.test.js` (8), `functions/test/integration/reports.test.js` (4, including Manila midnight boundaries and Med Rep scoping).

Scale note: the callable reads one period of orders by a single-field range (no composite index). Move to a server-maintained daily summary once a period holds a few thousand orders.

### Questions for the client
1. Rank best sellers by **delivered vials**, **revenue**, or something else (e.g. number of clinics ordering)?
2. Should a Med Rep see **only their own** results, their territory's, or the whole company's?
3. Top 5 orders: by vials or by peso value?
4. For the Top 20: what is the **stock-allocation rule** it should feed (e.g. reserve X weeks of cover for the top 20 before others)? Until then it stays advisory.
5. Default period: last 30 days, this month, or this quarter?

## 2. Reorder suggestions — review of the current forecast

Current engine (`functions/src/forecastEngine.js`, Phase 1, "Baseline forecasting", not ML):
- weekly demand from delivered/committed order lines plus imported `salesHistory`;
- rate = weighted average of the last up to 8 complete weeks, weights 1…k (newest heaviest);
- × season factor: the same weeks last year once ~61 weeks of history exist, else the Admin's busy months + %;
- forecast = rate × horizon (7 / 30 / 90 days); fewer than 4 usable weeks → no forecast ("insufficient");
- suggested order = what is needed to cover the next 30 days (shortage), **no lead time, no safety stock, no pack size** (removed 2026-11-10);
- runs only from `functions/scripts/generateInventoryAnalytics.mjs`, not on a schedule.

Gaps before suggestions can be trusted:
- **Available vs reserved.** Available stock must be free stock (on hand − reserved − return-pending − quarantined, not expired, arrived), which is what `allocatableUnits` gives; the forecast run already uses `stockByProduct` for this. Confirm the client agrees that reserved stock is not available.
- **Lead time.** Without it, a suggestion only covers demand that starts after the stock arrives.
- **Pack size / minimum multiples.** Suggestions are in vials; orders to suppliers are in boxes.
- **Stockouts hide demand.** Weeks with zero stock record zero sales; the average then under-suggests. Backorders are counted separately, but lost sales (orders never placed) are invisible.
- **Promos and one-off spikes** inflate the next 8 weeks.
- **Freshness.** Done 2026-12-16 for stock, waiting orders and busy seasons (below). The weekly sales history still comes from the last generator run.

### Questions for the client (what actually triggers a reorder)
1. What triggers a reorder today — a fixed day, a stock level, a sales rep request?
2. Is the trigger on **available** stock (free) or **on-hand** (including reserved)?
3. Supplier **lead time** per product/supplier (days)? Does it vary?
4. **Pack size** and **minimum order multiple** (e.g. one box of 10)? Per SKU?
5. Safety stock: how many weeks of cover do you want to keep?
6. How should **promos**, **one-off large orders** and **stockout weeks** be treated (exclude, cap, or keep)?
7. Should a suggestion ever be automatic, or always a recommendation an Admin approves?

### How suggestions would use fresh inventory (proposal)
`suggested = roundUpToMultiple(max(0, forecast(leadTime + reviewPeriod) + safetyStock − freeStockNow − confirmedIncomingBy(leadTime) + backorders), packMultiple)`, with `freeStockNow` from `allocatableUnits` at the moment of the request and expiry-aware (stock expiring before it can be sold does not count — `checkoutExpiry.js` logic).

### Built 2026-12-16: Suggested Orders
The Admin page Inventory Forecast is now **Suggested Orders** (`functions/src/suggestedOrders.js`, read-only callable `getSuggestedOrders`). It covers 30 days, in vials: expected need + waiting orders − usable stock, with stock read when the page opens. Stock that would expire before it is used is not counted. Nothing is ordered automatically.

Still open, pending the client's answers above: lead time, pack size, safety stock, and how to treat promos and stockout weeks. The backtest and shadow mode below have not been run.

### Testing for overstock before enabling
- **Backtest**: replay the last 6–12 months week by week, apply the suggestion rule, simulate arrivals after lead time; report units that **expired unsold**, peak weeks of cover, and stockout weeks, against what actually happened.
- **Guardrails**: never suggest more than N weeks of cover (proposal 12) or more than the batch-expiry horizon allows; flag any suggestion > 2× the last order for that SKU.
- **Shadow mode**: show suggestions beside what the Admin actually ordered for a month before acting on them.

## 3. "Probability this order repeats next month" (built as a baseline: `functions/src/repeatOrder.js`)

Kept separate from forecast quantity: the forecast answers "how many vials", this answers "will this customer order again".

Proposed definition (parameters until confirmed):
- **Repeat event**: the customer places at least one non-cancelled order next calendar month (`unit: "customer"`), or orders the **same SKU** again (`unit: "customer-sku"`).
- **Customer**: the order's doctor (`doctorId`), else the clinic.
- **Whose orders**: every Med Rep's.
- **Window**: next calendar month (Manila).

Models: `baselineModel` (the customer's own repeat rate, shrunk toward the company-wide rate), `baseRateModel` (the company-wide rate — the floor), `lastMonthModel` (naive). `evaluateModels` holds out the last 3 months, fits only on earlier months, and scores Brier and log loss; any proposed model must beat the baseline there. `predictRepeat` returns `{ status: "insufficient-data", reason }` when there are fewer than 6 months of order history or fewer than 3 past chances for that customer. Imported `salesHistory` has no customer, so it cannot contribute.

Tests: `functions/test/repeatOrder.test.js` (6).

### Questions for the client
1. Repeat of **anything**, or of the **same SKU**? Per doctor or per clinic?
2. Does an order booked by a different Med Rep count as a repeat?
3. "Next month" = next calendar month, or within 30 days?
4. What will the probability be used for (call lists, stock, targets)? This decides how accurate it must be.

## 4. "NONFILE"

The demo notes mention "NONFILE". Please ask the note-taker what it means before it is scoped (a report of non-filed invoices? customers not on file? orders without a filed proof?). Nothing has been built for it.
