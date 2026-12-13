/** Speculative reads only. Explicit navigation always works, even offline. */
export function canPrefetchReadingData(): boolean {
  if (typeof navigator === "undefined" || navigator.onLine === false)
    return false;
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return (
    !connection?.saveData &&
    connection?.effectiveType !== "slow-2g" &&
    connection?.effectiveType !== "2g"
  );
}
