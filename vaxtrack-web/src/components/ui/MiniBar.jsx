import "./feedback.css";
import "./MiniBar.css";

/**
 * A thin "how much of it" bar with its numbers beside it. The numbers are
 * always shown, so the colour only adds to what the text already says.
 *
 * @param {number} value   filled part
 * @param {number} max     the whole
 * @param {string} [tone]  success | warning | danger | neutral
 * @param {string} [label] text beside the bar; default "value / max"
 * @param {string} [title] full sentence for hover and screen readers
 */
export default function MiniBar({ value, max, tone = "success", label, title, className = "" }) {
  const part = Number(value) || 0;
  const whole = Number(max) || 0;
  const percent = whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0;
  const text = label ?? `${part.toLocaleString()} / ${whole.toLocaleString()}`;
  return (
    <span className={`m-minibar ${className}`.trim()} title={title}>
      <span className="m-minibar-track" aria-hidden="true">
        <span className={`m-minibar-fill m-minibar-fill--${tone}`} style={{ width: `${percent}%` }} />
      </span>
      <span className="m-minibar-label tnum" aria-hidden={title ? "true" : undefined}>{text}</span>
      {title && <span className="m-visually-hidden">{title}</span>}
    </span>
  );
}
