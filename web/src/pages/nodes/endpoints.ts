import { groupDigits } from "../../lib/format";

export function endpointChange(current: number, base: number): string {
  const delta = current - base;
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  const count = sign + groupDigits(Math.abs(delta));
  if (base === 0) return count;
  const magnitude = (100 * Math.abs(delta)) / base;
  if (magnitude > 0 && magnitude < 0.05) return `${count} (<0.1%)`;
  return `${count} (${sign}${magnitude.toFixed(1)}%)`;
}

export function percent(value: number) {
  if (value > 0 && value < 0.05) return "<0.1%";
  if (value < 100 && value >= 99.95) return ">99.9%";
  return `${value.toFixed(1)}%`;
}
