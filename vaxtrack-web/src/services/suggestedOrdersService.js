import { getFunctions, httpsCallable } from "firebase/functions";
import app from "../firebase";
import { UserMessageError } from "./userMessageError.js";

/**
 * Suggested orders (functions/src/suggestedOrders.js getSuggestedOrders): how
 * many vials of each vaccine to order, worked out on the server from the saved
 * sales history and the stock, waiting orders and busy seasons at that moment.
 * Admin only, read-only.
 */
const FUNCTIONS_REGION = "asia-southeast1";

export class SuggestedOrdersError extends UserMessageError {
  constructor(code, message) {
    super(message, { code });
    this.name = "SuggestedOrdersError";
  }
}

/** → { asOfDate, checkedAtMs, salesHistory, suggestions }. */
export async function loadSuggestedOrders() {
  try {
    return (await httpsCallable(getFunctions(app, FUNCTIONS_REGION), "getSuggestedOrders")({})).data;
  } catch (error) {
    const code = error?.details?.code;
    if (code === "wrong-role" || code === "not-approved") {
      throw new SuggestedOrdersError(code, "You do not have permission to view suggested orders. They are available to Admins only.");
    }
    throw new SuggestedOrdersError("service-unavailable", "Suggested orders could not be worked out right now. Please try again.");
  }
}
