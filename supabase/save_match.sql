-- =============================================================================
-- save_match — a match and its players' points save together, or not at all
-- -----------------------------------------------------------------------------
-- Run in the Supabase dashboard: SQL Editor → New query → paste → Run.
-- Safe to re-run. It adds one empty column and one function; no existing match
-- or player is changed.
--
-- Used by every match-saving path in app.js (singles/doubles report, incomplete
-- match, drop-in, Complete Match). They used to save the match first and then
-- each player separately, so a connection lost in between left a saved match
-- with some players' points missing.
--
--   p_match        the match row, as built in app.js
--   p_players      one entry per player in the match: { id, <amounts to ADD> }.
--                  Amounts rather than totals, so two matches reported at the
--                  same moment both count.
--   p_client_key   a random id the browser makes per form. If the reply gets
--                  lost and the same form is sent again, the match that is
--                  already saved is returned instead of a second one being made.
--   p_complete_id  set when completing an incomplete match: that row is updated
--                  in place (same id). Otherwise a new row is inserted.
--
-- Runs with the caller's own permissions (security invoker): it allows nothing
-- the site key couldn't already do.
-- =============================================================================

alter table public.matches add column if not exists client_key uuid;
create unique index if not exists matches_client_key_key on public.matches (client_key);

create or replace function public.save_match(
  p_match jsonb, p_players jsonb, p_client_key uuid, p_complete_id bigint default null)
returns bigint
language plpgsql security invoker set search_path = public, pg_temp
as $$
declare
  r       public.matches := jsonb_populate_record(null::public.matches, p_match);
  v_saved public.matches;
  v_id    bigint;
  v_ids   bigint[];
  v_count int;
begin
  if p_client_key is null then
    raise exception 'Please refresh the page and try again.';
  end if;

  -- Two copies of the same form wait for each other here.
  perform pg_advisory_xact_lock(hashtextextended(p_client_key::text, 0));

  select * into v_saved from public.matches where client_key = p_client_key;
  if found then
    if v_saved.score_text is distinct from r.score_text
       or v_saved.date_played is distinct from r.date_played
       or v_saved.winner_team is distinct from r.winner_team
       or v_saved.team1_player1_id is distinct from r.team1_player1_id
       or v_saved.team1_player2_id is distinct from r.team1_player2_id
       or v_saved.team2_player1_id is distinct from r.team2_player1_id
       or v_saved.team2_player2_id is distinct from r.team2_player2_id then
      raise exception 'This match was already saved before your last change. Check Match History.';
    end if;
    return v_saved.id;
  end if;

  select array_agg(x order by x) into v_ids
  from unnest(array[r.team1_player1_id, r.team1_player2_id,
                    r.team2_player1_id, r.team2_player2_id]::bigint[]) x
  where x is not null;
  if v_ids is distinct from
     (select array_agg((p->>'id')::bigint order by (p->>'id')::bigint)
      from jsonb_array_elements(p_players) p) then
    raise exception 'The players and the match don''t line up. Please refresh the page and try again.';
  end if;

  if p_complete_id is null then
    insert into public.matches (
      client_key, match_type, is_completed, score_text, date_played, submitted_by_name,
      match_notes, season_year,
      team1_player1_id, team1_player2_id, team2_player1_id, team2_player2_id, winner_team,
      set1_team1_games, set1_team2_games, set2_team1_games, set2_team2_games,
      set3_team1_games, set3_team2_games, team1_total_games, team2_total_games,
      team1_avg_rating, team2_avg_rating,
      rating_change_p1, rating_change_p2, rating_change_p3, rating_change_p4,
      ladder_points_p1, ladder_points_p2, ladder_points_p3, ladder_points_p4,
      mini_games_won_p1, mini_games_won_p3)
    values (
      p_client_key, r.match_type, coalesce(r.is_completed, true), r.score_text, r.date_played,
      r.submitted_by_name, r.match_notes, r.season_year,
      r.team1_player1_id, r.team1_player2_id, r.team2_player1_id, r.team2_player2_id, r.winner_team,
      r.set1_team1_games, r.set1_team2_games, r.set2_team1_games, r.set2_team2_games,
      r.set3_team1_games, r.set3_team2_games, r.team1_total_games, r.team2_total_games,
      r.team1_avg_rating, r.team2_avg_rating,
      r.rating_change_p1, r.rating_change_p2, r.rating_change_p3, r.rating_change_p4,
      r.ladder_points_p1, r.ladder_points_p2, r.ladder_points_p3, r.ladder_points_p4,
      r.mini_games_won_p1, r.mini_games_won_p3)
    returning id into v_id;
  else
    -- Only a still-incomplete match, with the same players, from the same season.
    update public.matches m set
      client_key = p_client_key, match_type = r.match_type, is_completed = true,
      winner_team = r.winner_team, score_text = r.score_text, date_played = r.date_played,
      set1_team1_games = r.set1_team1_games, set1_team2_games = r.set1_team2_games,
      set2_team1_games = r.set2_team1_games, set2_team2_games = r.set2_team2_games,
      set3_team1_games = r.set3_team1_games, set3_team2_games = r.set3_team2_games,
      team1_total_games = r.team1_total_games, team2_total_games = r.team2_total_games,
      team1_avg_rating = r.team1_avg_rating, team2_avg_rating = r.team2_avg_rating,
      rating_change_p1 = r.rating_change_p1, rating_change_p2 = r.rating_change_p2,
      rating_change_p3 = r.rating_change_p3, rating_change_p4 = r.rating_change_p4,
      ladder_points_p1 = r.ladder_points_p1, ladder_points_p2 = r.ladder_points_p2,
      ladder_points_p3 = r.ladder_points_p3, ladder_points_p4 = r.ladder_points_p4
    where m.id = p_complete_id
      and m.match_type = 'retired' and m.is_completed = false
      and m.season_year = r.season_year
      and m.team1_player1_id = r.team1_player1_id
      and m.team1_player2_id is not distinct from r.team1_player2_id
      and m.team2_player1_id = r.team2_player1_id
      and m.team2_player2_id is not distinct from r.team2_player2_id
    returning m.id into v_id;
    if v_id is null then
      raise exception 'This match was already completed or can''t be updated. Please refresh the page. No points were changed.';
    end if;
  end if;

  -- Always lock players in the same order, so two saves can't deadlock.
  perform 1 from public.players where id = any(v_ids) order by id for update;

  update public.players p set
    -- Ratings only move for matches that send a rating change.
    display_rating     = case when c.rating is null then p.display_rating else n.rating end,
    dynamic_rating     = case when c.rating is null then p.dynamic_rating else n.rating end,
    rating             = case when c.rating is null then p.rating else round(n.rating * 100)::int end,
    ladder_points      = greatest(0, coalesce(p.ladder_points, 0)      + c.ladder_points),
    wins               = coalesce(p.wins, 0)            + c.wins,
    losses             = coalesce(p.losses, 0)          + c.losses,
    games_won          = coalesce(p.games_won, 0)       + c.games_won,
    games_lost         = coalesce(p.games_lost, 0)      + c.games_lost,
    matches_played     = coalesce(p.matches_played, 0)  + c.matches_played,
    incomplete_matches = greatest(0, coalesce(p.incomplete_matches, 0) + c.incomplete_matches),
    mini_games_won     = coalesce(p.mini_games_won, 0)  + c.mini_games_won,
    mini_games_lost    = coalesce(p.mini_games_lost, 0) + c.mini_games_lost,
    mini_points        = coalesce(p.mini_points, 0)     + c.mini_points,
    previous_rank      = coalesce(c.previous_rank, p.previous_rank)
  from (
    select (j->>'id')::bigint                             as id,
           (j->>'rating')::numeric                        as rating,
           coalesce((j->>'ladder_points')::int, 0)        as ladder_points,
           coalesce((j->>'wins')::int, 0)                 as wins,
           coalesce((j->>'losses')::int, 0)               as losses,
           coalesce((j->>'games_won')::int, 0)            as games_won,
           coalesce((j->>'games_lost')::int, 0)           as games_lost,
           coalesce((j->>'matches_played')::int, 0)       as matches_played,
           coalesce((j->>'incomplete_matches')::int, 0)   as incomplete_matches,
           coalesce((j->>'mini_games_won')::int, 0)       as mini_games_won,
           coalesce((j->>'mini_games_lost')::int, 0)      as mini_games_lost,
           coalesce((j->>'mini_points')::int, 0)          as mini_points,
           (j->>'previous_rank')::int                     as previous_rank
    from jsonb_array_elements(p_players) j
  ) c
  join lateral (
    select round(coalesce(q.display_rating, q.dynamic_rating, 0)::numeric + c.rating, 2) as rating
    from public.players q where q.id = c.id
  ) n on true
  where p.id = c.id;

  get diagnostics v_count = row_count;
  if v_count <> cardinality(v_ids) then
    raise exception 'Couldn''t update every player, so nothing was saved. Please try again.';
  end if;

  return v_id;
end $$;

revoke execute on function public.save_match(jsonb, jsonb, uuid, bigint) from public;
grant execute on function public.save_match(jsonb, jsonb, uuid, bigint) to anon, authenticated;

notify pgrst, 'reload schema';
