/* =============================================================================
   WINTER LEAGUE — winter-league.html
   -----------------------------------------------------------------------------
   Hidden page (direct URL only). Reads the public league tables and views
   with the public site key; every write goes through the league_* Postgres
   functions in supabase/winter_league.sql, which enforce sign-up windows,
   score rules and the commissioner passcode server-side. The UI hiding
   things is a courtesy, not the security boundary.

   Identity is the site's existing "My Ladder" pick (localStorage
   rml_player_id), the same honor system used everywhere else on the site.
   Commissioner tools need that player to be flagged is_commissioner on the
   roster AND the commissioner passcode, checked by the server.

   Scoring is "par" scoring, computed by Postgres from each match's frozen par
   snapshot; this page only displays the points. League ratings and par are
   loaded only after a commissioner unlocks (league_admin_private) and are
   shown only in commissioner views.

   Separate from the ladder: nothing here writes to players/matches/ratings.
   ========================================================================== */

(function () {
  'use strict';

  const WL = window.WinterLeague;
  const LC = window.LeagueCalendar;
  const SUPABASE_URL = 'https://jntspohwzkugcuisoofm.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_CgGyn2sReCxWz6Li9QnWnw_kC-8CgVO';
  const ICS_URL = `${SUPABASE_URL}/functions/v1/ics`;
  const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  const ML_ID_KEY = 'rml_player_id';      // shared with app.js "My Ladder"
  const ML_NAME_KEY = 'rml_player_name';
  const COMMISH_KEY = 'wl_commissioner';  // sessionStorage: { pid, passcode }
  const PAR_WARN = 0.65;                  // lineup warning threshold

  const TABS = [
    ['welcome', 'Welcome'],
    ['standings', 'Standings'],
    ['signup', 'Sign up'],
    ['schedule', 'Schedule'],
    ['players', 'Players'],
    ['rules', 'Rules & Scoring'],
    ['calibration', 'Ratings report', true]   // commissioners only
  ];

  const state = {
    loaded: false,
    season: null,
    roster: new Map(),     // pid → roster row (public: no rating)
    names: new Map(),      // pid → name
    weeks: [],
    calWeeks: new Map(),   // week_no → league_calendar_weeks row
    venues: [],
    signups: [],
    lineups: [],
    matches: [],           // league_matches_public rows (reported only)
    priv: null,            // commissioners: { ratings, snap: Map 'w-c' → snapshot }
    tab: 'welcome',
    weekNo: null,          // selected week on the Sign up tab
    calendarPrompt: null,  // week_no just signed up for
    scoreDraft: null,      // { week_no, court, … }
    lineupDraft: null,     // { week_no, slots: { '1a1': pid } }
    editingWeek: null,     // week_no being edited in settings
    showPasscode: false,
    includeBonus: false,
    now: new Date(),
    lastLoad: 0
  };

  // ── Small helpers ──────────────────────────────────────────────────────────

  const $ = (id) => document.getElementById(id);

  function esc(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function store(kind) {
    try { return kind === 'session' ? window.sessionStorage : window.localStorage; }
    catch (_) { return null; }
  }
  function getItem(kind, key) { try { return store(kind)?.getItem(key) ?? null; } catch (_) { return null; } }
  function setItem(kind, key, val) { try { store(kind)?.setItem(key, val); } catch (_) { /* fine */ } }
  function removeItem(kind, key) { try { store(kind)?.removeItem(key); } catch (_) { /* fine */ } }

  const tz = () => state.season?.tz || 'America/New_York';
  const todayET = () => WL.zonedDate(state.now, tz());
  const fmt1 = (n) => (n == null ? '—' : Number(n).toFixed(1));
  const fmt2 = (n) => (n == null ? '—' : Number(n).toFixed(2));
  const pct = (x) => (x == null ? '—' : `${Math.round(Number(x) * 100)}%`);
  const num = (n) => String(Number(n));   // 30.0 → "30"

  function nameOf(pid) { return state.names.get(pid) || `Player ${pid}`; }
  function firstLast(pid) {
    const parts = nameOf(pid).split(' ');
    return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
  }
  function tierBadge(pid) {
    const t = state.roster.get(pid)?.tier;
    return t ? `<span class="wl-tier ${t}" title="Tier ${t}">${t}</span>` : '';
  }
  function ratingOf(pid) {
    const r = state.priv?.ratings?.[String(pid)];
    return r == null ? null : Number(r);
  }

  function fmtDate(iso, opts = { weekday: 'short', month: 'short', day: 'numeric' }) {
    return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
  }
  function fmtWhen(ts) {
    return new Date(ts).toLocaleString('en-US', {
      timeZone: tz(), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    }) + ' Eastern';
  }
  function fmtStamp(ts) {
    return new Date(ts).toLocaleString('en-US', {
      timeZone: tz(), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  }
  function hhmm(t) { return String(t || '').slice(0, 5); }
  function weekLabel(w) { return w.week_no === 0 ? 'Bonus night' : `Week ${w.week_no}`; }
  function weekBy(no) { return state.weeks.find((w) => w.week_no === no); }

  // ── Identity ───────────────────────────────────────────────────────────────

  function storedId() {
    const n = Number(getItem('local', ML_ID_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  function me() {
    const id = storedId();
    return id && state.roster.has(id) ? id : null;
  }
  function commishSession() {
    try { return JSON.parse(getItem('session', COMMISH_KEY) || 'null'); } catch (_) { return null; }
  }
  function isCommish() {
    const s = commishSession();
    const id = me();
    return !!(id && s && s.pid === id && state.roster.get(id)?.is_commissioner);
  }
  function lockCommish() {
    removeItem('session', COMMISH_KEY);
    state.priv = null;
  }
  function setIdentity(pid) {
    setItem('local', ML_ID_KEY, String(pid));
    setItem('local', ML_NAME_KEY, nameOf(pid));
    if (commishSession()?.pid !== pid) lockCommish();
    state.calendarPrompt = null;
    if (typeof window.initMyLadderNav === 'function') window.initMyLadderNav();
  }

  // ── Data ───────────────────────────────────────────────────────────────────

  async function load() {
    const params = new URLSearchParams(location.search);
    const seasonId = Number(params.get('season')) || null;
    let sq = db.from('league_seasons').select('*');
    sq = seasonId ? sq.eq('id', seasonId) : sq.order('id', { ascending: false }).limit(1);
    const { data: seasons, error: sErr } = await sq;
    if (sErr) throw sErr;
    const season = seasons?.[0];
    if (!season) throw new Error('No league season has been set up yet.');

    const sid = season.id;
    const [roster, weeks, signups, lineups, matches, cal, venues] = await Promise.all([
      db.from('league_roster_public').select('*').eq('season_id', sid),
      db.from('league_weeks').select('*').eq('season_id', sid).order('week_no'),
      db.from('league_signups').select('*').eq('season_id', sid).is('withdrawn_at', null),
      db.from('league_lineups').select('*').eq('season_id', sid),
      db.from('league_matches_public').select('*').eq('season_id', sid),
      db.from('league_calendar_weeks').select('*').eq('season_id', sid),
      db.from('league_venues').select('*').eq('season_id', sid)
    ]);
    for (const r of [roster, weeks, signups, lineups, matches, cal, venues]) if (r.error) throw r.error;

    const ids = new Set();
    roster.data.forEach((r) => ids.add(Number(r.player_id)));
    weeks.data.forEach((w) => w.anchor_id && ids.add(Number(w.anchor_id)));
    matches.data.forEach((m) => [...m.team_a, ...m.team_b, m.reported_by, m.last_edited_by]
      .forEach((p) => p && ids.add(Number(p))));
    signups.data.forEach((s) => s.added_by && ids.add(Number(s.added_by)));
    const { data: players, error: pErr } = await db.from('players').select('id, name').in('id', [...ids]);
    if (pErr) throw pErr;

    state.season = season;
    state.roster = new Map(roster.data.map((r) => [Number(r.player_id), r]));
    state.names = new Map(players.map((p) => [Number(p.id), p.name]));
    state.weeks = weeks.data;
    state.calWeeks = new Map(cal.data.map((c) => [c.week_no, c]));
    state.venues = venues.data;
    state.signups = signups.data;
    state.lineups = lineups.data;
    state.matches = matches.data.map((m) => ({
      ...m, team_a: m.team_a.map(Number), team_b: m.team_b.map(Number)
    }));
    state.loaded = true;
    state.lastLoad = Date.now();
    state.now = new Date();
    if (state.weekNo == null || !weekBy(state.weekNo)) state.weekNo = currentWeek()?.week_no ?? 0;
    if (isCommish()) await loadPrivate(); else state.priv = null;
  }

  // Ratings + par snapshots: commissioners only.
  async function loadPrivate() {
    try {
      const data = await adminRpc('league_admin_private', {});
      state.priv = {
        ratings: data.ratings || {},
        snap: new Map((data.matches || []).map((m) => [`${m.week_no}-${m.court}`, {
          ...m, team_a: m.team_a.map(Number), team_b: m.team_b.map(Number)
        }])),
        matches: data.matches || []
      };
    } catch (e) {
      state.priv = null;
      flash(e.message, true);
    }
  }

  async function reload() {
    try { await load(); } catch (e) { flash(e.message || String(e), true); }
    render();
  }

  // The week to feature: the next one on or after today (ET), else the last.
  function currentWeek() {
    const today = todayET();
    const sorted = state.weeks.slice().sort((a, b) => a.play_date.localeCompare(b.play_date));
    return sorted.find((w) => w.play_date >= today) || sorted[sorted.length - 1] || null;
  }

  function lineupFor(weekNo) {
    const out = {};
    state.lineups.filter((l) => l.week_no === weekNo)
      .forEach((l) => { out[`${l.court}${l.team}${l.slot}`] = Number(l.player_id); });
    return out;
  }
  function courtTeams(slots, court) {
    const a = [slots[`${court}a1`], slots[`${court}a2`]];
    const b = [slots[`${court}b1`], slots[`${court}b2`]];
    return a.every(Boolean) && b.every(Boolean) ? { a, b } : null;
  }
  function matchFor(weekNo, court) {
    return state.matches.find((m) => m.week_no === weekNo && m.court === court) || null;
  }
  function listFor(week) {
    return WL.playingList(week, state.signups.map((s) => ({ ...s, player_id: Number(s.player_id) })));
  }
  function ctx() {
    return { roster: state.roster, weeks: state.weeks, matches: state.matches, settings: state.season, nameOf };
  }

  // ── Server calls ───────────────────────────────────────────────────────────

  async function rpc(fn, args) {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new Error(error.message);
    return data;
  }
  async function adminRpc(fn, args) {
    const s = commishSession();
    try {
      return await rpc(fn, { p_season: state.season.id, p_actor: me(), p_passcode: s?.passcode, ...args });
    } catch (e) {
      if (/passcode|commissioners/i.test(e.message)) lockCommish();
      throw e;
    }
  }

  let busy = false;
  async function act(fn, okMsg) {
    if (busy) return;
    busy = true;
    document.body.style.cursor = 'progress';
    try {
      await fn();
      await load();
      flash(typeof okMsg === 'function' ? okMsg() : okMsg);
    } catch (e) {
      flash(e.message || String(e), true);
    } finally {
      busy = false;
      document.body.style.cursor = '';
      render();
    }
  }

  let flashTimer = null;
  function flash(msg, isError) {
    const el = $('wl-flash');
    if (!el) return;
    if (!msg) { el.hidden = true; return; }
    el.textContent = msg;
    el.className = 'wl-flash' + (isError ? ' error' : '');
    el.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { el.hidden = true; }, isError ? 9000 : 6000);
  }

  // ── Render: shell ──────────────────────────────────────────────────────────

  function render() {
    if (!state.loaded) return;
    const s = state.season;
    $('wl-title').textContent = s.name;
    if (!state.weeks.length) {
      $('wl-panel').innerHTML = '<section class="card"><p>No weeks are scheduled yet.</p></section>';
      return;
    }
    const counted = state.weeks.filter((w) => w.counts);
    const first = state.weeks[0], last = state.weeks[state.weeks.length - 1];
    $('wl-subtitle').textContent =
      `Tuesdays, ${s.match_time} · ${fmtDate(first.play_date, { month: 'short', day: 'numeric' })} – ` +
      `${fmtDate(last.play_date, { month: 'short', day: 'numeric', year: 'numeric' })} · ` +
      `${counted.length} weeks${state.weeks.some((w) => !w.counts) ? ' + bonus night' : ''}`;
    document.title = `${s.name} | Restoration Tennis Ladder`;

    if (!isCommish() && state.tab === 'calibration') state.tab = 'welcome';
    $('wl-tabs').innerHTML = TABS
      .filter(([, , commishOnly]) => !commishOnly || isCommish())
      .map(([key, label]) => `<button type="button" class="filter-btn${state.tab === key ? ' active' : ''}"
          role="tab" aria-selected="${state.tab === key}" data-action="tab" data-tab="${key}">${label}</button>`)
      .join('');

    renderIdentity();
    const panels = {
      welcome: renderWelcome, standings: renderStandings, signup: renderSignup,
      schedule: renderSchedule, players: renderPlayers, rules: renderRules, calibration: renderCalibration
    };
    $('wl-panel').innerHTML = (panels[state.tab] || renderWelcome)();
  }

  function rosterOptions(selected, filter = () => true) {
    return [...state.roster.values()]
      .filter((r) => filter(Number(r.player_id)))
      .sort((a, b) => nameOf(Number(a.player_id)).localeCompare(nameOf(Number(b.player_id))))
      .map((r) => `<option value="${r.player_id}"${Number(r.player_id) === selected ? ' selected' : ''}>${esc(nameOf(Number(r.player_id)))}</option>`)
      .join('');
  }

  function renderIdentity() {
    const id = me();
    const raw = storedId();
    let html;
    if (id) {
      const r = state.roster.get(id);
      html = `<span>Playing as <strong>${esc(nameOf(id))}</strong> ${tierBadge(id)}</span>
        <button type="button" class="wl-btn-link" data-action="change-identity">Not you?</button>`;
      if (r.is_commissioner) {
        if (isCommish()) {
          html += `<span class="wl-commish-on">· Commissioner tools on</span>
            <button type="button" class="wl-btn-link" data-action="commish-lock">Lock</button>`;
        } else if (state.showPasscode) {
          html += `<form class="wl-row" data-form="commish-unlock">
              <input type="password" name="passcode" placeholder="Commissioner passcode" autocomplete="current-password" required>
              <button type="submit" class="wl-btn">Unlock</button>
            </form>`;
        } else {
          html += `<button type="button" class="wl-btn-secondary" data-action="commish-show">Commissioner sign-in</button>`;
        }
      }
    } else {
      const note = raw
        ? `You're set on this site as <strong>${esc(getItem('local', ML_NAME_KEY) || 'someone')}</strong>, who isn't on this league's roster. `
        : '';
      html = `<span>${note}Who are you?</span>
        <select data-action="pick-identity" aria-label="Choose your name">
          <option value="">Choose your name…</option>${rosterOptions(null)}
        </select>
        <span class="small-text">Honor system — pick yourself, and only sign up or report for yourself.</span>`;
    }
    $('wl-identity').innerHTML = html;
  }

  // ── Welcome ────────────────────────────────────────────────────────────────

  function scheduleTable() {
    return `<div class="wl-table-wrap"><table class="wl-table">
      <thead><tr><th>Week</th><th>Date</th><th>Venue</th><th>Must-attend</th><th class="num">Courts</th><th>Sign-ups open</th><th>Close</th></tr></thead>
      <tbody>${state.weeks.map((w) => `<tr>
        <td>${w.week_no === 0 ? 'Bonus' : w.week_no}</td>
        <td>${esc(fmtDate(w.play_date))}</td>
        <td>${esc(w.venue)}</td>
        <td>${w.anchor_id ? esc(nameOf(w.anchor_id)) : '—'}</td>
        <td class="num">${w.courts}</td>
        <td>${esc(fmtWhen(w.opens_at).replace(' Eastern', ''))}</td>
        <td>${esc(fmtWhen(w.closes_at).replace(' Eastern', ''))}</td>
      </tr>`).join('')}</tbody></table></div>
      <p class="small-text">All times Eastern.</p>`;
  }

  function tierLists() {
    return ['A', 'B', 'C'].map((t) => {
      const names = [...state.roster.values()].filter((r) => r.tier === t)
        .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99)).map((r) => esc(nameOf(Number(r.player_id))));
      return `<p><span class="wl-tier ${t}">${t}</span> <strong>Tier ${t}:</strong> ${names.join(', ') || '—'}</p>`;
    }).join('');
  }

  function venueList() {
    const names = [...new Set(state.weeks.map((w) => w.venue))];
    return names.map((n) => {
      const v = state.venues.find((x) => x.name === n);
      return `<li><strong>${esc(n)}</strong>${v ? ` — ${esc(v.location)}` : ''}</li>`;
    }).join('');
  }

  function renderWelcome() {
    const s = state.season;
    const bonus = state.weeks.find((w) => !w.counts);
    const anchors = [...new Set(state.weeks.filter((w) => w.anchor_id).map((w) => `${nameOf(w.anchor_id)} (${w.venue})`))];
    return `
      <section class="card">
        <h3>Welcome</h3>
        <p>Doubles on Tuesday nights, ${esc(s.match_time)}, at Army Navy — and River Bend on the last Tuesday of each month.
          Each night uses 2 courts (sometimes 3), so 8 or 12 players. Partners rotate every week, and you're scored on how
          your team does against what was expected of it.</p>
        ${bonus ? `<p>${esc(fmtDate(bonus.play_date, { weekday: 'long', month: 'long', day: 'numeric' }))} is a <strong>bonus night</strong>: it's on the schedule and scores are reported as usual, but it doesn't count toward standings.</p>` : ''}
        <ul>${venueList()}</ul>
        <p class="small-text">This league is separate from the ladder — results here don't change ladder ratings or points.</p>
      </section>
      <section class="card">
        <h3>How sign-ups work</h3>
        <ul>
          <li>Each week has a <strong>must-attend player</strong> who's automatically #1 on the list — ${esc(anchors.join(', ') || 'none set')}.</li>
          <li>Sign-ups normally open <strong>Wednesday at 9:00am</strong> and close <strong>Tuesday at 6:00pm</strong> (Eastern) on match day. Exact times for each week are in the schedule below.</li>
          <li>After the must-attend player, the first 7 to sign up are playing on a 2-court night (the first 11 on a 3-court night). Everyone after that is an alternate, in sign-up order.</li>
          <li>If someone withdraws, or a commissioner adds a 3rd court, alternates move up automatically.</li>
          <li>You can withdraw yourself until sign-ups close. After that, ask a commissioner.</li>
          <li>Once you're on the list you can add the night to your calendar (Google, Outlook or Apple).</li>
        </ul>
        <button type="button" class="wl-btn" data-action="tab" data-tab="signup">Go to sign-ups →</button>
      </section>
      <section class="card"><h3>Schedule</h3>${scheduleTable()}</section>
      <section class="card"><h3>Tiers</h3>${tierLists()}
        <p class="small-text">Tiers are a rough guide to playing level. Scoring uses each player's league rating, which the commissioners keep private.</p>
      </section>
      <section class="card">
        <h3>Scoring in one paragraph</h3>
        <p>Every match is worth ${num(s.points_total)} points. ${num(s.win_bonus)} go to the team that wins two sets (split evenly if time runs out
          without a two-set winner). The other ${num(s.points_total - s.win_bonus)} are split by games won in sets 1 and 2, measured against
          <strong>par</strong> — the share of games your team was expected to win, given both teams' ratings. Beat par and you get more than
          half. Both partners get their team's points. Standings rank by <strong>average points per match</strong>, and you need
          ${s.min_matches} matches to be ranked.</p>
        <button type="button" class="wl-btn-secondary" data-action="tab" data-tab="rules">Full rules &amp; scoring →</button>
      </section>`;
  }

  // ── Standings ──────────────────────────────────────────────────────────────

  function weekStatusLine(w) {
    const st = WL.weekStatus(w, state.now);
    if (st === 'upcoming') return `Sign-ups open ${esc(fmtWhen(w.opens_at))}.`;
    if (st === 'open') return `Sign-ups are open until ${esc(fmtWhen(w.closes_at))}.`;
    return `Sign-ups closed ${esc(fmtWhen(w.closes_at))}.`;
  }

  function renderStandings() {
    const s = state.season;
    const w = currentWeek();
    const today = todayET();
    const counted = state.weeks.filter((x) => x.counts);
    const weeksLeft = counted.filter((x) => x.play_date >= today).length;
    const matchesPlayed = state.matches.filter((m) => weekBy(m.week_no)?.counts).length;
    const { ranked, unranked } = WL.standings(ctx());
    const myId = me();

    let weekCard = '';
    if (w) {
      const list = listFor(w);
      weekCard = `<section class="card">
        <div class="wl-week-head"><h3>${weekLabel(w)} · ${esc(fmtDate(w.play_date, { weekday: 'long', month: 'short', day: 'numeric' }))}</h3>
          ${!w.counts ? '<span class="wl-tag gold">Bonus — doesn\'t count</span>' : ''}</div>
        <p>${esc(w.venue)} · ${esc(s.match_time)} · ${w.courts} courts${w.anchor_id ? ` · Must-attend: <strong>${esc(nameOf(w.anchor_id))}</strong>` : ''}</p>
        <p class="small-text">${weekStatusLine(w)} ${Math.min(list.signedUp, list.openSpots)} of ${list.openSpots} spots filled${list.alternates.length ? `, ${list.alternates.length} alternate${list.alternates.length > 1 ? 's' : ''}` : ''}.</p>
        <button type="button" class="wl-btn" data-action="goto-signup" data-week="${w.week_no}">Sign-up list →</button>
      </section>`;
    }

    const rows = ranked.map((r, i) => `<tr${r.player_id === myId ? ' class="wl-me"' : ''}>
        <td class="num c-rank">${i + 1}</td>
        <td class="c-name"><span class="c-name-text" title="${esc(r.name)}">${esc(r.name)}</span> ${tierBadge(r.player_id)}</td>
        <td class="num c-sec">${r.mp}</td>
        <td class="num c-pri">${r.w}-${r.l}</td>
        <td class="num c-sec">${r.gw}-${r.gl}</td>
        <td class="num c-pri">${fmt1(r.points)}</td>
        <td class="num c-pri"><strong>${fmt2(r.avg)}</strong></td>
      </tr>`).join('');

    return `${weekCard}
      <section class="card">
        <h3>Standings</h3>
        <div class="wl-summary">
          <div class="wl-stat"><div class="wl-stat-value">${matchesPlayed}</div><div class="wl-stat-label">matches played</div></div>
          <div class="wl-stat"><div class="wl-stat-value">${weeksLeft}</div><div class="wl-stat-label">of ${counted.length} weeks left</div></div>
          <div class="wl-stat"><div class="wl-stat-value">${ranked.length}</div><div class="wl-stat-label">players ranked</div></div>
        </div>
        ${ranked.length ? `<div class="wl-table-wrap"><table class="wl-table stat-table wl-standings">
          <thead><tr><th class="num c-rank">#</th><th class="c-name">Player</th><th class="num c-sec" title="Matches played">MP</th><th class="num c-pri">W-L</th><th class="num c-sec" title="Sets 1 and 2">Games</th><th class="num c-pri">Points</th><th class="num c-pri">Avg</th></tr></thead>
          <tbody>${rows}</tbody></table></div>`
          : `<p class="wl-note muted">No one has played ${s.min_matches} matches yet.</p>`}
        <p class="small-text">Ranked by average points per match, then total points, matches won, share of games won (sets 1 and 2), matches played, and roster rank. W-L counts only two-set wins. The bonus night doesn't count.</p>
        ${unranked.length ? `<h4 class="wl-list-heading">Fewer than ${s.min_matches} matches — not yet ranked</h4>
          <p>${unranked.map((r) => `${esc(r.name)} <span class="small-text">(${r.mp}${r.mp ? `, avg ${fmt2(r.avg)}` : ''})</span>`).join(' · ')}</p>` : ''}
      </section>`;
  }

  // ── Calendar links ─────────────────────────────────────────────────────────

  function calendarEvent(w, pos) {
    const cw = state.calWeeks.get(w.week_no);
    if (!cw) return null;
    return LC.buildEvent(cw, {
      player_id: me(),
      status: pos.status,
      alternate_no: pos.status === 'alternate' ? pos.n : null
    });
  }

  function calendarLinks(w, pos) {
    const ev = calendarEvent(w, pos);
    if (!ev) return '';
    const sid = state.season.id;
    const ics = `${ICS_URL}?season=${sid}&player=${me()}&week=${w.week_no}`;
    const all = `${ICS_URL}?season=${sid}&player=${me()}&week=all`;
    return `
      <a href="${esc(LC.googleUrl(ev))}" target="_blank" rel="noopener">Google Calendar</a>
      <a href="${esc(LC.outlookUrl(ev, 'live'))}" target="_blank" rel="noopener">Outlook.com</a>
      <a href="${esc(LC.outlookUrl(ev, 'office'))}" target="_blank" rel="noopener">Outlook (work/school)</a>
      <a href="${esc(ics)}">Apple Calendar / Outlook desktop (.ics)</a>
      <a href="${esc(all)}" class="wl-cal-all">Add all my weeks (.ics)</a>`;
  }

  function calendarMenu(w, pos) {
    return `<details class="wl-cal"><summary>Add to calendar ▾</summary>
      <div class="wl-cal-menu">${calendarLinks(w, pos)}</div></details>`;
  }

  // ── Sign up ────────────────────────────────────────────────────────────────

  function renderSignup() {
    const w = weekBy(state.weekNo) || currentWeek();
    if (!w) return '<section class="card"><p>No weeks scheduled.</p></section>';
    const st = WL.weekStatus(w, state.now);
    const list = listFor(w);
    const myId = me();
    const commish = isCommish();
    const pos = myId ? list.positionOf(myId) : null;

    const picker = `<select data-action="pick-week" aria-label="Week">${state.weeks.map((x) =>
      `<option value="${x.week_no}"${x.week_no === w.week_no ? ' selected' : ''}>${weekLabel(x)} · ${esc(fmtDate(x.play_date))} · ${esc(x.venue)}</option>`).join('')}</select>`;

    // My status
    let mine;
    const cal = pos && st !== 'closed' ? calendarMenu(w, pos) : '';
    if (!myId) {
      mine = 'Choose your name at the top of the page to sign up.';
    } else if (w.anchor_id === myId) {
      mine = `You're this week's <strong>must-attend</strong> player — you're #1 on the list automatically. <span class="wl-row wl-inline">${cal}</span>`;
    } else if (pos) {
      mine = pos.status === 'playing'
        ? `You're <strong>playing</strong> (#${pos.n} on the list).`
        : `You're <strong>alternate #${pos.n}</strong>. You'll move up automatically if someone withdraws${w.courts < 3 ? ' or a 3rd court is added' : ''}.`;
      if (st === 'open') mine += ` <span class="wl-row wl-inline"><button type="button" class="wl-btn-danger" data-action="withdraw">Withdraw</button>${cal}</span>`;
      else if (st === 'closed') mine += ` <span class="small-text">Sign-ups have closed — if you can't make it, tell a commissioner.</span>`;
      else mine += ` <span class="wl-row wl-inline">${cal}</span>`;
    } else if (st === 'open') {
      mine = `You're not signed up. <button type="button" class="wl-btn" data-action="signup">Sign me up</button>`;
    } else if (st === 'upcoming') {
      mine = `Sign-ups open ${esc(fmtWhen(w.opens_at))}.`;
    } else {
      mine = `You didn't sign up for this week, and sign-ups have closed.`;
    }

    // Just signed up: offer the calendar right away.
    let confirm = '';
    if (state.calendarPrompt === w.week_no && pos && st !== 'closed') {
      const label = w.week_no === 0 ? 'the Bonus Night' : `Week ${w.week_no}`;
      confirm = `<div class="wl-note wl-cal-confirm">
        <strong>You're signed up for ${label}${pos.status === 'alternate' ? ` as alternate #${pos.n}` : ''}.</strong> Add it to your calendar:
        <div class="wl-cal-buttons">${calendarLinks(w, pos)}</div>
        <button type="button" class="wl-btn-link" data-action="calendar-dismiss">Dismiss</button>
      </div>`;
    }

    const row = (e, n) => {
      const pid = e.player_id;
      const meta = e.anchor
        ? '<span class="wl-tag gold">Must-attend</span>'
        : `<span class="wl-meta">Signed up ${esc(fmtStamp(e.signed_at))}${e.added_by ? ` · added by ${esc(firstLast(e.added_by))}` : ''}</span>`;
      const remove = commish && !e.anchor
        ? `<button type="button" class="wl-btn-danger" data-action="admin-remove" data-player="${pid}">Remove</button>` : '';
      return `<li${pid === myId ? ' class="wl-me"' : ''}><span class="wl-pos">${n}</span>
        <span class="wl-name">${esc(nameOf(pid))} ${tierBadge(pid)} ${meta}</span>${remove}</li>`;
    };

    const playingHtml = list.playing.map((e, i) => row(e, i + 1)).join('');
    const altHtml = list.alternates.map((e, i) => row(e, i + 1)).join('');
    const emptySpots = list.capacity - list.playing.length;

    let admin = '';
    if (commish) {
      const onList = new Set([...list.playing, ...list.alternates].map((e) => e.player_id));
      admin = `<section class="card">
        <h3>Commissioner</h3>
        <form class="wl-row" data-form="admin-add">
          <select name="player" required><option value="">Add a player…</option>${rosterOptions(null, (pid) => !onList.has(pid))}</select>
          <button type="submit" class="wl-btn">Add to list</button>
        </form>
        <p class="small-text">Adding someone ignores the sign-up window and puts them at the end of the list (now). It's recorded as added by you.</p>
        <div class="wl-row" style="margin-top:12px;">
          <span>Courts this week:</span>
          <button type="button" class="${w.courts === 2 ? 'wl-btn' : 'wl-btn-secondary'}" data-action="admin-courts" data-courts="2">2 courts</button>
          <button type="button" class="${w.courts === 3 ? 'wl-btn' : 'wl-btn-secondary'}" data-action="admin-courts" data-courts="3">3rd court</button>
        </div>
        <p class="small-text">With 3 courts the next four on the list move from alternate to playing automatically.</p>
      </section>`;
    }

    return `<section class="card">
        <div class="wl-row">${picker}</div>
        <div class="wl-week-head" style="margin-top:14px;">
          <h3>${weekLabel(w)} · ${esc(fmtDate(w.play_date, { weekday: 'long', month: 'short', day: 'numeric' }))}</h3>
          ${!w.counts ? '<span class="wl-tag gold">Bonus — doesn\'t count</span>' : ''}
        </div>
        <p>${esc(w.venue)} · ${esc(state.season.match_time)} · ${w.courts} courts (${list.capacity} players)</p>
        <p class="wl-note${st === 'closed' ? ' muted' : ''}">${weekStatusLine(w)}${st === 'closed' ? ' Final list:' : ''}</p>
        ${confirm}
        <div class="wl-status">${mine}</div>
        <h4 class="wl-list-heading">Playing (${list.playing.length} of ${list.capacity})</h4>
        <ol class="wl-list">${playingHtml}${emptySpots > 0 ? `<li><span class="wl-pos"></span><span class="wl-name small-text">${emptySpots} open spot${emptySpots > 1 ? 's' : ''}</span></li>` : ''}</ol>
        ${list.alternates.length ? `<h4 class="wl-list-heading">Alternates</h4><ol class="wl-list">${altHtml}</ol>` : ''}
        <p class="small-text">Order is by server sign-up time. Honor system: only sign yourself up.</p>
      </section>${admin}`;
  }

  // ── Schedule (lineups + scores) ───────────────────────────────────────────

  function teamNames(team) { return team.map((p) => esc(firstLast(p))).join(' & '); }
  function sameTeams(x, a, b) {
    const k = (t) => t.slice().sort((p, q) => p - q).join();
    return k(x.team_a) === k(a) && k(x.team_b) === k(b);
  }

  function parLine(snap) {
    if (!snap || snap.par_a == null) return '';
    return `<div class="wl-audit">Par ${pct(snap.par_a)} / ${pct(snap.par_b)} · team ratings ${fmt2(snap.rating_a)} vs ${fmt2(snap.rating_b)}</div>`;
  }

  function renderCourt(w, court, slots) {
    const m = matchFor(w.week_no, court);
    const live = courtTeams(slots, court);
    const commish = isCommish();
    const snap = commish ? state.priv?.snap.get(`${w.week_no}-${court}`) : null;
    const myId = me();
    const canReport = !!myId && todayET() >= w.play_date;
    const editing = state.scoreDraft && state.scoreDraft.week_no === w.week_no && state.scoreDraft.court === court;

    let body;
    if (m) {
      const nowl = m.winner ? '' : ' <span class="small-text">(no two-set winner — win bonus split, no W/L)</span>';
      body = `<div class="wl-matchup">
          <span class="wl-team${m.winner === 'a' ? ' won' : ''}">${teamNames(m.team_a)}</span><span class="wl-pts">${fmt1(m.pts_a)}</span>
          <span class="wl-team${m.winner === 'b' ? ' won' : ''}">${teamNames(m.team_b)}</span><span class="wl-pts">${fmt1(m.pts_b)}</span>
        </div>
        <div class="wl-score-line">${esc(WL.scoreText(m))} <span class="small-text">· games ${m.games_a}-${m.games_b} in sets 1–2</span>${nowl}</div>`;
      if (commish) {
        body += parLine(snap);
        body += `<div class="wl-audit">Reported by ${esc(firstLast(Number(m.reported_by)))} ${esc(fmtStamp(m.reported_at))}${m.last_edited_by ? ` · last edited by ${esc(firstLast(Number(m.last_edited_by)))} ${esc(fmtStamp(m.last_edited_at))}` : ''}</div>`;
        if (live && !sameTeams(m, live.a, live.b)) {
          body += `<div class="wl-audit">⚠ The lineup changed after this score was reported; the score keeps the original players and par. Clear the score to re-report with the new lineup.</div>`;
        }
      }
    } else if (live) {
      body = `<div class="wl-matchup">
          <span class="wl-team">${teamNames(live.a)}</span><span></span>
          <span class="wl-team">${teamNames(live.b)}</span><span></span>
        </div><div class="wl-score-line small-text">Not reported yet.</div>`;
      if (commish) body += parLine(snap);
    } else {
      body = '<div class="small-text">This court\'s lineup isn\'t set.</div>';
    }

    const actions = [];
    if (!editing && (m || live) && canReport) {
      actions.push(`<button type="button" class="${m ? 'wl-btn-secondary' : 'wl-btn'}" data-action="score-edit" data-week="${w.week_no}" data-court="${court}">${m ? 'Edit score' : 'Report score'}</button>`);
    }
    if (m && commish && !editing) {
      actions.push(`<button type="button" class="wl-btn-danger" data-action="admin-clear-score" data-week="${w.week_no}" data-court="${court}">Clear score</button>`);
    }

    return `<div class="wl-court">
      <div class="wl-court-title">Court ${court}</div>
      ${body}
      ${actions.length ? `<div class="wl-row wl-court-actions">${actions.join('')}</div>` : ''}
      ${editing ? renderScoreEditor(m ? { a: m.team_a, b: m.team_b } : live) : ''}
    </div>`;
  }

  function renderScoreEditor(teams) {
    const d = state.scoreDraft;
    const v = (k) => (d[k] ?? '') === '' ? '' : d[k];
    return `<form class="wl-editor" data-form="score">
      <div class="wl-score-teams">Team 1: ${teamNames(teams.a)} &nbsp;·&nbsp; Team 2: ${teamNames(teams.b)}</div>
      <div class="wl-score-grid">
        <span></span><label>Team 1</label><span></span><label>Team 2</label>
        <label for="wl-s1a">Set 1</label><input id="wl-s1a" name="s1a" type="number" min="0" inputmode="numeric" value="${v('s1a')}" required>
        <span class="wl-dash">–</span><input name="s1b" type="number" min="0" inputmode="numeric" value="${v('s1b')}" required aria-label="Set 1 team 2">
        <label for="wl-s2a">Set 2</label><input id="wl-s2a" name="s2a" type="number" min="0" inputmode="numeric" value="${v('s2a')}">
        <span class="wl-dash">–</span><input name="s2b" type="number" min="0" inputmode="numeric" value="${v('s2b')}" aria-label="Set 2 team 2">
        <div class="wl-third-format" data-third hidden>
          <select name="third_format" aria-label="Third set format">
            <option value="mtb"${d.third_format !== 'set' ? ' selected' : ''}>Third: 10-point match tiebreak</option>
            <option value="set"${d.third_format === 'set' ? ' selected' : ''}>Third: full set</option>
          </select>
        </div>
        <label for="wl-s3a" data-third hidden>Third</label><input id="wl-s3a" name="s3a" type="number" min="0" inputmode="numeric" value="${v('s3a')}" data-third hidden>
        <span class="wl-dash" data-third hidden>–</span><input name="s3b" type="number" min="0" inputmode="numeric" value="${v('s3b')}" data-third hidden aria-label="Third team 2">
      </div>
      <p class="small-text">Enter the games actually played — a set cut short by the clock counts as-is. Set 1 is required; leave later sets blank if they weren't played. The third set only decides the win; its games don't count toward the points split.</p>
      <div class="wl-preview" data-preview></div>
      <div class="wl-row" style="margin-top:10px;">
        <button type="submit" class="wl-btn">Save score</button>
        <button type="button" class="wl-btn-secondary" data-action="score-cancel">Cancel</button>
      </div>
    </form>`;
  }

  // Read the score form → numbers (null for blank, NaN for invalid).
  function readScoreForm(form) {
    const val = (name) => {
      const raw = form.elements[name].value.trim();
      if (raw === '') return null;
      const n = Number(raw);
      return Number.isInteger(n) && n >= 0 ? n : NaN;
    };
    const vals = {
      s1a: val('s1a'), s1b: val('s1b'), s2a: val('s2a'), s2b: val('s2b'),
      s3a: val('s3a'), s3b: val('s3b'), third_format: form.elements.third_format.value
    };
    const split = vals.s1a != null && vals.s1b != null && vals.s2a != null && vals.s2b != null &&
      Math.sign(vals.s1a - vals.s1b) * Math.sign(vals.s2a - vals.s2b) === -1;
    return { vals, split };
  }

  function updateScorePreview(form) {
    const { vals, split } = readScoreForm(form);
    Object.assign(state.scoreDraft, vals);
    form.querySelectorAll('[data-third]').forEach((el) => { el.hidden = !split; });
    const out = form.querySelector('[data-preview]');
    if (Object.values(vals).some((x) => Number.isNaN(x))) { out.textContent = 'Scores must be whole numbers, 0 or more.'; return; }
    if (vals.s1a == null || vals.s1b == null) { out.textContent = ''; return; }
    const ga = vals.s1a + (vals.s2a ?? 0), gb = vals.s1b + (vals.s2b ?? 0);
    out.innerHTML = `Games in sets 1–2: Team 1 <strong>${ga}</strong> – Team 2 <strong>${gb}</strong>.
      <span class="small-text">Points are worked out when you save.</span>`;
  }

  function renderLineupEditor(w) {
    const d = state.lineupDraft;
    const list = listFor(w);
    const playingIds = list.playing.map((e) => e.player_id);
    const altIds = list.alternates.map((e) => e.player_id);
    const others = [...state.roster.keys()].map(Number).filter((p) => !playingIds.includes(p) && !altIds.includes(p))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const used = Object.values(d.slots).filter(Boolean);
    const k = Number(state.season.rating_factor);

    const opts = (sel) => {
      const o = (p) => {
        const r = ratingOf(p);
        return `<option value="${p}"${p === sel ? ' selected' : ''}>${esc(nameOf(p))} (${r == null ? 'no rating' : r.toFixed(2)})${p !== sel && used.includes(p) ? ' — used' : ''}</option>`;
      };
      return `<option value="">—</option>
        <optgroup label="Playing">${playingIds.map(o).join('')}</optgroup>
        ${altIds.length ? `<optgroup label="Alternates">${altIds.map(o).join('')}</optgroup>` : ''}
        <optgroup label="Rest of roster">${others.map(o).join('')}</optgroup>`;
    };

    // Validation
    const errors = [];
    const warnings = [];
    const total = w.courts * 4;
    const filled = used.length;
    if (!state.priv) errors.push('Commissioner data (ratings) didn\'t load. Lock and unlock commissioner tools, then try again.');
    if (filled < total) errors.push(`Fill every slot (${filled} of ${total} filled).`);
    const dupes = [...new Set(used.filter((p, i) => used.indexOf(p) !== i))];
    if (dupes.length) errors.push(`Used more than once: ${dupes.map(nameOf).join(', ')}.`);
    if (w.anchor_id && !used.includes(w.anchor_id)) errors.push(`${nameOf(w.anchor_id)} is this week's must-attend player and must be in the lineup.`);
    const unrated = [...new Set(used.filter((p) => ratingOf(p) == null))];
    if (state.priv && unrated.length) errors.push(`No league rating set for ${unrated.map(nameOf).join(', ')} (Rules & Scoring → Ratings).`);
    const offList = used.filter((p) => !playingIds.includes(p));
    if (offList.length) warnings.push(`Not on this week's playing list: ${[...new Set(offList)].map(nameOf).join(', ')}.`);

    let courtsHtml = '';
    for (let c = 1; c <= w.courts; c++) {
      const team = (t) => [1, 2].map((s) => d.slots[`${c}${t}${s}`]).filter(Boolean);
      const ta = team('a'), tb = team('b');
      const full = ta.length === 2 && tb.length === 2;
      const ra = full ? WL.teamRating(ta, ratingOf) : null;
      const rb = full ? WL.teamRating(tb, ratingOf) : null;
      const p = ra != null && rb != null ? WL.par(ra, rb, k) : null;
      const snap = state.priv?.snap.get(`${w.week_no}-${c}`);
      const frozen = snap && snap.par_a != null && full && (sameTeams(snap, ta, tb) || sameTeams(snap, tb, ta));
      let parA = p, parB = p == null ? null : 1 - p;
      if (frozen) {
        const flipped = !sameTeams(snap, ta, tb);
        parA = Number(flipped ? snap.par_b : snap.par_a);
        parB = Number(flipped ? snap.par_a : snap.par_b);
      }
      if (parA != null && Math.max(parA, parB) > PAR_WARN) {
        warnings.push(`Court ${c}: par ${pct(parA)} / ${pct(parB)}. Consider swapping partners to even it out.`);
      }
      const scored = !!matchFor(w.week_no, c);
      const sel = (t, s) => `<select data-action="lineup-slot" data-slot="${c}${t}${s}" aria-label="Court ${c} team ${t === 'a' ? 1 : 2} player ${s}">${opts(d.slots[`${c}${t}${s}`] || null)}</select>`;
      courtsHtml += `<div class="wl-lineup-court">
        <div class="wl-court-title">Court ${c}${scored ? ' · score already reported (keeps its own par)' : ''}</div>
        <div class="wl-lineup-grid">
          <div class="wl-lineup-team">${sel('a', 1)}${sel('a', 2)}<span class="wl-lineup-level">Team 1 rating ${fmt2(ra)}</span></div>
          <div class="wl-lineup-team">${sel('b', 1)}${sel('b', 2)}<span class="wl-lineup-level">Team 2 rating ${fmt2(rb)}</span></div>
        </div>
        <div class="wl-lineup-level"><strong>Par ${pct(parA)} / ${pct(parB)}</strong>${frozen ? ' · locked from the last save' : ''}</div>
      </div>`;
    }

    return `<div class="wl-editor">
      <div class="wl-row" style="margin-bottom:10px;">
        <button type="button" class="wl-btn-secondary" data-action="lineup-fill">Fill from list order</button>
        <button type="button" class="wl-btn-secondary" data-action="lineup-clear">Clear</button>
      </div>
      ${courtsHtml}
      ${errors.length ? `<ul class="wl-errors">${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
      ${warnings.length ? `<ul class="wl-warnings">${warnings.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
      <p class="small-text">Par is locked for each court when you save. Re-saving the same pairs keeps their par even if a rating has changed since.</p>
      <div class="wl-row">
        <button type="button" class="wl-btn" data-action="lineup-save"${errors.length ? ' disabled' : ''}>Save lineup</button>
        <button type="button" class="wl-btn-secondary" data-action="lineup-cancel">Cancel</button>
      </div>
    </div>`;
  }

  function renderSchedule() {
    const commish = isCommish();
    return state.weeks.map((w) => {
      const slots = lineupFor(w.week_no);
      const hasLineup = Object.keys(slots).length > 0;
      const list = listFor(w);
      const editingLineup = commish && state.lineupDraft?.week_no === w.week_no;
      let courts = '';
      if (editingLineup) {
        courts = renderLineupEditor(w);
      } else if (hasLineup || state.matches.some((m) => m.week_no === w.week_no)) {
        for (let c = 1; c <= w.courts; c++) courts += renderCourt(w, c, slots);
      } else {
        courts = `<p class="small-text">Lineup not set yet (${Math.min(list.signedUp, list.openSpots)} of ${list.openSpots} so far).</p>`;
      }
      const lineupBtn = commish && !editingLineup
        ? `<button type="button" class="wl-btn-secondary" data-action="lineup-edit" data-week="${w.week_no}">${hasLineup ? 'Edit lineup' : 'Set lineup'}</button>` : '';
      return `<section class="card" id="week-${w.week_no}">
        <div class="wl-week-head">
          <h3>${weekLabel(w)} · ${esc(fmtDate(w.play_date))}</h3>
          ${!w.counts ? '<span class="wl-tag gold">Bonus — doesn\'t count</span>' : ''}
        </div>
        <p class="small-text">${esc(w.venue)} · ${w.courts} courts${w.anchor_id ? ` · Must-attend: ${esc(nameOf(w.anchor_id))}` : ''}</p>
        ${courts}
        ${lineupBtn ? `<div class="wl-row" style="margin-top:12px;">${lineupBtn}</div>` : ''}
      </section>`;
    }).join('');
  }

  // ── Players ────────────────────────────────────────────────────────────────

  function renderPlayers() {
    const totals = WL.playerTotals(ctx());
    const myId = me();
    const anchorOf = new Map();
    state.weeks.forEach((w) => { if (w.anchor_id) anchorOf.set(w.anchor_id, w.venue); });
    return ['A', 'B', 'C'].map((t) => {
      const rows = [...state.roster.values()].filter((r) => r.tier === t)
        .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99))
        .map((r) => {
          const pid = Number(r.player_id);
          const s = totals.get(pid);
          const tags = [
            anchorOf.has(pid) ? `<span class="wl-tag gold">Must-attend · ${esc(anchorOf.get(pid))}</span>` : '',
            r.is_commissioner ? '<span class="wl-tag">Commissioner</span>' : ''
          ].filter(Boolean).join(' ');
          return `<tr${pid === myId ? ' class="wl-me"' : ''}>
            <td>${esc(nameOf(pid))}${tags ? ` <span class="wl-tags">${tags}</span>` : ''}</td>
            <td class="c-area" title="${esc(r.area || '')}">${areaCellHtml(r.area)}</td>
            <td class="num">${s.mp}</td>
            <td class="num">${s.w}-${s.l}</td>
            <td class="num">${s.mp ? fmt2(s.avg) : '—'}</td></tr>`;
        }).join('');
      return `<section class="card">
        <h3><span class="wl-tier ${t}">${t}</span> Tier ${t}</h3>
        <div class="wl-table-wrap"><table class="wl-table wl-players">
          <thead><tr><th>Player</th><th class="c-area">Area</th><th class="num">MP</th><th class="num">W-L</th><th class="num">Avg</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5">—</td></tr>'}</tbody></table></div>
      </section>`;
    }).join('') + '<p class="small-text">Counted weeks only (not the bonus night).</p>';
  }

  // ── Rules & Scoring (+ commissioner settings) ─────────────────────────────

  function renderRules() {
    const s = state.season;
    const total = Number(s.points_total), bonus = Number(s.win_bonus), pool = total - bonus;
    // Illustration only (the real numbers come from the database): par 60%,
    // team A wins 6-4, 6-3 → 12 of 19 games.
    const exShare = 12 / 19;
    const exPerf = Math.min(Math.max(pool / 2 + pool * (exShare - 0.6), 0), pool);
    const exA = WL.round1(exPerf + bonus);
    let html = `<section class="card">
      <h3>Format</h3>
      <ul>
        <li>Doubles, best of 3 sets, within the ${esc(s.match_time)} court time. If the first two sets are split, the third is either a <strong>10-point match tiebreak</strong> or a <strong>full set</strong> — whatever time allows.</li>
        <li>If time runs out mid-set, report the games actually played. Any whole numbers are fine; a set doesn't have to reach 6.</li>
        <li>The commissioners set the partners and matchups each week from the playing list, aiming for evenly matched courts.</li>
        <li>Anyone on the roster can report or correct a score after match night. Every save is logged with who made it and when.</li>
      </ul>
    </section>
    <section class="card">
      <h3>Scoring</h3>
      <p>Every match is worth <strong>${num(total)} points</strong>, split between the two teams. Both partners get their team's points.</p>
      <ol>
        <li><strong>Par.</strong> Each player has a league rating (kept private by the commissioners). From the two teams' average ratings, the league works out
          <em>par</em>: the share of games each team would be expected to win. Even teams have a par of 50% each; a stronger team might have 62% vs 38%.
          Par is fixed when the lineup is posted.</li>
        <li><strong>Performance (${num(pool)} points).</strong> Count each team's games in <strong>sets 1 and 2 only</strong>. A team that wins exactly its par share of those games gets half (${num(pool / 2)}).
          Every percentage point above par is worth ${num(pool / 100)} more, and below par ${num(pool / 100)} less, from 0 up to ${num(pool)}.</li>
        <li><strong>Win bonus (${num(bonus)} points).</strong> The team that wins two sets gets all ${num(bonus)} — the third set or match tiebreak decides it if needed, but its games don't count toward performance.
          If there's no two-set winner (time ran out at one set all, or the match stopped before a set was finished), each team gets ${num(bonus / 2)} and the match counts as played but not as a win or a loss.</li>
        <li><strong>Total.</strong> Performance plus win bonus, rounded to 1 decimal. The other team gets the rest, so every match adds up to exactly ${num(total)}.</li>
      </ol>
      <p class="wl-note"><strong>Example.</strong> Your team's par is 60%. You win 6-4, 6-3: that's 12 of 19 games, or 63%.
        Performance: ${num(pool / 2)} + ${num(pool)} × (63% − 60%) = ${fmt1(exPerf)}. Plus the ${num(bonus)}-point win bonus = <strong>${fmt1(exA)}</strong>;
        the other team gets <strong>${fmt1(WL.round1(total - exA))}</strong>.</p>
      <p class="small-text">A set counts as won at 6 games with a 2-game lead, or 7-6. A match tiebreak counts as won at 10 points with a 2-point lead.</p>
      <h3>Standings</h3>
      <p>Only regular weeks count (not the bonus night). You need <strong>${s.min_matches} matches</strong> to be ranked. Ranked by:</p>
      <ol><li>Average points per match</li><li>Total points</li><li>Matches won</li><li>Share of games won (sets 1 and 2)</li><li>Matches played</li><li>Roster rank</li></ol>
    </section>`;

    if (isCommish()) html += renderSettings();
    return html;
  }

  function renderSettings() {
    const s = state.season;
    const weekRows = state.weeks.map((w) => {
      if (state.editingWeek !== w.week_no) {
        return `<tr><td>${w.week_no === 0 ? 'Bonus' : w.week_no}</td><td>${esc(fmtDate(w.play_date))}</td><td>${esc(w.venue)}</td>
          <td>${w.anchor_id ? esc(nameOf(w.anchor_id)) : '—'}</td>
          <td>${esc(fmtStamp(w.opens_at))}</td><td>${esc(fmtStamp(w.closes_at))}</td><td>${w.counts ? 'Yes' : 'No'}</td>
          <td><button type="button" class="wl-btn-secondary" data-action="week-edit" data-week="${w.week_no}">Edit</button></td></tr>`;
      }
      return `<tr class="wl-week-edit"><td>${w.week_no === 0 ? 'Bonus' : w.week_no}</td>
        <td><input type="date" name="play_date" value="${w.play_date}" form="wl-week-form"></td>
        <td><input type="text" name="venue" value="${esc(w.venue)}" list="wl-venues" form="wl-week-form"></td>
        <td><select name="anchor" form="wl-week-form"><option value="">None</option>${rosterOptions(w.anchor_id)}</select></td>
        <td><input type="datetime-local" name="opens" value="${WL.zonedLocalInput(new Date(w.opens_at), tz())}" form="wl-week-form"></td>
        <td><input type="datetime-local" name="closes" value="${WL.zonedLocalInput(new Date(w.closes_at), tz())}" form="wl-week-form"></td>
        <td><input type="checkbox" name="counts" ${w.counts ? 'checked' : ''} form="wl-week-form" aria-label="Counts toward standings"></td>
        <td><div class="wl-row"><button type="submit" class="wl-btn" form="wl-week-form">Save</button>
          <button type="button" class="wl-btn-secondary" data-action="week-cancel">Cancel</button></div></td></tr>`;
    }).join('');

    const venueNames = [...new Set([...state.weeks.map((w) => w.venue), ...state.venues.map((v) => v.name)])];
    const venueRows = venueNames.map((n, i) => {
      const v = state.venues.find((x) => x.name === n);
      return `<tr><td>${esc(n)}</td>
        <td><input type="text" id="wl-venue-${i}" data-venue="${esc(n)}" value="${esc(v?.location || '')}" placeholder="Name, street address" style="margin:0;"></td>
        <td><button type="button" class="wl-btn-secondary" data-action="save-venue" data-index="${i}">Save</button></td></tr>`;
    }).join('');

    const ratingRows = [...state.roster.values()]
      .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99))
      .map((r) => {
        const pid = Number(r.player_id);
        const rating = ratingOf(pid);
        return `<tr><td>${esc(nameOf(pid))} ${tierBadge(pid)}</td>
          <td><input type="number" id="wl-rating-${pid}" step="0.01" min="0.01" max="10" value="${rating == null ? '' : rating}" style="margin:0;max-width:110px;"></td>
          <td><button type="button" class="wl-btn-secondary" data-action="save-rating" data-player="${pid}">Save</button></td></tr>`;
      }).join('');

    return `<section class="card">
      <h3>Commissioner settings</h3>
      <form data-form="season">
        <div class="wl-form-grid">
          <div><label for="wl-set-name">Season name</label><input id="wl-set-name" name="name" value="${esc(s.name)}" required></div>
          <div><label for="wl-set-start">Match starts (Eastern)</label><input id="wl-set-start" name="match_start" type="time" value="${hhmm(s.match_start)}" required></div>
          <div><label for="wl-set-end">Match ends (Eastern)</label><input id="wl-set-end" name="match_end" type="time" value="${hhmm(s.match_end)}" required></div>
          <div><label for="wl-set-pts">Points per match</label><input id="wl-set-pts" name="points_total" type="number" step="any" min="1" value="${s.points_total}" required></div>
          <div><label for="wl-set-bonus">Win bonus</label><input id="wl-set-bonus" name="win_bonus" type="number" step="any" min="0" value="${s.win_bonus}" required></div>
          <div><label for="wl-set-k">Rating factor (k)</label><input id="wl-set-k" name="rating_factor" type="number" step="any" min="0.01" value="${s.rating_factor}" required></div>
          <div><label for="wl-set-min">Matches to be ranked</label><input id="wl-set-min" name="min_matches" type="number" min="1" step="1" value="${s.min_matches}" required></div>
        </div>
        <p class="small-text">Points per match, win bonus and minimum matches apply to every match, including ones already played. The rating factor only affects lineups saved after you change it — each match keeps the par it was given.</p>
        <button type="submit" class="wl-btn">Save settings</button>
      </form>
    </section>
    <section class="card">
      <h3>Ratings</h3>
      <p class="small-text">Private: only commissioners can see these. Changing a rating doesn't change the par of matches already lined up or played.</p>
      <div class="wl-table-wrap"><table class="wl-table narrow">
        <thead><tr><th>Player</th><th>League rating</th><th></th></tr></thead>
        <tbody>${ratingRows}</tbody></table></div>
    </section>
    <section class="card">
      <h3>Venues</h3>
      <p class="small-text">Used as the location on players' calendar events.</p>
      <div class="wl-table-wrap"><table class="wl-table">
        <thead><tr><th>Venue</th><th>Calendar location</th><th></th></tr></thead>
        <tbody>${venueRows}</tbody></table></div>
    </section>
    <section class="card">
      <h3>Weeks</h3>
      <p class="small-text">Times are Eastern wall-clock times; daylight saving is handled automatically. Must-attend, venue and sign-up windows are data — change them here, no code deploy needed.</p>
      <form id="wl-week-form" data-form="week"></form>
      <datalist id="wl-venues">${venueNames.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
      <div class="wl-table-wrap"><table class="wl-table" style="min-width:860px;">
        <thead><tr><th>Week</th><th>Date</th><th>Venue</th><th>Must-attend</th><th>Opens</th><th>Closes</th><th>Counts</th><th></th></tr></thead>
        <tbody>${weekRows}</tbody></table></div>
      <p class="small-text">Courts are set per week on the Sign up tab; lineups on the Schedule tab.</p>
    </section>`;
  }

  // ── Ratings-calibration report (commissioners) ────────────────────────────

  function calibrationRows() {
    return WL.calibration(ctx(), state.priv, { includeBonus: state.includeBonus });
  }

  function renderCalibration() {
    const rows = calibrationRows();
    const signedPct = (x) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`);
    return `<section class="card">
      <h3>Ratings calibration report</h3>
      <p class="wl-note">Read-only report for the manual 2027 ladder rating review. Nothing here writes to ladder ratings or points.</p>
      ${state.priv ? '' : '<p class="wl-note warn">Ratings and par didn\'t load — lock and unlock commissioner tools.</p>'}
      <div class="wl-row">
        <label class="wl-row" style="margin:0;font-weight:600;"><input type="checkbox" data-action="toggle-bonus" ${state.includeBonus ? 'checked' : ''} style="width:auto;margin:0;"> Include bonus night</label>
        <button type="button" class="wl-btn" data-action="download-csv">Download CSV</button>
      </div>
      <div class="wl-table-wrap"><table class="wl-table" style="min-width:920px;">
        <thead><tr><th>Player</th><th>Tier</th><th class="num">Rating</th><th class="num">MP</th><th class="num">W-L</th><th class="num">No W/L</th>
          <th class="num" title="Sets 1 and 2">Games W-L</th><th class="num">Game %</th><th class="num">Avg pts</th>
          <th class="num" title="Average rating of the player's own team (frozen at lineup)">Team rtg</th>
          <th class="num" title="Average rating of the opposing team (frozen at lineup)">Opp rtg</th>
          <th class="num" title="Average par">Avg par</th>
          <th class="num" title="Average of (share of games won − par), in percentage points">vs par</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${esc(r.name)}</td><td>${tierBadge(r.player_id)}</td><td class="num">${fmt2(r.rating)}</td>
          <td class="num">${r.mp}</td><td class="num">${r.w}-${r.l}</td><td class="num">${r.undecided}</td>
          <td class="num">${r.gw}-${r.gl}</td><td class="num">${pct(r.game_share)}</td>
          <td class="num">${fmt2(r.avg_points)}</td><td class="num">${fmt2(r.avg_team_rating)}</td><td class="num">${fmt2(r.avg_opp_rating)}</td>
          <td class="num">${pct(r.avg_par)}</td><td class="num">${signedPct(r.share_vs_par)}</td>
        </tr>`).join('')}</tbody></table></div>
      <p class="small-text">"vs par" is how many percentage points more (or fewer) of the games in sets 1–2 a player's teams won than par predicted. Consistently positive suggests the rating is too low; negative, too high.</p>
    </section>`;
  }

  function downloadCsv() {
    const csv = WL.toCsv(calibrationRows());
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.season.name.replace(/[^\w]+/g, '-').toLowerCase()}-calibration${state.includeBonus ? '-with-bonus' : ''}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  function setTab(tab) {
    state.tab = tab;
    state.scoreDraft = null;
    state.lineupDraft = null;
    state.editingWeek = null;
    state.calendarPrompt = null;
    history.replaceState(null, '', `${location.pathname}${location.search}#${tab}`);
    render();
    window.scrollTo({ top: 0 });
  }

  function fillLineupFromList(w) {
    const ids = listFor(w).playing.map((e) => e.player_id);
    const slots = {};
    let i = 0;
    for (let c = 1; c <= w.courts; c++) {
      for (const t of ['a', 'b']) for (const s of [1, 2]) slots[`${c}${t}${s}`] = ids[i++] || null;
    }
    return slots;
  }

  async function onClick(e) {
    const el = e.target.closest('[data-action]');
    if (!el || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type === 'checkbox')) return;
    const a = el.dataset.action;
    const week = el.dataset.week != null ? Number(el.dataset.week) : state.weekNo;
    const sid = state.season?.id;

    switch (a) {
      case 'tab': return setTab(el.dataset.tab);
      case 'goto-signup': state.weekNo = week; return setTab('signup');
      case 'change-identity':
        removeItem('local', ML_ID_KEY); removeItem('local', ML_NAME_KEY); lockCommish();
        state.calendarPrompt = null;
        if (typeof window.initMyLadderNav === 'function') window.initMyLadderNav();
        return render();
      case 'commish-show': state.showPasscode = true; render(); return $('wl-identity').querySelector('input')?.focus();
      case 'commish-lock': lockCommish(); state.showPasscode = false; return render();
      case 'signup':
        return act(async () => {
          await rpc('league_sign_up', { p_season: sid, p_week: week, p_player: me() });
          state.calendarPrompt = week;
        }, 'You\'re signed up.');
      case 'withdraw': {
        if (!confirm('Withdraw from this week?')) return;
        const label = week === 0 ? 'the Bonus Night' : `Week ${week}`;
        return act(async () => {
          await rpc('league_withdraw', { p_season: sid, p_week: week, p_player: me() });
          state.calendarPrompt = null;
        }, `You've withdrawn from ${label}. If you added it to your calendar, delete it there too.`);
      }
      case 'calendar-dismiss': state.calendarPrompt = null; return render();
      case 'admin-remove': {
        const pid = Number(el.dataset.player);
        if (!confirm(`Remove ${nameOf(pid)} from this week's list?`)) return;
        return act(() => adminRpc('league_admin_remove_signup', { p_week: week, p_player: pid }), `${nameOf(pid)} removed.`);
      }
      case 'admin-courts': {
        const n = Number(el.dataset.courts);
        const w = weekBy(week);
        if (w.courts === n) return;
        if (n < w.courts && state.lineups.some((l) => l.week_no === week && l.court > n)
            && !confirm(`Court ${n + 1}'s lineup will be removed. Continue?`)) return;
        return act(() => adminRpc('league_admin_set_courts', { p_week: week, p_courts: n }), `${weekLabel(w)} now uses ${n} courts.`);
      }
      case 'score-edit': {
        const court = Number(el.dataset.court);
        const m = matchFor(week, court);
        state.lineupDraft = null;
        state.scoreDraft = {
          week_no: week, court,
          s1a: m?.s1a ?? '', s1b: m?.s1b ?? '', s2a: m?.s2a ?? '', s2b: m?.s2b ?? '',
          s3a: m?.s3a ?? '', s3b: m?.s3b ?? '', third_format: m?.third_format || 'mtb'
        };
        render();
        const form = $('wl-panel').querySelector('form[data-form="score"]');
        if (form) { updateScorePreview(form); form.elements.s1a.focus(); }
        return;
      }
      case 'score-cancel': state.scoreDraft = null; return render();
      case 'admin-clear-score': {
        const court = Number(el.dataset.court);
        if (!confirm(`Clear the score on court ${court}? Anyone can then re-report it from the current lineup.`)) return;
        return act(() => adminRpc('league_admin_clear_score', { p_week: week, p_court: court }), 'Score cleared.');
      }
      case 'lineup-edit': {
        const existing = lineupFor(week);
        state.scoreDraft = null;
        state.lineupDraft = { week_no: week, slots: Object.keys(existing).length ? existing : {} };
        return render();
      }
      case 'lineup-fill': state.lineupDraft.slots = fillLineupFromList(weekBy(state.lineupDraft.week_no)); return render();
      case 'lineup-clear': state.lineupDraft.slots = {}; return render();
      case 'lineup-cancel': state.lineupDraft = null; return render();
      case 'lineup-save': {
        const d = state.lineupDraft;
        const w = weekBy(d.week_no);
        const lineup = [];
        for (let c = 1; c <= w.courts; c++) for (const t of ['a', 'b']) for (const s of [1, 2]) {
          lineup.push({ court: c, team: t, slot: s, player_id: d.slots[`${c}${t}${s}`] || null });
        }
        return act(async () => {
          await adminRpc('league_admin_save_lineup', { p_week: d.week_no, p_lineup: lineup });
          state.lineupDraft = null;
        }, 'Lineup saved.');
      }
      case 'save-rating': {
        const pid = Number(el.dataset.player);
        const val = Number($(`wl-rating-${pid}`).value);
        return act(() => adminRpc('league_admin_set_rating', { p_player: pid, p_rating: val }), `${nameOf(pid)}'s rating saved.`);
      }
      case 'save-venue': {
        const input = $(`wl-venue-${el.dataset.index}`);
        return act(() => adminRpc('league_admin_set_venue', { p_name: input.dataset.venue, p_location: input.value }), `${input.dataset.venue} location saved.`);
      }
      case 'week-edit': state.editingWeek = week; return render();
      case 'week-cancel': state.editingWeek = null; return render();
      case 'download-csv': return downloadCsv();
    }
  }

  function onChange(e) {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    switch (el.dataset.action) {
      case 'pick-identity':
        if (el.value) { setIdentity(Number(el.value)); render(); }
        return;
      case 'pick-week':
        state.weekNo = Number(el.value);
        state.calendarPrompt = null;
        return render();
      case 'lineup-slot':
        state.lineupDraft.slots[el.dataset.slot] = el.value ? Number(el.value) : null;
        return render();
      case 'toggle-bonus':
        state.includeBonus = el.checked;
        return render();
    }
  }

  function onInput(e) {
    const form = e.target.closest('form[data-form="score"]');
    if (form) updateScorePreview(form);
  }

  async function onSubmit(e) {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    const sid = state.season.id;
    const f = form.elements;

    switch (form.dataset.form) {
      case 'commish-unlock': {
        const passcode = f.passcode.value;
        const pid = me();
        try {
          await rpc('league_admin_verify', { p_season: sid, p_actor: pid, p_passcode: passcode });
          setItem('session', COMMISH_KEY, JSON.stringify({ pid, passcode }));
          state.showPasscode = false;
          await loadPrivate();
          flash('Commissioner tools unlocked.');
        } catch (err) {
          flash(err.message, true);
        }
        return render();
      }
      case 'admin-add': {
        const pid = Number(f.player.value);
        if (!pid) return;
        return act(() => adminRpc('league_admin_add_signup', { p_week: state.weekNo, p_player: pid }), `${nameOf(pid)} added.`);
      }
      case 'score': {
        const { vals, split } = readScoreForm(form);
        if (Object.values(vals).some((x) => Number.isNaN(x))) return flash('Scores must be whole numbers, 0 or more.', true);
        const d = state.scoreDraft;
        return act(async () => {
          await rpc('league_report_score', {
            p_season: sid, p_week: d.week_no, p_court: d.court, p_reporter: me(),
            p_s1a: vals.s1a, p_s1b: vals.s1b, p_s2a: vals.s2a, p_s2b: vals.s2b,
            p_s3a: split ? vals.s3a : null, p_s3b: split ? vals.s3b : null,
            p_third_format: split && vals.s3a != null ? vals.third_format : null
          });
          state.scoreDraft = null;
        }, 'Score saved.');
      }
      case 'season':
        return act(() => adminRpc('league_admin_update_season', {
          p_name: f.name.value, p_match_start: f.match_start.value, p_match_end: f.match_end.value,
          p_points_total: Number(f.points_total.value), p_win_bonus: Number(f.win_bonus.value),
          p_rating_factor: Number(f.rating_factor.value), p_min_matches: Number(f.min_matches.value)
        }), 'Settings saved.');
      case 'week': {
        const no = state.editingWeek;
        const val = (n) => document.querySelector(`[form="wl-week-form"][name="${n}"]`);
        return act(async () => {
          await adminRpc('league_admin_update_week', {
            p_week: no, p_play_date: val('play_date').value, p_venue: val('venue').value,
            p_anchor: val('anchor').value ? Number(val('anchor').value) : null,
            p_opens_local: val('opens').value, p_closes_local: val('closes').value,
            p_counts: val('counts').checked
          });
          state.editingWeek = null;
        }, `Week ${no === 0 ? '(bonus)' : no} saved.`);
      }
    }
  }

  // ── Boot ───────────────────────────────────────────────────────────────────

  function editing() {
    return !!(state.scoreDraft || state.lineupDraft || state.editingWeek != null || state.showPasscode
      || document.querySelector('#wl-panel details[open]')
      || (state.tab === 'rules' && document.activeElement?.closest?.('#wl-panel input')));
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const hash = location.hash.replace('#', '');
    if (TABS.some(([k]) => k === hash)) state.tab = hash;

    const panelRoot = $('winter-league');
    panelRoot.addEventListener('click', onClick);
    panelRoot.addEventListener('change', onChange);
    panelRoot.addEventListener('input', onInput);
    panelRoot.addEventListener('submit', onSubmit);

    // Tab links / back button change only the hash.
    window.addEventListener('hashchange', () => {
      const h = location.hash.replace('#', '');
      if (h !== state.tab && TABS.some(([k]) => k === h) && state.loaded) setTab(h);
    });

    // If someone picks a player through the site-wide My Ladder menu, follow it.
    document.addEventListener('click', (e) => {
      if (e.target.closest('.myl-player-btn')) setTimeout(() => { state.calendarPrompt = null; reload(); }, 0);
    });

    try {
      await load();
      render();
    } catch (e) {
      $('wl-subtitle').textContent = '';
      $('wl-panel').innerHTML = `<section class="card"><p class="form-error">Couldn't load the league: ${esc(e.message || e)}</p></section>`;
      return;
    }

    // Keep open/closed states current; refetch when the tab comes back.
    setInterval(() => {
      state.now = new Date();
      if (!editing() && !busy) render();
    }, 60000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - state.lastLoad > 60000 && !editing()) reload();
    });
  });
})();
