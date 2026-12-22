/* =============================================================================
   Find a Match — availability board, my availability, book a court.

   Needs supabase/availability.sql. Reads tables directly; every change goes
   through a database function that re-checks it. Uses supabaseClient,
   escapeHtml, formatDisplayRating and the My Ladder pick from app.js.
   Contact details are never loaded here: names link to the Directory.
   ============================================================================= */
(function () {
  const core = window.AvailabilityCore;
  const db = supabaseClient;
  const esc = escapeHtml;
  const WEEKS_AHEAD = 4;
  const NAMES_PER_CELL = 3;

  const today = core.todayEastern();
  const thisMonday = core.mondayOf(today);
  const state = {
    weekOffset: 0,
    day: 0,              // 0 = whole week, otherwise 1 (Mon) to 7 (Sun)
    editingCourts: false,
    players: [], weekly: [], exceptions: [], courts: null, isCommissioner: false
  };
  const $ = (id) => document.getElementById(id);
  const directoryLink = (id) => `contacts.html?player=${encodeURIComponent(id)}`;

  function dateLabel(date, options) {
    return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...options });
  }
  const shortDate = (date) => dateLabel(date, { month: "short", day: "numeric" });

  function shortName(name) {
    const parts = name.trim().split(/\s+/);
    return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
  }

  /* ── Data ─────────────────────────────────────────────────────────────── */

  // The API returns at most 1,000 rows at a time.
  async function fetchAll(build) {
    const rows = [];
    for (;;) {
      const { data, error } = await build().order("id").range(rows.length, rows.length + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  }

  async function loadAvailability() {
    [state.weekly, state.exceptions] = await Promise.all([
      fetchAll(() => db.from("player_availability").select("*")),
      fetchAll(() => db.from("player_availability_exceptions").select("*").gte("on_date", thisMonday))
    ]);
  }

  async function loadCourts() {
    const { data, error } = await db.from("court_settings").select("booking_url, courts").maybeSingle();
    if (error) throw error;
    state.courts = data || { booking_url: null, courts: [] };
  }

  // Only decides whether the Edit button shows; the database checks for real.
  async function loadCommissioner() {
    const me = getMyLadderPlayer();
    state.isCommissioner = false;
    if (!me) return;
    const { data } = await db.from("league_roster_public")
      .select("player_id").eq("player_id", me.id).eq("is_commissioner", true).limit(1);
    state.isCommissioner = Boolean(data?.length);
  }

  let flashTimer;
  function flash(message, isError = false) {
    const el = $("fm-flash");
    el.textContent = message;
    el.classList.toggle("error", isError);
    el.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }

  // Runs a database change; true if it was saved.
  async function save(fn, args, doneMessage) {
    const { error } = await db.rpc(fn, args);
    if (error) {
      console.error(`${fn} failed:`, error);
      // P0001 = a message written for players in availability.sql.
      flash(error.code === "P0001" ? error.message : "That didn't save. Please try again.", true);
      return false;
    }
    flash(doneMessage);
    return true;
  }

  /* ── Board ────────────────────────────────────────────────────────────── */

  function renderBoard() {
    const monday = core.addDays(thisMonday, state.weekOffset * 7);
    const week = core.buildWeek(state.players, state.weekly, state.exceptions, monday);
    const dates = Object.keys(week);

    $("fm-week-label").textContent = `${shortDate(dates[0])} – ${shortDate(dates[6])}`;
    $("fm-prev").disabled = state.weekOffset === 0;
    $("fm-next").disabled = state.weekOffset === WEEKS_AHEAD;
    $("fm-days").innerHTML = ["All", ...core.DAYS].map((label, day) => `
      <button type="button" class="filter-chip ${state.day === day ? "active" : ""}"
        data-day="${day}" aria-pressed="${state.day === day}">${label}</button>`).join("");

    $("fm-board").innerHTML = state.day
      ? dayView(dates[state.day - 1], week[dates[state.day - 1]])
      : weekView(dates, week);
  }

  function weekView(dates, week) {
    const isEmpty = dates.every((d) => d < today || week[d].every((cell) => !cell.length));
    return `
      <div class="table-wrap">
        <table class="fm-grid">
          <thead><tr>
            <th scope="col"><span class="sr-only">Time</span></th>
            ${dates.map((d, i) => `<th scope="col" class="${d === today ? "fm-today" : ""}">${core.DAYS[i]}<span>${Number(d.slice(8))}</span></th>`).join("")}
          </tr></thead>
          <tbody>
            ${core.BLOCKS.map((block, b) => `<tr>
              <th scope="row">${block.name}<span>${block.label}</span></th>
              ${dates.map((d, i) => weekCell(d < today ? null : week[d][b], i + 1, block)).join("")}
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
      <p class="small-text fm-hint">${isEmpty
        ? `No one has added times for this week yet. <a href="#my-availability">Be the first</a>.`
        : "Pick a day to see everyone's exact times."}</p>`;
  }

  function weekCell(entries, day, block) {
    if (!entries) return `<td class="fm-past"></td>`;
    if (!entries.length) return "<td></td>";
    const n = entries.length;
    const heat = n >= 6 ? 3 : n >= 3 ? 2 : 1;
    const more = n - NAMES_PER_CELL;
    return `<td class="fm-heat-${heat}">
      <button type="button" class="fm-count" data-day="${day}"
        aria-label="${n} free ${core.DAYS_LONG[day - 1]} ${block.name.toLowerCase()}. Show the day.">${n}</button>
      <div class="fm-names">
        ${entries.slice(0, NAMES_PER_CELL).map(({ player, times }) =>
          `<a href="${directoryLink(player.id)}" title="${esc(player.name)}, ${timesText(times)}">${esc(shortName(player.name))}</a>`).join("")}
        ${more > 0 ? `<button type="button" class="fm-more" data-day="${day}">+${more} more</button>` : ""}
      </div>
    </td>`;
  }

  function timesText(times) {
    return times.map((t) => core.formatRange(t.start, t.end)).join(", ");
  }

  function dayView(date, blocks) {
    const title = `<h3 class="fm-day-title">${dateLabel(date, { weekday: "long", month: "long", day: "numeric" })}</h3>`;
    if (date < today) return `${title}<p class="small-text">This day has passed. Try next week.</p>`;
    if (blocks.every((entries) => !entries.length)) {
      return `${title}<p class="small-text">No one is free this day yet. <a href="#my-availability">Add your times</a>.</p>`;
    }
    return title + blocks.map((entries, b) => !entries.length ? "" : `
      <div class="fm-block">
        <h4>${core.BLOCKS[b].name} <span>${core.BLOCKS[b].label}</span></h4>
        <ul>${entries.map(({ player, times }) => `
          <li>
            <a class="player-link" href="${directoryLink(player.id)}">${esc(player.name)}</a>
            <span class="fm-rating" title="Rating">${formatDisplayRating(player.display_rating)}</span>
            <span class="fm-times">${timesText(times)}</span>
          </li>`).join("")}</ul>
      </div>`).join("");
  }

  /* ── My availability ──────────────────────────────────────────────────── */

  function timeSelect(name, label, from, to, selected) {
    let options = "";
    for (let m = from; m <= to; m += 30) {
      options += `<option value="${m}" ${m === selected ? "selected" : ""}>${core.formatTime(m)}</option>`;
    }
    return `<label>${label}<select name="${name}">${options}</select></label>`;
  }
  const timeSelects = () =>
    timeSelect("start", "From", core.FIRST_MIN, core.LAST_MIN - 30, 18 * 60) +
    timeSelect("end", "To", core.FIRST_MIN + 30, core.LAST_MIN, 20 * 60);
  const rowRange = (r) => core.formatRange(core.toMinutes(r.start_time), core.toMinutes(r.end_time));

  function myRow(text, kind, id) {
    return `<li><span>${text}</span>
      <button type="button" class="button-secondary fm-remove" data-remove="${kind}" data-id="${id}" aria-label="Remove ${text}">Remove</button></li>`;
  }

  function renderMine() {
    const me = getMyLadderPlayer();
    if (!me) {
      $("fm-mine").innerHTML = `
        <p>Pick your name so other players can see when you're free.</p>
        <button type="button" id="fm-pick-me">Pick my name</button>`;
      return;
    }
    const mine = (rows) => rows.filter((r) => String(r.player_id) === String(me.id));
    const byStart = (a, b) => String(a.start_time || "").localeCompare(String(b.start_time || ""));
    const weekly = mine(state.weekly).sort((a, b) => a.day_of_week - b.day_of_week || byStart(a, b));
    const changes = mine(state.exceptions).filter((e) => e.on_date >= today)
      .sort((a, b) => a.on_date.localeCompare(b.on_date) || byStart(a, b));

    $("fm-mine").innerHTML = `
      <p class="small-text">Showing times for <strong>${esc(me.name)}</strong>. Not you? <button type="button" class="fm-link" id="fm-pick-me">Switch player</button></p>
      <div class="fm-mine-grid">
        <div>
          <h3>Every Week</h3>
          ${weekly.length
            ? `<ul class="fm-list">${weekly.map((r) => myRow(`${core.DAYS_LONG[r.day_of_week - 1]}, ${rowRange(r)}`, "weekly", r.id)).join("")}</ul>`
            : `<p class="small-text">No weekly times yet.</p>`}
          <form id="fm-weekly-form" class="fm-form">
            <label>Day<select name="day">${core.DAYS_LONG.map((d, i) => `<option value="${i + 1}">${d}</option>`).join("")}</select></label>
            ${timeSelects()}
            <button type="submit">Add weekly time</button>
          </form>
        </div>
        <div>
          <h3>One-Time Changes</h3>
          ${changes.length
            ? `<ul class="fm-list">${changes.map((r) => myRow(
                `${dateLabel(r.on_date, { weekday: "short", month: "short", day: "numeric" })}: ${r.kind === "extra" ? "also free" : "not available"} ${r.start_time ? rowRange(r) : "all day"}`,
                "exception", r.id)).join("")}</ul>`
            : `<p class="small-text">Use these when a week is different from usual.</p>`}
          <form id="fm-change-form" class="fm-form">
            <label>Date<input type="date" name="date" min="${today}" max="${core.addDays(today, 90)}" value="${today}" required></label>
            <label>I'm<select name="kind">
              <option value="off-all">not available all day</option>
              <option value="off">not available at…</option>
              <option value="extra">also free at…</option>
            </select></label>
            <div class="fm-change-times" hidden>${timeSelects()}</div>
            <button type="submit">Add change</button>
          </form>
        </div>
      </div>`;
  }

  async function onMineSubmit(event) {
    event.preventDefault();
    const form = event.target;
    const me = getMyLadderPlayer();
    if (!me) return renderMine();
    const f = new FormData(form);
    const start = Number(f.get("start"));
    const end = Number(f.get("end"));
    const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const allDay = f.get("kind") === "off-all";
    if (!allDay && end <= start) return flash("The end time has to be after the start time.", true);

    const button = form.querySelector("[type=submit]");
    button.disabled = true;
    const times = { p_start: allDay ? null : clock(start), p_end: allDay ? null : clock(end) };
    const ok = form.id === "fm-weekly-form"
      ? await save("availability_add_weekly", { p_player: me.id, p_day: Number(f.get("day")), ...times }, "Weekly time added.")
      : await save("availability_add_exception", {
          p_player: me.id, p_date: f.get("date"), p_kind: allDay ? "off" : f.get("kind"), ...times
        }, "One-time change added.");
    button.disabled = false;
    if (ok) await refreshAvailability();
  }

  async function onMineClick(event) {
    if (event.target.closest("#fm-pick-me")) return openMyLadderModal();
    const button = event.target.closest("[data-remove]");
    const me = getMyLadderPlayer();
    if (!button || !me) return;
    button.disabled = true;
    const ok = await save(`availability_remove_${button.dataset.remove}`,
      { p_player: me.id, p_id: Number(button.dataset.id) }, "Removed.");
    button.disabled = false;
    if (ok) await refreshAvailability();
  }

  async function refreshAvailability() {
    try {
      await loadAvailability();
    } catch (error) {
      console.error("Availability refresh failed:", error);
      return flash("Saved, but the board couldn't refresh. Reload the page to see it.", true);
    }
    renderBoard();
    renderMine();
  }

  /* ── Book a court ─────────────────────────────────────────────────────── */

  function renderCourts() {
    const { booking_url: url, courts } = state.courts;
    if (state.editingCourts) {
      $("fm-courts").innerHTML = `
        <form id="fm-courts-form" class="fm-courts-form">
          <label>Arlington County booking link
            <input type="url" name="url" value="${esc(url || "")}" placeholder="https://"></label>
          <label>Preferred courts, one per line
            <textarea name="courts" rows="6">${esc(courts.join("\n"))}</textarea></label>
          <label>Commissioner passcode
            <input type="password" name="passcode" autocomplete="current-password" required></label>
          <div><button type="submit">Save</button>
          <button type="button" class="button-secondary" data-courts="cancel">Cancel</button></div>
        </form>`;
      return;
    }
    const safeUrl = /^https?:\/\//i.test(url || "") ? url : null;
    // PLACEHOLDERS: shown until a commissioner fills these in with Edit.
    // Don't hardcode a link or court names here.
    const placeholder = (what) =>
      `<p class="fm-placeholder"><strong>Placeholder:</strong> ${what} A commissioner needs to add this before launch.</p>`;
    $("fm-courts").innerHTML = `
      <p>Courts are reserved through Arlington County, not this site. Agree on a time with your opponent, then book.</p>
      ${safeUrl
        ? `<a class="button" href="${esc(safeUrl)}" target="_blank" rel="noopener">Reserve on the county site ↗</a>`
        : placeholder("the county booking link goes here.")}
      <h3 class="fm-courts-title">Ladder Favorites</h3>
      ${courts.length
        ? `<ul class="fm-courts-list">${courts.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
        : placeholder("the ladder's preferred courts go here.")}
      ${state.isCommissioner ? `<p><button type="button" class="button-secondary" data-courts="edit">Edit link and courts</button></p>` : ""}`;
  }

  async function onCourtsSubmit(event) {
    event.preventDefault();
    const form = event.target;
    const me = getMyLadderPlayer();
    const button = form.querySelector("[type=submit]");
    button.disabled = true;
    const ok = await save("court_settings_save", {
      p_actor: me?.id ?? null,
      p_passcode: form.passcode.value,
      p_booking_url: form.url.value.trim(),
      p_courts: form.courts.value.split("\n")
    }, "Court settings saved.");
    button.disabled = false;
    if (!ok) return;
    state.editingCourts = false;
    try { await loadCourts(); } catch (error) { console.error("Court settings refresh failed:", error); }
    renderCourts();
  }

  /* ── Start ────────────────────────────────────────────────────────────── */

  function bind() {
    const onDay = (event) => {
      const button = event.target.closest("[data-day]");
      if (!button) return;
      state.day = Number(button.dataset.day);
      renderBoard();
      // The tapped button was just redrawn: keep keyboard focus on the filter.
      $("fm-days").querySelector(".active").focus({ preventScroll: true });
    };
    $("fm-days").addEventListener("click", onDay);
    $("fm-board").addEventListener("click", onDay);
    $("fm-prev").addEventListener("click", () => { state.weekOffset -= 1; renderBoard(); });
    $("fm-next").addEventListener("click", () => { state.weekOffset += 1; renderBoard(); });

    $("fm-mine").addEventListener("click", onMineClick);
    $("fm-mine").addEventListener("submit", onMineSubmit);
    $("fm-mine").addEventListener("change", (event) => {
      if (event.target.name !== "kind") return;
      event.target.form.querySelector(".fm-change-times").hidden = event.target.value === "off-all";
    });

    $("fm-courts").addEventListener("submit", onCourtsSubmit);
    $("fm-courts").addEventListener("click", (event) => {
      const action = event.target.closest("[data-courts]")?.dataset.courts;
      if (!action) return;
      state.editingCourts = action === "edit";
      renderCourts();
    });

    document.addEventListener("myladder:change", async () => {
      if (!state.courts) return;   // the first load failed; nothing to redraw
      renderMine();
      await loadCommissioner();
      state.editingCourts = false;
      renderCourts();
    });
  }

  async function init() {
    try {
      const [players] = await Promise.all([
        fetchAll(() => db.from("players").select("id, name, display_rating")),
        loadAvailability(), loadCourts(), loadCommissioner()
      ]);
      state.players = players.filter((p) => p.name);
    } catch (error) {
      console.error("Find a Match failed to load:", error);
      $("fm-board").innerHTML = "<p>The board couldn't load. Please try again in a few minutes.</p>";
      $("fm-mine").innerHTML = $("fm-courts").innerHTML = `<p class="small-text">Not available right now.</p>`;
      return;
    }
    bind();
    renderBoard();
    renderMine();
    renderCourts();
  }

  init();
}());
