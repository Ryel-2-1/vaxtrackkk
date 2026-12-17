import { CalendarDays } from "lucide-react";
import { orderArrivalNote, orderArrivalShort } from "../../services/requestedArrival.js";
import "../ui/feedback.css";
import "./RequestedArrivalNote.css";

/** Compact, wrapping text: adds no table column or status/ETA implication. */
export default function RequestedArrivalNote({ order }) {
  const short = orderArrivalShort(order);
  // The full sentence names the original request; a moved order also says
  // the day it is now due.
  const moved = short.includes(" · asked for ");
  const full = `${moved ? `Now due ${short.split(" · asked for ")[0]}. ` : ""}${orderArrivalNote(order)}`;
  return (
    <small
      className="requested-arrival-note"
      title={`${full}. A planning request, not a guaranteed ETA.`}
    >
      <CalendarDays size={12} aria-hidden="true" />
      <span aria-hidden="true">{short}</span>
      <span className="m-visually-hidden">{full}</span>
    </small>
  );
}
