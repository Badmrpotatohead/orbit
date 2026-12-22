const { document } = globalThis;
const isOid = (value) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export async function openReview({
  data,
  api,
  esc,
  showModal,
  ref,
  humanTitle,
  onRecord,
  onShare,
}) {
  const targets = Object.entries(data.refTips).map(([key, oid]) => ({
    key,
    label: ref(key),
    oid,
  }));
  for (const lane of data.lanes.filter((l) => !l.ref && l.oid))
    targets.push({ key: lane.id, label: humanTitle(lane), oid: lane.oid });
  if (!targets.length)
    return showModal(
      "Prepare review",
      "<p>This repository has no commits to review.</p>",
    );
  const candidates = new Map();
  function add(oid, title) {
    if (!oid) return;
    const labels = candidates.get(oid) || new Set();
    labels.add(title);
    candidates.set(oid, labels);
  }
  for (const lane of data.lanes)
    add(lane.oid, humanTitle(lane) + " · tip commit");
  showModal(
    "Prepare review",
    '<section class="reviewflow"><label class="field">Version to review<select id="reviewTarget">' +
      (!targets.some((t) => t.key === data.base)
        ? '<option value="" selected>Choose a review target</option>'
        : "") +
      targets
        .map(
          (t) =>
            '<option value="' +
            esc(t.key) +
            '" ' +
            (t.key === data.base ? "selected" : "") +
            ">" +
            esc(t.label) +
            "</option>",
        )
        .join("") +
      '</select></label><p class="hint" id="reviewSource"></p><label class="field">Expected changes<input type="search" id="changeSearch" placeholder="Find a task, commit, or full commit ID"></label><div id="changeChoices" class="reviewchoices"></div><div id="chosenChanges"></div><button class="button primary" id="checkReview">Check this version</button><section id="reviewResult" aria-live="polite"></section></section>',
  );
  const root = document.querySelector(".reviewflow"),
    get = (id) => root.querySelector("#" + id);
  const chosen = new Map();
  let priorHandoff = data.shared?.id || "";
  let result = null,
    version = 0;
  function target() {
    return targets.find((t) => t.key === get("reviewTarget").value);
  }
  function localWork() {
    return data.lanes
      .filter(
        (l) =>
          l.work &&
          (chosen.has(l.oid) ||
            l.oid === target().oid ||
            l.ref === target().key),
      )
      .map((l) => ({
        label: humanTitle(l),
        count: l.work.files.filter((f) => f.xy !== "??").length,
      }))
      .filter((l) => l.count);
  }
  function clear() {
    version++;
    result = null;
    get("reviewResult").replaceChildren();
  }
  function source() {
    const t = target();
    get("checkReview").disabled = !t;
    if (!t) {
      get("reviewSource").textContent =
        "The comparison ref is unavailable. Select a version explicitly.";
      return;
    }
    const copies = data.lanes.filter((l) => l.work && l.oid === t.oid);
    const clean = copies.filter(
      (l) => !l.work.error && !l.work.operation && !l.work.files.length,
    );
    get("reviewSource").textContent =
      t.oid.slice(0, 12) +
      " · " +
      (clean.length
        ? "Clean checkout at " + clean[0].work.path
        : "Use a clean checkout of this commit for the review.") +
      " Local edits are outside this target.";
  }
  function choices() {
    const q = get("changeSearch").value.trim().toLowerCase(),
      rows = [...candidates].filter(
        ([oid, titles]) =>
          !chosen.has(oid) &&
          (oid.includes(q) || [...titles].join(" ").toLowerCase().includes(q)),
      );
    if (isOid(q) && !candidates.has(q) && !chosen.has(q))
      rows.unshift([q, new Set([q.slice(0, 12)])]);
    get("changeChoices").innerHTML =
      rows
        .slice(0, 5)
        .map(
          ([oid, titles]) =>
            '<button type="button" data-choose="' +
            oid +
            '"><span>' +
            esc([...titles].join(" · ")) +
            "</span><code>" +
            oid.slice(0, 8) +
            " ＋</code></button>",
        )
        .join("") || '<p class="hint">No matching changes.</p>';
    get("chosenChanges").innerHTML = [...chosen]
      .map(
        ([oid, title]) =>
          '<button class="reviewtag" data-forget="' +
          oid +
          '" aria-label="Remove ' +
          esc(title) +
          '">' +
          esc(title) +
          " ×</button>",
      )
      .join("");
  }
  function buildStatus() {
    const value = get("buildOid").value.trim().toLowerCase();
    return !value
      ? "Running build unverified"
      : !isOid(value)
        ? "Enter a full commit ID"
        : value === result.target
          ? "Build-reported commit matches"
          : "Build-reported commit differs";
  }
  function renderResult() {
    const { checks, since } = result;
    get("reviewResult").innerHTML =
      '<h3>Review target</h3><code class="reviewoid">' +
      esc(result.target) +
      "</code>" +
      localWork()
        .map(
          (l) =>
            '<div class="reviewcheck"><strong>' +
            esc(l.label) +
            '</strong><span class="reviewbadge attention">Local only</span><small>' +
            l.count +
            " tracked edits observed in this checkout. A clean review of the commit excludes its working files.</small></div>",
        )
        .join("") +
      checks
        .map(
          (r) =>
            '<div class="reviewcheck"><strong>' +
            esc(r.subject) +
            '</strong><span class="reviewbadge ' +
            (r.status === "Included" ? "included" : "attention") +
            '">' +
            esc(r.status) +
            "</span><small>" +
            esc(r.reason) +
            " " +
            (r.reachable
              ? "Commit in target history."
              : "Commit outside target history.") +
            "</small></div>",
        )
        .join("") +
      (!checks.length
        ? '<p class="hint">No expected changes selected.</p>'
        : "") +
      (since
        ? "<details><summary>Since last review · " +
          (since.unavailable
            ? "baseline unavailable"
            : since.added + " new commits") +
          "</summary>" +
          (since.previousOnly
            ? "<p>" +
              since.previousOnly +
              " commits from the previous review are outside this target.</p>"
            : "") +
          (since.commits || [])
            .map(
              (c) =>
                '<details class="reviewdiff"><summary>' +
                esc(c.subject) +
                '</summary><button class="button" data-reviewdiff="' +
                c.oid +
                '">Inspect changes</button></details>',
            )
            .join("") +
          (since.added > 30 ? "<p>Showing the latest 30.</p>" : "") +
          "</details>"
        : '<p class="hint">Record a review to compare future changes.</p>') +
      '<label class="field">Commit reported by the running build <input id="buildOid" placeholder="Full commit ID from the build (optional)" autocomplete="off" spellcheck="false"></label><p class="hint" id="buildState">Running build unverified</p><div class="actions"><button class="button primary" id="copyReview">Create shared agent handoff</button><button class="button" id="saveReview">Mark reviewed</button></div><p role="status" id="reviewFeedback"></p>';
  }
  get("reviewTarget").onchange = () => {
    clear();
    source();
  };
  get("changeSearch").oninput = choices;
  root.addEventListener("input", (e) => {
    if (e.target.id === "buildOid") {
      get("buildState").textContent = buildStatus();
      get("saveReview").disabled =
        !!e.target.value.trim() &&
        buildStatus() !== "Build-reported commit matches";
      get("reviewFeedback").textContent = "";
    }
  });
  root.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const sequence = version;
    try {
      if (b.dataset.choose) {
        if (chosen.size >= 24) throw Error("Select up to 24 changes.");
        const oid = b.dataset.choose;
        chosen.set(oid, [...(candidates.get(oid) || [oid])][0]);
        get("changeSearch").value = "";
        clear();
        choices();
        get("changeSearch").focus();
      } else if (b.dataset.forget) {
        chosen.delete(b.dataset.forget);
        clear();
        choices();
        get("changeSearch").focus();
      } else if (b.id === "checkReview") {
        b.disabled = true;
        const answer = await api("review", {
          target: target().oid,
          expected: [...chosen.keys()],
        });
        if (sequence === version) {
          result = answer;
          renderResult();
          get("reviewResult").scrollIntoView({ block: "nearest" });
        }
      } else if (b.dataset.reviewdiff) {
        const { text } = await api("commit", { oid: b.dataset.reviewdiff });
        const pre = document.createElement("pre");
        pre.textContent = text || "No patch.";
        b.replaceWith(pre);
      } else if (b.id === "copyReview") {
        b.disabled = true;
        try {
          const shared = await api("share", {
            previous: priorHandoff,
            ref: target().key,
            target: result.target,
            expected: [...chosen.keys()],
            build: get("buildOid").value.trim().toLowerCase(),
          });
          priorHandoff = shared.id;
          onShare(shared);
          if (sequence !== version) return;
          const note = get("reviewFeedback");
          const area = document.createElement("textarea");
          area.className = "handofftext";
          area.readOnly = true;
          area.value = shared.text;
          area.setAttribute(
            "aria-label",
            "Identical instructions for both agents",
          );
          const copy = document.createElement("button");
          copy.className = "button";
          copy.textContent = "Copy for either agent";
          copy.onclick = async () => {
            try {
              await navigator.clipboard.writeText(shared.text);
              copy.textContent = "Copied · copy again";
            } catch {
              area.select();
            }
          };
          note.replaceChildren(
            "Shared target saved for this checkout.",
            area,
            copy,
          );
        } finally {
          b.disabled = false;
        }
      } else if (b.id === "saveReview") {
        b.disabled = true;
        const saved = await api("recordReview", {
          target: result.target,
          expected: [...chosen.keys()],
          previous: result.since?.previous || "",
          build: get("buildOid").value.trim().toLowerCase(),
        });
        onRecord(saved);
        if (sequence === version) {
          get("reviewFeedback").textContent =
            "Review saved. The next review will compare against this commit.";
          b.textContent = "Reviewed";
        }
      }
    } catch (error) {
      (
        get("reviewFeedback") || document.querySelector("#modalError")
      ).textContent = error.message;
      if (b.id === "saveReview") b.disabled = false;
    } finally {
      if (b.id === "checkReview") b.disabled = false;
    }
  });
  source();
  choices();
  try {
    const history = await api("history");
    for (const c of history) add(c.oid, c.subject);
    if (root.isConnected) choices();
  } catch {
    /* Branch tips and exact commit IDs remain selectable. */
  }
}
