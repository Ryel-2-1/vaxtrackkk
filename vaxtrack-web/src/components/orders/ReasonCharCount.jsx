import { MAX_REASON_LENGTH } from "../../services/orderWorkflow";
import "./ReasonCharCount.css";

/**
 * "123 / 500 characters" under a reason field. The field itself has no
 * maxLength — a hard cap silently dropped whatever was typed past it — so this
 * count, and the validation message on submit, are what explain the limit.
 */
export default function ReasonCharCount({ id, value }) {
  const length = typeof value === "string" ? value.trim().length : 0;
  const over = length > MAX_REASON_LENGTH;
  return (
    <p id={id} className={`reason-char-count${over ? " is-over" : ""}`}>
      {length} / {MAX_REASON_LENGTH} characters{over ? ` (${length - MAX_REASON_LENGTH} too many)` : ""}
    </p>
  );
}
