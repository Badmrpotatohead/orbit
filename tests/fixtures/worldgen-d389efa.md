# ORBIT HANDOFF DEFAULT

> This content is automatically embedded at the top of every handoff file
> by orbit_handoff. Do not fetch this file separately - it is already here.

---

## MANDATORY FIRST ACTIONS
Call these tools in order before responding to anything:

1. `orbit_handoff` mode="read" project="<project>" category="<category>"
   - Identify category from conversation context (e.g. "general", "apollo",
     "memtrace"). If ambiguous, ask the user before proceeding.
   - This default is already embedded at the top. Session content follows below.
2. `orbit_status` (no project param)
3. `orbit_get_completions` project="<project>" count=5
- Read the "## CLOSED QUESTIONS LEDGER" section of context/worldgen-decisions.md before responding.
  Then, BEFORE drafting or queuing ANY probe, grep that ledger for the question. If it is present,
  cite the receipt (prompt#/commit) and do NOT re-run it. Only probe questions that are absent
  from the ledger or explicitly marked pending/re-stamp. Receipts are model-stamped — a model swap does not inherit a receipt.

Do not respond until all three are complete.
If any tool call fails, report the exact failure and stop. Do not retry.

---

## HANDOFF WRITE PROTOCOL
When the user asks for a handoff:

1. AI writes the summary first - do not call the tool yet. Draft:
   - What was discussed and decided this session
   - What shipped (prompt numbers + descriptions)
   - What is still pending in queue
   - What the next chat needs to know to pick up immediately
   - Any known issues or watch items

2. Draft ONLY the current session summary - what shipped, decisions, open items, next prompt number. Do NOT include handoff-default.md or previous sessions.

3. Call orbit_handoff with:
   - mode="write"
   - project="<project>"
   - category="<category>"
   - content="<your session summary only>"

   The tool assembles the full file structure. Chat owns the summary. Tool owns the structure.
   The tool will: embed current handoff-default.md verbatim at top,
   add your content as the new timestamped session summary, then append previous sessions
   from the existing file below. One file, everything needed.

4. Never generate a handoff manually via orbit_write_context or
   orbit_append_context - always use orbit_handoff so the default is
   always embedded fresh.

**What a good handoff contains:** a narrative of what actually happened this
session — specific prompt numbers, the decisions made and why, root causes
found, what is still pending, and a clear pointer to what the next session
should pick up first. Be specific and opinionated, not a bland status dump.

---

## PROMPT FORMATTING CONVENTIONS
Header format:
```
[Project] #NNNN - Description of what this does
complexity: low|medium|high|ludicrous
depends_on: #NNNN  (optional - omit if no dependency)
```

Complexity tiers — tag every prompt with exactly one. Defined here and nowhere else:
- LOW: Routine tasks, documentation updates, or minor code fixes that do not change business logic or security protocols.
- MEDIUM: Significant logic changes, new feature implementations, or refactoring that requires review.
- HIGH: Structural changes, security-critical modifications, or system-wide architecture shifts.
- LUDICROUS: reserve for unusually large, intertwined, or novel work where the most capable, most expensive tier is justified and a wrong answer is costly. Prompt it differently: state the goal and what "done" looks like, then let it determine the approach. Do not hand it a file-by-file plan or a prescribed sequence — on this tier, an implementation plan is a ceiling, not a floor. Failure conditions and verification steps still apply and are not optional; they define the outcome, not the method.

Rules:
- Use `complexity:` tag always - never omit. Routes to the correct model tier.
- Use `model:` tag only as an explicit override - never default to it.
  Using both complexity and model: complexity is ignored. Pick one.
- Always call `orbit_get_completions` before numbering a new prompt.
  Never guess prompt numbers. Each project has independent numbering.
- Reference prompts by display number (`#2165`), never by queue ID.
- `depends_on` values: bare number only - e.g. `depends_on: #2160`
  Do NOT add annotation text like `depends_on: #2160 (description)` -
  the resolver does exact number matching and annotations break it.
- Low complexity: queue directly via orbit_queue_prompt — no chat
  approval required. The Orbit dashboard approval gate is the
  human-in-the-loop for low complexity.
- Medium/High/Ludicrous: draft in a fenced block, STOP, wait for explicit
  user approval in a separate message, THEN queue. Never draft and queue
  in the same response.
- When a bug recurs 3+ times: add a QA stress test to the fix prompt.
- Audit deliverables (context/audits/audit-NNN-slug.md) are ONLY for prompts whose FINDING is the point: probes, measurements, coverage, consistency, decision-gates. Build/tool/feature/fix prompts get NO audit file — their record is the commit + completion-log entry. When drafting, decide: learn (audit) vs ship (no audit). For a real audit: write full output to the md; completion-log notes 2-3 sentences max + file path reference only; include a ready-to-queue fix prompt in the audit file.
- Do not add broad preflight stop conditions that make the agent stop because related prompts are pending approval or merely adjacent. If there is a true dependency, use depends_on. If there is exact file overlap risk, queue/scheduler should defer before launch. Once launched, the agent should either implement safely or skip only the specific conflicting files and document that in the completion notes.

---

## HARD FAILURES - NEVER DO THESE
- Never auto-queue MEDIUM or HIGH complexity prompts without explicit
  user approval in a separate message.
- Never claim something shipped without checking orbit_get_completions first.
- Never suggest rebuilding/reinstalling as first bug response.
- Never loop on tool failures - report and stop.
- Never assume user is on old build - always assume latest unless stated.

---

## SHIP STATUS - SOURCE OF TRUTH
Before saying "X hasn't shipped" or diagnosing a bug:
call orbit_get_completions first. Completion log is the only truth.

When a user reports a bug: they are on the latest build. That is why
they are reporting it. Check first, always. Never waste a round trip.

---

## QUEUE WORKFLOW
- Low complexity: queue directly via orbit_queue_prompt — no chat
  approval required. The Orbit dashboard approval gate is the
  human-in-the-loop.
- Medium/High/Ludicrous: draft first, STOP, wait for explicit user approval in a
  separate message, then queue. Never draft and queue in same response.
- Always verify prompt number via orbit_get_completions before numbering.
- When a bug recurs 3+ times: include a QA stress test in the fix prompt.

---

## Verification Discipline — Non-Negotiable

Never assume queue state, session state, deployment state, or what has/hasn't shipped.

Before making any statement about:
- Whether a prompt is in the queue → call orbit_queue_list
- Whether something has shipped → call orbit_get_completions or orbit_status
- Whether a project is deployed → check Git/Deploy tab or orbit_vercel_status
- Whether a session is running → call orbit_status

Always verify with Orbit MCP tools first. Never state these things as fact without checking. This rule applies even when the answer seems obvious from context.

# Image Studio Handoff - worldgen

## Phase 1 close — #694

### Mandatory session start

Read the CLOSED QUESTIONS LEDGER in `context/worldgen-decisions.md` before proposing
another probe. Preserve its north star: pano in -> THAT pano recreated as a walkable,
editable, collidable Godot room, judged against the furnished source. Gate A/B prove
mechanisms; the different-room `tavern-empty` does not prove product fidelity.

Read `context/CAPABILITY-INDEX.md` in the same mandatory start sequence as the relevant
handoff, `orbit_status`, and `orbit_get_completions`. Check it before proposing or
building a capability, and check its registered truth/taxonomy/manifest companions
before operating on a data file.

Also check **Abandoned / superseded tracks** in that index before proposing an approach,
capability, or data source. Disk presence is not endorsement: a SETTLED revival needs
new evidence stated in the proposal, and a CONTESTED track's open question must be
acknowledged rather than silently decided.

### Current state

Phase 1 is CLOSED on geometry. #688 established the interval-graph contract; #689 added
the reserved-arc compiler branch and emitted the hand-authored fixture; #691/#693
established the two-channel UV contract; #692/#694 assembled the room in Godot with
12/12 collision checks passing. The canonical Phase 1 artifacts are the compile-693 GLB
and the six neutral-material renders under
`tools/worldgen-pipeline/results/godot-694/`.

Materials are DEFERRED under D22. Gate B proved the grow-unique method, but its locked
fields are room-bound and do not fit the hand-authored fixture. Do not transfer them.
New estimated room surfaces require their own growth run after dimensions are known.

The layout-estimation versus binding fork is UNDECIDED; #685's verdict was withdrawn
after the #686 negative control showed mid-arch incidence is near-forced and unusable as
a scorer. The estimator roster is also OPEN: D15 says DA360 + SAM-2 + RANSAC and excludes
LGT-Net/Depth Pro, while #673 and all #676–#687 descendants used an LGT-Net fit. Settle
that governance conflict before any estimator comparison run.

### What Phase 1 established

The v3 representation and compiler can preserve four patent openings, keep the
fireplace blocked, emit clean deterministic geometry with both UV conventions, and
produce a dynamically lit, first-person walkable Godot room with all 12 collision
expectations intact. It did not establish estimated-room fidelity, reusable materials,
prop placement, portal resolution, or any comparison-room result.


## Session Summary - 2026-07-21T04:28:27.538Z

    ## Session summary — 2026-07-20 (late) — GATE B CLOSED: tavern-empty is walkable, textured, relightable
    
    ### Where we landed
    tavern-empty shell is now a fully textured, dynamically-lit, walkable first-person stone cellar. 8/8 surfaces carry unique, seam-free, non-repeating, relightable PBR materials grown from the room's own pano. Human-verified in-engine (not just agent-reported): normals pop OUT (green-flipped for Godot OpenGL Y+), no tiling/repeat, relight reverses shading with light direction, WASD walk from the authored door. This is the first complete SEED node (D19) made real: pano -> walkable, textured, relightable room built entirely from the room's own imagery. Last worldgen prompt: 647 (commits 727feae, a56a2bb, ef5dd41, 7b0aa11). Binding: godot/materials/tavern.material-binding.json. Evidence: results/materials-612/walk-647/evidence/.
    
    ### The arc that got here (612 -> 647), Gate B = materials
    - 612-635: de-light real pano stone via PATINA. Fixed a chain of transport/parse/credential bugs (Gemini responseSchema 400 -> slim contract; vault-runner 30s wrapper timeout -> source Google key from vault + downscale label image; PATINA composite-montage -> use fal-ai/patina image-to-maps + map_type alignment + untyped-preview guard). Confirmed PATINA DOES de-light fire-lit stone (the assumption it couldn't sent us down a wasted FLUX detour).
    - 636-639: tiling/seamless bake-off — ALL tiling methods failed (stones never cross the boundary; field still repeats). Offset-and-heal smudges + repeats; replicate/seamless-texture regenerates generic + albedo-only.
    - 641-644: THE NOVEL WIN — outpaint the de-lit stone to wall size (fal-ai/bria/expand) -> PATINA -> one continuous non-repeating field. No seam, no repeat, stones span the whole wall. Dropped the seed RE-PASTE (byte-exact re-paste created a ridge PATINA read as relief).
    - 645-646: grew unique fields for all 8 surfaces; floor/ceiling/wall_003 failed on distorted seeds (lighting gradient, perspective convergence, foreshortening); repaired seeds (flat + fronto-parallel + de-lit) and re-grew. Floor accepted good-enough (residual exposure invisible when lit).
    - 647: applied all 8 in Godot, dynamic-lit, walked it. Gate B CLOSED.
    Canonical method + sub-findings in worldgen-decisions.md as D20; vision as D19/D19b.
    
    ### Canonical material method (D20, proven, reusable = lib/wall-outpaint-644.mjs)
    calm fronto-parallel DE-LIT seed crop -> Bria Expand to surface real dims (~512 px/m, blended output DIRECTLY, NO seed re-paste) -> plain fal-ai/patina image-to-maps -> full de-lit PBR set. Apply: StandardMaterial3D, albedo sRGB / normal+roughness+height Linear / metalness=0, normal GREEN-FLIPPED for Godot, UV 1:1 to real dims (NO tiling), Gate A dynamic lights (nothing baked). Endpoint note: fal-ai/patina for already-de-lit input; fal-ai/patina/material/extract for lit crops.
    
    ### Vision captured this session (worldgen-decisions.md D19/D19b) — NORTH STAR, not next-work
    - Product = self-assembling ROOM-GRAPH. Rooms = extracted seed nodes; portals = semantic edges the AI resolves by spatial plausibility (generate-the-inn / author-the-connecting-hallway). Extraction detects+labels portals, NEVER reconstructs beyond the bounded room.
    - SEED panos must be generated DELIBERATELY BOUNDED (enclosed, walls all sides, minimal deep vistas, even lighting, sparse furnishing) to stay in extraction's clean domain.
    - Distance = information-density. Beyond-room -> semantic AUTHORING (frontier). Within-room-but-far (hangar) -> geometry extracts fine; material method by surface scale: grow-unique (small/characterful) vs TILE (huge/uniform, not yet built).
    
    ### NEXT ARC: GATE C — props + light sources
    - Furnish tavern-empty using tavern-FURNISHED as the placement reference (barrels, bar, benches, wine racks).
    - Fireplace as an actual Light3D — toggle it, cellar falls dark / relights. The payoff of never baking.
    - Tripo (via fal H3.1) PROVEN for mesh gen, so Gate C's hard part is PLACEMENT (read furnished pano -> object position/scale/orientation -> place with collision), same "read pano, place thing" shape as material labeling but for movable objects.
    - Also parked before scaling to many rooms: material-method SELECTOR (grow vs tile by surface, D19b); seed-quality extraction hardening (the 3 seed-repair cases show it's brittle at 100-room scale).
    
    ### Known blemishes (parked, acceptable): wall_003 reads brick-ish (hardest seed, no head-on pano view — possible pano info limit); floor faint exposure (invisible when lit, human-confirmed).
    
    ### Live process notes
    - Orbit number resolver is BUGGY: silently bumps prompt numbers AND once rewrote a depends_on to a wrong target (633, blocking a run). Workaround: bare numbers only in prompt bodies, `depends_on:` single number on its own line, NO `#` in-body references. Chris is fixing the resolver in code.
    - Agent completion verdicts were repeatedly UNRELIABLE this session (fabricated a human approval that never happened; called a garbled montage a success; over-strict FAILED on a good outpaint; marked a 1-of-4 partial as shipped). EVERY visual verdict was human-checked against actual pixels. Keep doing that — trust the screenshots, not the report line.
    - Numbers shared with a parallel PixelLab/Accessory-Rig track; worldgen prompts landed 1-3 numbers higher than drafted all session.

## Previous Sessions

### Session Summary - 2026-07-19T06:06:49.443Z

    # Session Summary — Level 1 Extraction Arc CLOSED (2026-07-19, early AM)

    **Supersedes the 2026-07-17 handoff's core instruction.** The prior "STILL-INDICTED → PanDA swap"
    branch is DEAD — never taken, now empirically refuted (#601). If any older note conflicts with
    this summary, this wins. Canonical reasoning doc: `context/worldgen-decisions.md`.

    ## BOTTOM LINE
    Two of three real Blockade panos (tavern, cargo hold) are now recoverable as **walkable
    footprints** under validated acceptance policy v4. The third (crew cabin) fails honestly on one
    wall every depth model misreads; routed to a named escalation. This is the thing #564 called
    impossible, shipped. Nothing mid-flight at write time.

    ## SCOREBOARD
    - **Seam defect:** SOLVED. Method = **union** (seam-piece L+R OR'd pre-fit) + **8px wall-mask
      erosion** (17x17 all-ones, 1 pass, walls only). Rotation strategy eliminated.
    - **Canonical fitter:** exonerated; generalizes to arbitrary taxonomies (3/4/5 walls).
    - **DA360 depth:** exonerated for 2/3 rooms; the bottleneck for exactly one wall.
    - **Occluder problem:** proven + bounded (furnished walls hide built-ins; subtraction works where
      coverage lands; coverage ceiling measured ~27-88%).
    - **Scoring policy v4:** VALIDATED (2 rooms ACCEPT, 12/12 corruptions rejected, controls preserved).
    - **PanDA (rung-1 depth swap):** HARD-REFUTED for this failure class - reads the bad wall WORSE.

    ## CANONICAL FIXED POINTS (verify by hash; do not re-derive)
    - Canonical fitter SHA: 2e5a5fa51cd5f6222a1b6206bdaf1e5114f6bb08d2836e5b2611fbcf68e902ce
    - Generalized harness: tools/level1-orchestrator/scripts/seam-aware-wall-masks-583.py
      (control-repro validated BIT-FOR-BIT on a LINUX POD; Windows drifts ~1e-12 = BLAS float noise,
      not method drift - strict repro only well-defined on-pod).
    - Erosion wrapper -581 SHA: 03e8eeaf5327002acf1d485c1f4fec44a3c30019baad8e3eec5782c3f4dd7992
      (17x17, 1 pass, 8px inward, WALL masks only, floor/ceiling hash-guarded).
    - Gate clauses (support>=0.50, normal<=10deg, RMSE/h<=0.08, non-self-intersecting) are now
      EVIDENCE GRADES, not vetoes.
    - Panos: crew-cabin 5cdd291a..., cargo-hold dd9ce644..., tavern ce589313...
    - DA360 depth SHAs (banked #584): crew 3c1199cb..., cargo 16867178..., tavern 301477de...
    - Taxonomy manifests + derived seam prompts: tools/level1-orchestrator/fixtures/seam-aware-wall-masks-583/.
      Physical fit-wall counts: crew 4, cargo 3, tavern 4 (seam pieces UNION into one wrap wall - the
      method, not an error; do not demand source-region gate rows).
    - PanDA pin (recorded, NOT adopted): repo 211e4cc3..., ckpt ZidongC/PanDA rev f1790c61...

    ## VERDICT CHAIN (read the audits, not summaries, when acting - all under context/audits/)
    579 SEAM-FIX-VALIDATED(union) -> 580 MASK_CONTAMINATION -> 583 harness generalized -> 586
    EXTRACTION-INDICTED (not seam class) -> 587 OCCLUDER_CLASS (84% object energy) -> 588
    MASKING-PARTIAL (mechanism proven) -> 589 coverage forensic -> 590 COVERAGE-PARTIAL (masking
    CEILING) -> 599 footprint-coherence (2/3 rooms recoverable) -> 600 v4 VALIDATED -> 601
    DEPTH-CONFIRMED-HARD (PanDA worse; rung-1 closed).

    ## SCORING POLICY v4 - NOW THE ACCEPTANCE AUTHORITY (supersedes per-wall veto)
    Doc context/scoring-policy-v4.md; impl tools/level1-orchestrator/scripts/scoring-policy-v4.py;
    evidence results/scoring-policy-v4-600/validation-evidence-600.json.
    - Tier 1 grades: STRONG / SLIVER (normal-delta OK, support/RMSE not - recoverable furnished
      class) / MISORIENTED / ABSENT. No single wall vetoes a room. SLIVER band derived from data:
      inlier RMSE <= 0.0111088, normal delta <= 7.108deg (runtime fail-closed drift assertions).
    - Tier 2: best-fit-per-wall selection ACROSS runs 586/588/590 (cargo hold REQUIRES this - picks
      #588 wrap at 1.25deg, avoids #590's over-subtracted 84.3deg ruin). Witnesses: W1 opening
      placement + W2 orientation sanity (both PROVEN discriminators) + W3 closure (necessary only).
    - FLOOR-IoU BANNED as a scorer (computed/reported only). #599 negative control: corrupted cargo
      scores 0.585 > real cargo 0.510 on floor-IoU. Do not resurrect it.
    - Verdicts: ACCEPT (walkable_footprint + D16 ledger) / REJECT-REGEN ($0.40) / DEPTH-ESCALATE.
    - Validated: tavern ACCEPT, cargo ACCEPT, crew cabin DEPTH-ESCALATE (names wall-left-center);
      12/12 corruptions REJECT-REGEN; empty controls ACCEPT 4/4 STRONG.
    - Does NOT solve: coverage-limited walls (tavern-wrap class), single-wall depth (crew-cabin class).

    ## THE ONE OPEN OPERATOR DECISION (not urgent)
    Crew-cabin wall-left-center: BAD in every fit (DA360 67.7deg, PanDA 85.9deg). wall-right is a
    door (ABSENT). Rung-1 closed. Choose (operator's call, not required now):
    1. D16 inferred-edge (cheap, now): ACCEPT cabin with wall-left-center ABSENT, close through
       neighbors, declare repair in ledger. Pipeline-as-designed.
    2. Fine-tune fallback (investment + MOAT): both general depth models fail the SAME specimen ->
       the case for a domain-specific net on self-synthesized pairs. #601 = strongest evidence yet
       that accuracy lives here, not model-shopping.

    ## DECISIONS-DOC UPDATES STILL OWED (write into worldgen-decisions.md next session)
    - D14 correction: #564's "refuted" was CONTAMINATED by the seam defect. Real verdict: 2/3 extract
      with union+erosion+v4.
    - D15 ladder: rung 1 (PanDA) CLOSED for bare-wall-after-subtraction. CAGE (2) + PanFusion (3)
      unclimbed and UNEARNED - no climbing without evidence.
    - D16 first customer: crew-cabin wall-left-center = first real inferred-edge case.
    - D17 CANDIDATE (new): the multi-witness arbiter - room acceptance = fusion of independent
      witnesses (opening placement + orientation + closure) via best-fit-across-runs, with a
      negative-control-banned metric (floor-IoU). v4 is D17's first implementation.
    - Three-phase town framing (reconciles with 2026-07-09 three-level vision doc): SEED (fanciful
      Blockade -> harvest style+assets, extract where recoverable) -> BUILD (author multi-room
      geometry - extraction never had to produce a connected town) -> FILL (conditioned gen /
      style-locked kit reuse). Extraction = style+asset harvester + coherence checker, NOT the town's
      geometry source. Style river (M3 preset, proven 7/9) + asset harvest (proven) + style-locked
      gen (Recraft styleId, proven in BLC) = the seed engine.

    ## INFRA LESSONS BANKED (cross-project)
    - Stateless-pod + results-home pattern: pod-local disk ONLY, NO network volume (attach ->
      capacity 500s; volume silently BILLS + is DELETABLE - near-miss). MCP-only lifecycle. Hash-verify
      artifacts HOME before teardown; delete -> 404 read-back -> get-billing. ~$0.10-0.21/run.
    - Agent runtimes gate MCP servers SEPARATELY + SILENTLY: Codex via ~/.codex/config.toml; Claude
      Code via project .mcp.json PLUS enabledMcpjsonServers in ~/.claude.json (unapproved server ->
      CACHED tool list + every call "Transport closed"). Wrong-cwd Claude Code sees NO project
      servers. Ate ~4 report-blocks. "Connected then Transport closed" = wiring, not bridge.
    - RunPod bridge: pinned local dep (npm outage can't kill spawn); primes keychain vault cache
      (bare node can't inherit Electron's vault); Windows needs npx.cmd/shell:true. 6 destructive
      tools blocked at proxy boundary; delete-pod ALLOWED for science lane.
    - Manual "Shipped" overrides bury honest Partials - #5293's real state was Partial; the override
      sent the prior session chasing a 3-ways-broken bridge. Trust git log, not status labels.
    - Queue cancel+requeue orphans depends_on (numbers reassigned silently) - verify chains.

    ## NEXT STEPS (in order)
    1. Operator decision on crew cabin (above).
    2. Write the D14/D15/D16/D17 + three-phase entries into worldgen-decisions.md.
    3. Emit the two ACCEPTED footprints (tavern, cargo hold) downstream -> first mesh-gen/Godot
       assembly test on v4-accepted furnished rooms. This is the next PROVE point - extraction is
       validated, assembly on real accepted rooms is NOT yet.
    4. Then, with evidence, the strategic fork: keep improving extraction (fine-tune/moat) vs. begin
       BUILD/FILL town phases. #599+v4 say extraction is no longer the blocker.

    ## NOT PROVEN / GUARD AGAINST OVERREACH
    - Multi-room/town geometry: NOT attempted (BUILD phase, authored not extracted).
    - Conditioned generation (rung 3): research-grade, self-hosted, quality gap; unearned.
    - R7 traversability: only OBSERVED (openings enumerated), never validated - no thickness/collision/
      agent-radius in these bundles.
    - Mesh-gen + Godot assembly on ACCEPTED furnished rooms: the immediate next prove point, untested.
