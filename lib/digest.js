// Regression digest — the analysis behind the "what's getting worse" email.
//
// The stats screen answers "how am I doing?" when you go and look. This answers the question you
// won't think to ask: which parts of your game have quietly slipped since last month. It's
// deliberately one-sided. Improvements get a single closing line; the body is the slippage,
// because that's the part you'd otherwise miss.
//
// Pure functions (chart drawing aside) over the same game records the app stores, so the API route and any future
// caller share one definition of "slipping".

import { chartSVG, trendSVG, svgToPNG } from "./digest-chart.js";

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
// Findings are measured in different units — a solve time moves by a percentage, a stall rate by
// percentage points, accuracy by points in the other direction. `mag` is how the change is written
// down; `severity` is the one comparable number that orders the list. Percentage points of a rate
// hit harder than the same count of percent, hence the weighting.
const asPct = (change) => ({ mag: `${change > 0 ? "+" : "\u2212"}${Math.abs(Math.round(change))}%`, severity: Math.abs(change) });
const asPoints = (change) => ({ mag: `${change > 0 ? "+" : "\u2212"}${Math.abs(Math.round(change))} pts`, severity: Math.abs(change) * 3 });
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

// Thresholds. A digest that fires on every wobble stops being read, so each finding needs both a
// meaningful size and enough games on each side of the comparison to mean anything.
const CFG = {
  recentGames: 6,      // games per difficulty in the "now" window
  minPerSide: 3,       // …and the fewest that window can hold before a comparison is reported
  solveWorsePct: 8,    // % slower on solve time before it's worth telling you
  techMinMoves: 6,     // moves of one technique needed on each side
  techWorsePct: 20,    // % slower per move before a technique is called out
  errorWorse: 0.5,     // extra mistakes per game before it's flagged
  slowShareWorse: 5,   // extra percentage points of moves running slow
  slowFactor: 1.6,     // a move is "slow" past this multiple of that game's median pause
  clusterBins: 10,
  maxRows: 10,         // the longest list anyone reads before skimming
};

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

// How often moves ran away from the pace of their own game, and the tenth of the game where that
// happened most. Judged inside each game so a run of hard puzzles doesn't read as a slowdown.
function slowProfile(games) {
  const bins = Array.from({ length: CFG.clusterBins }, () => ({ n: 0, slow: 0 }));
  let n = 0, slow = 0;
  for (const g of games) {
    const ms = movesOf(g);
    if (ms.length < CFG.clusterBins) continue;
    const bar = median(ms.map((m) => m.dt)) * CFG.slowFactor;
    if (!bar) continue;
    ms.forEach((m, i) => {
      const b = Math.min(CFG.clusterBins - 1, Math.floor((i / ms.length) * CFG.clusterBins));
      bins[b].n++; n++;
      if (m.dt > bar) { bins[b].slow++; slow++; }
    });
  }
  if (!n) return null;
  const rates = bins.map((b, i) => ({ i, rate: b.n ? b.slow / b.n : 0, n: b.n }));
  const peak = rates.reduce((a, b) => (b.rate > a.rate ? b : a));
  const width = 100 / CFG.clusterBins;
  return { share: slow / n, moves: n, peak: { from: Math.round(peak.i * width), to: Math.round((peak.i + 1) * width), rate: peak.rate } };
}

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
  return markCostly(Object.entries(techMedians(games)).filter(([t]) => !UNRANKED.has(t))
    .map(([tech, dts]) => ({ tech, avg: mean(dts), total: mean(dts) * dts.length })))
    .sort((a, b) => techRank(a.tech) - techRank(b.tech) || a.tech.localeCompare(b.tech));
}

// Median time per move for each technique across a set of games.
function techMedians(games) {
  const by = {};
  for (const g of games) for (const m of movesOf(g)) {
    if (!m.tech || m.tech === "Mistake") continue;
    (by[m.tech] ||= []).push(m.dt);
  }
  return by;
}

function accuracyOf(games) {
  const ms = games.flatMap((g) => g.moves || []);
  if (!ms.length) return null;
  return ms.filter((m) => m.correct).length / ms.length;
}
function errorsPerGame(games) {
  if (!games.length) return null;
  const total = games.reduce((n, g) => n + (typeof g.errors === "number" ? g.errors : (g.moves || []).filter((m) => !m.correct).length), 0);
  return total / games.length;
}

// Split a list into the recent window and everything before it, refusing the comparison unless
// both sides carry enough games to be worth reading.
function split(list, size = CFG.recentGames) {
  if (list.length < CFG.minPerSide * 2) return null;
  const take = Math.min(size, Math.floor(list.length / 2));
  return { prior: list.slice(0, list.length - take), recent: list.slice(-take) };
}

// Collapse the same technique flagged on several difficulties into one row. The row keeps the
// worst change (that's the one worth acting on) and names where it showed up.
function rollUp(rows) {
  const groups = new Map(), out = [];
  for (const r of rows) {
    if ((r.kind !== "tech" && r.kind !== "hints") || !r.tech) { out.push(r); continue; }
    const key = `${r.kind}:${r.tech}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [, rs] of groups) {
    if (rs.length === 1) { out.push(rs[0]); continue; }
    const worstFirst = [...rs].sort((a, b) => b.severity - a.severity);
    const top = worstFirst[0];
    const where = rs.map((r) => r.difficulty);
    const list = where.length === 2 ? where.join(" and ") : `${where.slice(0, -1).join(", ")} and ${where[where.length - 1]}`;
    // The group's own direction — this same roll-up runs over the improving list too, where
    // "slower on Easy, Medium and Hard" would be exactly backwards.
    const lead = top.kind === "hints"
      ? (top.change > 0 ? "More hints" : "Fewer hints")
      : (top.change > 0 ? "Slower" : "Faster");
    out.push({
      ...top,
      what: top.kind === "hints" ? `Hints on ${top.tech}` : top.tech,
      detail: `${lead} on ${list}. ${top.change > 0 ? "Worst" : "Biggest gain"} on ${top.difficulty}: ${top.detail}`,
      across: where,
    });
  }
  return out;
}

// The games behind a finding, one point each, for its trendline. `value` returns null for a game
// that has nothing to say about it, and that game is left out rather than drawn as a zero.
function seriesOf({ prior, recent }, value) {
  const pt = (isRecent) => (g) => ({ v: value(g), when: fmtDay(g.finishedAt || g.startedAt || 0), recent: isRecent });
  return [...prior.map(pt(false)), ...recent.map(pt(true))].filter((p) => p.v != null);
}

/**
 * Compare the recent stretch of play against everything before it.
 * @param {Array} games  game records as the app stores them
 * @returns {{worse: Array, better: Array, averages: Array, ...}}
 */
function analyze(games) {
  const all = chron((games || []).filter((g) => g && g.moves));
  const worse = [], better = [], averages = [];
  const diffs = DIFFICULTIES, zones = autopilotZones(all);

  // Everything is compared inside one difficulty. Pooling them is the trap here: a fortnight of
  // Hard puzzles would make every technique look like it had slowed down, when all that changed
  // was what you chose to play.
  for (const d of diffs) {
    const solved = all.filter((g) => g.solved && g.difficulty === d);
    if (solved.length) {
      const times = solved.map((g) => g.totalMs);
      averages.push({
        difficulty: d, solves: solved.length, avg: mean(times), best: Math.min(...times),
        recent: mean(times.slice(-5)), recentN: Math.min(5, times.length),
        last: times[times.length - 1],
        techs: techAverages(withoutAutopilot(all.filter((g) => g.difficulty === d && g.moves.length), zones)), auto: !!zones[d],
        trend: overallTrend([...solved].sort((x, y) => x.startedAt - y.startedAt).map((g) => g.totalMs)),
        points: solved.map((g) => ({ v: g.totalMs, when: fmtDay(g.finishedAt || g.startedAt || 0) })),
      });
    }
    const played = all.filter((g) => g.difficulty === d);

    // --- solve time ---
    const s = split(solved);
    if (s) {
      const before = mean(s.prior.map((g) => g.totalMs)), now = mean(s.recent.map((g) => g.totalMs));
      const change = pct(before, now);
      const row = {
        kind: "solve", difficulty: d, before, now, change, ...asPct(change), n: s.recent.length, priorN: s.prior.length,
        unit: "time", series: seriesOf(s, (g) => g.totalMs),
        what: `${d} solve time`,
        detail: `${fmtTime(now)} over your last ${s.recent.length}, against ${fmtTime(before)} across the ${s.prior.length} before.`,
      };
      if (change >= CFG.solveWorsePct) worse.push(row);
      else if (change <= -CFG.solveWorsePct) better.push(row);
    }

    // --- how often you stall, and where ---
    const sp = split(played.filter((g) => movesOf(g).length >= CFG.clusterBins));
    if (sp) {
      const before = slowProfile(sp.prior), now = slowProfile(sp.recent);
      if (before && now) {
        const change = (now.share - before.share) * 100;
        const row = {
          kind: "stall", difficulty: d, before: before.share, now: now.share, change, ...asPoints(change), n: sp.recent.length,
          unit: "share", series: seriesOf(sp, (g) => slowProfile([g])?.share),
          what: `${d} stalls`,
          detail: `${Math.round(now.share * 100)}% of your moves now run slow, against ${Math.round(before.share * 100)}% before — worst ${now.peak.from}–${now.peak.to}% into the puzzle, where ${Math.round(now.peak.rate * 100)}% of moves drag.`,
        };
        if (change >= CFG.slowShareWorse) worse.push(row);
        else if (change <= -CFG.slowShareWorse) better.push(row);
      }
    }

    const sg = split(played, 10);
    if (!sg) continue;

    // --- per technique, autopilot left out ---
    const st = { prior: withoutAutopilot(sg.prior, zones), recent: withoutAutopilot(sg.recent, zones) };
    const tBefore = techMedians(st.prior), tNow = techMedians(st.recent);
    for (const tech of Object.keys(tNow)) {
      const b = tBefore[tech] || [], n = tNow[tech] || [];
      if (b.length < CFG.techMinMoves || n.length < CFG.techMinMoves) continue;
      const mb = median(b), mn = median(n), change = pct(mb, mn);
      const row = {
        kind: "tech", tech, difficulty: d, before: mb, now: mn, change, ...asPct(change), n: n.length,
        unit: "ms", series: seriesOf(st, (g) => { const v = techMedians([g])[tech]; return v ? median(v) : null; }),
        what: `${tech} on ${d}`,
        detail: `${fmtDt(mn)} per move now, against ${fmtDt(mb)} before — over ${n.length} recent placements.`,
      };
      if (change >= CFG.techWorsePct) worse.push(row);
      else if (change <= -CFG.techWorsePct) better.push(row);
    }

    // --- mistakes and accuracy ---
    const eb = errorsPerGame(sg.prior), en = errorsPerGame(sg.recent);
    if (eb != null && en != null && en - eb >= CFG.errorWorse) {
      worse.push({ kind: "errors", difficulty: d, before: eb, now: en, change: pct(eb, en), ...asPct(pct(eb, en)), n: sg.recent.length,
        unit: "count", series: seriesOf(sg, (g) => errorsPerGame([g])),
        what: `Mistakes per ${d} game`,
        detail: `${en.toFixed(1)} per game over your last ${sg.recent.length}, against ${eb.toFixed(1)} before.` });
    } else if (eb != null && en != null && eb - en >= CFG.errorWorse) {
      better.push({ kind: "errors", difficulty: d, before: eb, now: en, change: pct(eb, en), ...asPct(pct(eb, en)), n: sg.recent.length,
        unit: "count", series: seriesOf(sg, (g) => errorsPerGame([g])),
        what: `Mistakes per ${d} game`,
        detail: `down to ${en.toFixed(1)} per game from ${eb.toFixed(1)}.` });
    }
    const ab = accuracyOf(sg.prior), an = accuracyOf(sg.recent);
    if (ab != null && an != null && (ab - an) * 100 >= 3) {
      worse.push({ kind: "accuracy", difficulty: d, before: ab, now: an, change: -(ab - an) * 100, ...asPoints(-(ab - an) * 100), n: sg.recent.length,
        unit: "share", series: seriesOf(sg, (g) => accuracyOf([g])),
        what: `${d} accuracy`,
        detail: `${Math.round(an * 100)}% over your last ${sg.recent.length} games, against ${Math.round(ab * 100)}% before.` });
    }

    // --- hints you needed ---
    const hints = (list) => {
      const by = {};
      for (const g of list) for (const [t, c] of Object.entries(g.hintsBy || {})) by[t] = (by[t] || 0) + c;
      return by;
    };
    const hb = hints(sg.prior), hn = hints(sg.recent);
    for (const t of Object.keys(hn)) {
      const perBefore = (hb[t] || 0) / sg.prior.length, perNow = hn[t] / sg.recent.length;
      if (hn[t] >= 3 && perNow - perBefore >= 0.4) {
        worse.push({ kind: "hints", tech: t, difficulty: d, before: perBefore, now: perNow, change: perNow - perBefore, ...asPct(pct(perBefore || perNow, perNow)), n: hn[t],
          unit: "count", series: seriesOf(sg, (g) => (g.hintsBy || {})[t] || 0),
          what: `Hints on ${t} (${d})`,
          detail: `${hn[t]} across your last ${sg.recent.length} ${d} games (${perNow.toFixed(1)}/game), against ${perBefore.toFixed(1)}/game before.` });
      }
    }
  }

  // One technique slipping on all three difficulties is one thing you're doing, not three findings.
  // Rolled up before ranking so it competes as a single, correspondingly bigger item.
  const rolled = rollUp(worse), rolledBetter = rollUp(better);
  rolled.sort((a, b) => b.severity - a.severity);
  rolledBetter.sort((a, b) => b.severity - a.severity);
  // An email nobody finishes reading tells you nothing, so the tail is counted rather than listed.
  const worseTop = rolled.slice(0, CFG.maxRows), betterTop = rolledBetter.slice(0, 5);

  const last = all[all.length - 1];
  return {
    games: all.length,
    solved: all.filter((g) => g.solved).length,
    enough: diffs.some((d) => all.filter((g) => g.difficulty === d).length >= CFG.minPerSide * 2),
    since: all.length ? new Date(all[0].startedAt || 0).toISOString() : null,
    lastPlayed: last ? new Date(last.finishedAt || last.startedAt || 0).toISOString() : null,
    stale: last ? Date.now() - (last.finishedAt || last.startedAt || 0) > 14 * MS_DAY : false,
    worse: worseTop, better: betterTop,
    worseMore: Math.max(0, rolled.length - worseTop.length),
    betterMore: Math.max(0, rolledBetter.length - betterTop.length),
    averages,
  };
}

// ---- rendering ----

// ---- the charts ----
// Drawn as PNGs and carried in the mail itself, referenced by content id, so there is nothing for
// a client to fetch or block. The renderer is a native module; if it ever fails to load, the mail
// still goes out, with each finding's sentence standing in for its picture.
const UNITS = { ms: fmtDt, time: fmtTime, share: (v) => `${Math.round(v * 100)}%`, count: (v) => v.toFixed(1) };
const timesKey = (v) => `solve-times-${v.difficulty.toLowerCase()}`;
const findingKey = (bad, i) => `${bad ? "slipping" : "improving"}-${i}-trend`;

async function drawCharts(a) {
  const jobs = [];
  for (const v of a.averages) {
    if (v.points.length < 2) continue;          // one game is a number, not a chart
    jobs.push([timesKey(v), () => chartSVG(v.points, CHART_COLORS[v.difficulty] || "#2563eb", fmtTime)]);
  }
  for (const [rows, bad] of [[a.worse, true], [a.better, false]]) rows.forEach((r, i) => {
    if (r.series.length < 2) return;
    jobs.push([findingKey(bad, i), () => trendSVG(r.series, { before: r.before, now: r.now, color: bad ? BAD : OK, fmt: UNITS[r.unit], max: r.unit === "share" ? 1 : Infinity })]);
  });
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

// The top of the mail says how far you've come since you started; the findings under it say what has
// changed in the last few games. The wording keeps the two apart, since they can point opposite ways.
const trendWords = (c) => (c == null ? "" : Math.abs(c) < 5 ? "steady since your early games" : `${Math.abs(c)}% ${c < 0 ? "faster" : "slower"} than your early games`);
const badge = (up, bad, amount) => `<span style="color:${bad ? BAD : OK};font-weight:700;white-space:nowrap">${up ? "▲" : "▼"} ${esc(amount)}</span>`;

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
  const c = v.trend, words = esc(trendWords(c));
  const alt = `${v.difficulty} solve time per game, oldest to newest. Average ${fmtTime(v.avg)}, best ${fmtTime(v.best)}.`;
  return `<div style="font-size:14px;font-weight:700;color:${TEXT}"><span style="color:${CHART_COLORS[v.difficulty] || "#2563eb"}">●</span> ${esc(v.difficulty)}</div>
    <div style="font-size:14px;line-height:1.3"><span style="font-size:26px;font-weight:800;color:${TEXT}">${fmtTime(v.avg)}</span> <span style="color:${MUTED}">avg</span></div>
    ${!words ? "" : Math.abs(c) < 5 ? `<div style="color:${MUTED};font-size:13px">${words}</div>` : `<div style="color:${c > 0 ? BAD : OK};font-size:13px;font-weight:700">${c > 0 ? "▲" : "▼"} ${words}</div>`}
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

function findingCard(r, i, bad, charts) {
  // A finding rolled up over several difficulties draws the one that moved most, and says so.
  const also = (r.across || []).filter((d) => d !== r.difficulty);
  const name = !r.across ? r.what : `${r.what} on ${r.difficulty}`;
  // A percentage of nothing is meaningless, so a count that started at zero says that instead.
  const amount = r.before ? r.mag.replace(/^[+\u2212]/, "") : "from 0";
  const img = chartImg(findingKey(bad, i), charts, r.detail);
  return `<div style="font-size:14px;line-height:1.4;font-weight:700;color:${TEXT}">${esc(name)} ${badge(r.now > r.before, bad, amount)}${also.length ? ` <span style="color:${MUTED};font-weight:400;font-size:12px;white-space:nowrap">also ${esc(also.join(", "))}</span>` : ""}</div>
    ${img || `<div style="color:${MUTED};font-size:13px;line-height:1.5;margin-top:2px">${esc(r.detail)}</div>`}`;
}

function headline(a) {
  if (!a.enough) return `Not enough games yet — play a few more and this will start comparing.`;
  if (!a.worse.length) return a.better.length
    ? `Nothing has slipped. ${a.better.length} thing${a.better.length === 1 ? " is" : "s are"} moving the right way.`
    : `Nothing has slipped, and nothing has moved much either. Steady.`;
  const top = a.worse[0];
  return `${a.worse.length} thing${a.worse.length === 1 ? "" : "s"} slipping — worst is ${top.what.toLowerCase()}.`;
}

// A digest about games that stopped weeks ago is either a break from playing or, more confusingly,
// a subscription left behind on a profile you no longer use. The mail can't tell which, so it says both.
const staleNote = (who) => `No puzzle has been finished${who ? ` under ${who}` : ""} in a couple of weeks, so the comparison above is against older play. If you have been playing, those games are on a different profile: turn the weekly email on there, and off under this one.`;

function renderText(a, { who } = {}) {
  const L = [];
  L.push(`Sudoku Coach — what's slipping`);
  if (who) L.push(`Games played as: ${who}`);
  L.push(headline(a));
  L.push("");
  if (a.worse.length) {
    L.push("SLOWING DOWN");
    for (const r of a.worse) L.push(`  • ${r.what} — ${r.mag}. ${r.detail}`);
    if (a.worseMore) L.push(`  … and ${a.worseMore} more, in the app under Stats → All games.`);
    L.push("");
  }
  if (a.better.length) {
    L.push("STILL IMPROVING");
    for (const r of a.better) L.push(`  • ${r.what} — ${r.mag}. ${r.detail}`);
    if (a.betterMore) L.push(`  … and ${a.betterMore} more.`);
    L.push("");
  }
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
  }
  if (a.stale) L.push(staleNote(who));
  return L.join("\n");
}

function renderHTML(a, { who, charts } = {}) {
  const title = (t, color = TEXT) => `<div style="font-weight:800;font-size:16px;color:${color};margin:0 6px 8px">${t}</div>`;
  const note = (inner) => `<div style="margin:0 6px">${card(inner)}</div>`;
  const section = (label, rows, bad, more) => {
    return (rows.length ? title(label, bad ? BAD : OK) + grid(rows.map((r, i) => findingCard(r, i, bad, charts))) : "")
      + (more ? `<div style="color:${MUTED};font-size:13px;margin:0 6px 14px">+${more} more in the app under Stats → All games</div>` : "");
  };

  let body = a.averages.length ? grid(a.averages.map((v) => timesCard(v, charts))) : "";
  const techs = techTable(a.averages);
  if (techs) body += note(techs);
  if (a.worse.length) body += section("Slowing down", a.worse, true, a.worseMore);
  else if (a.enough) body += note(`<div style="font-weight:800;font-size:15px;color:${OK}">Nothing is slipping</div>`);
  else body += note(`<div style="font-weight:800;font-size:15px">Not enough games yet</div>
      <div style="color:${MUTED};font-size:14px;margin-top:4px">${a.games} recorded so far. A few more and this will start comparing your recent play against the rest.</div>`);
  if (a.better.length) body += section("Still improving", a.better, false, a.betterMore);
  if (a.stale) body += `<p style="color:${MUTED};font-size:13px;margin:0 6px 14px">${esc(staleNote(who))}</p>`;

  // A whole document rather than a fragment: Gmail only honours a stylesheet it finds in <head>.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    @media (max-width:600px) { .dg-t, .dg-b, .dg-r, .dg-c { display:block !important; width:auto !important; } .dg-e { display:none !important; } }
  </style></head><body style="margin:0;padding:0"><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:1000px;margin:0 auto;padding:16px 8px;color:${TEXT}">
    <h1 style="font-size:19px;margin:0 6px 12px">What's slipping in your Sudoku${who ? ` <span style="color:${MUTED};font-size:14px;font-weight:400;white-space:nowrap">· ${esc(who)}</span>` : ""}</h1>
    ${body}
    <p style="color:${MUTED};font-size:12px;margin:4px 6px 0">Turn this off in the app under ⚙ → Settings → Weekly email digest.</p>
  </div></body></html>`;
}

/** The finished mail. `attachments` are the charts the HTML points at, as { cid, filename, content }. */
async function renderDigest(a, opts = {}) {
  const attachments = await drawCharts(a);
  const n = a.worse.length;
  const subject = !a.enough
    ? "Sudoku: not enough games to compare yet"
    : n
    ? `Sudoku: ${n} thing${n === 1 ? "" : "s"} slipping — ${a.worse[0].what.toLowerCase()}`
    : "Sudoku: nothing slipping this week";
  return { subject, html: renderHTML(a, { ...opts, charts: attachments }), text: renderText(a, opts), attachments };
}

export { analyze, renderDigest, renderHTML, renderText, headline, CFG, fmtTime, fmtDt };
