// GET /api/photos?q=<name, address, area>  ->  { place, photos: [{url}] }
//
// Uses the Google Places API (New). Text Search finds the place and returns its
// photo handles; photos:media turns each handle into a signed, time-limited
// download URL (the API key never leaves the server). Gated on a signed-in
// user (same as api/lookup.js) so the key isn't burned by strangers.

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyAixEeEWpqUQvDitqRD_jQp9UhSn0rGJuI";
const PLACE_KEY = process.env.GOOGLE_PLACES_API_KEY || "";
const ALLOWED = (process.env.ALLOWED_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const PLACES = "https://places.googleapis.com/v1";

// Small in-memory cache so opening the same place twice doesn't re-bill the API.
const cache = new Map();
const cacheGet = k => { const e = cache.get(k); if (e && e.exp > Date.now()) return e.v; cache.delete(k); };
const cacheSet = (k, v, ms = 10 * 60 * 1000) => { cache.set(k, { v, exp: Date.now() + ms }); if (cache.size > 200) cache.delete(cache.keys().next().value); };

async function verifyUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return null;
  const u = (await r.json()).users?.[0];
  return u?.email ? u.email.toLowerCase() : null;
}
const authorized = async (req, res) => {
  if (!PLACE_KEY) return res.status(500).json({ error: "Photos aren't set up: add GOOGLE_PLACES_API_KEY in Vercel." }), false;
  const email = await verifyUser(req);
  if (!email) return res.status(401).json({ error: "Sign in to see photos." }), false;
  if (ALLOWED.length && !ALLOWED.includes(email)) return res.status(403).json({ error: "This account can't view photos." }), false;
  return true;
};

// photos:media -> a signed download URL for the given photo handle.
async function signedUrl(name) {
  const r = await fetch(`${PLACES}/photos:media`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": PLACE_KEY },
    body: JSON.stringify({ name, maxSize: { height: 600, width: 800 } }),
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return null;
  const d = await r.json().catch(() => ({}));
  return d.downloadUri || null;
}

export default async function handler(req, res) {
  const url = new URL(req.url, "https://x");
  if (!(await authorized(req, res))) return;
  const q = String(url.searchParams.get("q") || "").trim();
  if (!q) return res.status(400).json({ error: "Missing q." });
  const key = q.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return res.status(200).json(hit);
  try {
    const r = await fetch(`${PLACES}/places:searchText`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": PLACE_KEY },
      body: JSON.stringify({ textQuery: q, languageCode: "en", regionCode: "GR", maxResultCount: 1 }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: "Places lookup failed (" + r.status + ").", detail: (data.error?.message || "").slice(0, 200) });
    const place = data.places?.[0];
    const handles = (place?.photos || []).map(p => p.name).filter(Boolean).slice(0, 6);
    // Resolve handles to signed URLs in parallel; drop the ones that fail.
    const photos = (await Promise.all(handles.map(async name => {
      const u = await signedUrl(name).catch(() => null);
      return u ? { url: u } : null;
    }))).filter(Boolean);
    const out = { place: place ? { name: place.name, maps: place.googleMapsUri, address: place.formattedAddress } : null, photos };
    cacheSet(key, out);
    return res.status(200).json(out);
  } catch (e) {
    return res.status(502).json({ error: "Places lookup failed: " + e.message });
  }
}
