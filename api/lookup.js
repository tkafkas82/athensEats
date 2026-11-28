// POST /api/lookup  { url }  ->  { place: {n,l,cat,area,addr,dish,note,maps,lead}, source }
// Reads the link (Instagram caption, Facebook preview, article, Maps pin), then asks Claude,
// with web search, to identify the food place and fill in the details.
import Anthropic from "@anthropic-ai/sdk";

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyAixEeEWpqUQvDitqRD_jQp9UhSn0rGJuI";
const ALLOWED = (process.env.ALLOWED_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

const CATS = ["Meze & taverna", "Grill & meat", "Burgers", "Seafood", "Asian", "Middle Eastern", "European", "Soup & takeaway", "Brunch & café", "Sweets"];
const AREAS = ["Ambelokipi", "Kypseli", "Pedion Areos", "Exarchia", "Syntagma", "Centre", "Psyrri", "Monastiraki", "Plaka", "Kolonaki", "Pangrati", "Koukaki", "Petralona", "Thiseio", "Gazi", "Metaxourgeio", "Neos Kosmos", "Ilisia", "Goudi", "Zografou", "Kaisariani", "Vyronas", "Polygono", "Gyzi", "Patisia", "Nea Smyrni", "Dafni", "Agios Dimitrios", "Kallithea", "Piraeus", "Rentis", "Peristeri", "Nea Ionia", "Marousi", "Halandri", "Holargos", "Agia Paraskevi", "Kifisia", "Palaio Faliro", "Glyfada", "Ilioupoli"];

const SAVE_TOOL = {
  name: "save_place",
  description: "Save the identified food place. Call this exactly once, when you are done researching.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      n: { type: "string", description: "Place name as the venue writes it (Greek if it uses Greek)" },
      l: { type: "string", description: "Latin transliteration and/or @instagram handle; empty if none" },
      cat: { type: "string", description: "One of: " + CATS.join(", ") + ". Use another short label only if none fits." },
      area: { type: "string", description: "Neighbourhood in English. Prefer one of: " + AREAS.join(", ") + ". Empty if unknown." },
      addr: { type: "string", description: "Street and number in Greek as on Google Maps, plus ' · ' and phone if found; empty if unknown" },
      dish: { type: "string", description: "What to order, short, from the post or reviews; empty if unknown" },
      note: { type: "string", description: "One or two short English sentences: what kind of place, price feel, anything notable" },
      maps: { type: "string", description: "A Google Maps URL for the place if you found one, else empty" },
      lead: { type: "boolean", description: "true if the name or address is uncertain and the user should confirm it" },
    },
    required: ["n", "l", "cat", "area", "addr", "dish", "note", "maps", "lead"],
    additionalProperties: false,
  },
};

const SYSTEM = `You help someone keep a list of food places in Athens, Greece. They paste a link (usually an Instagram or Facebook reel from a Greek food account, sometimes an article or a Google Maps link). You get whatever text could be read from the link.
Identify the ONE restaurant/bar/shop the link is about. Use web search to confirm the name and find the street address, neighbourhood and type of food (Google Maps, efood, Wolt, vrisko.gr, athinorama.gr, the venue's own pages). If the link text is empty or unreadable, search for the URL or any handle in it.
Never invent an address: leave it empty and set lead=true if you could not confirm it. Then call save_place once.`;

async function verifyUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token }),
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
  const r = await fetch(url, { redirect: "follow", headers: { "user-agent": ua, "accept-language": "el,en;q=0.8" }, signal: AbortSignal.timeout(8000) });
  return { finalUrl: r.url, html: await r.text() };
}

// Read whatever the link exposes without a login. Instagram's embed page carries the caption.
async function readLink(url) {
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
      const body = textOf(html);
      if (body) parts.push(`Page text (first 12000 characters):\n${body.slice(0, 12000)}`);
    }
  } catch (e) {
    parts.push(`(Could not read the link: ${e.message})`);
  }
  return parts.join("\n\n");
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  const email = await verifyUser(req);
  if (!email) return res.status(401).json({ error: "Sign in to use AI fill." });
  if (ALLOWED.length && !ALLOWED.includes(email)) return res.status(403).json({ error: "This account isn't allowed to use AI fill." });
  const url = String(req.body?.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "Send a full link starting with https://" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "AI fill isn't set up: add ANTHROPIC_API_KEY in Vercel." });

  const source = await readLink(url);
  const client = new Anthropic();
  const messages = [{ role: "user", content: `Link: ${url}\n\nWhat could be read from it:\n${source || "(nothing readable)"}` }];

  try {
    for (let turn = 0; turn < 6; turn++) {
      const msg = await client.beta.messages.create({
        model: "claude-opus-5-5",
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system: SYSTEM,
        tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5, user_location: { type: "approximate", city: "Athens", country: "GR" } }, SAVE_TOOL],
        tool_choice: { type: "auto" },
        messages,
      });
      if (msg.stop_reason === "refusal") return res.status(422).json({ error: "The AI declined this link. Fill it in by hand." });
      const call = msg.content.find(b => b.type === "tool_use" && b.name === "save_place");
      if (call) return res.status(200).json({ place: call.input, source });
      messages.push({ role: "assistant", content: msg.content });
      // pause_turn: the server resumes the search on its own; otherwise ask for the save_place call.
      if (msg.stop_reason !== "pause_turn") messages.push({ role: "user", content: "Call save_place now with what you found." });
    }
    return res.status(504).json({ error: "The lookup didn't finish. Try again or fill it in by hand." });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return res.status(500).json({ error: "The Anthropic API key in Vercel is invalid." });
    if (err instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "Too many lookups right now. Try again in a minute." });
    if (err instanceof Anthropic.APIError) return res.status(502).json({ error: `AI service error (${err.status}): ${err.message}` });
    return res.status(500).json({ error: "Lookup failed: " + err.message });
  }
}
