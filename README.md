# Galaxy of Us

Turn on your camera and see yourself rebuilt from ~28,000 glowing particles.
Move fast and they scatter. Press **Release yourself** and your silhouette
dissolves, swirls up, and settles into a shared spiral galaxy as a small
portrait made of stars — where it stays for everyone who comes after you.

- **Alone:** the particle mirror and the release flight are the show.
- **Together:** every visitor adds a cluster; the galaxy gets denser and
  brighter over time, and new arrivals flash in live for anyone watching.

Stack: Next.js (App Router) · three.js (custom point shaders + bloom) · Supabase
(Postgres, Realtime, Presence).

## Run it

```bash
npm install
npm run dev
```

Open http://localhost:3000. Without Supabase configured it runs in **local
mode** (contributions saved to this browser only).

## Connect Supabase

1. Create a project at https://supabase.com.
2. Run `supabase/migrations/0001_contributions.sql` in the SQL editor
   (or `supabase db push` with the CLI).
3. `cp .env.local.example .env.local` and fill in the project URL and
   publishable (or anon) key.
4. Restart `npm run dev`. The top-right indicator turns green and shows how
   many people are here now.

## How it works

| Piece | Where |
| --- | --- |
| Particle mirror, galaxy, release flight, camera moves | `src/lib/engine.ts` |
| UI overlay, wiring engine ↔ Supabase | `src/components/Galaxy.tsx` |
| Load / save / realtime subscribe (with local fallback) | `src/lib/contributions.ts` |
| Table, RLS, realtime publication | `supabase/migrations/0001_contributions.sql` |

A contribution is ~480 sampled points stored as quantized `[x, y, brightness]`
bytes in a `smallint[]` (no images), so thousands of them load fast. Each
cluster's position in the galaxy is derived from its id, so everyone sees the
same galaxy.

## Ideas for next

- Hand tracking (MediaPipe) to push particles around.
- Body segmentation so only *you* (not the room) gets released.
- Share links that fly the camera to your own cluster.
- Rate limiting inserts (e.g. an Edge Function) before going public.
