import { useEffect, useRef, useState } from "react";

/**
 * A whole number that eases to its new value (≈0.6 s, exponential ease-out)
 * instead of jumping. Anything that is not a finite number ("—" for an
 * unavailable source) is shown as-is, immediately. Under "reduce motion" the
 * value is shown at once. Purely visual: callers keep the real value in their
 * accessible label.
 */
export default function CountUp({ value, duration = 600 }) {
  const numeric = typeof value === "number" && Number.isFinite(value);
  const [shown, setShown] = useState(numeric ? 0 : value);
  const fromRef = useRef(0);

  useEffect(() => {
    if (!numeric) return undefined;
    const from = fromRef.current;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce || from === value) {
      fromRef.current = value;
      const id = requestAnimationFrame(() => setShown(value));
      return () => cancelAnimationFrame(id);
    }
    let frame;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(2, -10 * t); // ease-out-expo
      const next = Math.round(from + (value - from) * (t === 1 ? 1 : eased));
      setShown(next);
      if (t < 1) frame = requestAnimationFrame(tick);
      else fromRef.current = value;
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      fromRef.current = value;
    };
  }, [value, numeric, duration]);

  const text = numeric ? shown : value;
  return <>{typeof text === "number" ? text.toLocaleString("en-PH") : text}</>;
}
