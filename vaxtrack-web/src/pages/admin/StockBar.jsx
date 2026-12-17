import { stockBar } from "../../services/inventoryAnalytics";

/**
 * How much of the next 30 days' need the usable stock covers. The fill and the
 * numbers say the same thing; the status is named for screen readers and on hover.
 */
export default function StockBar({ row, advice, large = false }) {
  const bar = stockBar(row);
  return (
    <span className={`aia-stock${large ? " aia-stock--large" : ""}`} title={`${advice.status}: ${bar.description}`}>
      <span className={`aia-stock-track${bar.known ? "" : " is-unknown"}`} aria-hidden="true">
        <span className={`aia-stock-fill aia-stock-fill--${advice.tone}`} style={{ width: `${bar.percent}%` }} />
      </span>
      <span className="aia-stock-label tnum" aria-hidden="true">{bar.label}</span>
      <span className="m-visually-hidden">{advice.status}: {bar.description}</span>
    </span>
  );
}
