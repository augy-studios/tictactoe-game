-- Tic Tac Toe: the skill used to pair online matches (see
-- main-site/api/_lib/skill.js and 002_uwugames_matchmaking.sql). Paste into
-- the Supabase SQL editor and run once. Safe to run again.
--
-- A percentile in [0, 1], 1 the best, of this browser's best leaderboard
-- score among every name's best score. Only games that browser started are
-- counted: a game against the computer, or the host side of a network game
-- (oxogame_games.host_key). A network game's guest side is not tied to any
-- client key, so it cannot count. Null when the browser has no such game on
-- the board. A tie takes the middle of the tied scores.
create or replace function oxogame_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as score
    from oxogame_leaderboard l
    join oxogame_games g on g.id = l.game_id
    where g.host_key = p_client_key
      and (g.mode = 'computer' or l.side = g.first_side)
  )
  select case
    when mine.score is null then null
    else (
      select ((count(*) filter (where b.score < mine.score))
            + 0.5 * (count(*) filter (where b.score = mine.score)))::real
            / nullif(count(*), 0)
      from oxogame_leaderboard_best b
    )
  end
  from mine;
$$;

revoke all on function oxogame_match_skill(text) from public, anon, authenticated;
grant execute on function oxogame_match_skill(text) to service_role;
