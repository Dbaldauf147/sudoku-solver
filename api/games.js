// Cross-device storage for the saved puzzle library and play statistics.
//
// Backed by a Redis store (Vercel Marketplace → Upstash Redis). Each collection
// is kept as one JSON value under its own key, which is plenty for a personal
// collection. If no store is connected the endpoint replies 501 and the front
// end silently falls back to per-device localStorage.
//
//   GET  /api/games?collection=library|stats|abandoned|active|deleted|meta           -> { games: [...] }
//   PUT  /api/games?collection=library|stats|abandoned|active|deleted|meta  { games } -> { ok: true, count }
//
//   POST /api/games?action=move  { from, to }   -> { ok: true }   (a profile's new passphrase)
//
//   POST /api/games?action=delete  { id }      -> { ok: true }
//
// Once a profile is moved or deleted, its old id answers 410 to everything.
//
// The `active` collection holds the single in-progress game (a 0-or-1-element
// array) so it can be resumed on any device; the rest are ordinary lists.
//
// Connect a store in Vercel and it injects the credentials below automatically
// (redeploy afterwards). This is a single shared dataset — there's no per-user
// auth, which is fine for a personal tool; add auth before sharing it widely.

import { Redis } from "@upstash/redis";

const REST_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REST_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const COLLECTIONS = {
  library: "sudoku-coach:games",
  stats: "sudoku-coach:stats",
  // The single game in progress, so it can be resumed on any device. Stored as a
  // 0-or-1-element array to fit the same `{ games: [...] }` contract as the others.
  active: "sudoku-coach:active",
  // Deletion tombstones. The library/stats merge is a union (so a stale device can
  // never wipe another's data), which on its own means a delete on one device is
  // undone by the next sync from another. Each delete records `{ kind, key, at }`
  // here, and every device drops what a tombstone covers.
  deleted: "sudoku-coach:deleted",
  // Games that were started and walked away from — never solved, never revealed. Kept apart from
  // `stats` (finished games only) so neither list has to be filtered before it can be counted.
  abandoned: "sudoku-coach:abandoned",
  // Profile-wide bookkeeping that isn't a list of games — currently just `abandonedSince`, the moment
  // this profile started recording walk-aways. It belongs to the profile, not to a device: stamped per
  // device it made every device's finish rate a different number. Stored as a 0-or-1-element array so
  // it fits the same `{ games: [...] }` contract as the rest.
  meta: "sudoku-coach:meta",
  share: "sudoku-coach:share", // shared catalogues, keyed by a share code (passed as `profile`)
};

// Only build a client when credentials are present; otherwise the endpoint
// reports 501 and the front end falls back to per-device localStorage.
const redis = REST_URL && REST_TOKEN ? new Redis({ url: REST_URL, token: REST_TOKEN }) : null;

// Left behind when a profile moves to a new passphrase (and so a new id). It closes the old id for
// good: a device still signed in there would otherwise merge its copy straight back. `to` never
// leaves the server, because whoever holds a profile's id can read it.
const movedKey = (id) => `sudoku-coach:moved:${id}`;
const DIGEST_SUBS_KEY = "sudoku-coach:digest-subs";   // owned by api/digest.js
const isProfileId = (v) => typeof v === "string" && /^[0-9a-f]{16}$/.test(v);

// A deleted profile is closed the same way, for the same reason. Its data is set aside rather than
// destroyed, so a mistake can be put right from the store's console for a while, then it expires.
const TRASH_SECONDS = 30 * 24 * 60 * 60;
async function deleteProfile(id) {
  if (!(await redis.exists(movedKey(id)))) {
    const keys = Object.keys(COLLECTIONS).filter((c) => c !== "share").map((c) => `${COLLECTIONS[c]}:${id}`);
    const there = await Promise.all(keys.map((k) => redis.exists(k)));
    const tx = redis.multi();
    tx.set(movedKey(id), { deleted: true, at: Date.now() });
    keys.forEach((k, i) => { if (there[i]) { tx.rename(k, `trash:${k}`); tx.expire(`trash:${k}`, TRASH_SECONDS); } });
    await tx.exec();
  }
  try {
    const subs = await redis.get(DIGEST_SUBS_KEY);
    if (Array.isArray(subs) && subs.some((s) => s.profile === id)) await redis.set(DIGEST_SUBS_KEY, subs.filter((s) => s.profile !== id));
  } catch (err) {
    console.error("couldn't cancel the deleted profile's digest", err);
  }
}

async function moveProfile(from, to) {
  const kinds = Object.keys(COLLECTIONS).filter((c) => c !== "share");
  const key = (c, id) => `${COLLECTIONS[c]}:${id}`;
  const [fromMoved, toMoved] = await redis.mget(movedKey(from), movedKey(to));
  // Asking again for a move that already happened is a client that never heard the first answer.
  if (fromMoved && fromMoved.to !== to) return { status: 410, body: { error: "This profile has already moved", moved: true } };
  if (!fromMoved) {
    if (toMoved) return { status: 409, body: { error: "That profile is taken" } };
    const held = await redis.mget(...["library", "stats", "abandoned", "active"].map((c) => key(c, to)));
    if (held.some((v) => Array.isArray(v) && v.some((x) => x && !x.cleared))) return { status: 409, body: { error: "That profile is taken" } };
    const there = await Promise.all(kinds.map((c) => redis.exists(key(c, from))));
    // One transaction, so there's no moment when the games are under neither id or the old one is
    // still open to a write.
    const tx = redis.multi();
    tx.set(movedKey(from), { to, at: Date.now() });
    kinds.forEach((c, i) => { if (there[i]) tx.rename(key(c, from), key(c, to)); });
    await tx.exec();
  }
  // The weekly email follows the games. Failing at this mustn't report the move itself as failed.
  try {
    const subs = await redis.get(DIGEST_SUBS_KEY);
    if (Array.isArray(subs) && subs.some((s) => s.profile === from)) {
      await redis.set(DIGEST_SUBS_KEY, subs.filter((s) => s.profile !== to).map((s) => (s.profile === from ? { ...s, profile: to } : s)));
    }
  } catch (err) {
    console.error("digest subscription didn't follow the profile", err);
  }
  return { status: 200, body: { ok: true } };
}

export default async function handler(req, res) {
  if (!redis) {
    return res
      .status(501)
      .json({ error: "Cloud sync not configured", configured: false });
  }

  if (req.query.action === "move") {
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Method not allowed" }); }
    const { from, to } = req.body || {};
    if (!isProfileId(from) || !isProfileId(to) || from === to) return res.status(400).json({ error: "Two different profile ids are needed" });
    try {
      const out = await moveProfile(from, to);
      return res.status(out.status).json(out.body);
    } catch (err) {
      return res.status(502).json({ error: err?.message || "Storage error" });
    }
  }

  if (req.query.action === "delete") {
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Method not allowed" }); }
    const { id } = req.body || {};
    if (!isProfileId(id)) return res.status(400).json({ error: "A profile id is needed" });
    try {
      await deleteProfile(id);
      return res.status(200).json({ ok: true });
    } catch (err) {
      return res.status(502).json({ error: err?.message || "Storage error" });
    }
  }

  // An unknown name used to fall through to the library key, so a single typo in a collection name
  // would have a write quietly overwrite the saved puzzles. Name one that exists or get a 400.
  const requested = req.query.collection == null ? "library" : String(req.query.collection);
  const base = COLLECTIONS[requested];
  if (!base) {
    return res.status(400).json({ error: `Unknown collection "${requested}"` });
  }
  // Per-profile namespacing: the client sends an opaque id (derived from name + passphrase).
  // Restrict to a safe charset so it can't reach other keys.
  const profile = String(req.query.profile || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  const KEY = profile ? `${base}:${profile}` : base;

  // Share codes travel in the same parameter but aren't profiles, so they never move.
  const mayMove = isProfileId(profile) && requested !== "share";
  const gone = (mark) => res.status(410).json(mark && mark.deleted ? { error: "This profile was deleted", deleted: true } : { error: "This profile has a new passphrase", moved: true });

  try {
    if (req.method === "GET") {
      // The SDK auto-deserializes JSON values, so this is already an array.
      const [games, moved] = mayMove ? await redis.mget(KEY, movedKey(profile)) : [await redis.get(KEY)];
      if (moved) return gone(moved);
      return res.status(200).json({ games: Array.isArray(games) ? games : [] });
    }

    if (req.method === "PUT" || req.method === "POST") {
      const games = (req.body && req.body.games) || [];
      if (!Array.isArray(games)) {
        return res.status(400).json({ error: "`games` must be an array" });
      }
      const moved = mayMove && (await redis.get(movedKey(profile)));
      if (moved) return gone(moved);
      await redis.set(KEY, games); // SDK serializes the array to JSON.
      return res.status(200).json({ ok: true, count: games.length });
    }

    res.setHeader("Allow", "GET, PUT, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(502).json({ error: err?.message || "Storage error" });
  }
}
