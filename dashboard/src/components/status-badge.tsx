/** A run's status: a colored dot and its name; the dot pulses while the run is in flight. */
export function StatusBadge({
  status,
  pill = false,
}: {
  readonly status: string;
  readonly pill?: boolean;
}) {
  return (
    <span className={`status status-${status}${pill ? " status-pill" : ""}`}>
      <span className="dot" />
      <span className="label">{status}</span>
    </span>
  );
}
