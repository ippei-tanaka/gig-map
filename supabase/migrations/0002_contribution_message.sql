-- Optional words a visitor types; their portrait is made of these letters.
alter table public.contributions
  add column if not exists message text
    check (message is null or char_length(message) between 1 and 80);
