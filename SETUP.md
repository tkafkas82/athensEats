# Athens Eats — setup

Static single-page PWA (`index.html` + `sw.js`), no build step. It reuses SplitMate's Firebase
project (`splitmate-41165`) for Google sign-in and Firestore sync.

## 1. Firestore rules (one-time)
Firebase console → splitmate-41165 → Firestore → **Rules**. Add this block **inside** the existing
`match /databases/{database}/documents { ... }`, next to the `groups` and `userPrefs` blocks, then **Publish**:

```
    // Shared food lists: members are the emails in accessEmails.
    match /lists/{listId} {
      allow read: if request.auth != null
        && request.auth.token.email in resource.data.accessEmails;
      allow create: if request.auth != null
        && request.auth.token.email in request.resource.data.accessEmails
        && request.resource.data.owner == request.auth.token.email;
      // Any member can add/remove members; the owner can't be changed or removed.
      allow update: if request.auth != null
        && request.auth.token.email in resource.data.accessEmails
        && request.resource.data.owner == resource.data.owner
        && resource.data.owner in request.resource.data.accessEmails;
      allow delete: if request.auth != null
        && request.auth.token.email == resource.data.owner;

      match /places/{placeId} {
        allow read, write: if request.auth != null
          && request.auth.token.email in get(/databases/$(database)/documents/lists/$(listId)).data.accessEmails;
      }
    }

    // Old single-user location (only read once, to move data into a list).
    match /eats/{userId}/places/{placeId} {
      allow read, write: if request.auth != null
        && request.auth.token.email.lower() == userId;
    }
```

## AI fill (optional, free)
The **✨ Fill from a link** box in the Add form calls `api/lookup.js` (a Vercel function). It reads the
link (Instagram caption via the public embed page, Facebook preview, article text) and asks Google
Gemini (free tier, no web search) to pull out the name, area, type, dish and address if given.
In Vercel → Project → Settings → **Environment Variables** add:
- `GEMINI_API_KEY`: free key from https://aistudio.google.com → Get API key
- `ALLOWED_EMAILS` (recommended): comma-separated Google emails allowed to use it
- `GEMINI_MODEL` (optional): defaults to `gemini-3.8-flash`
Then redeploy. Only signed-in users can call it.

## Place details + photos (deep links)
Every card is tappable: it opens a **detail view** with the place's full info and a
grid of photos. Each place has its own shareable link, `https://athenseats.vercel.app/#place/<id>`
— open it and the detail view pops straight up (a **Copy link** button in the view gives you the URL).

Photos come from the **Google Places API (New)** via `api/photos.js`. In Vercel → Project →
Settings → **Environment Variables** add:
- `GOOGLE_PLACES_API_KEY`: a key with the **Places API (New)** enabled (console →
  APIs & Services → Library → "Places API (New)"). The function searches the place and
  streams up to 6 of its photos.
- It reuses `ALLOWED_EMAILS` (if set) and only answers signed-in users, so the key isn't
  burned by strangers.

Without the key the app still works — the detail view just shows "Photos aren't set up".

## Sharing
Tap **Share list**, add someone's Google email. When they sign in with that email they open
the same list and can add, edit and tick places. If someone is on more than one list, a
switcher appears next to their email.

## 2. Deploy to Vercel
1. Push this folder to a GitHub repo.
2. Vercel → **Add New → Project** → import the repo. Framework preset: **Other**, no build command,
   output directory `.` (root). Deploy.
3. Firebase console → Authentication → Settings → **Authorized domains** → add the new
   `*.vercel.app` domain, otherwise Google sign-in fails with `auth/unauthorized-domain`.

## 3. Use it
- First sign-in loads the starter list (or whatever you had saved in "this device only" mode).
- **+ Add place** for a new spot. **Still to identify** holds links you haven't checked yet;
  **Identify** turns one into a place that keeps the link.
- Neighbourhoods in the `AREAS` table in `index.html` appear on the dot map; add a line there
  (name + approximate lat/lng) for a new area.

## Notes
- Bump `CACHE` in `sw.js` on every deploy so installed copies refresh.
- Data path: `eats/{your-email}/places/{id}`.
