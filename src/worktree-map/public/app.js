import { openReview } from "./review.js";

const $ = (s) => document.querySelector(s);

const paths = {
  history: "M3 10a9 9 0 1 1 1 8M3 4v6h6m3-3v6l4 2",

  branch: "M6 5v14M6 14c0-5 11-1 11-9M4 3h4v4H4zM15 2h4v4h-4zM4 18h4v4H4z",

  repo: "M4 4h14v16H5a2 2 0 0 1 0-4h13M8 4v8",

  stack: "m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5",

  settings: "M3 6h8m4 0h6M3 12h2m4 0h12M3 18h11m4 0h3M11 3v6M6 9v6m9 0v6",

  chevron: "m7 10 5 5 5-5",

  refresh: "M20 9a8 8 0 0 0-14-3L3 9m0-6v6h6m-5 6a8 8 0 0 0 14 3l3-3m0 6v-6h-6",

  search: "M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0",

  folder: "M3 7V5h6l3 3h9v12H3z",

  outside: "M6 18 18 6M9 6h9v9",

  check: "m4 12 5 5L20 6",

  file: "M5 3h9l5 5v13H5zM14 3v6h5",

  x: "m5 5 14 14M19 5 5 19",

  circle: "M18 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0",

  alert: "m12 3 10 18H2zM12 8v5m0 3v1",

  target:
    "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0",

  link: "m9 15 6-6M7 13l-1 1a3 3 0 0 0 4 4l3-3m-2-6 3-3a3 3 0 0 1 4 4l-2 2",
};

function icon(k) {
  return (
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    paths[k] +
    '"/></svg>'
  );
}

function icons() {
  document

    .querySelectorAll("[data-icon]")

    .forEach((i) => (i.innerHTML = icon(i.dataset.icon)));
}

function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,

    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

function ref(s) {
  return (s || "").replace(/^refs\/(heads|remotes)\//, "");
}

let project = "",
  data = null,
  view = "map",
  selected = "",
  query = "",
  generation = 0,
  loading = false,
  detailsVersion = 0,
  stale = false;

const drawer = $("#drawer"),
  modal = $("#modal");

async function api(action, extras = {}) {
  const r = await fetch("./api", {
    method: "POST",

    headers: { "Content-Type": "application/json", "x-orbit-review": "1" },

    body: JSON.stringify({ action, project, ...extras }),
  });

  const value = await r.json();

  if (!r.ok) throw new Error(value.error);

  return value;
}

function notice(message = "") {
  const n = $("#notice");

  n.textContent = message;

  n.hidden = !message;
}

function live(label, bad = false) {
  $("#live").textContent = label;

  $("#live").classList.toggle("stale", bad);
}

function chip(text, tone = "", symbol = "") {
  return (
    '<span class="chip ' +
    tone +
    '">' +
    (symbol ? "<i>" + icon(symbol) + "</i>" : "") +
    esc(text) +
    "</span>"
  );
}

function integrationBadge(l) {
  if (!l.comparison) return chip(l.oid ? "No comparison" : "No commits");

  if (l.comparison.ahead)
    return chip(
      l.comparison.ahead +
        " " +
        (l.comparison.ahead === 1 ? "commit" : "commits") +
        " outside " +
        ref(data.base),

      "out",

      "outside",
    );

  return chip(
    l.primary && l.oid === data.baseOid ? "Aligned" : "Merged",

    "ok",

    "check",
  );
}

let integratedOpen = false;

let selectedStash = "";

function tracked(lane) {
  return lane.work?.files.filter((f) => f.xy !== "??") || [];
}

function humanTitle(lane) {
  if (lane.title && lane.title !== lane.name) return lane.title;

  if (!lane.ref && lane.oid) return "Detached · " + lane.oid.slice(0, 7);

  const slug = lane.name

    .replace(/^(?:refs\/heads\/)?(?:feat|feature|fix|codex|agent|chore)\//i, "")

    .replace(/[-_/]+/g, " ")

    .trim();

  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

function archiveLane(lane) {
  if (
    lane.primary ||
    lane.work?.error ||
    lane.work?.operation ||
    tracked(lane).length
  )
    return false;

  const time = data.commitTimes?.[lane.oid];

  return (
    /(?:^|[/-])(?:backup|preserve|archive)(?:$|[/-])/i.test(lane.name) ||
    (time && Date.now() / 1000 - time >= 7 * 86400) ||
    lane.comparison?.ahead === 0
  );
}

function badges(lane) {
  const edits = tracked(lane).length,
    ahead = lane.comparison?.ahead;

  return [
    [ahead, "outside", "unmerged commits"],

    [edits, "file", "tracked edits"],
  ]

    .filter(([n]) => n)

    .map(
      ([n, k, t]) =>
        '<small class="metric ' +
        k +
        '" aria-label="' +
        n +
        " " +
        t +
        '">' +
        icon(k) +
        n +
        "</small>",
    )

    .join("");
}

const attentionDefaults = { range: "recent", kind: "named", state: "work" };

let filters = { ...attentionDefaults },
  mutedView = false;

const filterChoices = {
  range: [
    ["recent", "Today + yesterday"],

    ["week", "Past 7 days"],

    ["all", "All time"],
  ],

  kind: [
    ["named", "Named branches"],

    ["detached", "Detached only"],

    ["all", "All checkouts & branches"],
  ],

  state: [
    ["work", "Unmerged or edited"],

    ["commits", "Unmerged commits"],

    ["edits", "Tracked edits"],

    ["all", "Any state"],
  ],
};

function activityTime(lane) {
  return Math.max(
    data.commitTimes?.[lane.oid] || 0,

    (lane.work?.editedAt || 0) / 1000,
  );
}

function passesFilters(lane, cutoff) {
  if (
    lane.muted ||
    (filters.kind === "named" && !lane.ref) ||
    (filters.kind === "detached" && lane.ref)
  )
    return false;

  const commits = !!lane.comparison?.ahead;

  const edits = tracked(lane).length > 0;

  const urgent =
    lane.work?.operation ||
    lane.work?.error ||
    lane.work?.files.some(
      (f) => f.xy.includes("U") || ["AA", "DD"].includes(f.xy),
    );

  const recentCommits =
    commits && (data.commitTimes?.[lane.oid] || 0) >= cutoff;

  const recentEdits =
    edits && (lane.work?.editAgeUnknown || lane.work.editedAt / 1000 >= cutoff);

  if (filters.state === "commits") return recentCommits;

  if (filters.state === "edits") return recentEdits;

  if (filters.state === "work") return urgent || recentCommits || recentEdits;

  return urgent || recentEdits || activityTime(lane) >= cutoff;
}

function quickFilters() {
  return (
    '<div class="quickfilters">' +
    Object.entries(filterChoices)

      .map(
        ([k, choices]) =>
          "<label>" +
          { range: "Activity", kind: "Type", state: "Status" }[k] +
          '<select data-filter="' +
          k +
          '">' +
          choices

            .map(
              ([value, label]) =>
                '<option value="' +
                value +
                '" ' +
                (filters[k] === value ? "selected" : "") +
                ">" +
                label +
                "</option>",
            )

            .join("") +
          "</select></label>",
      )

      .join("") +
    "</div>"
  );
}

function mapMarkup() {
  const base = data.lanes.find(
    (l) => l.primary && l.oid && l.oid === data.baseOid,
  );

  const others = data.lanes.filter((l) => l !== base);

  const matches = (l) =>
    [l.name, l.title, humanTitle(l), l.work?.path, l.ref]

      .join(" ")

      .toLowerCase()

      .includes(query.trim().toLowerCase());

  const muted = others.filter((l) => l.muted);

  const start = new Date();

  start.setHours(0, 0, 0, 0);

  start.setDate(start.getDate() - (filters.range === "week" ? 6 : 1));

  const cutoff = filters.range === "all" ? 0 : +start / 1000;

  const isDefault = Object.keys(filters).every(
    (k) => filters[k] === attentionDefaults[k],
  );

  const searching = !!query.trim();

  const visible = others

    .filter(
      (l) =>
        matches(l) &&
        (searching ||
          (mutedView
            ? l.muted
            : (!l.muted &&
                l.pinned &&
                (l.comparison?.ahead !== 0 || tracked(l).length)) ||
              passesFilters(l, cutoff))),
    )

    .sort(
      (a, b) => activityTime(a) - activityTime(b) || a.id.localeCompare(b.id),
    );

  const shown = new Set(visible.map((l) => l.ref || l.id));

  const archived = others.filter(
    (l) => !l.muted && !shown.has(l.ref || l.id) && archiveLane(l),
  );

  const hiddenUnmerged = new Set(
    others

      .filter(
        (l) => !l.muted && l.comparison?.ahead && !shown.has(l.ref || l.id),
      )

      .map((l) => l.ref || l.id),
  ).size;

  const button = (l, main = false) => {
    const title = main ? l.name : humanTitle(l);

    const issue =
      l.work?.operation ||
      (l.work?.error
        ? "Folder unavailable"
        : tracked(l).some(
              (f) => f.xy.includes("U") || ["AA", "DD"].includes(f.xy),
            )
          ? "Conflict"
          : !data.commitTimes?.[l.oid]
            ? "Undated"
            : "");

    const tone = main
      ? "trunk"
      : issue
        ? "issue"
        : tracked(l).length
          ? "dirty"
          : l.comparison?.ahead
            ? "outside"
            : "quiet";

    return (
      '<button class="station ' +
      tone +
      (!l.ref ? " scratch" : "") +
      '" data-lane="' +
      esc(l.id) +
      '" title="' +
      esc(
        [
          title,

          l.name,

          data.commitTimes?.[l.oid] &&
            new Date(data.commitTimes[l.oid] * 1000).toLocaleDateString(),

          l.work?.editedAt
            ? "Tracked file modified " +
              new Date(l.work.editedAt).toLocaleDateString()
            : "",

          l.work?.editAgeUnknown ? "Edit age uncertain" : "",

          issue,
        ]

          .filter(Boolean)

          .join(" · "),
      ) +
      '"><i></i><span class="stationlabel"><strong>' +
      esc(title) +
      "</strong><span>" +
      badges(l) +
      (l.pinned ? '<small class="mutetag">Watching</small>' : "") +
      (l.muted ? '<small class="mutetag">Muted</small>' : "") +
      (issue ? '<small class="metric">' + esc(issue) + "</small>" : "") +
      "</span></span></button>"
    );
  };

  const outside = archived.filter((l) => l.comparison?.ahead).length;

  const archive =
    !query.trim() && archived.length
      ? '<section class="archive"><button class="foldtoggle" data-action="integrated" aria-expanded="' +
        integratedOpen +
        '">' +
        icon("stack") +
        " Archive · " +
        archived.length +
        " <span>" +
        outside +
        " with unmerged commits</span> " +
        (integratedOpen ? "▴" : "▾") +
        "</button>" +
        (integratedOpen
          ? '<div class="archivelist">' +
            archived

              .map(
                (l) =>
                  '<button data-lane="' +
                  esc(l.id) +
                  '" title="' +
                  esc(l.name) +
                  '">' +
                  esc(humanTitle(l)) +
                  badges(l) +
                  "</button>",
              )

              .join("") +
            "</div>"
          : "") +
        "</section>"
      : "";

  return (
    '<section class="network"><header class="networkhead"><strong>' +
    icon("branch") +
    (searching
      ? "Search results"
      : mutedView
        ? "Muted work"
        : isDefault
          ? "Needs attention"
          : "Filtered activity") +
    "</strong><span>" +
    visible.length +
    " " +
    (visible.length === 1 ? "tip" : "tips") +
    " + comparison · " +
    (searching ? "Searching all work" : "Latest activity") +
    "</span></header>" +
    (!searching && !mutedView ? quickFilters() : "") +
    (!searching
      ? '<div class="scopeactions"><button class="scopebutton" data-action="attention" aria-pressed="' +
        (isDefault && !mutedView) +
        '">Needs attention</button><button class="scopebutton" data-action="allwork" aria-pressed="' +
        (!mutedView && Object.values(filters).every((v) => v === "all")) +
        '">All work</button>' +
        (muted.length
          ? '<button class="scopebutton" data-action="muted" aria-pressed="' +
            mutedView +
            '">Muted · ' +
            muted.length +
            "</button>"
          : "") +
        "</div>"
      : "") +
    (!searching && hiddenUnmerged && !mutedView
      ? '<button class="outsidefilters" data-action="outsidefilters">' +
        hiddenUnmerged +
        " unmerged " +
        (hiddenUnmerged === 1 ? "branch" : "branches") +
        " outside this view →</button>"
      : "") +
    (!mutedView && !Object.values(filters).every((v) => v === "all")
      ? archive
      : "") +
    (!visible.length && !searching
      ? '<p class="filterempty">' +
        (mutedView
          ? "No muted work."
          : "No additional branches match these filters.") +
        "</p>"
      : "") +
    '<div class="mapscroll"><div class="railmap"><svg class="tracks" aria-hidden="true"></svg>' +
    visible.map((l) => button(l)).join("") +
    (base
      ? button(base, true)
      : '<span class="station trunk"><i></i><span class="stationlabel"><strong>' +
        esc(data.baseOid ? ref(data.base) : "Comparison unavailable") +
        "</strong></span></span>") +
    '</div></div><footer class="mapkey"><span>' +
    icon("outside") +
    "Unmerged commits</span><span>" +
    icon("file") +
    "Tracked edits</span></footer></section>" +
    (query.trim() && !visible.length && !(base && matches(base))
      ? '<p class="quiet">No matching branches.</p>'
      : "") +
    ""
  );
}

function drawRoutes() {
  const map = $(".railmap");

  if (!map) return;

  const width = map.clientWidth,
    left = 40,
    right = width - 46;

  const now = new Date(),
    midnight = new Date(now).setHours(0, 0, 0, 0) / 1000;

  function dayStart(offset) {
    const d = new Date(midnight * 1000);

    d.setDate(d.getDate() + offset);

    return +d / 1000;
  }

  const bounds = [dayStart(-7), dayStart(-1), midnight, dayStart(1)];

  const fractions = [0.13, 0.5, 0.7, 1];

  const pos = (f) => left + (right - left) * f;

  function xAt(t) {
    if (!t || t < bounds[0]) return left;

    for (let i = 1; i < bounds.length; i++)
      if (t < bounds[i])
        return pos(
          fractions[i - 1] +
            ((fractions[i] - fractions[i - 1]) * (t - bounds[i - 1])) /
              (bounds[i] - bounds[i - 1]),
        );

    return right;
  }

  const tiers = [],
    nodes = [],
    lines = [],
    svg = map.querySelector(".tracks");

  let upper = 1,
    lower = 1;

  for (const el of map.querySelectorAll(".station")) {
    const lane = data.lanes.find((l) => l.id === el.dataset.lane);

    const main = el.classList.contains("trunk"),
      time = main ? data.commitTimes?.[data.baseOid] : activityTime(lane);

    const x = xAt(time),
      back = x > width * 0.55;

    el.classList.toggle("back", back);

    const label = el.querySelector(".stationlabel");

    const w = label.offsetWidth + 20,
      a = back ? x - w : x - 8,
      b = back ? x + 8 : x + w;

    let tier = 0;

    if (!main) {
      while (tiers[tier]?.some(([lo, hi]) => a < hi + 14 && b > lo - 14))
        tier++;

      (tiers[tier] ||= []).push([a, b]);

      if (tier % 2) lower = Math.max(lower, (tier + 1) / 2);
      else upper = Math.max(upper, tier / 2 + 1);
    }

    nodes.push({ el, lane, x, tier, main });
  }

  const gap = 58,
    center = 64 + upper * gap,
    height = center + lower * gap + 46;

  map.style.height = height + "px";

  svg.setAttribute("viewBox", "0 0 " + width + " " + height);

  for (const [f, title] of [
    [0, "Older"],

    [0.13, "Past week"],

    [0.5, "Yesterday"],

    [0.7, "Today"],
  ]) {
    const x = pos(f);

    lines.push(
      '<path class="guide" d="M' +
        x +
        " 32V" +
        height +
        '"/><text x="' +
        x +
        '" y="22">' +
        title +
        "</text>",
    );
  }

  lines.push(
    '<path class="mainline ' +
      (data.baseOid ? "" : "missing") +
      '" d="M' +
      left +
      " " +
      center +
      "H" +
      right +
      '"/>',
  );

  for (const { el, lane, x, tier, main } of nodes) {
    const y = main
      ? center
      : center + (tier % 2 ? 1 : -1) * (Math.floor(tier / 2) + 1) * gap;

    el.style.left = x + "px";

    el.style.top = y + "px";

    if (main || !lane?.comparison?.fork) continue;

    const fork = xAt(data.commitTimes?.[lane.comparison.fork]);

    const elbow = Math.min(62, Math.max(12, Math.abs(x - fork) * 0.45));

    const bend = x >= fork ? 1 : -1;

    const shoulder = Math.max(12, Math.min(width - 12, x - bend * elbow));

    lines.push(
      '<path class="route ' +
        [...el.classList][1] +
        (el.classList.contains("scratch") ? " scratch" : "") +
        '" d="M' +
        fork +
        " " +
        center +
        " C" +
        shoulder +
        " " +
        center +
        " " +
        shoulder +
        " " +
        y +
        " " +
        x +
        " " +
        y +
        '"/>',
    );
  }

  svg.innerHTML = lines.join("");
}

function stashCard(s) {
  return (
    '<button class="stashrow" data-stash="' +
    esc(s.oid) +
    '"><span class="refmeta">' +
    icon("stack") +
    esc(s.ref) +
    "</span><strong>" +
    esc(s.message) +
    '</strong><span class="inspect">Inspect stash ↗</span></button>'
  );
}

function section(title, items, content, tone = "") {
  return (
    '<section class="group ' +
    tone +
    '"><h2>' +
    esc(title) +
    ' <span class="count">' +
    items.length +
    "</span></h2>" +
    content +
    "</section>"
  );
}

let historyRef = "",
  historyKey = "",
  historyRows = [],
  selectedCommit = "";

function elapsed(epoch) {
  const mins = Math.max(0, Math.floor((Date.now() / 1000 - epoch) / 60));

  return mins < 1
    ? "Just now"
    : mins < 60
      ? mins + "m ago"
      : mins < 1440
        ? Math.floor(mins / 60) + "h ago"
        : Math.floor(mins / 1440) + "d ago";
}

async function renderHistory() {
  if (!data.refs.includes(historyRef)) historyRef = "";

  const key = JSON.stringify([
    project,

    historyRef,

    data.refTips,

    data.lanes.filter((l) => !l.ref).map((l) => l.oid),
  ]);

  if (key === historyKey && $("#commitList")) return;

  historyKey = key;

  const focused = document.activeElement?.dataset.commit,
    filterFocused = document.activeElement?.id === "historyRef";

  $("#surface").innerHTML =
    '<section class="group history"><header class="atlashead"><strong>' +
    icon("history") +
    'Recent commits <span class="count">Latest 100</span></strong><label>Branch <select id="historyRef"><option value="">All branches &amp; worktrees</option>' +
    data.refs

      .map(
        (r) =>
          '<option value="' +
          esc(r) +
          '" ' +
          (historyRef === r ? "selected" : "") +
          ">" +
          esc(ref(r)) +
          "</option>",
      )

      .join("") +
    '</select></label></header><div id="commitList" aria-live="polite">Loading history…</div></section>';

  if (filterFocused) $("#historyRef").focus();

  try {
    const rows = await api("history", { ref: historyRef });

    if (view !== "history" || key !== historyKey) return;

    historyRows = rows;

    $("#commitList").innerHTML = rows.length
      ? rows

          .map(
            (c) =>
              `<button class="commitrow" data-commit="${esc(c.oid)}"><code>${esc(c.oid.slice(0, 8))}</code><span><strong>${esc(c.subject || "(No subject)")}</strong><span class="commitmeta">${esc(c.author)}${c.refs.map((r) => " <em>" + esc(r) + "</em>").join("")}</span></span><small>${elapsed(c.epoch)}</small></button>`,
          )

          .join("")
      : '<p class="quiet">No commits in this history yet.</p>';

    if (focused)
      document

        .querySelector('[data-commit="' + CSS.escape(focused) + '"]')

        ?.focus({ preventScroll: true });
  } catch (e) {
    if (key === historyKey && view === "history") {
      $("#commitList").textContent = e.message;

      historyKey = "";
    }
  }
}

async function openCommit(oid) {
  const c = historyRows.find((r) => r.oid === oid);

  if (!c) return;

  selectedCommit = oid;

  const v = ++detailsVersion;

  $("#drawerType").textContent = "COMMIT DETAILS";

  $("#drawerBody").innerHTML =
    '<h2 class="detailtitle">' +
    esc(c.subject || "(No subject)") +
    '</h2><div class="ref">' +
    esc(c.author) +
    " · " +
    esc(oid) +
    '</div><section class="detailsection"><h3>' +
    (c.merge ? "Changes from first parent" : "Changes") +
    '</h3><div id="commitPatch">Loading diff…</div></section>';

  drawer.showModal();

  try {
    const { text } = await api("commit", { oid });

    if (v === detailsVersion) $("#commitPatch").innerHTML = patchPreview(text);
  } catch (e) {
    if (v === detailsVersion) $("#commitPatch").textContent = e.message;
  }
}

let mapDay = "";

function render() {
  $("#prepareReview").hidden = !data;

  const shared = data?.shared;

  $("#sharedReview").innerHTML = shared
    ? '<div class="sharedbar"><span>Shared review target <code>' +
      esc(shared.target.slice(0, 12)) +
      "</code> " +
      (shared.ref && data.refTips[shared.ref] !== shared.target
        ? "  Branch moved"
        : "") +
      '</span><button class="button" data-action="shared">Open agent handoff</button></div>'
    : "";

  mapDay = new Date().toDateString();

  const isMap = view === "map";

  const previousPan = $(".mapscroll")?.scrollLeft;

  for (const el of document.querySelectorAll("nav [data-view]")) {
    el.classList.toggle("active", el.dataset.view === view);

    el.setAttribute(
      "aria-current",

      el.dataset.view === view ? "page" : "false",
    );
  }

  $("#heading").textContent = isMap
    ? "Branch map"
    : view === "history"
      ? "History"
      : "Stashes";

  if (view !== "history") historyKey = "";

  $("#sectionTitle").textContent = data?.name || "Local workspace";

  $(".search").hidden = !isMap || !data;

  if (!data) {
    $("#surface").innerHTML =
      '<div class="empty">Reading this Orbit project’s checkout…</div>';

    return;
  }

  $("#projectName").textContent = data.name;

  $("#stashCount").textContent = data.stashes.length;

  $("#baseButton").innerHTML =
    icon("target") +
    "<span>Comparing with <strong>" +
    esc(ref(data.base) || "Choose ref") +
    "</strong></span>" +
    icon("chevron");

  if (!data.baseOid && data.base)
    $("#baseButton").insertAdjacentHTML(
      "beforeend",

      chip("Unavailable", "bad"),
    );

  const outstanding = new Set(
    data.lanes.filter((l) => l.comparison?.ahead).map((l) => l.ref || l.id),
  ).size;

  const primary = data.lanes.find((l) => l.primary);

  const counts = data.baseOid
    ? outstanding +
      " " +
      (outstanding === 1 ? "branch" : "branches") +
      " outside"
    : "Comparison unavailable";

  const aligned = primary?.oid && primary.oid === data.baseOid;

  $("#summary").textContent = [
    counts,

    aligned && primary.ref !== data.base
      ? "Local " + primary.name + " aligned"
      : primary?.comparison?.behind
        ? "Local " +
          primary.name +
          " is " +
          primary.comparison.behind +
          " behind " +
          ref(data.base)
        : "",
  ]

    .filter(Boolean)

    .join(" · ");

  $("#baseButton").hidden = !isMap;

  $("#summary").hidden = !isMap;

  if (view === "history") void renderHistory();
  else
    $("#surface").innerHTML = isMap
      ? mapMarkup()
      : section(
          "Repository stashes",

          data.stashes,

          data.stashes.map(stashCard).join("") ||
            '<p class="quiet">No stashes saved.</p>',
        );

  if (isMap) {
    drawRoutes();

    const scroll = $(".mapscroll");

    if (scroll) scroll.scrollLeft = previousPan ?? scroll.scrollWidth;
  }

  const age = data.fetched
    ? Math.max(0, Math.floor((Date.now() - data.fetched) / 60000))
    : null;

  $("#footnote").textContent =
    age === null
      ? "No fetch recorded"
      : "Repository fetch · " +
        (age < 1
          ? "just now"
          : age < 60
            ? age + " min ago"
            : Math.floor(age / 60) + " h ago");
}

function apply(d) {
  const focused = document.activeElement;

  const focusKey = focused?.dataset.stash || focused?.dataset.lane;

  const focusSelector = focused?.dataset.stash ? "[data-stash]" : "[data-lane]";

  const summaryFocused = focused?.matches(".foldtoggle");

  if (project !== d.common) {
    integratedOpen = false;

    filters = { ...attentionDefaults };

    mutedView = false;

    historyRef = "";

    query = $("#search").value = "";
  }

  project = d.common;

  data = d;

  stale = false;

  live(d.demo ? "Example · live" : "Live");

  render();

  if (!drawer.open && !modal.open) {
    const next = focused?.dataset.filter
      ? $('[data-filter="' + focused.dataset.filter + '"]')
      : focused?.classList.contains("scopebutton")
        ? $('[data-action="' + focused.dataset.action + '"]')
        : summaryFocused
          ? $(".foldtoggle")
          : focusKey &&
            [...document.querySelectorAll(focusSelector)].find(
              (b) => (b.dataset.stash || b.dataset.lane) === focusKey,
            );

    if (next) {
      const disclosure = next.closest("details");

      if (disclosure && !summaryFocused) disclosure.open = true;

      next.focus({ preventScroll: true });
    }
  }
}

function fail(e) {
  notice(e.message);

  stale = true;

  live("Stale", true);
}

async function refresh() {
  if (!project || loading || document.hidden) return;

  const version = generation;

  loading = true;

  try {
    const d = await api("snapshot");

    if (version === generation) {
      const changed = JSON.stringify(d) !== JSON.stringify(data);

      if (
        changed ||
        stale ||
        (view === "map" && mapDay !== new Date().toDateString())
      ) {
        if (stale) notice("");

        const before = data?.lanes.find((l) => l.id === selected);

        const after = d.lanes.find((l) => l.id === selected);

        const moved =
          drawer.open &&
          selected &&
          (JSON.stringify(before) !== JSON.stringify(after) ||
            data.baseOid !== d.baseOid);

        apply(d);

        if (moved && !$("#reloadDetails"))
          $("#drawerBody").insertAdjacentHTML(
            "afterbegin",

            '<button id="reloadDetails" class="button" data-action="reloadDetails">Branch changed · reload details</button>',
          );
      }
    }
  } catch (e) {
    if (version === generation) fail(e);
  } finally {
    loading = false;
  }
}

function showModal(title, html) {
  $("#modalTitle").textContent = title;

  $("#modalBody").innerHTML =
    html + '<p id="modalError" class="error" role="alert"></p>';

  if (!modal.open) modal.showModal();
}

function settings() {
  if (!data) return;

  showModal(
    "Project settings",

    '<p class="path">' +
      esc(data.root) +
      '</p><form id="baseForm"><label class="field">Integration branch<select name="ref">' +
      data.refs

        .map(
          (r) =>
            '<option value="' +
            esc(r) +
            '" ' +
            (r === data.base ? "selected" : "") +
            ">" +
            esc(r) +
            "</option>",
        )

        .join("") +
      '</select></label><button class="button primary">Apply comparison</button></form>',
  );
}

function laneDetails(id) {
  selected = id;

  detailsVersion++;

  const l = data.lanes.find((x) => x.id === id);

  $("#drawerType").textContent = "BRANCH DETAILS";

  if (!l) {
    $("#drawerBody").innerHTML =
      "<p>This branch or worktree changed. Reopen it from the map.</p>";

    return;
  }

  const w = l.work,
    c = l.comparison;

  $("#drawerBody").innerHTML =
    '<h2 class="detailtitle">' +
    esc(humanTitle(l)) +
    '</h2><div class="ref">' +
    esc(l.ref || "Detached HEAD") +
    " · " +
    esc(l.oid?.slice(0, 9) || "unborn") +
    "</div>" +
    integrationBadge(l) +
    '<p><button class="button" data-action="pinLane">' +
    (l.pinned ? "Stop watching" : "Watch this work") +
    "</button></p>" +
    (!l.primary
      ? '<p><button class="button" data-action="muteLane">' +
        (l.muted ? "Unmute on map" : "Mute on map") +
        "</button></p>"
      : "") +
    '<section class="detailsection"><h3>Compared with ' +
    esc(ref(data.base) || "unavailable ref") +
    "</h3>" +
    (c
      ? '<div class="counts"><div><b>' +
        c.ahead +
        "</b><span>branch-only commits</span></div><div><b>" +
        c.behind +
        "</b><span>integration-only commits</span></div></div>"
      : "<p>Comparison unavailable.</p>") +
    '<p class="hint">Counts compare commit history. Rewritten commits can contain the same changes.</p></section><section class="detailsection"><h3>Remote sync</h3><p>' +
    esc(
      l.upstream
        ? ref(l.upstream) +
            " · " +
            (l.sync
              ? l.sync.ahead + " ahead / " + l.sync.behind + " behind"
              : "upstream unavailable")
        : "No upstream configured",
    ) +
    '</p></section><section class="detailsection" id="worktreeSection" tabindex="-1"><h3>Worktree</h3><p class="path">' +
    esc(w?.path || "Branch has no checked-out folder.") +
    "</p>" +
    (w
      ? "<p>" +
        esc(
          w.error ||
            [
              w.operation,

              w.locked ? "Locked" : "",

              tracked(l).length + " tracked edits",

              w.files.length - tracked(l).length + " untracked files",
            ]

              .filter(Boolean)

              .join(" · "),
        ) +
        "</p>" +
        tracked(l)
          .map(
            (f) =>
              '<div class="file"><code>' +
              esc(f.xy) +
              "</code>" +
              esc(f.path) +
              "</div>",
          )

          .join("") +
        (w.files.some((f) => f.xy === "??")
          ? "<details><summary>Untracked files (" +
            (w.files.length - tracked(l).length) +
            ")</summary>" +
            w.files

              .filter((f) => f.xy === "??")

              .map((f) => '<div class="file">' + esc(f.path) + "</div>")

              .join("") +
            "</details>"
          : "")
      : "") +
    '</section><section class="detailsection"><h3>Inspect changes</h3><div class="actions">' +
    ["branch", "commits", ...(w ? ["staged", "unstaged"] : [])]

      .map(
        (t) =>
          '<button class="button" data-detail="' +
          t +
          '">' +
          {
            branch: "Branch diff",

            commits: "Commits",

            staged: "Staged",

            unstaged: "Unstaged",
          }[t] +
          "</button>",
      )

      .join("") +
    '</div><div id="preview" aria-live="polite"></div></section><form id="renameForm" class="detailsection"><label class="field">Display title<input name="title" maxlength="160" value="' +
    esc(l.title) +
    '"></label><button class="button">Save title</button></form>';

  $("#drawerBody").dataset.oid = l.oid;

  $("#drawerBody").dataset.base = data.baseOid || "";

  if (!drawer.open) drawer.showModal();
}

function patchPreview(patch) {
  if (!patch) return '<p class="hint">No changes in this view.</p>';

  const chunks = patch.split(/^(?=diff --git )/m).filter(Boolean);

  return chunks

    .map((chunk, index) => {
      const header = chunk.split("\n", 1)[0];

      const lines = chunk.split("\n").map((line) => {
        const tone = line.startsWith("@@")
          ? "hunk"
          : line.startsWith("+")
            ? "added"
            : line.startsWith("-")
              ? "removed"
              : "";

        return '<span class="' + tone + '">' + esc(line) + "</span>";
      });

      return (
        '<details class="patch" ' +
        (index === 0 ? "open" : "") +
        "><summary>" +
        esc(header.replace(/^diff --git /, "")) +
        "</summary><pre>" +
        lines.join("\n") +
        "</pre></details>"
      );
    })

    .join("");
}

async function inspect(type) {
  const v = ++detailsVersion,
    id = selected;

  document

    .querySelectorAll("[data-detail]")

    .forEach((b) => b.classList.toggle("selected", b.dataset.detail === type));

  $("#preview").textContent = "Loading…";

  try {
    const { text } = await api("detail", {
      id,

      type,

      oid: $("#drawerBody").dataset.oid,

      base: $("#drawerBody").dataset.base,
    });

    if (v === detailsVersion)
      $("#preview").innerHTML =
        type === "commits"
          ? "<pre>" + esc(text || "No branch-only commits.") + "</pre>"
          : patchPreview(text);
  } catch (e) {
    if (v === detailsVersion) $("#preview").textContent = e.message;
  }
}

async function click(e) {
  const b = e.target.closest("button");

  if (!b) return;

  if (b.dataset.action === "shared") {
    const handoff = data.shared;

    showModal(
      "Shared agent handoff",
      '<p>Give both agents these same instructions.</p><textarea id="handoffText" class="handofftext" readonly></textarea><button class="button primary" id="copyShared">Copy for either agent</button><p id="copyStatus" role="status"></p>',
    );

    $("#handoffText").value = handoff.text;

    $("#copyShared").onclick = async () => {
      try {
        await navigator.clipboard.writeText(handoff.text);
        $("#copyStatus").textContent =
          "Copied. Both agents use this exact target.";
      } catch {
        $("#handoffText").select();
        $("#copyStatus").textContent =
          "Instructions selected. Use your copy shortcut.";
      }
    };

    return;
  }

  if (b.dataset.action === "review") {
    const reviewProject = project;

    return openReview({
      data,

      api: (action, args) => api(action, { ...args, project: reviewProject }),

      esc,

      showModal,

      ref,

      humanTitle,

      onShare: (shared) => {
        if (project === reviewProject) {
          data.shared = shared;
          render();
        }
      },

      onRecord: (receipt) => {
        if (project === reviewProject) data.lastReview = receipt;
      },
    });
  }

  if (b.dataset.action === "pinLane") {
    const lane = data.lanes.find((l) => l.id === selected);

    if (!lane) return;

    apply(await api("pin", { key: lane.ref || lane.id, value: !lane.pinned }));

    laneDetails(lane.id);

    $('[data-action="pinLane"]').focus();

    return;
  }

  if (b.dataset.view) {
    view = b.dataset.view;

    render();

    return;
  }

  if (b.dataset.commit) {
    await openCommit(b.dataset.commit);

    return;
  }

  if (b.dataset.lane) {
    laneDetails(b.dataset.lane);

    if (b.hasAttribute("data-files")) $("#worktreeSection")?.focus();

    return;
  }

  if (b.dataset.detail) {
    await inspect(b.dataset.detail);

    return;
  }

  if (b.dataset.stash) {
    selected = "";

    selectedStash = b.dataset.stash;

    const v = ++detailsVersion;

    $("#drawerType").textContent = "STASH DETAILS";

    $("#drawerBody").innerHTML =
      '<h2 class="detailtitle">' +
      esc(data.stashes.find((s) => s.oid === b.dataset.stash).message) +
      "</h2><pre>Loading…</pre>";

    drawer.showModal();

    const { text } = await api("detail", {
      type: "stash",

      id: b.dataset.stash,
    });

    if (v === detailsVersion)
      $("#drawerBody pre").textContent = text || "No changed paths.";

    return;
  }

  switch (b.dataset.action) {
    case "reloadDetails":
      laneDetails(selected);

      break;

    case "muteLane": {
      const lane = data.lanes.find((l) => l.id === selected);

      if (!lane) return;

      const currentProject = project;

      const result = await api("mute", {
        key: lane.ref || lane.id,

        value: !lane.muted,
      });

      if (currentProject !== project) return;

      apply(result);

      laneDetails(lane.id);

      $('[data-action="muteLane"]').focus();

      return;
    }

    case "outsidefilters":
      filters = { range: "all", kind: "all", state: "commits" };

      mutedView = false;

      integratedOpen = false;

      query = $("#search").value = "";

      render();

      $('[data-filter="state"]').focus();

      return;

    case "attention":

    case "allwork":

    case "muted":
      mutedView = b.dataset.action === "muted";

      filters =
        b.dataset.action === "allwork"
          ? { range: "all", kind: "all", state: "all" }
          : { ...attentionDefaults };

      integratedOpen = false;

      render();

      $('[data-action="' + b.dataset.action + '"]')?.focus();

      return;

    case "integrated":
      integratedOpen = !integratedOpen;

      render();

      $(".foldtoggle")?.focus();

      break;

    case "settings":
      settings();

      break;

    case "close":
      drawer.close();

      break;

    case "closeModal":
      modal.close();

      break;
  }
}

function report(e) {
  if (modal.open) $("#modalError").textContent = e.message;
  else notice(e.message);
}

document.addEventListener("click", (e) => click(e).catch(report));

document.addEventListener("submit", async (e) => {
  e.preventDefault();

  const values = new FormData(e.target);

  generation++;

  try {
    if (e.target.id === "baseForm") {
      apply(await api("base", { ref: values.get("ref") }));

      modal.close();

      notice("");
    }

    if (e.target.id === "renameForm") {
      const l = data.lanes.find((x) => x.id === selected);

      apply(
        await api("title", { key: l.ref || l.id, value: values.get("title") }),
      );

      laneDetails(selected);
    }
  } catch (err) {
    report(err);
  }
});

document.addEventListener("change", async (e) => {
  if (e.target.dataset.filter) {
    const key = e.target.dataset.filter;

    filters[key] = e.target.value;

    integratedOpen = false;

    render();

    $('[data-filter="' + key + '"]').focus();

    return;
  }

  if (e.target.id === "historyRef") {
    historyRef = e.target.value;

    await renderHistory();

    return;
  }
});

$("#search").oninput = (e) => {
  query = e.target.value;

  render();
};

document.addEventListener("keydown", (e) => {
  if (
    e.key === "/" &&
    !drawer.open &&
    !modal.open &&
    !["INPUT", "SELECT"].includes(document.activeElement.tagName)
  ) {
    e.preventDefault();

    $("#search").focus();
  }
});

drawer.addEventListener("close", () => {
  detailsVersion++;

  const prior = [...document.querySelectorAll("[data-lane]")].find(
    (b) => b.dataset.lane === selected,
  );

  const target = selectedStash
    ? [...document.querySelectorAll("[data-stash]")].find(
        (b) => b.dataset.stash === selectedStash,
      )
    : prior;

  if (target) {
    const disclose = target.closest("details");

    if (disclose) disclose.open = true;

    target.focus();
  } else if (selected) {
    ($('[data-action="muted"]') || $('[data-action="attention"]'))?.focus();
  }

  if (selectedCommit)
    document

      .querySelector('[data-commit="' + CSS.escape(selectedCommit) + '"]')

      ?.focus();

  selectedCommit = "";

  selectedStash = "";

  selected = "";
});

new ResizeObserver(drawRoutes).observe($("#surface"));

icons();

render();

try {
  const init = await api("init");

  project = init.project;

  if (project) {
    $("#surface").innerHTML =
      '<p class="quiet" role="status">Reading branches and worktrees…</p>';

    apply(await api("snapshot"));
  } else {
    live("Local");

    notice("Open a configured Orbit project.");
  }
} catch (e) {
  fail(e);
}

setInterval(refresh, 4500);

document.addEventListener("visibilitychange", refresh);
