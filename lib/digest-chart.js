// The solve-time charts in the digest email, drawn as pictures.
//
// Same geometry and marks as the app's solveTimeChart in index.html, so the two read as one
// chart: change one, change the other. It's a PNG because mail clients strip <svg>, and because
// a dark-mode client recolours an email's backgrounds and text but leaves pictures alone.
//
// The text is set in fonts shipped in lib/fonts (Libre Franklin at two fixed
// weights, renamed). A Vercel function has no system fonts, and without these every label would
// silently vanish. vercel.json's `includeFiles` is what puts them in the function's bundle.

import { existsSync } from "node:fs";
import { join } from "node:path";

const FONTS = ["digest-sans-400.ttf", "digest-sans-600.ttf"].map((f) => join(process.cwd(), "lib", "fonts", f));
const SCALE = 3;   // phones are 3x, and the picture is about 340 css px wide there

const W = 340, H = 208, padL = 48, padR = 12, padT = 14, padB = 34;
const CARD = "#ffffff", LINE = "#d7dbe2", TEXT = "#1d2330", MUTED = "#5b6472", OK = "#16a34a", WARN = "#b45309";
const HALO = `stroke="${CARD}" stroke-width="3" paint-order="stroke" stroke-linejoin="round"`;

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

/** @param {{v:number, when:string}[]} pts one per solved game, oldest first; needs at least two */
export function chartSVG(pts, color, fmt) {
  const n = pts.length, vals = pts.map((p) => p.v);
  const avg = mean(vals), best = Math.min(...vals), worst = Math.max(...vals);
  const plotW = W - padL - padR, plotH = H - padT - padB;
  // A padded band rather than a zero baseline, as in the app: solve times cluster, and starting
  // from zero flattens the movement the chart is there to show.
  const span = worst - best || Math.max(1000, avg * 0.2);
  const lo = Math.max(0, best - span * 0.2), hi = worst + span * 0.2;
  const x = (i) => (padL + (i / (n - 1)) * plotW).toFixed(1);
  const yn = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;
  const y = (v) => yn(v).toFixed(1);
  const text = (tx, ty, anchor, fill, s, extra = "") => `<text x="${tx}" y="${ty}" text-anchor="${anchor}" font-size="9" fill="${fill}" ${extra}>${esc(s)}</text>`;

  const grid = [0, 1, 2, 3].map((i) => lo + ((hi - lo) * i) / 3).map((t) =>
    `<line x1="${padL}" y1="${y(t)}" x2="${W - padR}" y2="${y(t)}" stroke="${LINE}"/>` + text(padL - 6, (yn(t) + 3).toFixed(1), "end", MUTED, fmt(t))).join("");
  const line = (vs) => vs.map((v, i) => `${x(i)},${y(v)}`).join(" ");
  const area = `<polygon points="${padL},${padT + plotH} ${line(vals)} ${padL + plotW},${padT + plotH}" fill="${color}" fill-opacity="0.12"/>`;
  const main = `<polyline points="${line(vals)}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  const win = Math.max(2, Math.min(5, Math.ceil(n / 4)));
  const roll = n >= 4
    ? `<polyline points="${line(vals.map((_, i) => mean(vals.slice(Math.max(0, i - win + 1), i + 1))))}" fill="none" stroke="${TEXT}" stroke-width="1.5" stroke-opacity="0.55" stroke-dasharray="1 3" stroke-linejoin="round"/>`
    : "";
  const step = n > 40 ? Math.ceil(n / 40) : 1;
  const dots = vals.map((v, i) => (i % step === 0 || i === n - 1 ? `<circle cx="${x(i)}" cy="${y(v)}" r="${n > 30 ? 2 : 3}" fill="${color}"/>` : "")).join("");
  const ref = (v, stroke, dash, label, above) =>
    `<line x1="${padL}" y1="${y(v)}" x2="${W - padR}" y2="${y(v)}" stroke="${stroke}" stroke-width="1.5" stroke-dasharray="${dash}"/>`
    + text(W - padR - 2, (yn(v) + (above ? -4 : 10)).toFixed(1), "end", stroke, label, `font-weight="600" ${HALO}`);
  const refs = ref(avg, WARN, "5 3", `avg ${fmt(avg)}`, true)
    + (Math.abs(yn(best) - yn(avg)) > 12 ? ref(best, OK, "2 3", `best ${fmt(best)}`, false) : "");
  const dates = [...new Set([0, n >> 1, n - 1])].map((i) =>
    text(x(i), H - padB + 14, i === 0 ? "start" : i === n - 1 ? "end" : "middle", MUTED, pts[i].when)).join("");

  // Rounded so it sits as a tile when a dark-mode client darkens the card around it.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Digest Sans"><rect width="${W}" height="${H}" rx="8" fill="${CARD}"/>`
    + `${grid}${area}${main}${roll}${dots}${refs}${dates}${text(padL + plotW / 2, H - 4, "middle", MUTED, `${n} solved games, oldest to newest`)}</svg>`;
}

/** The same chart as a PNG buffer. Throws if the renderer or its fonts aren't available. */
export async function chartPNG(pts, color, fmt) {
  const missing = FONTS.find((f) => !existsSync(f));
  if (missing) throw new Error(`digest chart font missing: ${missing}`);
  // Imported here so a platform without the native renderer loses the pictures, not the endpoint.
  const { Resvg } = await import("@resvg/resvg-js");
  return Buffer.from(new Resvg(chartSVG(pts, color, fmt), {
    fitTo: { mode: "zoom", value: SCALE },
    font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Digest Sans" },
  }).render().asPng());
}
