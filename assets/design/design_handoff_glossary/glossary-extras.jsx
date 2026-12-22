/* global React, GLOSSARY_CATEGORIES, GLOSSARY_TERMS, GLOSSARY_PATHS, getDifficulty */
/* global G, Icon, CategoryChip, KbdKey, SearchBar, ModalBackdrop, ModalHeader, NavBtn, CloseBtn, FooterHint, Section */
// Depends on globals defined in glossary-options.jsx. Load this AFTER that file.

const { useState: useStateE, useMemo: useMemoE } = React;
const TERMS_E = window.GLOSSARY_TERMS;
const CATS_E  = window.GLOSSARY_CATEGORIES;
const PATHS   = window.GLOSSARY_PATHS;
const catE    = (id) => CATS_E.find(c => c.id === id);
const termE   = (id) => TERMS_E.find(t => t.id === id);
const termsInCatE = (cid) => TERMS_E.filter(t => t.cat === cid).sort((a,b)=>a.name.localeCompare(b.name));

// ───────────────────────────────────────────────────────────────────────────
// Shared mini atoms (specific to learning + contributor + mobile)
// ───────────────────────────────────────────────────────────────────────────
const DifficultyPill = ({ level }) => {
  const map = {
    foundational: { label: "Foundational", color: "#3A8758", bars: 1 },
    intermediate: { label: "Intermediate", color: "#B58A2E", bars: 2 },
    advanced:     { label: "Advanced",     color: "#B23A3A", bars: 3 },
  };
  const m = map[level] || map.intermediate;
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5,
      padding: "2px 8px 2px 6px",
      background: G.surface, border: `1px solid ${G.border}`,
      borderRadius: 999, fontSize: 10.5, fontWeight: 600,
      color: m.color, whiteSpace: "nowrap",
    }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 1.5 }}>
        {[1,2,3].map(i => (
          <span key={i} style={{
            width: 3, height: i <= m.bars ? 7 : 4, borderRadius: 1,
            background: i <= m.bars ? m.color : G.border,
          }}/>
        ))}
      </span>
      {m.label}
    </span>
  );
};

const PrimaryBtn = ({ icon, label, iconRight, onClick, full }) => (
  <button onClick={onClick} style={{
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7,
    background: G.amber, color: "#FFFFFF",
    border: "none", borderRadius: 8,
    padding: "10px 16px", fontSize: 13, fontWeight: 600,
    cursor: "pointer", width: full ? "100%" : "auto",
    boxShadow: "inset 0 1px 0 rgba(255,255,255,0.14), 0 1px 2px rgba(60,40,15,0.12)",
    fontFamily: "var(--sans)",
  }}>
    {icon && !iconRight && <Icon name={icon} size={14} />}
    {label}
    {icon && iconRight && <Icon name={icon} size={14} />}
  </button>
);

const SecondaryBtn = ({ icon, label, full }) => (
  <button style={{
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6,
    background: "transparent", color: G.text,
    border: `1px solid ${G.borderHi}`, borderRadius: 8,
    padding: "9px 14px", fontSize: 12.5, fontWeight: 600,
    cursor: "pointer", width: full ? "100%" : "auto",
    fontFamily: "var(--sans)",
  }}>
    {icon && <Icon name={icon} size={13} />}
    {label}
  </button>
);

// ═══════════════════════════════════════════════════════════════════════════
// GlossaryLearning — C developed as a guided learning atlas
//
// Two modes:
//   - "free": full atlas + path-picker strip at top + side panel
//   - "path": step-by-step walk through one path, atlas highlights it
// ═══════════════════════════════════════════════════════════════════════════
const GlossaryLearning = ({ mode = "free", pathId = "start-here", stepIdx = 2 }) => (
  <ModalBackdrop width={1120} height={780}>
    <ModalHeader>
      <NavBtn icon="arrow_back" />
      <SearchBar placeholder="Search 47 terms…" />
      <div style={{
        display: "inline-flex", background: G.surface,
        border: `1px solid ${G.border}`, borderRadius: 7, padding: 2, gap: 2,
      }}>
        {[["view_list","List","list",false],["hub","Map","map",true]].map(([icon,label,id,active]) => (
          <button key={id} style={{
            display: "inline-flex", alignItems: "center", gap: 5,
            background: active ? G.amber : "transparent",
            color: active ? "#FFFFFF" : G.textMuted,
            border: "none", borderRadius: 5, padding: "3px 9px",
            fontSize: 11, fontWeight: 600, cursor: "pointer",
          }}>
            <Icon name={icon} size={12} />
            {label}
          </button>
        ))}
      </div>
      <CloseBtn />
    </ModalHeader>

    {mode === "free" ? <LearningFreeExplore /> : <LearningPathMode pathId={pathId} stepIdx={stepIdx} />}

    <FooterHint shortcuts={
      mode === "free"
        ? [["drag","pan"],["scroll","zoom"],["space","preview"],["P","pick a path"],["esc","close"]]
        : [["→","next step"],["←","previous"],["X","exit path"],["space","map"],["esc","close"]]
    } />
  </ModalBackdrop>
);

// ── Free explore mode ──────────────────────────────────────────────────────
const LearningFreeExplore = () => (
  <>
    {/* Path picker strip — the educational entry point */}
    <PathPickerStrip />
    <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
      <LearningMap selectedId="claude-code" pathTermIds={null} />
      <LearningFreeSidePanel />
    </div>
  </>
);

const PathPickerStrip = () => (
  <div style={{
    padding: "12px 18px",
    background: `linear-gradient(180deg, rgba(123,79,30,0.06) 0%, transparent 100%)`,
    borderBottom: `1px solid ${G.border}`,
    display: "flex", alignItems: "center", gap: 10,
  }}>
    <div style={{ display: "flex", flexDirection: "column", gap: 1, marginRight: 4 }}>
      <span style={{
        display: "inline-flex", alignItems: "center", gap: 5,
        color: G.amberHi, fontSize: 10.5, fontWeight: 700,
        letterSpacing: 1.1, textTransform: "uppercase",
      }}>
        <Icon name="route" size={12} />
        Learning paths
      </span>
      <span style={{ color: G.textMuted, fontSize: 11 }}>Curated tours through related terms</span>
    </div>
    <div style={{ flex: 1, display: "flex", gap: 6, overflow: "hidden" }}>
      {PATHS.map((p, i) => (
        <button key={p.id} style={{
          display: "flex", alignItems: "center", gap: 8,
          background: i === 0 ? G.surface : G.surface,
          border: `1px solid ${i === 0 ? G.amberLine : G.border}`,
          borderRadius: 8, padding: "7px 11px",
          cursor: "pointer", textAlign: "left",
          boxShadow: i === 0 ? "0 1px 0 rgba(255,255,255,0.4), 0 2px 6px rgba(123,79,30,0.10)" : "none",
        }}>
          <div style={{
            width: 24, height: 24, borderRadius: 6,
            background: i === 0 ? G.amberDim : G.surfaceLo,
            display: "grid", placeItems: "center",
          }}>
            <Icon name={p.icon} size={13} style={{ color: p.color }} />
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {p.starter && (
                <span style={{
                  background: G.amber, color: "#FFFFFF",
                  fontSize: 9, fontWeight: 700, letterSpacing: 0.4,
                  padding: "0 5px", borderRadius: 3,
                }}>★ START</span>
              )}
              <span style={{ color: G.textHi, fontSize: 12, fontWeight: 600 }}>{p.title}</span>
            </div>
            <span style={{ color: G.textMuted, fontSize: 10.5, fontFamily: "var(--mono)" }}>
              {p.steps.length} steps · {p.duration}
            </span>
          </div>
        </button>
      ))}
    </div>
  </div>
);

const LearningFreeSidePanel = () => {
  const term = termE("claude-code");
  const cat = catE(term.cat);
  return (
    <div style={{
      width: 320, borderLeft: `1px solid ${G.border}`,
      background: G.bgRaised, overflow: "auto", flexShrink: 0,
      display: "flex", flexDirection: "column",
    }}>
      <div style={{ padding: "16px 18px 14px", borderBottom: `1px solid ${G.border}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
          <CategoryChip catId={term.cat} />
          <DifficultyPill level={getDifficulty(term.id)} />
          <div style={{ flex: 1 }} />
          <button style={iconCircleBtnE}><Icon name="bookmark_border" size={13} /></button>
        </div>
        <h2 style={{ margin: 0, color: G.textHi, fontSize: 19, fontWeight: 700, letterSpacing: -0.3 }}>{term.name}</h2>
        <p style={{ margin: "6px 0 0", color: G.text, fontSize: 12.5, lineHeight: 1.55 }}>{term.teaser}</p>
      </div>

      <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 16, flex: 1 }}>
        <div>
          <SectionLabelE>What it is</SectionLabelE>
          <p style={{ margin: "6px 0 0", color: G.text, fontSize: 12.5, lineHeight: 1.6 }}>{term.body}</p>
        </div>

        <div>
          <SectionLabelE>Connected · {term.related.length}</SectionLabelE>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
            {term.related.map(rid => {
              const r = termE(rid);
              if (!r) return null;
              const rc = catE(r.cat);
              return (
                <button key={rid} style={{
                  display: "flex", alignItems: "center", gap: 8,
                  background: "transparent", border: "none",
                  padding: "6px 8px", borderRadius: 6,
                  cursor: "pointer", textAlign: "left",
                  color: G.textHi, fontSize: 12, fontWeight: 500,
                }}>
                  <span style={{ width: 6, height: 6, borderRadius: 999, background: rc.color, flexShrink: 0 }} />
                  <span style={{ flex: 1 }}>{r.name}</span>
                  <Icon name="arrow_outward" size={11} style={{ color: G.textDim }} />
                </button>
              );
            })}
          </div>
        </div>

        <div style={{
          marginTop: "auto",
          padding: "12px 14px",
          background: G.amberDim,
          border: `1px solid ${G.amberLine}`,
          borderRadius: 9,
          display: "flex", alignItems: "flex-start", gap: 10,
        }}>
          <Icon name="auto_awesome" size={16} fill={1} style={{ color: G.amber, marginTop: 1 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ color: G.textHi, fontSize: 12, fontWeight: 600, marginBottom: 3 }}>
              In a path: Start here
            </div>
            <div style={{ color: G.text, fontSize: 11.5, lineHeight: 1.45, marginBottom: 6 }}>
              <strong>Claude Code</strong> is step 6 of the "AI coding basics" path. Walk through it in order to see how it all connects.
            </div>
            <button style={{
              display: "inline-flex", alignItems: "center", gap: 5,
              background: G.amber, color: "#FFFFFF",
              border: "none", borderRadius: 6, padding: "5px 10px",
              fontSize: 11, fontWeight: 600, cursor: "pointer",
            }}>
              <Icon name="play_arrow" size={12} fill={1} />
              Take the path
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const SectionLabelE = ({ children }) => (
  <div style={{
    color: G.textMuted, fontSize: 9.5, fontWeight: 700,
    letterSpacing: 1.2, textTransform: "uppercase",
    display: "flex", alignItems: "center", gap: 6,
  }}>
    <span style={{ width: 3, height: 3, borderRadius: 999, background: G.amber }} />
    {children}
  </div>
);

const iconCircleBtnE = {
  width: 28, height: 28, borderRadius: 999,
  background: G.surface, border: `1px solid ${G.border}`,
  color: G.textMuted, cursor: "pointer",
  display: "grid", placeItems: "center",
};

// ── Path mode ──────────────────────────────────────────────────────────────
const LearningPathMode = ({ pathId, stepIdx }) => {
  const path = PATHS.find(p => p.id === pathId) || PATHS[0];
  const step = path.steps[stepIdx];
  const term = termE(step.term);
  const cat = catE(term.cat);
  const pathTermIds = path.steps.map(s => s.term);

  return (
    <>
      {/* Path header / stepper */}
      <div style={{
        padding: "12px 18px",
        background: G.bgRaised,
        borderBottom: `1px solid ${G.border}`,
        display: "flex", flexDirection: "column", gap: 9,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{
            width: 28, height: 28, borderRadius: 7,
            background: G.amberDim, display: "grid", placeItems: "center",
          }}>
            <Icon name={path.icon} size={15} style={{ color: G.amber }} />
          </div>
          <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{
                fontSize: 9.5, fontWeight: 700, letterSpacing: 1.1, textTransform: "uppercase",
                color: G.amberHi,
              }}>Learning path</span>
              <span style={{ color: G.textDim, fontSize: 10 }}>·</span>
              <span style={{ color: G.textMuted, fontSize: 11, fontFamily: "var(--mono)" }}>
                step {stepIdx + 1} of {path.steps.length} · {path.duration}
              </span>
            </div>
            <span style={{ color: G.textHi, fontSize: 14, fontWeight: 600 }}>{path.title}</span>
          </div>
          <button style={{
            background: "transparent", color: G.textMuted,
            border: `1px solid ${G.border}`, borderRadius: 7,
            padding: "5px 10px", fontSize: 11, fontWeight: 500, cursor: "pointer",
            display: "inline-flex", alignItems: "center", gap: 5,
          }}>
            <Icon name="close" size={12} />
            Exit path
          </button>
        </div>

        {/* Visual stepper */}
        <div style={{ display: "flex", alignItems: "center", gap: 0, marginLeft: 38 }}>
          {path.steps.map((s, i) => {
            const isDone = i < stepIdx;
            const isActive = i === stepIdx;
            const t = termE(s.term);
            return (
              <React.Fragment key={i}>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, minWidth: 0, flex: 1 }}>
                  <div style={{
                    width: isActive ? 22 : 16, height: isActive ? 22 : 16,
                    borderRadius: 999,
                    background: isActive ? G.amber : (isDone ? G.amber : G.surface),
                    border: `${isActive ? 2 : 1.5}px solid ${isDone || isActive ? G.amber : G.borderHi}`,
                    display: "grid", placeItems: "center",
                    color: isActive ? "#FFFFFF" : (isDone ? "#FFFFFF" : G.textMuted),
                    fontSize: isActive ? 11 : 9, fontWeight: 700, fontFamily: "var(--mono)",
                    boxShadow: isActive ? "0 0 0 4px rgba(123,79,30,0.12)" : "none",
                  }}>
                    {isDone ? "✓" : i + 1}
                  </div>
                  <span style={{
                    fontSize: 10, color: isActive ? G.textHi : G.textMuted,
                    fontWeight: isActive ? 600 : 500, textAlign: "center",
                    maxWidth: 100, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                  }}>{t ? t.name : s.term}</span>
                </div>
                {i < path.steps.length - 1 && (
                  <div style={{ height: 1.5, flex: 0.6,
                    background: i < stepIdx ? G.amber : G.borderHi,
                    marginBottom: 16,
                  }} />
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
        <LearningMap selectedId={step.term} pathTermIds={pathTermIds} pathStepIdx={stepIdx} />
        <PathStepPanel path={path} stepIdx={stepIdx} step={step} term={term} cat={cat} />
      </div>
    </>
  );
};

const PathStepPanel = ({ path, stepIdx, step, term, cat }) => {
  const isLast = stepIdx === path.steps.length - 1;
  return (
    <div style={{
      width: 340, borderLeft: `1px solid ${G.border}`,
      background: G.bg, overflow: "auto", flexShrink: 0,
      display: "flex", flexDirection: "column",
    }}>
      <div style={{
        padding: "20px 22px 16px",
        background: `linear-gradient(180deg, ${cat.soft} 0%, transparent 100%)`,
        borderBottom: `1px solid ${G.border}`,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
          <CategoryChip catId={term.cat} />
          <DifficultyPill level={getDifficulty(term.id)} />
        </div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 4 }}>
          <span style={{
            fontFamily: "var(--mono)", fontSize: 32, fontWeight: 700,
            color: G.amber, letterSpacing: -1, lineHeight: 1,
          }}>{stepIdx + 1}</span>
          <h2 style={{ margin: 0, color: G.textHi, fontSize: 22, fontWeight: 700, letterSpacing: -0.3 }}>{term.name}</h2>
        </div>
        <p style={{ margin: "8px 0 0", color: G.text, fontSize: 13, lineHeight: 1.5 }}>{term.teaser}</p>
      </div>

      <div style={{ padding: "16px 22px 20px", display: "flex", flexDirection: "column", gap: 16, flex: 1 }}>
        {/* Why-it-matters callout */}
        <div style={{
          padding: "12px 14px",
          background: G.amberDim,
          border: `1px solid ${G.amberLine}`,
          borderRadius: 9,
          position: "relative",
        }}>
          <div style={{
            display: "inline-flex", alignItems: "center", gap: 5,
            color: G.amberHi, fontSize: 9.5, fontWeight: 700,
            letterSpacing: 1.1, textTransform: "uppercase",
            marginBottom: 6,
          }}>
            <Icon name="bolt" size={11} fill={1} />
            Why this matters here
          </div>
          <p style={{ margin: 0, color: G.textHi, fontSize: 12.5, lineHeight: 1.55, fontWeight: 500 }}>
            {step.why}
          </p>
        </div>

        <div>
          <SectionLabelE>Definition</SectionLabelE>
          <p style={{ margin: "6px 0 0", color: G.text, fontSize: 12.5, lineHeight: 1.6 }}>{term.body}</p>
        </div>

        <div>
          <SectionLabelE>When you'd use it</SectionLabelE>
          <p style={{ margin: "6px 0 0", color: G.text, fontSize: 12.5, lineHeight: 1.6 }}>{term.use}</p>
        </div>

        {/* Nav buttons pinned to bottom */}
        <div style={{
          marginTop: "auto", paddingTop: 14,
          borderTop: `1px solid ${G.border}`,
          display: "flex", flexDirection: "column", gap: 8,
        }}>
          {!isLast ? (
            <PrimaryBtn icon="arrow_forward" iconRight full
              label={`Next: ${termE(path.steps[stepIdx+1].term)?.name || ""}`} />
          ) : (
            <PrimaryBtn icon="check" iconRight full label="Finish path" />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button style={{
              flex: 1, background: "transparent", color: G.textMuted,
              border: "none", padding: "8px", borderRadius: 7,
              fontSize: 11.5, fontWeight: 500, cursor: "pointer",
              display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
            }}>
              <Icon name="arrow_back" size={12} />
              Previous
            </button>
            <button style={{
              flex: 1, background: "transparent", color: G.textMuted,
              border: "none", padding: "8px", borderRadius: 7,
              fontSize: 11.5, fontWeight: 500, cursor: "pointer",
              display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
            }}>
              <Icon name="more_horiz" size={13} />
              Full definition
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// ── The map (used in both modes) ───────────────────────────────────────────
const LearningMap = ({ selectedId, pathTermIds, pathStepIdx }) => {
  const W = 760, H = 540;
  const inPath = !!pathTermIds;
  const clusters = [
    { cat: "agents",   cx: 220, cy: 200, r: 130, label: "Agents" },
    { cat: "models",   cx: 540, cy: 180, r: 130, label: "Models" },
    { cat: "runtime",  cx: 170, cy: 420, r: 80,  label: "Runtime" },
    { cat: "concepts", cx: 430, cy: 440, r: 80,  label: "Concepts" },
    { cat: "infra",    cx: 630, cy: 420, r: 70,  label: "Infra" },
  ];

  const nodes = [];
  clusters.forEach(cl => {
    const cat = catE(cl.cat);
    const terms = termsInCatE(cl.cat).slice(0, cl.cat === "agents" ? 10 : cl.cat === "models" ? 10 : 4);
    terms.forEach((t, i) => {
      const ang = (i / terms.length) * Math.PI * 2 + (cl.cat === "agents" ? -0.6 : 0.2);
      const rr = cl.r * (0.55 + ((i*37)%100)/250);
      const x = cl.cx + Math.cos(ang) * rr;
      const y = cl.cy + Math.sin(ang) * rr;
      nodes.push({ ...t, x, y, color: cat.color });
    });
  });

  const placed = Object.fromEntries(nodes.map(n => [n.id, n]));
  // Path indexes: where each path term is in the sequence
  const pathIdxOf = inPath ? Object.fromEntries(pathTermIds.map((id, i) => [id, i])) : {};

  // Generic edges (only show among non-path nodes when in path mode, faded)
  const genericEdges = [];
  nodes.forEach(n => {
    (n.related || []).forEach(rid => {
      if (placed[rid] && n.id < rid) genericEdges.push([n, placed[rid]]);
    });
  });

  // Path edges: connect consecutive path-step nodes
  const pathEdges = [];
  if (inPath) {
    for (let i = 0; i < pathTermIds.length - 1; i++) {
      const a = placed[pathTermIds[i]];
      const b = placed[pathTermIds[i+1]];
      if (a && b) pathEdges.push([a, b, i]);
    }
  }

  return (
    <div style={{
      flex: 1, position: "relative", overflow: "hidden",
      background: `
        radial-gradient(ellipse at 28% 35%, rgba(123,79,30,0.04), transparent 50%),
        radial-gradient(ellipse at 75% 70%, rgba(46,93,168,0.04), transparent 55%),
        ${G.bg}
      `,
    }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
        {/* Clusters */}
        {clusters.map(cl => {
          const c = catE(cl.cat);
          const dim = inPath ? 0.4 : 1;
          return (
            <g key={cl.cat} opacity={dim}>
              <circle cx={cl.cx} cy={cl.cy} r={cl.r}
                fill={c.soft} stroke={c.color} strokeOpacity={0.18}
                strokeDasharray="3 4" />
              <text x={cl.cx} y={cl.cy - cl.r - 8} textAnchor="middle"
                fill={c.color} fontSize="10" fontWeight="700"
                style={{ letterSpacing: "1.4px", textTransform: "uppercase", fontFamily: "var(--sans)" }}>
                {cl.label.toUpperCase()} · {termsInCatE(cl.cat).length}
              </text>
            </g>
          );
        })}

        {/* Faint generic edges (always) */}
        {genericEdges.map(([a, b], i) => {
          const isPath = inPath && pathIdxOf[a.id] != null && pathIdxOf[b.id] != null && Math.abs(pathIdxOf[a.id] - pathIdxOf[b.id]) === 1;
          if (isPath) return null;
          return (
            <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              stroke="rgba(74,63,48,0.08)" strokeWidth="1" opacity={inPath ? 0.4 : 1} />
          );
        })}

        {/* Path edges (bold amber, numbered) */}
        {pathEdges.map(([a, b, i], k) => {
          const done = i < pathStepIdx;
          const active = i === pathStepIdx - 1 || i === pathStepIdx;
          return (
            <line key={k} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              stroke={G.amber}
              strokeWidth={active ? 2.5 : 2}
              opacity={done || active ? 0.85 : 0.4} />
          );
        })}

        {/* Nodes */}
        {nodes.map(n => {
          const isSel = n.id === selectedId;
          const pathIdx = pathIdxOf[n.id];
          const isPathNode = pathIdx != null;
          let dim = 1;
          if (inPath && !isPathNode) dim = 0.35;
          const radius = isSel ? 11 : (isPathNode ? 7 : 5.5);

          return (
            <g key={n.id} opacity={dim} style={{ cursor: "pointer" }}>
              <circle cx={n.x} cy={n.y} r={radius}
                fill={isSel ? n.color : (isPathNode ? G.amber : "#FFFFFF")}
                stroke={isPathNode ? G.amber : n.color}
                strokeWidth={isSel ? 2.5 : (isPathNode ? 2 : 1.5)} />
              {isSel && (
                <circle cx={n.x} cy={n.y} r={radius + 7}
                  fill="none" stroke={n.color} strokeWidth="1.4" opacity={0.4} />
              )}
              {isPathNode && (
                <text x={n.x} y={n.y + 3.5} textAnchor="middle"
                  fill={isSel ? "#FFFFFF" : "#FFFFFF"}
                  fontSize={isSel ? "11" : "9"} fontWeight="700"
                  style={{ fontFamily: "var(--mono)", pointerEvents: "none" }}>
                  {pathIdx + 1}
                </text>
              )}
              <text x={n.x} y={n.y + radius + 11} textAnchor="middle"
                fill={isSel ? G.textHi : G.text}
                fontSize={isSel ? "11" : "10.5"}
                fontWeight={isSel ? 700 : (isPathNode ? 600 : 500)}
                style={{ fontFamily: "var(--sans)", pointerEvents: "none" }}>
                {n.name}
              </text>
            </g>
          );
        })}
      </svg>

      {/* Zoom controls */}
      <div style={{
        position: "absolute", bottom: 14, left: 14,
        background: G.surface, border: `1px solid ${G.border}`, borderRadius: 8,
        display: "flex", flexDirection: "column", padding: 3,
        boxShadow: "0 2px 6px rgba(60,40,15,0.08)",
      }}>
        {["add","remove","fit_screen"].map((i,k) => (
          <button key={i} style={{
            width: 26, height: 26, border: "none",
            background: "transparent", color: G.textMuted, cursor: "pointer",
            display: "grid", placeItems: "center",
            borderTop: k > 0 ? `1px solid ${G.border}` : "none",
          }}>
            <Icon name={i} size={14} />
          </button>
        ))}
      </div>

      {/* Legend */}
      {inPath ? (
        <div style={{
          position: "absolute", bottom: 14, right: 14,
          background: G.surface, border: `1px solid ${G.border}`, borderRadius: 8,
          padding: "8px 12px", fontSize: 11, color: G.textMuted,
          display: "flex", alignItems: "center", gap: 12,
          boxShadow: "0 2px 6px rgba(60,40,15,0.08)",
        }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 12, height: 12, borderRadius: 999, background: G.amber, display: "grid", placeItems: "center", color: "#fff", fontSize: 8, fontWeight: 700, fontFamily: "var(--mono)" }}>n</span>
            path step
          </span>
          <span style={{ width: 1, height: 12, background: G.border }} />
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 12, height: 1.5, background: G.amber }} />
            sequence
          </span>
        </div>
      ) : (
        <div style={{
          position: "absolute", top: 14, right: 14,
          background: G.surface, border: `1px solid ${G.border}`, borderRadius: 8,
          padding: "5px 10px", fontSize: 11, color: G.textMuted,
          display: "flex", alignItems: "center", gap: 6,
          boxShadow: "0 2px 6px rgba(60,40,15,0.08)",
        }}>
          <Icon name="shuffle" size={12} />
          <span>Random walk</span>
          <KbdKey>R</KbdKey>
        </div>
      )}
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════════════
// GlossarySuggest — contributor flow modal
// ═══════════════════════════════════════════════════════════════════════════
const GlossarySuggest = ({ state = "filled" }) => (
  <ModalBackdrop width={680} height={780}>
    <div style={{
      display: "flex", alignItems: "center", gap: 10,
      padding: "16px 22px",
      borderBottom: `1px solid ${G.border}`,
      background: G.bgRaised,
    }}>
      <div style={{
        width: 28, height: 28, borderRadius: 7,
        background: G.amberDim, display: "grid", placeItems: "center",
      }}>
        <Icon name="lightbulb" size={15} fill={1} style={{ color: G.amber }} />
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ color: G.textHi, fontSize: 14, fontWeight: 600 }}>Suggest a term</div>
        <div style={{ color: G.textMuted, fontSize: 11.5 }}>
          {state === "submitted" ? "Suggestion received" : "Help expand the glossary — curated weekly"}
        </div>
      </div>
      <CloseBtn />
    </div>
    {state === "submitted" ? <SuggestSubmitted /> : <SuggestForm filled={state === "filled"} />}
  </ModalBackdrop>
);

const FormField = ({ label, hint, optional, children }) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
    <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
      <span style={{
        color: G.textHi, fontSize: 11.5, fontWeight: 600,
        letterSpacing: 0.1,
      }}>{label}</span>
      {optional && (
        <span style={{ color: G.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>optional</span>
      )}
      <div style={{ flex: 1 }} />
      {hint && <span style={{ color: G.textMuted, fontSize: 10.5 }}>{hint}</span>}
    </div>
    {children}
  </div>
);

const Input = ({ value, placeholder, mono }) => (
  <div style={{
    background: G.surface, border: `1px solid ${G.border}`,
    borderRadius: 7, padding: "9px 12px",
    fontSize: 13, color: value ? G.textHi : G.textDim,
    fontFamily: mono ? "var(--mono)" : "var(--sans)",
    boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
  }}>{value || placeholder}</div>
);

const Textarea = ({ value, placeholder, rows = 3 }) => (
  <div style={{
    background: G.surface, border: `1px solid ${G.border}`,
    borderRadius: 7, padding: "9px 12px",
    fontSize: 13, color: value ? G.text : G.textDim,
    lineHeight: 1.55,
    minHeight: rows * 18, whiteSpace: "pre-wrap",
    boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
  }}>{value || placeholder}</div>
);

const SuggestForm = ({ filled }) => (
  <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
    {/* Left: form */}
    <div style={{ flex: 1, overflow: "auto", padding: "20px 24px", display: "flex", flexDirection: "column", gap: 16 }}>
      <FormField label="Term name" hint="As you'd write it in a heading">
        <Input value={filled ? "Prompt caching" : ""} placeholder="e.g. Prompt caching" />
      </FormField>

      <FormField label="Category">
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {CATS_E.map(c => {
            const selected = filled && c.id === "models";
            return (
              <button key={c.id} style={{
                display: "inline-flex", alignItems: "center", gap: 6,
                background: selected ? c.soft : G.surface,
                color: selected ? c.color : G.text,
                border: `1px solid ${selected ? c.color + "55" : G.border}`,
                borderRadius: 999, padding: "5px 11px",
                fontSize: 11.5, fontWeight: selected ? 600 : 500,
                cursor: "pointer",
              }}>
                <span style={{ width: 6, height: 6, borderRadius: 999, background: c.color }} />
                {c.short}
              </button>
            );
          })}
        </div>
      </FormField>

      <FormField label="One-line definition" hint={filled ? "84 / 140" : "Up to 140 chars"}>
        <Textarea rows={2}
          value={filled ? "A provider-side optimisation that reuses prefix tokens across calls, cutting cost and latency." : ""}
          placeholder="As you'd explain it to a teammate in a sentence." />
      </FormField>

      <FormField label="Why it matters" optional hint="The hook — what makes this worth knowing">
        <Textarea rows={3}
          value={filled ? "Big deal for agentic loops where the same system prompt + tool definitions ride along every turn. Can cut bills by 50–90% if your harness uses it." : ""}
          placeholder="What problem does this solve? What's the surprising thing about it?" />
      </FormField>

      <FormField label="Related terms" optional>
        <div style={{
          background: G.surface, border: `1px solid ${G.border}`,
          borderRadius: 7, padding: "7px 10px",
          display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center",
          minHeight: 38,
          boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
        }}>
          {filled ? (
            <>
              {[["token","#2E5DA8"], ["context-window","#2E5DA8"], ["agentic-loop","#7B4F1E"]].map(([n, col]) => {
                const t = termE(n);
                return (
                  <span key={n} style={{
                    display: "inline-flex", alignItems: "center", gap: 5,
                    background: G.bg, border: `1px solid ${G.border}`,
                    borderRadius: 999, padding: "2px 4px 2px 8px",
                    fontSize: 11, fontWeight: 600, color: G.textHi,
                  }}>
                    <span style={{ width: 5, height: 5, borderRadius: 999, background: col }} />
                    {t ? t.name : n}
                    <button style={{
                      width: 16, height: 16, border: "none", background: "transparent",
                      color: G.textMuted, cursor: "pointer", display: "grid", placeItems: "center",
                    }}><Icon name="close" size={11} /></button>
                  </span>
                );
              })}
              <span style={{ color: G.textDim, fontSize: 11.5, padding: "0 4px" }}>type to add…</span>
            </>
          ) : (
            <span style={{ color: G.textDim, fontSize: 12.5 }}>Type to add — tokens, context-window…</span>
          )}
        </div>
      </FormField>

      <FormField label="Reference URL" optional>
        <Input mono value={filled ? "https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching" : ""}
          placeholder="docs.anthropic.com/…" />
      </FormField>
    </div>

    {/* Right: reassurance + actions */}
    <div style={{
      width: 240, background: G.bgRaised,
      borderLeft: `1px solid ${G.border}`,
      padding: "20px 18px", display: "flex", flexDirection: "column", gap: 14,
      flexShrink: 0,
    }}>
      <div>
        <SectionLabelE>What happens next</SectionLabelE>
        <ol style={{ margin: "8px 0 0", padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 7 }}>
          {[
            ["edit", "We review weekly", "Curated by the Orbit team"],
            ["how_to_reg", "You'll be credited", "Optional contributor handle"],
            ["bolt", "Goes live in v2.20×x", "Or sooner for hot terms"],
          ].map(([icon, h, d], i) => (
            <li key={i} style={{ display: "flex", gap: 9 }}>
              <div style={{
                width: 22, height: 22, borderRadius: 6,
                background: G.amberDim, display: "grid", placeItems: "center", flexShrink: 0,
              }}>
                <Icon name={icon} size={11} style={{ color: G.amber }} />
              </div>
              <div>
                <div style={{ color: G.textHi, fontSize: 11.5, fontWeight: 600 }}>{h}</div>
                <div style={{ color: G.textMuted, fontSize: 10.5, lineHeight: 1.4 }}>{d}</div>
              </div>
            </li>
          ))}
        </ol>
      </div>

      <div style={{ flex: 1 }} />

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <PrimaryBtn full label="Submit suggestion" icon="send" iconRight />
        <SecondaryBtn full label="Save as draft" />
      </div>
      <div style={{
        fontSize: 10.5, color: G.textMuted, textAlign: "center", lineHeight: 1.5,
      }}>
        Or email <span style={{ fontFamily: "var(--mono)", color: G.text }}>glossary@orbit.dev</span>
      </div>
    </div>
  </div>
);

const SuggestSubmitted = () => (
  <div style={{
    flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
    padding: 40, gap: 18, textAlign: "center",
  }}>
    <div style={{
      width: 72, height: 72, borderRadius: 20,
      background: G.amberDim, border: `1px solid ${G.amberLine}`,
      display: "grid", placeItems: "center",
      boxShadow: "0 4px 14px rgba(123,79,30,0.10)",
    }}>
      <Icon name="check" size={36} fill={1} style={{ color: G.amber }} />
    </div>
    <div>
      <h2 style={{ margin: 0, color: G.textHi, fontSize: 22, fontWeight: 700, letterSpacing: -0.3 }}>
        Suggestion received — thanks!
      </h2>
      <p style={{ margin: "8px 0 0", color: G.textMuted, fontSize: 13, lineHeight: 1.55, maxWidth: 420 }}>
        We review submissions every Friday. You'll get a note at the email on your Orbit account when <strong style={{ color: G.textHi }}>Prompt caching</strong> goes live.
      </p>
    </div>

    <div style={{
      display: "flex", flexDirection: "column", gap: 10,
      background: G.surface, border: `1px solid ${G.border}`,
      borderRadius: 10, padding: "14px 18px",
      width: 380, maxWidth: "100%",
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Icon name="receipt_long" size={14} style={{ color: G.textMuted }} />
        <span style={{
          color: G.textMuted, fontSize: 10, fontWeight: 700,
          letterSpacing: 1.1, textTransform: "uppercase",
        }}>Receipt</span>
        <div style={{ flex: 1 }} />
        <span style={{ color: G.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>#gs-2026-0114</span>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ color: G.text, fontSize: 12 }}>Term</span>
        <span style={{ color: G.textHi, fontSize: 12.5, fontWeight: 600 }}>Prompt caching</span>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ color: G.text, fontSize: 12 }}>Category</span>
        <CategoryChip catId="models" />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ color: G.text, fontSize: 12 }}>Submitted</span>
        <span style={{ color: G.textMuted, fontSize: 12, fontFamily: "var(--mono)" }}>just now</span>
      </div>
    </div>

    <div style={{ display: "flex", gap: 10, marginTop: 4 }}>
      <SecondaryBtn icon="add" label="Suggest another" />
      <PrimaryBtn icon="arrow_forward" iconRight label="Back to glossary" />
    </div>
  </div>
);

// ═══════════════════════════════════════════════════════════════════════════
// Mobile A — index + detail
// ═══════════════════════════════════════════════════════════════════════════
const MobileGlossaryA_Index = () => (
  <window.IOSDevice>
    <div style={{
      height: "100%", width: "100%",
      background: G.bg, display: "flex", flexDirection: "column",
      fontFamily: "var(--sans)",
      color: G.textHi,
      paddingTop: 54,
    }}>
      {/* Top bar */}
      <div style={{
        padding: "8px 16px 12px",
        borderBottom: `1px solid ${G.border}`,
        background: G.bg,
        display: "flex", flexDirection: "column", gap: 10,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <button style={{
            width: 32, height: 32, border: "none", background: "transparent",
            color: G.text, display: "grid", placeItems: "center", cursor: "pointer",
          }}><Icon name="close" size={20} /></button>
          <h1 style={{ flex: 1, margin: 0, color: G.textHi, fontSize: 18, fontWeight: 700, letterSpacing: -0.2 }}>Glossary</h1>
          <button style={{
            width: 32, height: 32, borderRadius: 8,
            border: "none", background: G.amberDim, color: G.amber,
            display: "grid", placeItems: "center", cursor: "pointer",
          }}><Icon name="hub" size={17} /></button>
        </div>
        <div style={{
          display: "flex", alignItems: "center", gap: 8,
          background: G.surface, border: `1px solid ${G.border}`,
          borderRadius: 10, padding: "8px 12px",
        }}>
          <Icon name="search" size={16} style={{ color: G.textMuted }} />
          <span style={{ flex: 1, color: G.textDim, fontSize: 14 }}>Search 47 terms…</span>
        </div>
      </div>

      {/* Filter pills */}
      <div style={{
        padding: "10px 16px 6px",
        display: "flex", gap: 6, overflow: "auto",
        flexShrink: 0,
      }}>
        {[
          { label: "All", count: 47, active: true },
          { label: "Pinned", count: 3, icon: "bookmark" },
          { label: "Recent", count: 5, icon: "history" },
          { label: "Foundational", icon: "school" },
        ].map((p, i) => (
          <button key={i} style={{
            display: "inline-flex", alignItems: "center", gap: 5,
            background: p.active ? G.amberDim : G.surface,
            color: p.active ? G.amberHi : G.textMuted,
            border: `1px solid ${p.active ? G.amberLine : G.border}`,
            borderRadius: 999, padding: "5px 11px",
            fontSize: 12, fontWeight: p.active ? 600 : 500,
            cursor: "pointer", whiteSpace: "nowrap",
            flexShrink: 0,
          }}>
            {p.icon && <Icon name={p.icon} size={12} />}
            {p.label}
            {p.count != null && <span style={{ fontFamily: "var(--mono)", fontSize: 11, opacity: 0.8 }}>{p.count}</span>}
          </button>
        ))}
      </div>

      {/* Term list — single column */}
      <div style={{ flex: 1, overflow: "auto", padding: "10px 16px 100px" }}>
        {CATS_E.slice(0, 2).map(cat => {
          const items = termsInCatE(cat.id).slice(0, cat.id === "agents" ? 6 : 5);
          return (
            <div key={cat.id} style={{ marginBottom: 18 }}>
              <div style={{
                display: "flex", alignItems: "center", gap: 8,
                margin: "10px 0",
              }}>
                <div style={{
                  width: 22, height: 22, borderRadius: 6, background: cat.soft,
                  display: "grid", placeItems: "center",
                }}>
                  <Icon name={cat.icon} size={13} style={{ color: cat.color }} />
                </div>
                <span style={{
                  color: G.textHi, fontSize: 11, fontWeight: 700,
                  letterSpacing: 1.1, textTransform: "uppercase",
                }}>{cat.label}</span>
                <span style={{
                  color: cat.color, fontFamily: "var(--mono)", fontSize: 10.5, fontWeight: 600,
                  background: cat.soft, padding: "1px 7px", borderRadius: 999,
                }}>{items.length}</span>
                <div style={{ flex: 1, height: 1, background: G.border }} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                {items.map(t => (
                  <div key={t.id} style={{
                    position: "relative",
                    background: G.surface, border: `1px solid ${G.border}`,
                    borderRadius: 10, padding: "11px 14px 11px 16px",
                  }}>
                    <div style={{
                      position: "absolute", left: 0, top: 10, bottom: 10, width: 3,
                      borderRadius: 2, background: cat.color,
                    }} />
                    <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 3 }}>
                      <span style={{ color: G.textHi, fontSize: 14, fontWeight: 600 }}>{t.name}</span>
                      <div style={{ flex: 1 }} />
                      <Icon name="chevron_right" size={16} style={{ color: G.textDim }} />
                    </div>
                    <div style={{ color: G.textMuted, fontSize: 12, lineHeight: 1.45, paddingRight: 12 }}>
                      {t.teaser}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* Floating action button */}
      <button style={{
        position: "absolute", bottom: 100, right: 16,
        width: 52, height: 52, borderRadius: 999,
        background: G.amber, color: "#FFFFFF", border: "none",
        boxShadow: "0 6px 16px rgba(123,79,30,0.30), inset 0 1px 0 rgba(255,255,255,0.18)",
        display: "grid", placeItems: "center", cursor: "pointer",
        zIndex: 10,
      }}>
        <Icon name="lightbulb" size={22} fill={1} />
      </button>
    </div>
  </window.IOSDevice>
);

const MobileGlossaryA_Detail = () => {
  const term = termE("aider");
  const cat = catE(term.cat);
  return (
    <window.IOSDevice>
      <div style={{
        height: "100%", width: "100%",
        background: G.bg, display: "flex", flexDirection: "column",
        fontFamily: "var(--sans)", color: G.textHi,
        paddingTop: 54,
      }}>
        {/* Sticky top bar with back */}
        <div style={{
          padding: "8px 12px 10px",
          background: G.bg,
          display: "flex", alignItems: "center", gap: 6,
          borderBottom: `1px solid ${G.border}`,
        }}>
          <button style={{
            display: "inline-flex", alignItems: "center", gap: 4,
            background: "transparent", border: "none",
            color: G.amber, fontSize: 15, fontWeight: 500, cursor: "pointer",
            padding: "6px 8px",
          }}>
            <Icon name="chevron_left" size={20} />
            Glossary
          </button>
          <div style={{ flex: 1 }} />
          <button style={mobileIconBtn}><Icon name="bookmark_border" size={20} /></button>
          <button style={mobileIconBtn}><Icon name="ios_share" size={19} /></button>
        </div>

        <div style={{ flex: 1, overflow: "auto", paddingBottom: 100 }}>
          {/* Hero */}
          <div style={{
            padding: "18px 18px 20px",
            background: `linear-gradient(180deg, ${cat.soft} 0%, transparent 100%)`,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
              <CategoryChip catId={term.cat} size="md" />
              <DifficultyPill level={getDifficulty(term.id)} />
            </div>
            <h1 style={{ margin: 0, color: G.textHi, fontSize: 28, fontWeight: 700, letterSpacing: -0.4 }}>{term.name}</h1>
            <p style={{ margin: "8px 0 0", color: G.text, fontSize: 15, lineHeight: 1.45, textWrap: "pretty" }}>{term.teaser}</p>
          </div>

          <div style={{ padding: "16px 18px 0", display: "flex", flexDirection: "column", gap: 22 }}>
            <MobSection title="What it is">
              <p style={{ margin: 0, color: G.text, fontSize: 14, lineHeight: 1.6 }}>{term.body}</p>
            </MobSection>

            <MobSection title="Common operations">
              <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 7 }}>
                {[
                  "Refactoring backend logic with auto Git commit tracking.",
                  "Voice-to-code programming directly in the terminal.",
                  "Applying AI changes safely with easy undo.",
                ].map((op, i) => (
                  <li key={i} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                    <span style={{
                      flexShrink: 0, marginTop: 7,
                      width: 4, height: 4, borderRadius: 999, background: G.amber,
                    }} />
                    <span style={{ color: G.text, fontSize: 14, lineHeight: 1.5 }}>{op}</span>
                  </li>
                ))}
              </ul>
            </MobSection>

            <MobSection title="When you'd use it">
              <p style={{ margin: 0, color: G.text, fontSize: 14, lineHeight: 1.6 }}>{term.use}</p>
            </MobSection>

            <MobSection title="Related terms">
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {term.related.map(rid => {
                  const r = termE(rid);
                  if (!r) return null;
                  const rc = catE(r.cat);
                  return (
                    <button key={rid} style={{
                      display: "inline-flex", alignItems: "center", gap: 6,
                      background: G.surface, border: `1px solid ${G.border}`,
                      borderRadius: 999, padding: "6px 12px 6px 10px",
                      color: G.textHi, fontSize: 13, fontWeight: 600, cursor: "pointer",
                    }}>
                      <span style={{ width: 6, height: 6, borderRadius: 999, background: rc.color }} />
                      {r.name}
                    </button>
                  );
                })}
              </div>
            </MobSection>

            <MobSection title="Going deeper">
              <a style={{
                display: "flex", alignItems: "center", gap: 10,
                padding: "12px 14px",
                background: G.surface, border: `1px solid ${G.border}`, borderRadius: 10,
                color: G.link, fontSize: 13, textDecoration: "none",
                fontFamily: "var(--mono)",
              }}>
                <Icon name="open_in_new" size={14} />
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{term.deeper}</span>
              </a>
            </MobSection>

            {/* Inline suggest CTA */}
            <div style={{
              padding: "14px 16px",
              background: G.amberDim, border: `1px solid ${G.amberLine}`,
              borderRadius: 12, display: "flex", alignItems: "center", gap: 12,
              marginTop: 8,
            }}>
              <Icon name="lightbulb" size={18} fill={1} style={{ color: G.amber, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: G.textHi, fontSize: 12.5, fontWeight: 600 }}>Improve this entry</div>
                <div style={{ color: G.textMuted, fontSize: 11.5 }}>Suggest a fix or a missing related term</div>
              </div>
              <Icon name="arrow_forward" size={16} style={{ color: G.amber }} />
            </div>
          </div>
        </div>

        {/* Bottom prev/next bar */}
        <div style={{
          position: "absolute", left: 0, right: 0, bottom: 28,
          padding: "10px 16px",
          background: "rgba(245,240,232,0.92)",
          backdropFilter: "blur(20px)",
          borderTop: `1px solid ${G.border}`,
          display: "flex", alignItems: "center", gap: 8,
        }}>
          <button style={mobilePrevNextBtn}>
            <Icon name="chevron_left" size={16} />
            <span style={{ marginLeft: 4 }}>Agentic loop</span>
          </button>
          <button style={{ ...mobilePrevNextBtn, justifyContent: "flex-end" }}>
            <span style={{ marginRight: 4 }}>Base44</span>
            <Icon name="chevron_right" size={16} />
          </button>
        </div>
      </div>
    </window.IOSDevice>
  );
};

const mobileIconBtn = {
  width: 36, height: 36, borderRadius: 999,
  background: "transparent", border: "none",
  color: G.text, cursor: "pointer",
  display: "grid", placeItems: "center",
};

const mobilePrevNextBtn = {
  flex: 1, display: "flex", alignItems: "center",
  background: G.surface, border: `1px solid ${G.border}`,
  borderRadius: 10, padding: "9px 12px",
  color: G.textHi, fontSize: 12.5, fontWeight: 600,
  cursor: "pointer",
};

const MobSection = ({ title, children }) => (
  <section>
    <div style={{
      color: G.textMuted, fontSize: 10.5, fontWeight: 700,
      letterSpacing: 1.2, textTransform: "uppercase",
      marginBottom: 9,
      display: "flex", alignItems: "center", gap: 8,
    }}>
      <span style={{ width: 4, height: 4, borderRadius: 999, background: G.amber }} />
      {title}
    </div>
    {children}
  </section>
);

// ═══════════════════════════════════════════════════════════════════════════
// Mobile C — simplified atlas + bottom sheet
// ═══════════════════════════════════════════════════════════════════════════
const MobileGlossaryC = () => (
  <window.IOSDevice>
    <div style={{
      height: "100%", width: "100%",
      background: G.bg, display: "flex", flexDirection: "column",
      fontFamily: "var(--sans)", color: G.textHi,
      position: "relative",
      paddingTop: 54,
    }}>
      {/* Top bar */}
      <div style={{
        padding: "8px 16px 10px",
        display: "flex", alignItems: "center", gap: 8,
        background: G.bg, borderBottom: `1px solid ${G.border}`,
      }}>
        <button style={{
          width: 32, height: 32, border: "none", background: "transparent",
          color: G.text, display: "grid", placeItems: "center", cursor: "pointer",
        }}><Icon name="close" size={20} /></button>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center" }}>
          <span style={{ color: G.textHi, fontSize: 14, fontWeight: 600 }}>Atlas</span>
          <span style={{ color: G.textMuted, fontSize: 10.5, fontFamily: "var(--mono)" }}>agents · 23 terms</span>
        </div>
        <button style={{
          width: 32, height: 32, borderRadius: 8,
          border: "none", background: G.surface, color: G.text,
          display: "grid", placeItems: "center", cursor: "pointer",
        }}><Icon name="view_list" size={16} /></button>
      </div>

      {/* Cluster pager */}
      <div style={{
        padding: "10px 16px",
        display: "flex", alignItems: "center", gap: 8,
        background: G.bg,
      }}>
        <Icon name="chevron_left" size={20} style={{ color: G.textDim }} />
        <div style={{ flex: 1, display: "flex", justifyContent: "center", gap: 5 }}>
          {CATS_E.map((c, i) => (
            <span key={c.id} style={{
              width: i === 0 ? 22 : 6, height: 6, borderRadius: 999,
              background: i === 0 ? c.color : G.borderHi,
              transition: "all 200ms",
            }} />
          ))}
        </div>
        <Icon name="chevron_right" size={20} style={{ color: G.amber }} />
      </div>

      {/* Map area */}
      <div style={{
        flex: 1, position: "relative", overflow: "hidden",
        background: `radial-gradient(ellipse at 50% 40%, rgba(123,79,30,0.06), transparent 60%), ${G.bg}`,
      }}>
        <svg viewBox="0 0 360 480" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
          <circle cx="180" cy="220" r="150" fill="rgba(123,79,30,0.08)"
            stroke="#7B4F1E" strokeOpacity="0.20" strokeDasharray="3 4" />
          <text x="180" y="58" textAnchor="middle"
            fill="#7B4F1E" fontSize="11" fontWeight="700"
            style={{ letterSpacing: "1.4px", fontFamily: "var(--sans)" }}>
            AGENTS · 23
          </text>

          {[
            ["Claude Code", 180, 220, true],
            ["Aider", 90, 170],
            ["Cursor", 280, 175],
            ["Cline", 105, 280],
            ["MCP", 270, 280],
            ["Devin", 200, 100],
            ["Agentic loop", 145, 330],
            ["Tool use", 240, 330],
            ["Continue", 95, 230],
            ["Windsurf", 290, 230],
          ].map(([name, x, y, sel], i) => (
            <g key={i}>
              {sel ? (
                <>
                  <circle cx={x} cy={y} r="18" fill="none" stroke="#7B4F1E" strokeWidth="1.5" opacity="0.4" />
                  <circle cx={x} cy={y} r="12" fill="#7B4F1E" stroke="#7B4F1E" strokeWidth="2" />
                </>
              ) : (
                <circle cx={x} cy={y} r="7" fill="#FFFFFF" stroke="#7B4F1E" strokeWidth="1.5" />
              )}
              <text x={x} y={y + (sel ? 32 : 22)} textAnchor="middle"
                fill={sel ? "#2A2117" : "#4A3F30"}
                fontSize={sel ? "12" : "10.5"} fontWeight={sel ? 700 : 500}
                style={{ fontFamily: "var(--sans)" }}>
                {name}
              </text>
            </g>
          ))}

          {/* edges from selected */}
          {[[90,170],[280,175],[145,330],[240,330],[270,280]].map(([x,y], i) => (
            <line key={i} x1="180" y1="220" x2={x} y2={y}
              stroke="#7B4F1E" strokeWidth="1.4" opacity="0.5" />
          ))}
        </svg>
      </div>

      {/* Bottom sheet — peek state */}
      <div style={{
        position: "absolute", left: 0, right: 0, bottom: 0,
        background: G.surface,
        borderTop: `1px solid ${G.border}`,
        borderRadius: "16px 16px 0 0",
        boxShadow: "0 -8px 24px rgba(60,40,15,0.10)",
        padding: "10px 18px 36px",
        maxHeight: "55%",
        display: "flex", flexDirection: "column", gap: 10,
      }}>
        {/* drag handle */}
        <div style={{
          alignSelf: "center", width: 38, height: 4, borderRadius: 999,
          background: G.borderHi, marginBottom: 4,
        }} />
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <CategoryChip catId="agents" size="md" />
          <DifficultyPill level="foundational" />
          <div style={{ flex: 1 }} />
          <button style={mobileIconBtn}><Icon name="bookmark_border" size={18} /></button>
        </div>
        <div>
          <h2 style={{ margin: 0, color: G.textHi, fontSize: 22, fontWeight: 700, letterSpacing: -0.3 }}>Claude Code</h2>
          <p style={{ margin: "6px 0 0", color: G.text, fontSize: 13.5, lineHeight: 1.5 }}>
            Anthropic's official terminal-native coding agent.
          </p>
        </div>
        <div style={{
          display: "flex", flexDirection: "column", gap: 4,
          padding: "10px 12px",
          background: G.amberDim, border: `1px solid ${G.amberLine}`, borderRadius: 10,
        }}>
          <div style={{ color: G.amberHi, fontSize: 10, fontWeight: 700, letterSpacing: 1.1, textTransform: "uppercase" }}>
            Connected to · 4
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 4 }}>
            {["Aider","Agentic loop","Tool use","Cursor"].map(n => (
              <span key={n} style={{
                fontSize: 12, padding: "3px 9px",
                background: G.surface, border: `1px solid ${G.border}`,
                borderRadius: 999, color: G.textHi, fontWeight: 500,
              }}>{n}</span>
            ))}
          </div>
        </div>
        <PrimaryBtn full icon="arrow_forward" iconRight label="Read full definition" />
      </div>
    </div>
  </window.IOSDevice>
);

Object.assign(window, {
  GlossaryLearning, GlossarySuggest,
  MobileGlossaryA_Index, MobileGlossaryA_Detail, MobileGlossaryC,
});
