# Athens Eats — setup

Static single-page PWA (`index.html` + `sw.js`), no build step. It reuses SplitMate's Firebase
project (`splitmate-41165`) for Google sign-in and Firestore sync.

## 1. Firestore rules (one-time)
Firebase console → splitmate-41165 → Firestore → **Rules**. Add this block **inside** the existing
`match /databases/{database}/documents { ... }`, next to the `groups` and `userPrefs` blocks, then **Publish**:

```
    match /eats/{userId}/places/{placeId} {
      // Each user can only read/write their own food list (keyed by their email).
      allow read, write: if request.auth != null
        && request.auth.token.email.lower() == userId;
    }
```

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
