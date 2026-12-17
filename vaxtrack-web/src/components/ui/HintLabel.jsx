import InfoHint from "./InfoHint";
import "./HintLabel.css";

/**
 * A field label with its explanation behind an information icon. The icon sits
 * beside the <label>, not inside it, so the field's name stays just its name.
 * Pass hintId to the field's aria-describedby.
 */
export default function HintLabel({ htmlFor, hint, hintId, children }) {
  return (
    <span className="m-hint-label">
      <label htmlFor={htmlFor}>{children}</label>
      <InfoHint id={hintId}>{hint}</InfoHint>
    </span>
  );
}
