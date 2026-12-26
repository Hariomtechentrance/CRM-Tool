import { useEffect, useState } from "react";

// The value, but only after it has stopped changing for `ms`.
// Search boxes keep the live text for the input itself and send this to the
// API, so typing "invoice" is one request instead of seven, and slow early
// responses can't overwrite the results for what was finally typed.
export function useDebouncedValue<T>(value: T, ms = 350): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}
