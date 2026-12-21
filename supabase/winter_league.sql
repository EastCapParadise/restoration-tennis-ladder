-- =============================================================================
-- Winter 2027 Men's Doubles League (winter-league.html)
-- -----------------------------------------------------------------------------
-- Run in the Supabase dashboard: SQL Editor → New query → paste → Run.
-- This one file is the whole current schema. It works on an empty database and
-- as an in-place upgrade of an earlier version of itself. Re-running it is
-- safe: tables/columns/indexes are "if not exists", views/policies/functions
-- are replaced, and every seed only fills in what's missing (it never
-- overwrites a commissioner's edits, e.g. a changed rating or address).
--
-- Passcode (once, in a separate query; don't commit it to the repo):
--     select public.league_set_commissioner_passcode('<choose a passcode>');
--
-- Structurally separate from the ladder: nothing here reads or writes the
-- ladder's matches/ratings/points. It only references players(id).
--
-- Access model (the site has no Supabase Auth — identity is the same
-- honor-system "My Ladder" pick used elsewhere on the site):
--   * The public site key can SELECT league_seasons, league_weeks,
--     league_signups, league_lineups, league_venues and the *_public /
--     calendar views. It can NOT select league_roster or league_matches,
--     because those hold league ratings and par; it reads them through
--     league_roster_public and league_matches_public, which leave those out.
--   * Every write goes through a SECURITY DEFINER function below, which does
--     the enforcement server-side: sign-up windows (now() vs opens_at /
--     closes_at), no self-withdraw after close, score validation, and the
--     reported_by / last_edited_by stamps.
--   * Commissioner functions additionally require the commissioner passcode
--     (bcrypt-hashed in a table nobody can read through the API) AND that the
--     acting player is flagged is_commissioner on the roster. Ratings and par
--     reach commissioners only through league_admin_private().
--   * reported_by / last_edited_by / added_by hold the acting PLAYER id (there
--     are no auth user ids on this site).
--
-- Scoring ("par", Kenny's formula). When a court's lineup is saved its
-- league_matches row is created with a frozen snapshot: each team's average
-- league rating, k (= rating_factor) and par. Later rating edits never change
-- a match that's already lined up or scored. Points are computed from that
-- snapshot by league_match_points(); see the comments there.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ── Tables ──────────────────────────────────────────────────────────────────

create table if not exists public.league_seasons (
  id            bigint generated always as identity primary key,
  name          text not null,
  match_time    text not null default '8:30–10:30 pm',
  points_total  numeric not null default 30 check (points_total > 0),
  level_step    numeric not null default 0.1 check (level_step >= 0),   -- unused since par scoring
  min_matches   int not null default 3 check (min_matches >= 1),
  tz            text not null default 'America/New_York'
);
create unique index if not exists league_seasons_name_key on public.league_seasons (name);
alter table public.league_seasons add column if not exists win_bonus     numeric not null default 8;
alter table public.league_seasons add column if not exists rating_factor numeric not null default 2;
alter table public.league_seasons add column if not exists match_start   time not null default '20:30';
alter table public.league_seasons add column if not exists match_end     time not null default '22:30';

create table if not exists public.league_roster (
  season_id       bigint not null references public.league_seasons(id),
  player_id       bigint not null references public.players(id),
  tier            char(1) not null check (tier in ('A','B','C')),   -- display label only
  tier_value      int not null,
  rank            int,
  area            text,
  is_commissioner boolean not null default false,
  primary key (season_id, player_id),
  check (tier_value = case tier when 'A' then 3 when 'B' then 2 else 1 end)
);
alter table public.league_roster add column if not exists rating numeric check (rating > 0);

create table if not exists public.league_weeks (
  season_id  bigint not null references public.league_seasons(id),
  week_no    int not null check (week_no between 0 and 52),   -- 0 = bonus week
  play_date  date not null,
  venue      text not null,
  anchor_id  bigint references public.players(id),            -- must-attend player
  courts     int not null default 2 check (courts between 2 and 3),
  opens_at   timestamptz not null,
  closes_at  timestamptz not null,
  counts     boolean not null default true,                    -- false = bonus week
  primary key (season_id, week_no),
  check (closes_at > opens_at)
);

-- Venue name (as used in league_weeks.venue) → calendar location.
create table if not exists public.league_venues (
  season_id bigint not null references public.league_seasons(id),
  name      text not null,
  location  text not null,
  primary key (season_id, name)
);

create table if not exists public.league_signups (
  id           bigint generated always as identity primary key,
  season_id    bigint not null,
  week_no      int not null,
  player_id    bigint not null references public.players(id),
  signed_at    timestamptz not null default now(),   -- server time, authoritative
  added_by     bigint references public.players(id), -- commissioner who added them
  withdrawn_at timestamptz,
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);
create unique index if not exists league_signups_one_active
  on public.league_signups (season_id, week_no, player_id) where withdrawn_at is null;

create table if not exists public.league_lineups (
  season_id bigint not null,
  week_no   int not null,
  court     int not null check (court between 1 and 3),
  team      char(1) not null check (team in ('a','b')),
  slot      int not null check (slot in (1,2)),
  player_id bigint not null references public.players(id),
  primary key (season_id, week_no, court, team, slot),
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);

-- One row per court, created when the lineup is saved (scores null until
-- reported). team_a/team_b + rating/par are the frozen snapshot to score from.
create table if not exists public.league_matches (
  season_id      bigint not null,
  week_no        int not null,
  court          int not null check (court between 1 and 3),
  s1a int check (s1a >= 0), s1b int check (s1b >= 0),
  s2a int check (s2a >= 0), s2b int check (s2b >= 0),
  s3a int check (s3a >= 0), s3b int check (s3b >= 0),
  third_format   text check (third_format in ('mtb','set')),
  team_a         bigint[] not null,
  team_b         bigint[] not null,
  reported_by    bigint references public.players(id),
  reported_at    timestamptz,
  last_edited_by bigint references public.players(id),
  last_edited_at timestamptz,
  primary key (season_id, week_no, court),
  foreign key (season_id, week_no) references public.league_weeks(season_id, week_no)
);
alter table public.league_matches alter column reported_at drop default;
alter table public.league_matches add column if not exists rating_a      numeric;  -- team avg rating
alter table public.league_matches add column if not exists rating_b      numeric;
alter table public.league_matches add column if not exists rating_factor numeric;  -- k used for par
alter table public.league_matches add column if not exists par_a         numeric;
alter table public.league_matches add column if not exists par_b         numeric;

-- Commissioner passcode. RLS on with no policies + no grants = unreadable via API.
create table if not exists public.league_commissioner_secret (
  id            boolean primary key default true check (id),
  passcode_hash text
);

-- ── Row level security & grants ────────────────────────────────────────────

do $$
declare t text;
begin
  foreach t in array array['league_seasons','league_roster','league_weeks','league_venues',
                           'league_signups','league_lineups','league_matches'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "League data is public to read" on public.%I', t);
    execute format('create policy "League data is public to read" on public.%I
                      for select to anon, authenticated using (true)', t);
    execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
  end loop;
  -- Public tables.
  foreach t in array array['league_seasons','league_weeks','league_venues',
                           'league_signups','league_lineups'] loop
    execute format('grant select on public.%I to anon, authenticated', t);
  end loop;
  -- Ratings and par live here: no direct reads from the site key.
  revoke select on public.league_roster  from anon, authenticated;
  revoke select on public.league_matches from anon, authenticated;
end $$;

alter table public.league_commissioner_secret enable row level security;
revoke all on public.league_commissioner_secret from anon, authenticated;

-- ── Scoring ─────────────────────────────────────────────────────────────────

-- Winner of one set, or null if the set wasn't finished. A set is finished at
-- 6+ games with a 2-game lead, or 7-6. A match tiebreak is finished at 10+
-- points with a 2-point lead. (Sets can be cut short by the clock, so a set's
-- leader hasn't necessarily won it.)
create or replace function public.league_set_winner(p_a int, p_b int, p_mtb boolean)
returns char(1)
language sql immutable
as $$
  select case
    when p_a is null or p_b is null or p_a = p_b then null
    when p_mtb and greatest(p_a, p_b) >= 10 and abs(p_a - p_b) >= 2
      then case when p_a > p_b then 'a' else 'b' end
    when not p_mtb and ((greatest(p_a, p_b) >= 6 and abs(p_a - p_b) >= 2)
                        or (greatest(p_a, p_b) = 7 and least(p_a, p_b) = 6))
      then case when p_a > p_b then 'a' else 'b' end
  end
$$;

-- Points for one match (Kenny's par formula):
--   pool    = points_total - win_bonus                    (30 - 8 = 22)
--   share_a = games_a / (games_a + games_b)               sets 1–2 only
--   perf_a  = clamp(pool/2 + pool × (share_a - par_a), 0, pool)
--   win     = win_bonus to the team that won 2 sets, 0 to the other;
--             no 2-set winner (1-1 at time, or nothing decided) → half each,
--             and no W/L for either team
--   pts_a   = round(perf_a + win_a, 1);  pts_b = points_total - pts_a
-- 0-0 in sets 1–2 (nothing played) → share_a = par_a, i.e. an even perf split.
create or replace function public.league_match_points(
  p_s1a int, p_s1b int, p_s2a int, p_s2b int, p_s3a int, p_s3b int, p_third_format text,
  p_par_a numeric, p_points_total numeric, p_win_bonus numeric,
  out games_a int, out games_b int, out sets_a int, out sets_b int,
  out winner char(1), out pts_a numeric, out pts_b numeric)
language plpgsql immutable
as $$
declare
  w1 char(1); w2 char(1); w3 char(1);
  pa numeric := coalesce(p_par_a, 0.5);
  pool numeric := p_points_total - p_win_bonus;
  share numeric; perf numeric; win_a numeric;
begin
  if p_s1a is null or p_s1b is null then return; end if;
  games_a := p_s1a + coalesce(p_s2a, 0);
  games_b := p_s1b + coalesce(p_s2b, 0);
  w1 := public.league_set_winner(p_s1a, p_s1b, false);
  w2 := public.league_set_winner(p_s2a, p_s2b, false);
  w3 := public.league_set_winner(p_s3a, p_s3b, p_third_format = 'mtb');
  sets_a := (w1 is not distinct from 'a')::int + (w2 is not distinct from 'a')::int + (w3 is not distinct from 'a')::int;
  sets_b := (w1 is not distinct from 'b')::int + (w2 is not distinct from 'b')::int + (w3 is not distinct from 'b')::int;
  winner := case when sets_a >= 2 then 'a' when sets_b >= 2 then 'b' end;
  share := case when games_a + games_b > 0 then games_a::numeric / (games_a + games_b) else pa end;
  perf := least(greatest(pool / 2 + pool * (share - pa), 0), pool);
  win_a := case winner when 'a' then p_win_bonus when 'b' then 0 else p_win_bonus / 2 end;
  pts_a := round(perf + win_a, 1);
  pts_b := p_points_total - pts_a;
end $$;

-- ── Public views (no ratings, no par) ──────────────────────────────────────
-- Plain (owner-rights) views: they read the base tables as their owner, so
-- the site key needs no grant on league_roster / league_matches.

create or replace view public.league_roster_public as
  select season_id, player_id, tier, tier_value, rank, area, is_commissioner
  from public.league_roster;

-- Reported matches only, with points computed server-side from the snapshot.
create or replace view public.league_matches_public as
  select m.season_id, m.week_no, m.court,
         m.s1a, m.s1b, m.s2a, m.s2b, m.s3a, m.s3b, m.third_format,
         m.team_a, m.team_b,
         m.reported_by, m.reported_at, m.last_edited_by, m.last_edited_at,
         p.games_a, p.games_b, p.sets_a, p.sets_b, p.winner, p.pts_a, p.pts_b
  from public.league_matches m
  join public.league_seasons s on s.id = m.season_id
  cross join lateral public.league_match_points(
    m.s1a, m.s1b, m.s2a, m.s2b, m.s3a, m.s3b, m.third_format,
    m.par_a, s.points_total, s.win_bonus) p
  where m.s1a is not null;

-- Calendar data per week. starts_at/ends_at are the season's wall-clock match
-- times converted to UTC by Postgres in the season's zone (DST-correct), the
-- same conversion used for opens_at/closes_at.
create or replace view public.league_calendar_weeks as
  select w.season_id, s.name as season_name, s.tz, w.week_no, w.play_date, w.venue,
         coalesce(v.location, w.venue) as location,
         (w.play_date + s.match_start) at time zone s.tz as starts_at,
         (w.play_date + s.match_end)   at time zone s.tz as ends_at,
         w.opens_at, w.closes_at, w.counts
  from public.league_weeks w
  join public.league_seasons s on s.id = w.season_id
  left join public.league_venues v on v.season_id = w.season_id and v.name = w.venue;

-- Each week's live list: must-attend player first, then active sign-ups by
-- signed_at; the first courts × 4 are playing, the rest alternates. Same rule
-- as playingList() in winter-league-core.js. Used by the calendar function.
create or replace view public.league_signup_positions as
  with entries as (
    select w.season_id, w.week_no, w.anchor_id as player_id, 0 as grp,
           null::timestamptz as signed_at, 0::bigint as id
    from public.league_weeks w where w.anchor_id is not null
    union all
    select s.season_id, s.week_no, s.player_id, 1, s.signed_at, s.id
    from public.league_signups s
    join public.league_weeks w on w.season_id = s.season_id and w.week_no = s.week_no
    where s.withdrawn_at is null and s.player_id is distinct from w.anchor_id
  ), ranked as (
    select e.*, row_number() over (partition by season_id, week_no order by grp, signed_at, id) as list_pos
    from entries e
  )
  select r.season_id, r.week_no, r.player_id, r.list_pos::int as list_pos,
         (r.grp = 0) as is_anchor,
         case when r.list_pos <= w.courts * 4 then 'playing' else 'alternate' end as status,
         case when r.list_pos > w.courts * 4 then (r.list_pos - w.courts * 4)::int end as alternate_no
  from ranked r
  join public.league_weeks w on w.season_id = r.season_id and w.week_no = r.week_no;

grant select on public.league_roster_public, public.league_matches_public,
                public.league_calendar_weeks, public.league_signup_positions
  to anon, authenticated;

-- ── Internal helpers (not callable from the site) ──────────────────────────

create or replace function public._league_week(p_season bigint, p_week int)
returns public.league_weeks
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks;
begin
  select * into w from public.league_weeks where season_id = p_season and week_no = p_week;
  if not found then raise exception 'That week doesn''t exist.'; end if;
  return w;
end $$;

create or replace function public._league_assert_roster(p_season bigint, p_player bigint)
returns void
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
begin
  if p_player is null or not exists (
    select 1 from public.league_roster where season_id = p_season and player_id = p_player
  ) then
    raise exception 'Only players on the league roster can do that.';
  end if;
end $$;

create or replace function public._league_assert_commissioner(p_season bigint, p_actor bigint, p_passcode text)
returns void
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
declare h text;
begin
  select passcode_hash into h from public.league_commissioner_secret where id;
  if h is null then
    raise exception 'The commissioner passcode hasn''t been set up yet.';
  end if;
  if p_passcode is null or extensions.crypt(p_passcode, h) <> h then
    raise exception 'Incorrect commissioner passcode.';
  end if;
  if not exists (
    select 1 from public.league_roster
    where season_id = p_season and player_id = p_actor and is_commissioner
  ) then
    raise exception 'Only league commissioners can do that.';
  end if;
end $$;

-- Bring one court's league_matches row in line with its saved lineup.
--   * A scored court is never touched (its snapshot is history).
--   * Same two pairs as the stored snapshot → par stays frozen (only the
--     slot order is synced; pairs that swapped sides swap their numbers).
--   * New pairs → fresh snapshot from current ratings and rating_factor.
--   * Incomplete lineup → the unscored row is removed.
create or replace function public._league_snapshot_court(p_season bigint, p_week int, p_court int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  ta bigint[]; tb bigint[]; m public.league_matches; has_row boolean;
  ra numeric; rb numeric; k numeric; pa numeric; missing text;
  sa bigint[]; sb bigint[]; ma bigint[]; mb bigint[];
begin
  select array_agg(player_id order by slot) filter (where team = 'a'),
         array_agg(player_id order by slot) filter (where team = 'b')
    into ta, tb
  from public.league_lineups
  where season_id = p_season and week_no = p_week and court = p_court;

  select * into m from public.league_matches
  where season_id = p_season and week_no = p_week and court = p_court;
  has_row := found;
  if has_row and m.s1a is not null then return; end if;

  if coalesce(array_length(ta, 1), 0) <> 2 or coalesce(array_length(tb, 1), 0) <> 2 then
    delete from public.league_matches
    where season_id = p_season and week_no = p_week and court = p_court and s1a is null;
    return;
  end if;

  sa := array(select unnest(ta) order by 1);
  sb := array(select unnest(tb) order by 1);
  if has_row and m.par_a is not null then
    ma := array(select unnest(m.team_a) order by 1);
    mb := array(select unnest(m.team_b) order by 1);
    if ma = sa and mb = sb then
      update public.league_matches set team_a = ta, team_b = tb
      where season_id = p_season and week_no = p_week and court = p_court;
      return;
    elsif ma = sb and mb = sa then
      update public.league_matches set team_a = ta, team_b = tb,
        rating_a = m.rating_b, rating_b = m.rating_a, par_a = m.par_b, par_b = m.par_a
      where season_id = p_season and week_no = p_week and court = p_court;
      return;
    end if;
  end if;

  select string_agg(p.name, ', ' order by p.name) into missing
  from unnest(ta || tb) x(pid)
  join public.players p on p.id = x.pid
  left join public.league_roster r on r.season_id = p_season and r.player_id = x.pid
  where r.rating is null;
  if missing is not null then
    raise exception 'Set a league rating for % before saving this lineup.', missing;
  end if;

  select avg(rating) into ra from public.league_roster where season_id = p_season and player_id = any(ta);
  select avg(rating) into rb from public.league_roster where season_id = p_season and player_id = any(tb);
  select rating_factor into k from public.league_seasons where id = p_season;
  pa := round(1 / (1 + exp(-k * (ra - rb))), 4);

  insert into public.league_matches
    (season_id, week_no, court, team_a, team_b, rating_a, rating_b, rating_factor, par_a, par_b)
  values (p_season, p_week, p_court, ta, tb, ra, rb, k, pa, 1 - pa)
  on conflict (season_id, week_no, court) do update set
    team_a = excluded.team_a, team_b = excluded.team_b,
    rating_a = excluded.rating_a, rating_b = excluded.rating_b,
    rating_factor = excluded.rating_factor,
    par_a = excluded.par_a, par_b = excluded.par_b;
end $$;

revoke execute on function public._league_week(bigint, int)                         from public, anon, authenticated;
revoke execute on function public._league_assert_roster(bigint, bigint)              from public, anon, authenticated;
revoke execute on function public._league_assert_commissioner(bigint, bigint, text) from public, anon, authenticated;
revoke execute on function public._league_snapshot_court(bigint, int, int)           from public, anon, authenticated;

-- Dashboard-only: set or change the commissioner passcode.
create or replace function public.league_set_commissioner_passcode(p_passcode text)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  if p_passcode is null or length(p_passcode) < 8 then
    raise exception 'Use a passcode of at least 8 characters.';
  end if;
  insert into public.league_commissioner_secret (id, passcode_hash)
  values (true, extensions.crypt(p_passcode, extensions.gen_salt('bf', 10)))
  on conflict (id) do update set passcode_hash = excluded.passcode_hash;
end $$;
revoke execute on function public.league_set_commissioner_passcode(text) from public, anon, authenticated;

-- ── Player actions ──────────────────────────────────────────────────────────

-- Sign up. Window enforced against server time.
create or replace function public.league_sign_up(p_season bigint, p_week int, p_player bigint)
returns public.league_signups
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks; r public.league_signups;
begin
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if now() < w.opens_at then raise exception 'Sign-ups for this week aren''t open yet.'; end if;
  if now() >= w.closes_at then raise exception 'Sign-ups for this week have closed.'; end if;
  if w.anchor_id = p_player then
    raise exception 'You''re this week''s must-attend player, so you''re already #1 on the list.';
  end if;
  begin
    insert into public.league_signups (season_id, week_no, player_id)
    values (p_season, p_week, p_player)
    returning * into r;
  exception when unique_violation then
    raise exception 'You''re already signed up for this week.';
  end;
  return r;
end $$;

-- Withdraw yourself. Only before closes_at; afterwards only a commissioner can remove you.
create or replace function public.league_withdraw(p_season bigint, p_week int, p_player bigint)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks;
begin
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if now() >= w.closes_at then
    raise exception 'Sign-ups have closed — ask a commissioner to take you off the list.';
  end if;
  update public.league_signups set withdrawn_at = now()
  where season_id = p_season and week_no = p_week and player_id = p_player and withdrawn_at is null;
  if not found then raise exception 'You''re not signed up for this week.'; end if;
end $$;

-- Report or edit a court's score. Open to any roster player (as Kenny ran it).
-- Scores go onto the court's row created at lineup save (which holds the
-- frozen par). The first report stamps reported_by/at; every later save
-- stamps last_edited_by/at. Returns nothing (the row holds par).
drop function if exists public.league_report_score(bigint, int, int, bigint, int, int, int, int, int, int, text);
create function public.league_report_score(
  p_season bigint, p_week int, p_court int, p_reporter bigint,
  p_s1a int, p_s1b int,
  p_s2a int default null, p_s2b int default null,
  p_s3a int default null, p_s3b int default null,
  p_third_format text default null)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks; tz text;
begin
  perform public._league_assert_roster(p_season, p_reporter);
  w := public._league_week(p_season, p_week);
  select s.tz into tz from public.league_seasons s where s.id = p_season;
  if p_court is null or p_court < 1 or p_court > w.courts then
    raise exception 'That court isn''t in use this week.';
  end if;
  if (now() at time zone tz)::date < w.play_date then
    raise exception 'Scores can be reported on or after match night.';
  end if;

  if p_s1a is null or p_s1b is null then
    raise exception 'Enter both teams'' games for set 1.';
  end if;
  if (p_s2a is null) <> (p_s2b is null) then
    raise exception 'Enter both teams'' games for set 2, or leave it blank.';
  end if;
  if (p_s3a is null) <> (p_s3b is null) then
    raise exception 'Enter both teams'' scores for the third set, or leave it blank.';
  end if;
  if least(p_s1a, p_s1b, coalesce(p_s2a, 0), coalesce(p_s2b, 0),
           coalesce(p_s3a, 0), coalesce(p_s3b, 0)) < 0 then
    raise exception 'Scores can''t be negative.';
  end if;
  if p_s3a is not null then
    if p_s2a is null or sign(p_s1a - p_s1b) * sign(p_s2a - p_s2b) <> -1 then
      raise exception 'A third set only applies when the first two sets are split.';
    end if;
    if p_third_format is null or p_third_format not in ('mtb','set') then
      raise exception 'Say whether the third was a match tiebreak or a full set.';
    end if;
    if p_third_format = 'mtb' and p_s3a = p_s3b then
      raise exception 'A match tiebreak can''t end tied.';
    end if;
  else
    p_third_format := null;
  end if;

  update public.league_matches set
    s1a = p_s1a, s1b = p_s1b, s2a = p_s2a, s2b = p_s2b, s3a = p_s3a, s3b = p_s3b,
    third_format   = p_third_format,
    reported_by    = coalesce(reported_by, p_reporter),
    reported_at    = coalesce(reported_at, now()),
    last_edited_by = case when reported_by is null then last_edited_by else p_reporter end,
    last_edited_at = case when reported_by is null then last_edited_at else now() end
  where season_id = p_season and week_no = p_week and court = p_court;
  if not found then raise exception 'The lineup for this court isn''t set yet.'; end if;
end $$;

-- ── Commissioner actions (passcode + is_commissioner) ──────────────────────

create or replace function public.league_admin_verify(p_season bigint, p_actor bigint, p_passcode text)
returns boolean
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  return true;
end $$;

-- Ratings and par, for commissioner views only.
create or replace function public.league_admin_private(p_season bigint, p_actor bigint, p_passcode text)
returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  return jsonb_build_object(
    'ratings', coalesce((select jsonb_object_agg(player_id::text, rating)
                         from public.league_roster where season_id = p_season), '{}'::jsonb),
    'matches', coalesce((select jsonb_agg(jsonb_build_object(
                           'week_no', week_no, 'court', court, 'team_a', team_a, 'team_b', team_b,
                           'rating_a', rating_a, 'rating_b', rating_b, 'rating_factor', rating_factor,
                           'par_a', par_a, 'par_b', par_b, 'scored', s1a is not null))
                         from public.league_matches where season_id = p_season), '[]'::jsonb));
end $$;

-- Edit one player's league rating. Matches already lined up keep their par.
create or replace function public.league_admin_set_rating(
  p_season bigint, p_actor bigint, p_passcode text, p_player bigint, p_rating numeric)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_assert_roster(p_season, p_player);
  if p_rating is null or p_rating <= 0 or p_rating > 10 then
    raise exception 'Enter a rating between 0 and 10.';
  end if;
  update public.league_roster set rating = p_rating
  where season_id = p_season and player_id = p_player;
end $$;

create or replace function public.league_admin_set_venue(
  p_season bigint, p_actor bigint, p_passcode text, p_name text, p_location text)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  if coalesce(trim(p_name), '') = '' or coalesce(trim(p_location), '') = '' then
    raise exception 'Venue name and location are required.';
  end if;
  insert into public.league_venues (season_id, name, location)
  values (p_season, trim(p_name), trim(p_location))
  on conflict (season_id, name) do update set location = excluded.location;
end $$;

-- Add a player on someone's behalf. Ignores the window (a commissioner can add late).
create or replace function public.league_admin_add_signup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_player bigint)
returns public.league_signups
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare w public.league_weeks; r public.league_signups;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_assert_roster(p_season, p_player);
  w := public._league_week(p_season, p_week);
  if w.anchor_id = p_player then
    raise exception 'That player is this week''s must-attend player and is already #1.';
  end if;
  begin
    insert into public.league_signups (season_id, week_no, player_id, added_by)
    values (p_season, p_week, p_player, p_actor)
    returning * into r;
  exception when unique_violation then
    raise exception 'That player is already signed up for this week.';
  end;
  return r;
end $$;

-- Remove a player at any time (including after close).
create or replace function public.league_admin_remove_signup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_player bigint)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  update public.league_signups set withdrawn_at = now()
  where season_id = p_season and week_no = p_week and player_id = p_player and withdrawn_at is null;
  if not found then raise exception 'That player isn''t signed up for this week.'; end if;
end $$;

-- 2 ↔ 3 courts. The playing list is computed live, so alternates move up on
-- their own. Dropping a court removes that court's lineup (and its unscored
-- match row); it's blocked while that court has a reported score.
create or replace function public.league_admin_set_courts(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_courts int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_week(p_season, p_week);
  if p_courts is null or p_courts not in (2, 3) then
    raise exception 'A week uses 2 or 3 courts.';
  end if;
  if exists (select 1 from public.league_matches
             where season_id = p_season and week_no = p_week and court > p_courts and s1a is not null) then
    raise exception 'Court % already has a reported score. Clear it first.', p_courts + 1;
  end if;
  delete from public.league_lineups
  where season_id = p_season and week_no = p_week and court > p_courts;
  delete from public.league_matches
  where season_id = p_season and week_no = p_week and court > p_courts and s1a is null;
  update public.league_weeks set courts = p_courts
  where season_id = p_season and week_no = p_week;
end $$;

-- Save a full lineup: p_lineup = [{court, team, slot, player_id}, …]. Also
-- freezes each court's par (see _league_snapshot_court).
create or replace function public.league_admin_save_lineup(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_lineup jsonb)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  w public.league_weeks;
  n int; n_pos int; n_players int; n_null int; n_off_roster int; in_range boolean; c int;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  w := public._league_week(p_season, p_week);
  if p_lineup is null or jsonb_typeof(p_lineup) <> 'array' then
    raise exception 'The lineup must be a list of slots.';
  end if;

  create temp table _lu on commit drop as
    select (e->>'court')::int as court, (e->>'team')::char(1) as team,
           (e->>'slot')::int as slot, (e->>'player_id')::bigint as player_id
    from jsonb_array_elements(p_lineup) e;

  select count(*),
         count(distinct (court, team, slot)),
         count(distinct player_id),
         count(*) filter (where player_id is null),
         coalesce(bool_and(court between 1 and w.courts and team in ('a','b') and slot in (1,2)), true)
    into n, n_pos, n_players, n_null, in_range
  from _lu;

  if n_null > 0 or n <> w.courts * 4 or n_pos <> n or not in_range then
    raise exception 'Fill every slot on all % courts.', w.courts;
  end if;
  if n_players <> n then
    raise exception 'A player is in the lineup more than once.';
  end if;
  select count(*) into n_off_roster from _lu l
  where not exists (select 1 from public.league_roster r
                    where r.season_id = p_season and r.player_id = l.player_id);
  if n_off_roster > 0 then
    raise exception 'Every player in the lineup must be on the league roster.';
  end if;
  if w.anchor_id is not null and not exists (select 1 from _lu where player_id = w.anchor_id) then
    raise exception 'This week''s must-attend player has to be in the lineup.';
  end if;

  delete from public.league_lineups where season_id = p_season and week_no = p_week;
  insert into public.league_lineups (season_id, week_no, court, team, slot, player_id)
  select p_season, p_week, court, team, slot, player_id from _lu;
  drop table _lu;

  for c in 1 .. w.courts loop
    perform public._league_snapshot_court(p_season, p_week, c);
  end loop;
end $$;

-- Clear a court's score. Its row goes back to "lined up", re-synced to the
-- current lineup (same pairs keep their frozen par).
create or replace function public.league_admin_clear_score(
  p_season bigint, p_actor bigint, p_passcode text, p_week int, p_court int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  update public.league_matches set
    s1a = null, s1b = null, s2a = null, s2b = null, s3a = null, s3b = null, third_format = null,
    reported_by = null, reported_at = null, last_edited_by = null, last_edited_at = null
  where season_id = p_season and week_no = p_week and court = p_court and s1a is not null;
  if not found then raise exception 'There''s no score on that court.'; end if;
  perform public._league_snapshot_court(p_season, p_week, p_court);
end $$;

drop function if exists public.league_admin_update_season(bigint, bigint, text, text, text, numeric, numeric, int);
create or replace function public.league_admin_update_season(
  p_season bigint, p_actor bigint, p_passcode text,
  p_name text, p_match_start time, p_match_end time,
  p_points_total numeric, p_win_bonus numeric, p_rating_factor numeric, p_min_matches int)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare label text;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  if coalesce(trim(p_name), '') = '' then raise exception 'The season name can''t be blank.'; end if;
  if p_match_start is null or p_match_end is null or p_match_end <= p_match_start then
    raise exception 'Matches must end after they start.';
  end if;
  if p_points_total is null or p_points_total <= 0 then raise exception 'Points per match must be positive.'; end if;
  if p_win_bonus is null or p_win_bonus < 0 or p_win_bonus >= p_points_total then
    raise exception 'The win bonus must be at least 0 and less than points per match.';
  end if;
  if p_rating_factor is null or p_rating_factor <= 0 then raise exception 'The rating factor must be positive.'; end if;
  if p_min_matches is null or p_min_matches < 1 then raise exception 'Minimum matches must be at least 1.'; end if;
  -- e.g. 8:30–10:30 pm, or 11:30 am–1:00 pm
  label := to_char(p_match_start, 'FMHH12:MI')
        || case when to_char(p_match_start, 'AM') <> to_char(p_match_end, 'AM')
                then ' ' || lower(to_char(p_match_start, 'AM')) else '' end
        || '–' || to_char(p_match_end, 'FMHH12:MI') || ' ' || lower(to_char(p_match_end, 'AM'));
  update public.league_seasons set
    name = trim(p_name), match_start = p_match_start, match_end = p_match_end, match_time = label,
    points_total = p_points_total, win_bonus = p_win_bonus, rating_factor = p_rating_factor,
    min_matches = p_min_matches
  where id = p_season;
end $$;

-- Edit one week. Open/close times are wall-clock times in the season's time
-- zone (the browser sends "2027-03-09 09:00"); Postgres applies DST.
create or replace function public.league_admin_update_week(
  p_season bigint, p_actor bigint, p_passcode text, p_week int,
  p_play_date date, p_venue text, p_anchor bigint,
  p_opens_local timestamp, p_closes_local timestamp, p_counts boolean)
returns void
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare tz text;
begin
  perform public._league_assert_commissioner(p_season, p_actor, p_passcode);
  perform public._league_week(p_season, p_week);
  select s.tz into tz from public.league_seasons s where s.id = p_season;
  if p_play_date is null or coalesce(trim(p_venue), '') = '' then
    raise exception 'Date and venue are required.';
  end if;
  if p_opens_local is null or p_closes_local is null or p_closes_local <= p_opens_local then
    raise exception 'Sign-ups must close after they open.';
  end if;
  if p_anchor is not null then perform public._league_assert_roster(p_season, p_anchor); end if;
  update public.league_weeks set
    play_date = p_play_date, venue = trim(p_venue), anchor_id = p_anchor,
    opens_at  = p_opens_local  at time zone tz,
    closes_at = p_closes_local at time zone tz,
    counts    = coalesce(p_counts, counts)
  where season_id = p_season and week_no = p_week;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'league_sign_up(bigint, int, bigint)',
    'league_withdraw(bigint, int, bigint)',
    'league_report_score(bigint, int, int, bigint, int, int, int, int, int, int, text)',
    'league_admin_verify(bigint, bigint, text)',
    'league_admin_private(bigint, bigint, text)',
    'league_admin_set_rating(bigint, bigint, text, bigint, numeric)',
    'league_admin_set_venue(bigint, bigint, text, text, text)',
    'league_admin_add_signup(bigint, bigint, text, int, bigint)',
    'league_admin_remove_signup(bigint, bigint, text, int, bigint)',
    'league_admin_set_courts(bigint, bigint, text, int, int)',
    'league_admin_save_lineup(bigint, bigint, text, int, jsonb)',
    'league_admin_clear_score(bigint, bigint, text, int, int)',
    'league_admin_update_season(bigint, bigint, text, text, time, time, numeric, numeric, numeric, int)',
    'league_admin_update_week(bigint, bigint, text, int, date, text, bigint, timestamp, timestamp, boolean)'
  ] loop
    execute format('revoke execute on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated', f);
  end loop;
end $$;

-- =============================================================================
-- Seed: Winter 2027 Men's Doubles
-- =============================================================================

do $$
declare
  v_season  bigint;
  v_tz      text := 'America/New_York';
  v_irby    bigint;
  v_sean    bigint;
  v_kenny   bigint;
  v_missing text;
  c         record;
begin
  insert into public.league_seasons (name, match_time, points_total, level_step, min_matches, tz)
  values ('Winter 2027 Men''s Doubles', '8:30–10:30 pm', 30, 0.1, 3, v_tz)
  on conflict (name) do nothing;
  select id into v_season from public.league_seasons where name = 'Winter 2027 Men''s Doubles';

  -- Kenny's 17-player roster; rank = listing order; rating = Kenny's par-scoring ratings.
  create temp table _wl_seed (name text, tier char(1), rank int, is_commissioner boolean, rating numeric) on commit drop;
  insert into _wl_seed values
    ('James Janis','A',1,false,4.45), ('Endel Liias','A',2,false,4.65), ('Mac McCullough','A',3,false,4.40),
    ('Jed Royal','A',4,false,4.37), ('Danny Crouch','B',5,false,3.45), ('Chris Donahoe','B',6,false,3.41),
    ('Michael Strickland','B',7,true,3.35), ('Kenny Swab','B',8,true,3.43), ('Dan Vogel','B',9,false,3.25),
    ('Tommy Downs','C',10,false,3.24), ('Matt Farrell','C',11,false,3.02), ('Michael C Harper','C',12,false,3.12),
    ('Chad Kuchem','C',13,false,3.01), ('Sean McIlroy','C',14,false,3.04), ('Carter Phillips','C',15,false,3.16),
    ('Irby Thompson','C',16,false,3.23), ('Brett Wierenga','C',17,false,3.19);

  -- Flag names that don't match exactly one player.
  select string_agg(s.name || ' (' || coalesce(c2.n, 0) || ' matches)', ', ' order by s.rank)
    into v_missing
  from _wl_seed s
  left join (select lower(trim(name)) k, count(*) n from public.players group by 1) c2
    on c2.k = lower(s.name)
  where coalesce(c2.n, 0) <> 1;
  if v_missing is not null then
    raise warning 'WINTER LEAGUE: roster names not matched to exactly one player — skipped: %', v_missing;
  end if;

  insert into public.league_roster (season_id, player_id, tier, tier_value, rank, area, is_commissioner, rating)
  select v_season, p.id, s.tier,
         case s.tier when 'A' then 3 when 'B' then 2 else 1 end,
         s.rank, p.area, s.is_commissioner, s.rating
  from _wl_seed s
  join public.players p on lower(trim(p.name)) = lower(s.name)
  where (select count(*) from public.players p2 where lower(trim(p2.name)) = lower(s.name)) = 1
  on conflict (season_id, player_id) do nothing;

  -- Existing rows: fill in ratings that aren't set yet (never overwrite an edit).
  update public.league_roster r set rating = s.rating
  from _wl_seed s join public.players p on lower(trim(p.name)) = lower(s.name)
  where r.season_id = v_season and r.player_id = p.id and r.rating is null;

  select r.player_id into v_irby  from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Irby Thompson';
  select r.player_id into v_sean  from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Sean McIlroy';
  select r.player_id into v_kenny from public.league_roster r join public.players p on p.id = r.player_id
    where r.season_id = v_season and p.name = 'Kenny Swab';

  -- Week 0: Dec 22, 2026 bonus night. Opens immediately.
  insert into public.league_weeks
    (season_id, week_no, play_date, venue, anchor_id, courts, opens_at, closes_at, counts)
  values
    (v_season, 0, date '2026-12-22', 'Army Navy', v_sean, 2,
     now(), timestamp '2026-12-22 18:00' at time zone v_tz, false)
  on conflict (season_id, week_no) do update
    set anchor_id = coalesce(public.league_weeks.anchor_id, excluded.anchor_id);

  -- Weeks 1–12: Tuesdays Jan 12 – Mar 30, 2027. River Bend when the next
  -- Tuesday is in another month (the month's last Tuesday), else Army Navy.
  -- Default window: opens Wednesday 9:00am six days before, closes Tuesday
  -- 6:00pm (wall clock, America/New_York; DST handled by Postgres).
  -- Week 1: one-off early open (Dec 18, 10:30am) and 3 courts, from the live config.
  insert into public.league_weeks
    (season_id, week_no, play_date, venue, anchor_id, courts, opens_at, closes_at, counts)
  select v_season, w.n, w.d,
         case when rb then 'River Bend' else 'Army Navy' end,
         case when rb then v_irby else v_sean end,
         case when w.n = 1 then 3 else 2 end,
         case when w.n = 1 then timestamp '2026-12-18 10:30' at time zone v_tz
              else ((w.d - 6) + time '09:00') at time zone v_tz end,
         (w.d + time '18:00') at time zone v_tz,
         true
  from (
    select n, (date '2027-01-12' + (n - 1) * 7) as d,
           extract(month from date '2027-01-12' + (n - 1) * 7 + 7)
             <> extract(month from date '2027-01-12' + (n - 1) * 7) as rb
    from generate_series(1, 12) n
  ) w
  on conflict (season_id, week_no) do update
    set anchor_id = coalesce(public.league_weeks.anchor_id, excluded.anchor_id);

  -- Calendar locations. PENDING CONFIRMATION — edit in Commissioner settings.
  insert into public.league_venues (season_id, name, location) values
    (v_season, 'Army Navy',  'Army Navy Country Club, 1700 Army Navy Dr, Arlington, VA 22202'),
    (v_season, 'River Bend', 'River Bend Golf & Country Club, 375 Walker Rd, Great Falls, VA 22066')
  on conflict (season_id, name) do nothing;

  -- Kenny's two real sign-ups, exact original timestamps.
  if v_kenny is not null then
    insert into public.league_signups (season_id, week_no, player_id, signed_at)
    select v_season, x.wk, v_kenny, x.ts
    from (values
      (0, timestamp '2026-12-18 11:18:27.538' at time zone v_tz),
      (1, timestamp '2026-12-18 10:33:22.539' at time zone v_tz)
    ) x(wk, ts)
    where not exists (select 1 from public.league_signups s
                      where s.season_id = v_season and s.week_no = x.wk and s.player_id = v_kenny);
  end if;

  -- Upgrade: give every lined-up court a par snapshot if it doesn't have one
  -- (lineups saved before par scoring, or scored rows from before it).
  for c in
    select distinct l.week_no, l.court from public.league_lineups l
    where l.season_id = v_season
      and not exists (select 1 from public.league_matches m
                      where m.season_id = l.season_id and m.week_no = l.week_no
                        and m.court = l.court and m.par_a is not null)
  loop
    perform public._league_snapshot_court(v_season, c.week_no, c.court);
  end loop;
  update public.league_matches m set
    rating_a = (select avg(rating) from public.league_roster r where r.season_id = m.season_id and r.player_id = any(m.team_a)),
    rating_b = (select avg(rating) from public.league_roster r where r.season_id = m.season_id and r.player_id = any(m.team_b)),
    rating_factor = s.rating_factor
  from public.league_seasons s
  where s.id = m.season_id and m.season_id = v_season and m.par_a is null;
  update public.league_matches set
    par_a = round(1 / (1 + exp(-rating_factor * (rating_a - rating_b))), 4),
    par_b = 1 - round(1 / (1 + exp(-rating_factor * (rating_a - rating_b))), 4)
  where season_id = v_season and par_a is null and rating_a is not null and rating_b is not null;

  raise notice 'WINTER LEAGUE: season id %, roster % (% with ratings), weeks %, sign-ups %',
    v_season,
    (select count(*) from public.league_roster  where season_id = v_season),
    (select count(*) from public.league_roster  where season_id = v_season and rating is not null),
    (select count(*) from public.league_weeks   where season_id = v_season),
    (select count(*) from public.league_signups where season_id = v_season);
  raise notice 'WINTER LEAGUE: week 1 is set to 3 courts — carried over from live config, confirm with Kenny this was intentional and not a test.';
  raise notice 'WINTER LEAGUE: venue addresses are pending confirmation.';
  if v_sean is null then
    raise warning 'WINTER LEAGUE: Sean McIlroy is not on the roster, so Army Navy weeks have no must-attend player. Add him to players, then run this file again.';
  end if;
end $$;
