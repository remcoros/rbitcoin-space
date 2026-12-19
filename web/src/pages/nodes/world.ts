// The world both node maps draw: each country's outline by ISO code, and the shade a share takes.
import world from "./world.json";

export const shapes: Record<string, string> = world;
export const outlines = Object.entries(shapes);
/** The faint lines of latitude and longitude behind the countries. */
export const GRATICULE =
  "M40 155H960M20 215H980M5 272H995M25 332H975M65 390H935M500 38V436M419 40Q409 252 418 424M580 40Q591 252 582 424M350 40Q319 252 341 424M650 40Q681 252 659 424M272 40Q229 252 264 424M728 40Q771 252 736 424M200 40Q119 252 186 424M800 40Q881 252 814 424M128 40Q25 252 108 424M872 40Q975 252 892 424";
export const legend = ["None", "<0.5%", "0.5–2%", "2–5%", "5–10%", "10%+"];
/** The shade, 0 to 5, of a share in percent ({@link legend}). */
export function band(share: number) {
  if (share === 0) return 0;
  if (share < 0.5) return 1;
  if (share < 2) return 2;
  if (share < 5) return 3;
  return share < 10 ? 4 : 5;
}
