import { useId } from "react";
import InfoHint from "../ui/InfoHint";
import "./InventoryVisibilityToggle.css";

export default function InventoryVisibilityToggle({ checked, onChange, count }) {
  const descriptionId = useId();
  // Nothing is hidden, so there is nothing to switch on.
  if (!count && !checked) return null;
  return (
    <div className="inventory-visibility-control">
      <label className="inventory-visibility-toggle">
        <input type="checkbox" checked={checked} aria-describedby={descriptionId}
          onChange={(event) => onChange(event.target.checked)} />
        <span>Show inactive ({count})</span>
      </label>
      <InfoHint id={descriptionId} label="About inactive products">
        Products confirmed empty for more than three months are hidden by default. New stock makes them appear again.
      </InfoHint>
    </div>
  );
}
