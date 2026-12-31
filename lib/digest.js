// The weekly digest: how long each difficulty takes you, how long each technique takes you, and
// whether the techniques that eat the most of your time are getting quicker.
//
// The stats screen answers "how am I doing?" when you go and look. This brings the answer to you.
//
// Pure functions (chart drawing aside) over the same game records the app stores, so the API route
// and any future caller share one set of figures.

import { boardSVG, chartSVG, trendSVG, svgToPNG } from "./digest-chart.js";
import { TECH_EXAMPLES } from "./tech-examples.js";

const MS_DAY = 24 * 60 * 60 * 1000;

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function fmtTime(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function fmtDt(ms) { return ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : fmtTime(ms); }
const pct = (from, to) => (from ? ((to - from) / from) * 100 : 0);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

// ---- palette ----
// The digest is read on a white background wherever it lands, so these are the app's light-theme
// values, nudged only where a colour that reads fine on the app's grey panel would be too pale on
// white. Everything is an opaque hex: mail clients are least surprising with those.
const BAD = "#dc2626", OK = "#16a34a", MUTED = "#5b6472",
  LINE = "#e2e5ea", TEXT = "#1d2330", CARD = "#ffffff";
const CHART_COLORS = { Easy: "#4ade80", Medium: "#f59e0b", Hard: "#ff6b6b" };   // the app's DIFF_COLORS

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Deliberately UTC and deliberately not toLocaleDateString: this runs on a Vercel function, where
// the locale is whatever the runtime feels like and the clock is UTC either way. A fixed format is
// at least the same date for every subscriber, and an axis label is not worth an ICU dependency.
const fmtDay = (ms) => { const d = new Date(ms); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`; };

// Fewer games than this and "faster" or "slower" would be reading luck, so nothing is compared.
const MIN_GAMES = 6;
// A change smaller than this is called steady, as in the app.
const STEADY_PCT = 5;

const chron = (games) => [...games].sort((a, b) => (a.finishedAt || a.startedAt || 0) - (b.finishedAt || b.startedAt || 0));
const movesOf = (g) => (g.moves || []).filter((m) => m && typeof m.dt === "number");

const DIFFICULTIES = ["Easy", "Medium", "Hard"];
// The cells this puzzle asked you to fill. Games recorded before clue grids were kept fall back to
// their correct-move count, which is the same number for a game played through to the end.
function puzzleCells(g) {
  if (!g) return 0;
  if (typeof g.cells === "number" && g.cells > 0) return g.cells;
  if (g.grid) return g.grid.reduce((n, row) => n + row.filter((v) => !v).length, 0);
  const correct = (g.moves || []).filter((m) => m.correct).length;
  return correct || (g.moves || []).length;
}

// ---- autopilot: the closing moves that are reliably quick ----
// Every difficulty tends to have an endgame where the moves come fast and come fast every time. There's nothing to train there, so it's found, named, and kept out of the
// advice. The weekly email carries its own copy of this rule (lib/digest.js), and the build checks
// the two match. One rule covers both "quick" and "consistent": at least AUTO_SHARE of the moves in the
// stretch must land under AUTO_FACTOR of your average move at that difficulty. A stretch that's
// quick on average but stalls now and then fails it, and so does one that's merely steady.
const AUTO_SLICES = 20, AUTO_MIN_GAMES = 5, AUTO_RECENT = 20, AUTO_MIN_SLICES = 3;
const AUTO_FACTOR = 0.75, AUTO_SHARE = 0.85, AUTO_SLICE_SHARE = 0.75;
// Which slice of its game move i falls in. A game still in progress (or given up on) is measured
// against the cells the puzzle asked for, so its latest move doesn't read as the endgame.
function autoSlice(g, i) {
  const len = Math.max((g.moves || []).length, puzzleCells(g));
  return Math.min(AUTO_SLICES - 1, Math.floor((i / len) * AUTO_SLICES));
}
// A mistake or a move read off a hint is never autopilot, however fast it went in.
const autoQuick = (m, bar) => typeof m.dt === "number" && m.dt <= bar && m.correct !== false && !m.hinted;
// Read from your recent solves only, so the stretch follows you as you get quicker. Returns
// { games, slices, zone }, where zone is null when nothing qualifies (or it's too early to say).
function autopilotFor(games, diff) {
  const gs = games.filter((g) => g.solved && !g.live && g.difficulty === diff && (g.moves || []).length >= AUTO_SLICES)
    .sort((a, b) => b.startedAt - a.startedAt).slice(0, AUTO_RECENT);
  const slices = Array.from({ length: AUTO_SLICES }, () => ({ dts: [], quick: 0 }));
  const out = { games: gs.length, slices, zone: null };
  if (gs.length < AUTO_MIN_GAMES) return out;
  const dts = gs.flatMap((g) => g.moves.map((m) => m.dt)).filter((v) => typeof v === "number").sort((a, b) => a - b);
  if (!dts.length) return out;
  // Capped at the 95th percentile, so one phone call can't raise the average and make everything look quick.
  const cap = dts[Math.floor((dts.length - 1) * 0.95)];
  const bar = mean(dts.map((v) => Math.min(v, cap))) * AUTO_FACTOR;
  for (const g of gs) g.moves.forEach((m, i) => {
    if (typeof m.dt !== "number") return;
    const s = slices[autoSlice(g, i)];
    s.dts.push(m.dt);
    if (autoQuick(m, bar)) s.quick++;
  });
  // Walk back from the finish for as long as every slice stays quick, keeping the longest run that passes.
  let best = null, n = 0, quick = 0;
  for (let a = AUTO_SLICES - 1; a >= 0; a--) {
    const s = slices[a];
    if (!s.dts.length || s.quick / s.dts.length < AUTO_SLICE_SHARE) break;
    n += s.dts.length; quick += s.quick;
    if (AUTO_SLICES - a >= AUTO_MIN_SLICES && quick / n >= AUTO_SHARE) best = { a, n, share: quick / n };
  }
  if (!best) return out;
  const zoneDts = slices.slice(best.a).flatMap((s) => s.dts);
  const sum = (v) => v.reduce((x, y) => x + y, 0);
  out.zone = {
    a: best.a, bar, share: best.share, typical: median(zoneDts),
    from: best.a / AUTO_SLICES,
    perGame: Math.round(best.n / gs.length),
    moveShare: best.n / dts.length, timeShare: sum(zoneDts) / (sum(dts) || 1),
  };
  return out;
}
// { Easy: zone, … } for the difficulties that have one.
function autopilotZones(games) {
  const z = {};
  for (const d of DIFFICULTIES) { const { zone } = autopilotFor(games, d); if (zone) z[d] = zone; }
  return z;
}
function inAutopilot(g, i, zones) {
  const z = zones[g.difficulty];
  return !!z && autoSlice(g, i) >= z.a;
}
// The moves worth judging you on. The whole stretch goes, stalls included: keeping only its slow
// moves would make the easy techniques that live there look like your slowest ones.
function focusMoves(g, zones) { return (g.moves || []).filter((m, i) => !inAutopilot(g, i, zones)); }
// A single move you can skip over: inside the stretch and actually quick. A stall in there isn't
// autopilot, so it keeps its place in the timeline.
function isAutopilotMove(g, i, zones) { return inAutopilot(g, i, zones) && autoQuick(g.moves[i], zones[g.difficulty].bar); }
// ---- end of the autopilot rule ----
// These games with their autopilot moves taken out, for everything said about a technique.
const withoutAutopilot = (games, zones) => games.map((g) => ({ ...g, moves: focusMoves(g, zones) }));

// Easiest first: the order the app grades puzzles by (TECH_RANK in index.html), with ties settled by
// how much of the grid each one makes you hold in your head. "Forced", "Advanced" and "Other" are
// left out of the lists: they mark moves no named technique explains, so there's nothing to rank.
const TECH_ORDER = ["Full house", "Naked single", "Hidden single (box)", "Hidden single", "Hidden single (row/column)",
  "Pointing pair", "Pointing triple", "Locked candidate",
  "Naked pair (same box)", "Naked pair", "Hidden pair", "Naked pair (across boxes)",
  "Naked triple", "Hidden triple", "Naked quad", "Hidden quad",
  "X-wing", "Skyscraper", "Two-string kite", "XY-wing",
  "XYZ-wing", "W-wing", "Swordfish", "Jellyfish", "Simple colouring", "Remote pairs", "XY-chain"];
const UNRANKED = new Set(["Forced", "Advanced", "Other"]);
// A technique this list hasn't heard of still shows, at the end, rather than going missing.
const techRank = (t) => { const i = TECH_ORDER.indexOf(t); return i < 0 ? TECH_ORDER.length : i; };
// The newer half of a run of times against the older half, as a percentage: the same sum, and the
// same words, as the app's own trend note (trendNote in index.html). Null until there are two.
function overallTrend(times) {
  if (times.length < 2) return null;
  const half = Math.floor(times.length / 2);
  return Math.round(pct(mean(times.slice(0, half)), mean(times.slice(-half))));
}
// The two techniques that eat the most of your time at a difficulty: average time multiplied by how
// often it comes up. On the average alone, a one-off that took ages would beat what slows every game.
function markCostly(techs) {
  const top = [...techs].sort((a, b) => b.total - a.total).slice(0, 2);
  return techs.map((t) => ({ ...t, costly: top.includes(t) }));
}
function techAverages(games) {
  return markCostly(Object.entries(techTimes(games)).filter(([t]) => !UNRANKED.has(t))
    .map(([tech, dts]) => ({ tech, avg: mean(dts), total: mean(dts) * dts.length })))
    .sort((a, b) => techRank(a.tech) - techRank(b.tech) || a.tech.localeCompare(b.tech));
}

// Every move time for each technique across a set of games.
function techTimes(games) {
  const by = {};
  for (const g of games) for (const m of movesOf(g)) {
    if (!m.tech || m.tech === "Mistake") continue;
    (by[m.tech] ||= []).push(m.dt);
  }
  return by;
}

// How one technique has moved, game by game. Each game counts once for every move it holds, so the
// average here is the same one the table shows. `early` and `newer` are the older and newer half of
// the games it came up in, which is how the trend on the solve times is worked out too.
function techTrend(tech, games) {
  const pts = games.map((g) => ({ g, dts: techTimes([g])[tech] })).filter((p) => p.dts)
    .map(({ g, dts }) => ({ v: mean(dts), n: dts.length, when: fmtDay(g.finishedAt || g.startedAt || 0) }));
  if (pts.length < MIN_GAMES) return { tech, points: pts, change: null };
  const pooled = (list) => list.reduce((t, p) => t + p.v * p.n, 0) / list.reduce((t, p) => t + p.n, 0);
  const half = Math.floor(pts.length / 2), early = pooled(pts.slice(0, half)), newer = pooled(pts.slice(-half));
  return { tech, points: pts, early, newer, change: Math.round(pct(early, newer)) };
}

/**
 * @param {Array} games  game records as the app stores them
 * @returns {{averages: Array, ...}} one entry per difficulty you've solved, Easy to Hard
 */
function analyze(games) {
  const all = chron((games || []).filter((g) => g && g.moves));
  const averages = [], zones = autopilotZones(all);

  // Everything is worked out inside one difficulty. Pooling them is the trap here: a fortnight of
  // Hard puzzles would make every technique look like it had slowed down, when all that changed
  // was what you chose to play.
  for (const d of DIFFICULTIES) {
    const solved = all.filter((g) => g.solved && g.difficulty === d);
    if (!solved.length) continue;
    const times = solved.map((g) => g.totalMs);
    const focus = withoutAutopilot(all.filter((g) => g.difficulty === d && g.moves.length), zones);
    const techs = techAverages(focus);
    averages.push({
      difficulty: d, solves: solved.length, avg: mean(times), best: Math.min(...times),
      recent: mean(times.slice(-5)), recentN: Math.min(5, times.length),
      last: times[times.length - 1],
      techs, auto: !!zones[d],
      costly: techs.filter((t) => t.costly).sort((x, y) => y.total - x.total).map((t) => techTrend(t.tech, focus)),
      trend: overallTrend([...solved].sort((x, y) => x.startedAt - y.startedAt).map((g) => g.totalMs)),
      points: solved.map((g) => ({ v: g.totalMs, when: fmtDay(g.finishedAt || g.startedAt || 0) })),
    });
  }

  const last = all[all.length - 1];
  return {
    games: all.length,
    solved: all.filter((g) => g.solved).length,
    enough: averages.some((v) => v.costly.some((t) => t.change != null)),
    since: all.length ? new Date(all[0].startedAt || 0).toISOString() : null,
    lastPlayed: last ? new Date(last.finishedAt || last.startedAt || 0).toISOString() : null,
    stale: last ? Date.now() - (last.finishedAt || last.startedAt || 0) > 14 * MS_DAY : false,
    averages,
  };
}

// ---- rendering ----

// ---- the charts ----
// Drawn as PNGs and carried in the mail itself, referenced by content id, so there is nothing for
// a client to fetch or block. The renderer is a native module; if it ever fails to load, the mail
// still goes out, with a sentence standing in for each technique's picture.
const timesKey = (v) => `solve-times-${v.difficulty.toLowerCase()}`;
const techKey = (t, i) => `technique-${t.difficulty.toLowerCase()}-${i}`;
const exampleKey = (tech) => `example-${tech.toLowerCase().replace(/[^a-z]+/g, "-").replace(/-$/, "")}`;
// "Hidden single" is the label from before box and line ones were told apart; the box one is what it mostly was.
const exampleOf = (tech) => TECH_EXAMPLES[tech === "Hidden single" ? "Hidden single (box)" : tech];
// The shaded techniques that have slowed enough to mention, Easy to Hard.
const gettingSlower = (a) => a.averages.flatMap((v) => v.costly.filter((t) => t.change >= STEADY_PCT).map((t) => ({ ...t, difficulty: v.difficulty })));

async function drawCharts(a) {
  const jobs = [];
  for (const v of a.averages) {
    if (v.points.length < 2) continue;          // one game is a number, not a chart
    jobs.push([timesKey(v), () => chartSVG(v.points, CHART_COLORS[v.difficulty] || "#2563eb", fmtTime)]);
  }
  const slowing = gettingSlower(a);
  slowing.forEach((t, i) => jobs.push([techKey(t, i), () => trendSVG(t.points, { early: t.early, newer: t.newer, color: BAD, fmt: fmtDt })]));
  // One picture per technique, however many difficulties it's slowing on.
  for (const tech of new Set(slowing.map((t) => t.tech))) if (exampleOf(tech)) jobs.push([exampleKey(tech), () => boardSVG(exampleOf(tech))]);
  const out = [];
  for (const [cid, svg] of jobs) {
    try {
      out.push({ cid, filename: `${cid}.png`, content: await svgToPNG(svg()) });
    } catch (e) {
      console.error(`digest: couldn't draw ${cid}`, e);
    }
  }
  return out;
}
function chartImg(cid, charts, alt) {
  if (!(charts || []).some((c) => c.cid === cid)) return "";
  return `<img src="cid:${cid}" width="100%" alt="${esc(alt)}" style="display:block;width:100%;height:auto;margin:8px 0 0;border:0">`;
}

const steady = (c) => Math.abs(c) < STEADY_PCT;
const trendWords = (c) => (c == null ? "" : steady(c) ? "steady since your early games" : `${Math.abs(c)}% ${c < 0 ? "faster" : "slower"} than your early games`);
const trendLine = (c) => (c == null ? "" : steady(c) ? `<div style="color:${MUTED};font-size:13px">${trendWords(c)}</div>`
  : `<div style="color:${c > 0 ? BAD : OK};font-size:13px;font-weight:700">${c > 0 ? "▲" : "▼"} ${trendWords(c)}</div>`);

// The white is stated rather than left to the client: the charts are drawn on it, and a mail client in dark mode is much less likely to repaint a
// background it was given than one it wasn't.
const card = (inner, gap = "0 0 14px") => `<div style="background:${CARD};border:1px solid ${LINE};border-radius:10px;padding:12px 14px;margin:${gap}">${inner}</div>`;

// Three across, in a table because that's the only layout every mail client honours. The `dg-`
// classes stack them on a phone, by name so a table inside a card keeps its columns; a client that drops the stylesheet just keeps three narrow columns.
function grid(cards) {
  let rows = "";
  for (let i = 0; i < cards.length; i += 3) {
    const cells = [0, 1, 2].map((k) => (cards[i + k]
      ? `<td class="dg-c" width="33.33%" valign="top" style="width:33.33%;padding:0 6px 12px">${card(cards[i + k], "0")}</td>`
      : `<td class="dg-e" width="33.33%" style="width:33.33%;padding:0"></td>`)).join("");
    rows += `<tr class="dg-r">${cells}</tr>`;
  }
  return `<table role="presentation" class="dg-t" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;table-layout:fixed;border-collapse:collapse;margin:0 0 10px"><tbody class="dg-b">${rows}</tbody></table>`;
}

function timesCard(v, charts) {
  const alt = `${v.difficulty} solve time per game, oldest to newest. Average ${fmtTime(v.avg)}, best ${fmtTime(v.best)}.`;
  return `<div style="font-size:14px;font-weight:700;color:${TEXT}"><span style="color:${CHART_COLORS[v.difficulty] || "#2563eb"}">●</span> ${esc(v.difficulty)}</div>
    <div style="font-size:14px;line-height:1.3"><span style="font-size:26px;font-weight:800;color:${TEXT}">${fmtTime(v.avg)}</span> <span style="color:${MUTED}">avg</span></div>
    ${trendLine(v.trend)}
    ${chartImg(timesKey(v), charts, alt)}`;
}
// How long each technique takes you, one row per technique so the difficulties can be read across.
// The two costing you the most time at each difficulty are shaded.
const COSTLY = "#fee2e2";
function techTable(averages) {
  const cols = averages.map((v) => ({ v, by: new Map(v.techs.map((t) => [t.tech, t])) }));
  const names = [...new Set(averages.flatMap((v) => v.techs.map((t) => t.tech)))].sort((a, b) => techRank(a) - techRank(b) || a.localeCompare(b));
  if (!names.length) return "";
  const line = `1px solid ${LINE}`, cell = `padding:6px 8px;border-top:${line};font-size:13px;line-height:1.35`, side = `;border-left:${line}`;
  const w = Math.floor(66 / cols.length);
  const head = cols.map(({ v }) => `<th scope="col" align="right" width="${w}%" style="padding:6px 8px${side};font-size:13px;font-weight:700;color:${TEXT};white-space:nowrap"><span style="color:${CHART_COLORS[v.difficulty] || "#2563eb"}">●</span> ${esc(v.difficulty)}</th>`).join("");
  const rows = names.map((name) => `<tr><th scope="row" align="left" style="${cell};font-weight:400;color:${TEXT}">${esc(name)}</th>${cols.map(({ by }) => {
    const t = by.get(name);
    return `<td align="right" ${t?.costly ? ` bgcolor="${COSTLY}"` : ""} style="${cell}${side};color:${!t ? MUTED : t.costly ? BAD : TEXT}${t?.costly ? `;background:${COSTLY}` : ""}">${t ? `<b>${fmtDt(t.avg)}</b>` : "–"}</td>`;
  }).join("")}</tr>`).join("");
  return `<div style="font-weight:700;font-size:14px;color:${TEXT}">Average per move</div>
    <div style="color:${MUTED};font-size:12px;margin:2px 0 6px">${esc(techNote(averages))} <span style="background:${COSTLY};color:${BAD};font-weight:700;padding:1px 4px">Shaded</span>: the two taking the most of your time at each level, counting how often they come up.</div>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse"><tr><td style="padding:6px 8px"></td>${head}</tr>${rows}</table>`;
}
// Autopilot is found per difficulty, so the note names the ones it was left out of.
function techNote(averages) {
  const auto = averages.filter((v) => v.auto).map((v) => v.difficulty);
  const where = auto.length === averages.length ? "" : ` of ${auto.join(" and ")}`;
  return `Easiest technique to hardest.${auto.length ? ` Autopilot moves are left out${where}.` : ""}`;
}

// One shaded technique that's slowing: how it has moved, then what the pattern looks like.
function techCard(t, i, charts) {
  const ex = exampleOf(t.tech), quiet = `color:${MUTED};font-size:13px;line-height:1.5`;
  return `<div style="font-size:13px;font-weight:700;color:${TEXT}"><span style="color:${CHART_COLORS[t.difficulty] || "#2563eb"}">●</span> ${esc(t.difficulty)}</div>
    <div style="font-size:16px;line-height:1.4;font-weight:700;color:${TEXT}">${esc(t.tech)}</div>
    ${trendLine(t.change)}
    ${chartImg(techKey(t, i), charts, `${t.tech} on ${t.difficulty}: ${techWords(t)}`) || `<div style="${quiet}">${esc(techWords(t))}</div>`}
    ${!ex ? "" : `<div style="margin-top:12px;padding-top:10px;border-top:1px solid ${LINE};font-size:13px;font-weight:700;color:${TEXT}">What it looks like</div>
    ${chartImg(exampleKey(t.tech), charts, `Example board: ${t.tech}`)}
    <div style="${quiet};margin-top:8px">${esc(ex.caption)}</div>`}`;
}
const techWords = (t) => `${fmtDt(t.newer)} per move over the newer half of your games, against ${fmtDt(t.early)} over the older half.`;

// The one line worth putting in a subject: the shaded technique that has slowed the most or, if
// none has, the one that has come furthest.
function headline(a) {
  if (!a.enough) return "not enough games to compare yet";
  const all = a.averages.flatMap((v) => v.costly.filter((t) => t.change != null).map((t) => ({ ...t, d: v.difficulty }))).sort((x, y) => y.change - x.change);
  const top = !steady(all[0].change) && all[0].change > 0 ? all[0] : all[all.length - 1];
  return steady(top.change) ? "holding steady on the techniques that take you longest" : `${top.tech} on ${top.d} is ${trendWords(top.change)}`;
}

// A digest about games that stopped weeks ago is either a break from playing or, more confusingly,
// a subscription left behind on a profile you no longer use. The mail can't tell which, so it says both.
const staleNote = (who) => `No puzzle has been finished${who ? ` under ${who}` : ""} in a couple of weeks, so everything above is older play. If you have been playing, those games are on a different profile: turn the weekly email on there, and off under this one.`;

const NONE_SLOWER = "None of them. The techniques taking the most of your time are holding steady or getting quicker.";

function renderText(a, { who } = {}) {
  const L = [];
  L.push(`Sudoku Coach — how your Sudoku is going`);
  if (who) L.push(`Games played as: ${who}`);
  const top = headline(a);
  L.push(`${top[0].toUpperCase()}${top.slice(1)}.`);
  L.push("");
  if (a.averages.length) {
    L.push("YOUR SOLVE TIMES");
    for (const v of a.averages) {
      const words = trendWords(v.trend);
      L.push(`  • ${v.difficulty} — ${v.solves} solved${words ? ` · ${words}` : ""}`);
      L.push(`      ${fmtTime(v.avg)} average · ${fmtTime(v.recent)} over your last ${v.recentN} · ${fmtTime(v.best)} best · ${fmtTime(v.last)} most recent`);
      if (v.techs.length) {
        L.push(`      Average time per move${v.auto ? " outside autopilot" : ""}, easiest technique to hardest:`);
        for (const t of v.techs) L.push(`        ${t.tech}: ${fmtDt(t.avg)}${t.costly ? "  <- one of the two taking the most of your time" : ""}`);
      }
    }
    L.push("");
    if (a.enough) {
      const slowing = gettingSlower(a);
      L.push("RED TECHNIQUES GETTING SLOWER");
      if (!slowing.length) L.push(`  ${NONE_SLOWER}`);
      for (const t of slowing) {
        L.push(`  • ${t.tech} on ${t.difficulty} — ${trendWords(t.change)}. ${techWords(t)}`);
        if (exampleOf(t.tech)) L.push(`      What it looks like: ${exampleOf(t.tech).caption}`);
      }
    }
    L.push("");
  }
  if (a.stale) L.push(staleNote(who));
  return L.join("\n");
}

function renderHTML(a, { who, charts } = {}) {
  const title = (t, sub) => `<div style="font-weight:800;font-size:16px;color:${TEXT};margin:0 6px 2px">${t}</div><div style="color:${MUTED};font-size:12px;margin:0 6px 8px">${sub}</div>`;
  const note = (inner) => `<div style="margin:0 6px">${card(inner)}</div>`;

  let body = a.averages.length ? grid(a.averages.map((v) => timesCard(v, charts))) : "";
  const techs = techTable(a.averages);
  if (techs) body += note(techs);
  const slowing = gettingSlower(a);
  if (a.enough && slowing.length) body += title("Red techniques getting slower", "Average time per move in each game. Dashed lines compare the older half of your games with the newer half; the newer half is shaded. Small arrows are games too slow to fit.")
    + grid(slowing.map((t, i) => techCard(t, i, charts)));
  else if (a.enough) body += title("Red techniques getting slower", "") + note(`<div style="font-size:14px;color:${TEXT}">${NONE_SLOWER}</div>`);
  else body += note(`<div style="font-weight:800;font-size:15px">Not enough games yet</div>
      <div style="color:${MUTED};font-size:14px;margin-top:4px">${a.games} recorded so far. A few more and this will start showing how your techniques are changing.</div>`);
  if (a.stale) body += `<p style="color:${MUTED};font-size:13px;margin:0 6px 14px">${esc(staleNote(who))}</p>`;

  // A whole document rather than a fragment: Gmail only honours a stylesheet it finds in <head>.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    @media (max-width:600px) { .dg-t, .dg-b, .dg-r, .dg-c { display:block !important; width:auto !important; } .dg-e { display:none !important; } }
  </style></head><body style="margin:0;padding:0"><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:1000px;margin:0 auto;padding:16px 8px;color:${TEXT}">
    <h1 style="font-size:19px;margin:0 6px 12px">How your Sudoku is going${who ? ` <span style="color:${MUTED};font-size:14px;font-weight:400;white-space:nowrap">· ${esc(who)}</span>` : ""}</h1>
    ${body}
    <p style="color:${MUTED};font-size:12px;margin:4px 6px 0">Turn this off in the app under ⚙ → Settings → Weekly email digest.</p>
  </div></body></html>`;
}

/** The finished mail. `attachments` are the charts the HTML points at, as { cid, filename, content }. */
async function renderDigest(a, opts = {}) {
  const attachments = await drawCharts(a);
  const subject = `Sudoku: ${headline(a)}`;
  return { subject, html: renderHTML(a, { ...opts, charts: attachments }), text: renderText(a, opts), attachments };
}

export { analyze, renderDigest, renderHTML, renderText, headline, fmtTime, fmtDt };
