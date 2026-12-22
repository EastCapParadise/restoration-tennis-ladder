-- Season 2027 reset (batch 3). Run ONCE in the Supabase SQL Editor.
--
-- What it does, in one transaction:
--   0. Refuses to run if a Season 2027 match already exists or the backup
--      table is already there (so it can never wipe real 2027 results).
--   1. Backs up the whole players table as players_2026_final (no public
--      access — it holds contact details).
--   2. matches.season_year: backfills any untagged row as 2026, makes the
--      column required, and defaults new rows to 2027. No match row is
--      deleted, and no match's own content (players, score, points, rating
--      changes) is touched.
--   3. Rounds every player's rating UP to the next 0.25 and makes that the
--      2027 starting rating (initial_rating, display_rating, dynamic_rating,
--      rating). Ratings already on a 0.25 line don't change.
--   4. Zeroes every current-season standings field: points, W-L, played,
--      games, singles/doubles splits, drop-in mini-game totals, incomplete
--      count, and the rank-movement arrow (previous_rank).
-- Not touched: matches' content, career history (derived from match rows on
-- the profile), the frozen Final 2026 Standings (season-archives.js), and the
-- legacy unused columns points, current_rating and self_rating.

begin;

do $$
begin
  if exists (select 1 from public.matches where season_year = 2027) then
    raise exception 'Season 2027 matches already exist — refusing to reset.';
  end if;
  if to_regclass('public.players_2026_final') is not null then
    raise exception 'players_2026_final already exists — the reset has already run.';
  end if;
end $$;

-- 1. Backup
create table public.players_2026_final as
  select now() as backed_up_at, p.* from public.players p;
alter table public.players_2026_final enable row level security;
revoke all on public.players_2026_final from anon, authenticated;

-- 2. Season tagging on matches
update public.matches set season_year = 2026 where season_year is null;
alter table public.matches alter column season_year set not null;
alter table public.matches alter column season_year set default 2027;

-- 3 + 4. Round ratings up to the next 0.25; reset current-season standings
update public.players p set
  initial_rating     = r.start_rating,
  display_rating     = r.start_rating,
  dynamic_rating     = r.start_rating,
  rating             = round(r.start_rating * 100)::int,
  ladder_points      = 0,
  wins               = 0,
  losses             = 0,
  matches_played     = 0,
  games_won          = 0,
  games_lost         = 0,
  sets_won           = 0,
  sets_lost          = 0,
  mini_games_won     = 0,
  mini_games_lost    = 0,
  mini_points        = 0,
  incomplete_matches = 0,
  singles_points     = 0,
  singles_wins       = 0,
  singles_losses     = 0,
  singles_games_won  = 0,
  singles_games_lost = 0,
  doubles_points     = 0,
  doubles_wins       = 0,
  doubles_losses     = 0,
  doubles_games_won  = 0,
  doubles_games_lost = 0,
  previous_rank      = null
from (
  select id,
         ceil(round(coalesce(display_rating, dynamic_rating, initial_rating)::numeric, 2) / 0.25) * 0.25
           as start_rating
  from public.players
) r
where r.id = p.id;

commit;

-- Summary (read-only): every player's 2026 final rating -> 2027 start.
select b.id, b.name,
       b.display_rating as rating_2026_final,
       p.initial_rating as rating_2027_start,
       p.ladder_points, p.wins, p.losses, p.matches_played
from public.players p
join public.players_2026_final b on b.id = p.id
order by b.display_rating desc;
