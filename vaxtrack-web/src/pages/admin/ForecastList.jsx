import { forecastAdvice } from "../../services/inventoryAnalytics";

/**
 * The order list: one vaccine per row with how many vials to order and why.
 * The sales history and workings live in the details panel.
 */
export default function ForecastList({ rows, selectedId, onSelect, emptyText }) {
  return (
    <div className="aia-table-wrap">
      <table className="aia-table aia-main-table">
        <thead>
          <tr>
            <th>Vaccine</th>
            <th>Status</th>
            <th className="aia-num">Free stock</th>
            <th className="aia-num">Expected need</th>
            <th className="aia-num">Waiting orders</th>
            <th className="aia-num">Suggested order</th>
            <th>Why</th>
            <th aria-label="Details" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const advice = forecastAdvice(r);
            return (
              <tr
                key={r.vaccineId}
                className={selectedId === r.vaccineId ? "aia-selected" : ""}
                style={{ "--aia-row": Math.min(i, 8) }}
              >
                <td className="aia-name">
                  <span className={r.nameMissing ? "aia-missing" : ""}>{r.name}</span>
                  <small className={`aia-sku${r.skuMissing ? " aia-missing" : ""}`}>{r.sku}</small>
                </td>
                <td data-label="Status">
                  <span className={`aia-risk aia-risk--${advice.tone}`}>{advice.status}</span>
                </td>
                <td className="aia-num" data-label="Free stock">{r.free}</td>
                <td className="aia-num" data-label="Expected need">{r.insufficient ? "—" : r.predicted}</td>
                <td className="aia-num" data-label="Waiting orders">{r.backordered}</td>
                <td className="aia-num aia-suggested" data-label="Suggested order">
                  {r.suggestedQuantity > 0 ? <strong>{r.suggested} <span>{r.suggestedQuantity === 1 ? "vial" : "vials"}</span></strong> : "—"}
                </td>
                <td className="aia-advice" data-label="Why">
                  <small>{advice.why || advice.action}</small>
                </td>
                <td className="aia-row-action">
                  <button
                    type="button"
                    className="aia-row-btn"
                    aria-label={`${advice.button}: ${r.name}`}
                    onClick={() => onSelect(r.vaccineId)}
                  >
                    {advice.button}
                  </button>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={8} className="aia-no-match">{emptyText}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
