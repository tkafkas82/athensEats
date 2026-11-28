// POST /api/lookup  { url }  ->  { place: {n,l,cat,area,addr,dish,note,maps,lead}, source }
// Reads the link (Instagram caption, Facebook preview, article, Maps pin), then asks Gemini
// (free tier, no web search) to pull out the food place details.

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyAixEeEWpqUQvDitqRD_jQp9UhSn0rGJuI";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const ALLOWED = (process.env.ALLOWED_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

const CATS = ["Meze & taverna", "Grill & meat", "Burgers", "Seafood", "Asian", "Middle Eastern", "European", "Soup & takeaway", "Brunch & café", "Sweets"];
const AREAS = ["Ambelokipi", "Kypseli", "Pedion Areos", "Exarchia", "Syntagma", "Centre", "Psyrri", "Monastiraki", "Plaka", "Kolonaki", "Pangrati", "Koukaki", "Petralona", "Thiseio", "Gazi", "Metaxourgeio", "Neos Kosmos", "Ilisia", "Goudi", "Zografou", "Kaisariani", "Vyronas", "Polygono", "Gyzi", "Patisia", "Nea Smyrni", "Dafni", "Agios Dimitrios", "Kallithea", "Piraeus", "Rentis", "Peristeri", "Nea Ionia", "Marousi", "Halandri", "Holargos", "Agia Paraskevi", "Kifisia", "Palaio Faliro", "Glyfada", "Ilioupoli"];

const FIELDS = `{
  "n": "place name as the venue writes it (Greek if it uses Greek)",
  "l": "Latin transliteration and/or @instagram handle, or empty",
  "cat": "one of: ${CATS.join(", ")} (another short label only if none fits)",
  "area": "neighbourhood in English, preferably one of: ${AREAS.join(", ")}; empty if not stated",
  "addr": "street and number exactly as given in the text, plus ' · ' and phone if given; empty if not stated",
  "dish": "what to order, short; empty if unknown",
  "note": "one or two short English sentences: what kind of place, price feel, anything notable",
  "lead": true if the name or address is missing or uncertain, else false
}`;

const PROMPT = `You help someone keep a list of food places in Athens, Greece. They pasted a link (usually an Instagram or Facebook reel from a Greek food account, sometimes an article or a Google Maps link). Below is the text that could be read from it.
Identify the ONE restaurant/bar/shop it is about. The 📍 line in captions usually names the place and area. Use only what the text says plus well-known facts about Athens neighbourhoods. Never invent a street address: leave addr empty and set lead to true if it isn't in the text.
Reply with only a JSON object, no other text, with these fields:
${FIELDS}`;

async function verifyUser(req) {
  // (5 s deadline so a slow Google sign-in check can't eat the whole request)
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return null;
  const u = (await r.json()).users?.[0];
  return u?.email ? u.email.toLowerCase() : null;
}

const decode = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
const meta = (html, key) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i"))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, "i"));
  return m ? decode(m[1]) : "";
};
const textOf = html => decode(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

async function get(url, ua) {
  const r = await fetch(url, { redirect: "follow", headers: { "user-agent": ua, "accept-language": "el,en;q=0.8" }, signal: AbortSignal.timeout(6000) });
  return { finalUrl: r.url, html: await r.text() };
}

// Read whatever the link exposes without a login. Instagram's embed page carries the caption.
export async function readLink(url) {
  const parts = [];
  try {
    const ig = url.match(/instagram\.com\/(?:[^/]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
    if (ig) {
      const { html } = await get(`https://www.instagram.com/p/${ig[2]}/embed/captioned/`, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36");
      const cap = html.match(/<div class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments/i);
      const user = html.match(/class="UsernameText"[^>]*>([^<]+)</i);
      if (cap) parts.push(`Instagram caption${user ? " by @" + user[1] : ""}:\n${textOf(cap[1])}`);
    }
    const { finalUrl, html } = await get(url, "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)");
    if (finalUrl !== url) parts.push(`Link resolves to: ${finalUrl}`);
    const t = meta(html, "og:title") || (html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "");
    const d = meta(html, "og:description") || meta(html, "description");
    if (t) parts.push(`Title: ${decode(t)}`);
    if (d) parts.push(`Description: ${d}`);
    if (!ig && !/facebook\.com|instagram\.com/.test(finalUrl)) {
      // Articles: the main text holds the details. Long pages are cut to keep the request fast.
      const main = html.match(/<article[\s\S]*?<\/article>/i)?.[0] || html.match(/<main[\s\S]*?<\/main>/i)?.[0] || html;
      const body = textOf(main);
      if (body) parts.push(`Page text (first 8000 characters):\n${body.slice(0, 8000)}`);
    }
  } catch (e) {
    parts.push(`(Could not read the link: ${e.message})`);
  }
  return parts.join("\n\n");
}

// Gemini: try free models in turn, so a busy one (503) or a renamed one (404) doesn't stop the lookup.
// Each try has a deadline so the whole request stays under Vercel's 60 s limit.
const MODELS = [...new Set([MODEL, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-4-hydrogen"])];
async function askGemini(prompt) {
  const key = process.env.GEMINI_API_KEY, errs = [], started = Date.now();
  for (const model of MODELS) {
    const left = 48000 - (Date.now() - started);
    if (left < 5000) break;
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }),
        signal: AbortSignal.timeout(Math.min(15000, left)),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
        if (text) return { text, model };
        errs.push(`${model}: empty reply`);
        continue;
      }
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        const m = data.error?.message || "";
        if (/api key/i.test(m)) return { error: "The Gemini API key in Vercel isn't valid. Check GEMINI_API_KEY.", status: 500 };
      }
      errs.push(`${model}: ${r.status} ${(data.error?.message || "").slice(0, 80)}`);
    } catch (e) {
      errs.push(`${model}: ${e.name === "TimeoutError" ? "too slow" : e.message}`);
    }
  }
  const busy = errs.every(e => / (429|503) |too slow/.test(e));
  return { error: busy ? "Gemini is busy right now. Try again in a minute." : `Gemini didn't answer. ${errs.join(" | ")}`, status: 503 };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  const email = await verifyUser(req);
  if (!email) return res.status(401).json({ error: "Sign in to use AI fill." });
  if (ALLOWED.length && !ALLOWED.includes(email)) return res.status(403).json({ error: "This account isn't allowed to use AI fill." });
  const url = String(req.body?.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "Send a full link starting with https://" });
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: "AI fill isn't set up: add GEMINI_API_KEY in Vercel." });

  const source = await readLink(url);
  if (!source.trim()) return res.status(422).json({ error: "Couldn't read anything from that link. Fill it in by hand." });

  try {
    const { text, error, status } = await askGemini(`${PROMPT}

Link: ${url}

Text from the link:
${source}`);
    if (error) return res.status(status || 502).json({ error });
    const json = text.match(/\{[\s\S]*\}/);
    if (!json) return res.status(502).json({ error: "Gemini didn't return place details. Fill it in by hand." });
    const p = JSON.parse(json[0]);
    const place = { n: "", l: "", cat: "", area: "", addr: "", dish: "", note: "", maps: "", lead: true };
    for (const k of Object.keys(place)) if (p[k] !== undefined && p[k] !== null) place[k] = k === "lead" ? !!p[k] : String(p[k]).trim();
    if (!place.n) return res.status(422).json({ error: "Couldn't tell which place this is from the link. Fill it in by hand." });
    return res.status(200).json({ place, source });
  } catch (err) {
    return res.status(500).json({ error: "Lookup failed: " + err.message });
  }
}
