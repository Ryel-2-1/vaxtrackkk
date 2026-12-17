import { Check } from "lucide-react";
import { forecastAdvice } from "../../services/inventoryAnalytics";
import StockBar from "./StockBar";

/**
 * The order list: one bar per vaccine and how many vials to order.
 * The reason, the workings and the sales history live in the details panel.
 */
export default function ForecastList({ rows, selectedId, onSelect, emptyText }) {
  return (
    <div className="aia-table-wrap">
      <table className="aia-table aia-main-table">
        <thead>
          <tr>
            <th>Vaccine</th>
            <th>Stock / need</th>
            <th className="aia-num">Order (vials)</th>
            <th aria-label="Details" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const advice = forecastAdvice(r);
            return (
              <tr key={r.vaccineId} className={selectedId === r.vaccineId ? "aia-selected" : ""}>
                <td className="aia-name">
                  <span className={r.nameMissing ? "aia-missing" : ""}>{r.name}</span>
                  <small className={`aia-sku${r.skuMissing ? " aia-missing" : ""}`}>{r.sku}</small>
                </td>
                <td className="aia-stock-cell"><StockBar row={r} advice={advice} /></td>
                <td className="aia-num aia-suggested">
                  {r.suggestedQuantity > 0 ? (
                    <strong>+{r.suggested}<span className="m-visually-hidden"> {r.suggestedQuantity === 1 ? "vial" : "vials"}</span></strong>
                  ) : advice.view === "enough" ? (
                    <><Check size={18} aria-hidden="true" /><span className="m-visually-hidden">No order needed</span></>
                  ) : (
                    <span aria-label="No suggestion yet">—</span>
                  )}
                </td>
                <td className="aia-row-action">
                  <button type="button" className="aia-row-btn" aria-label={`${advice.button}: ${r.name}`} onClick={() => onSelect(r.vaccineId)}>
                    {advice.button}
                  </button>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={4} className="aia-no-match">{emptyText}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
