import InfoHint from "../../components/ui/InfoHint";
import { useEffect, useState } from "react";
import { Clock3 } from "lucide-react";
import { saveOrderingSettings, subscribeOrderingSettings } from "../../services/orderingSettingsService";
import {
  MIN_LEAD_LIMITS,
  orderingFormValues,
  orderingSettingsOf,
  validateOrderingSettings,
} from "../../services/orderingSettings";
import { formatLeadDuration } from "../../services/requestedArrival";
import { friendlyErrorMessage, liveErrorMessage } from "../../services/liveDataErrors";

/**
 * Admin → Settings → Routing → Ordering: the minimum lead time between placing
 * an order and its requested arrival. Saved to operationsSettings/ordering; the
 * server re-checks every new order against it, and the Med Rep's order form
 * shows the earliest time it allows. 2 hours until an Admin saves a value.
 */
function OrderingSettings({ showToast }) {
  const [stored, setStored] = useState(undefined); // undefined = loading, null = never saved
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(
    () =>
      subscribeOrderingSettings(
        (docData) => {
          setStored(docData);
          setLoadError("");
          // Fill the form once; later snapshots never overwrite typing in progress.
          setForm((current) => current ?? orderingFormValues(docData));
        },
        (err) => setLoadError(liveErrorMessage(err, "ordering settings"))
      ),
    []
  );

  if (loadError) {
    return (
      <p className="routing-settings-state" role="alert">
        {loadError}
      </p>
    );
  }
  if (stored === undefined || !form) {
    return (
      <p className="routing-settings-state" role="status">
        Loading ordering settings…
      </p>
    );
  }

  const inUse = orderingSettingsOf(stored).minLeadMinutes;
  const [min, max] = MIN_LEAD_LIMITS;

  async function save(event) {
    event.preventDefault();
    const check = validateOrderingSettings(form);
    if (!check.ok) {
      setError(check.errors.minLeadMinutes);
      return;
    }
    setSaving(true);
    try {
      await saveOrderingSettings(form);
      showToast?.(
        check.value.minLeadMinutes > 0
          ? `Ordering settings saved. New orders need at least ${formatLeadDuration(check.value.minLeadMinutes)} of lead time.`
          : "Ordering settings saved. New orders no longer need a minimum lead time.",
        "success"
      );
    } catch (err) {
      showToast?.(friendlyErrorMessage(err, "The ordering settings could not be saved. Nothing changed — try again."), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="settings-v3-card routing-settings" onSubmit={save} noValidate>
      <div className="settings-card-title">
        <Clock3 size={17} />
        <h2>Ordering <InfoHint>
          When a Med Rep requests a delivery time, it must be at least this far from when they place the order, so a
          dispatcher has time to assign a rider, pack the order and send it out. &quot;Any time that day&quot; requests
          are not affected.
        </InfoHint></h2>
      </div>

      <div className="settings-form-grid three">
        <label htmlFor="ordering-minLeadMinutes">
          Minimum lead time (min)
          <input
            id="ordering-minLeadMinutes"
            type="number"
            inputMode="numeric"
            step="1"
            min={min}
            max={max}
            value={form.minLeadMinutes}
            onChange={(e) => {
              setForm({ minLeadMinutes: e.target.value });
              setError("");
            }}
            aria-invalid={error ? "true" : undefined}
            aria-describedby="ordering-minLeadMinutes-hint"
            disabled={saving}
          />
          <small id="ordering-minLeadMinutes-hint" className={error ? "routing-settings-error" : "routing-settings-hint"}>
            {error ||
              `${stored ? "In use" : "Default, not saved yet"}: ${inUse > 0 ? formatLeadDuration(inUse) : "no minimum"}. 0 turns the check off (${min}–${max} min).`}
          </small>
        </label>
      </div>

      <div className="settings-action-row">
        <button type="submit" className="settings-primary-action" disabled={saving}>
          {saving ? "Saving…" : "Save ordering settings"}
        </button>
      </div>
    </form>
  );
}

export default OrderingSettings;
