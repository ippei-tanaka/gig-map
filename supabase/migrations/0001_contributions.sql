-- Each row is one visitor's silhouette, released into the shared galaxy.
create table if not exists public.contributions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  hue real not null check (hue >= 0 and hue <= 1),
  -- flat [x, y, brightness, x, y, brightness, ...], each 0..255
  points smallint[] not null
    check (array_length(points, 1) between 3 and 1800
           and array_length(points, 1) % 3 = 0)
);

create index if not exists contributions_created_at_idx
  on public.contributions (created_at desc);

-- Newer Supabase projects don't expose new tables to the API automatically.
-- Allow read + insert only; RLS below still applies.
grant select, insert on public.contributions to anon, authenticated;

alter table public.contributions enable row level security;

-- Anyone can see the galaxy and add to it. Nobody can edit or delete via the API.
create policy "galaxy is public"
  on public.contributions for select
  to anon, authenticated
  using (true);

create policy "anyone can contribute"
  on public.contributions for insert
  to anon, authenticated
  with check (true);

-- Stream new rows to connected browsers.
alter publication supabase_realtime add table public.contributions;
