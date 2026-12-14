import { groupDigits } from "../../lib/format";

export function endpointChange(current: number, base: number): string {
  const delta = current - base;
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  const count = sign + groupDigits(Math.abs(delta));
  if (base === 0) return count;
  const percent = (100 * Math.abs(delta)) / base;
  if (percent > 0 && percent < 0.05) return `${count} (<0.1%)`;
  return `${count} (${sign}${percent.toFixed(1)}%)`;
}
