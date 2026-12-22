/* global React, GLOSSARY_CATEGORIES, GLOSSARY_TERMS */
const { useState, useMemo, useEffect, useRef } = React;

// ═══════════════════════════════════════════════════════════════════════════
// Shared tokens (same Orbit cream + dark amber palette as Discord panel)
// ═══════════════════════════════════════════════════════════════════════════
const G = {
  bg:        "#F5F0E8",
  bgRaised:  "#EDE5D2",
  surface:   "#FFFFFF",
  surfaceHi: "#FBF6EA",
  surfaceLo: "#F0E9D8",
  border:    "#E2D7BD",
  borderHi:  "#C9BB9D",
  textHi:    "#2A2117",
  text:      "#4A3F30",
  textMuted: "#8A7E66",
  textDim:   "#B5A788",
  amber:     "#7B4F1E",
  amberHi:   "#9C6428",
  amberDim:  "rgba(123,79,30,0.10)",
  amberSoft: "rgba(123,79,30,0.05)",
  amberLine: "rgba(123,79,30,0.25)",
  link:      "#2E5DA8",
};

const Icon = ({ name, size = 16, fill = 0, weight = 400, style }) => (
  <span
    className="material-symbols-rounded"
    style={{
      fontSize: size,
      fontVariationSettings: `'FILL' ${fill}, 'wght' ${weight}, 'GRAD' 0, 'opsz' 24`,
      lineHeight: 1,
      ...style,
    }}
  >{name}</span>
);

const TERMS = GLOSSARY_TERMS;
const CATS = GLOSSARY_CATEGORIES;
const catById = (id) => CATS.find(c => c.id === id);
const termById = (id) => TERMS.find(t => t.id === id);
const termsInCat = (cid) => TERMS.filter(t => t.cat === cid).sort((a,b) => a.name.localeCompare(b.name));

// ═══════════════════════════════════════════════════════════════════════════
// Shared modal shell (used by all three options)
// ═══════════════════════════════════════════════════════════════════════════
const ModalBackdrop = ({ children, width = 920, height = 880 }) => (
  <div style={{
    width: "100%", height: "100%",
    background: "rgba(40,28,12,0.32)",
    display: "grid", placeItems: "center",
    padding: 20, boxSizing: "border-box",
    fontFamily: "var(--sans)",
  }}>
    <div style={{
      width, height, maxWidth: "100%", maxHeight: "100%",
      background: G.bg,
      borderRadius: 14,
      boxShadow: "0 20px 60px rgba(60,40,15,0.30), 0 1px 0 rgba(255,255,255,0.6) inset",
      overflow: "hidden",
      display: "flex", flexDirection: "column",
      position: "relative",
    }}>
      {children}
    </div>
  </div>
);

const CategoryChip = ({ catId, size = "sm", interactive }) => {
  const c = catById(catId);
  if (!c) return null;
  const isSm = size === "sm";
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5,
      background: c.soft,
      color: c.color,
      padding: isSm ? "2px 7px" : "3px 9px",
      borderRadius: 999,
      fontSize: isSm ? 10 : 11,
      fontWeight: 600,
      letterSpacing: 0.3,
      lineHeight: 1.3,
      cursor: interactive ? "pointer" : "default",
      whiteSpace: "nowrap",
    }}>
      <span style={{ width: 5, height: 5, borderRadius: 999, background: c.color }} />
      {c.short}
    </span>
  );
};

const KbdKey = ({ children }) => (
  <span style={{
    fontFamily: "var(--mono)",
    fontSize: 10,
    color: G.textMuted,
    background: G.surface,
    border: `1px solid ${G.border}`,
    borderRadius: 4,
    padding: "1px 5px",
    boxShadow: "0 1px 0 rgba(60,40,15,0.06)",
    minWidth: 14,
    display: "inline-block",
    textAlign: "center",
  }}>{children}</span>
);

const SearchBar = ({ value = "", placeholder = "Search the glossary…", onChange, large, shortcut = "⌘K" }) => (
  <div style={{
    flex: 1, display: "flex", alignItems: "center", gap: 10,
    background: G.surface,
    border: `1px solid ${G.border}`,
    borderRadius: large ? 10 : 8,
    padding: large ? "10px 14px" : "7px 12px",
    boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
  }}>
    <Icon name="search" size={large ? 18 : 16} style={{ color: G.textMuted }} />
    <input
      defaultValue={value}
      placeholder={placeholder}
      style={{
        flex: 1, border: "none", outline: "none", background: "transparent",
        color: G.textHi, fontSize: large ? 14 : 13,
        fontFamily: "var(--sans)",
      }}
    />
    <KbdKey>{shortcut}</KbdKey>
  </div>
);

const ModalHeader = ({ children, padding = "14px 18px" }) => (
  <div style={{
    display: "flex", alignItems: "center", gap: 10,
    padding,
    borderBottom: `1px solid ${G.border}`,
    background: G.bgRaised,
    flexShrink: 0,
  }}>
    {children}
  </div>
);

const NavBtn = ({ icon, disabled, onClick }) => (
  <button onClick={onClick} disabled={disabled} style={{
    width: 30, height: 30, borderRadius: 7,
    border: `1px solid ${G.border}`,
    background: G.surface,
    color: disabled ? G.textDim : G.text,
    cursor: disabled ? "default" : "pointer",
    display: "grid", placeItems: "center",
    opacity: disabled ? 0.5 : 1,
  }}>
    <Icon name={icon} size={16} />
  </button>
);

const CloseBtn = () => (
  <button style={{
    width: 30, height: 30, borderRadius: 7,
    border: "none", background: "transparent",
    color: G.textMuted, cursor: "pointer",
    display: "grid", placeItems: "center",
  }}>
    <Icon name="close" size={18} />
  </button>
);

// ═══════════════════════════════════════════════════════════════════════════
// OPTION A — "Reading list" cards (closest to current, but richly enhanced)
// Two-column term grid with teasers + category color stripe + alphabet rail.
// ═══════════════════════════════════════════════════════════════════════════
const GlossaryOptionA = ({ detail = false }) => {
  if (detail) return <GlossaryOptionA_Detail />;
  return <GlossaryOptionA_Index />;
};

const TermCard = ({ term, dense, faved }) => {
  const c = catById(term.cat);
  return (
    <div style={{
      position: "relative",
      background: G.surface,
      border: `1px solid ${G.border}`,
      borderRadius: 9,
      padding: dense ? "9px 12px 9px 16px" : "10px 12px 10px 16px",
      display: "flex", flexDirection: "column", gap: 3,
      cursor: "pointer",
      transition: "all 120ms ease",
    }}>
      <div style={{
        position: "absolute", left: 0, top: 8, bottom: 8, width: 3,
        borderRadius: 2, background: c.color,
      }} />
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ color: G.textHi, fontSize: 13, fontWeight: 600, letterSpacing: -0.1 }}>{term.name}</span>
        {faved && <Icon name="bookmark" size={11} fill={1} style={{ color: G.amber }} />}
        <div style={{ flex: 1 }} />
        {term.deeper && <Icon name="north_east" size={10} style={{ color: G.textDim }} />}
      </div>
      <div style={{
        color: G.textMuted, fontSize: 11.5, lineHeight: 1.45,
        textWrap: "pretty",
        overflow: "hidden", display: "-webkit-box",
        WebkitLineClamp: 1, WebkitBoxOrient: "vertical",
      }}>
        {term.teaser}
      </div>
    </div>
  );
};

const CategoryHeader = ({ cat, count }) => (
  <div style={{
    display: "flex", alignItems: "center", gap: 10,
    margin: "16px 0 10px",
    padding: "0 2px",
  }}>
    <div style={{
      width: 22, height: 22, borderRadius: 6,
      background: cat.soft,
      display: "grid", placeItems: "center",
    }}>
      <Icon name={cat.icon} size={13} style={{ color: cat.color }} />
    </div>
    <span style={{
      color: G.textHi, fontSize: 11, fontWeight: 700,
      letterSpacing: 1.2, textTransform: "uppercase",
    }}>{cat.label}</span>
    <span style={{
      color: cat.color, fontFamily: "var(--mono)", fontSize: 10.5, fontWeight: 600,
      background: cat.soft, padding: "1px 7px", borderRadius: 999,
    }}>{count}</span>
    <div style={{ flex: 1, height: 1, background: G.border }} />
  </div>
);

const ViewToggle = ({ active = "list" }) => (
  <div style={{
    display: "inline-flex", background: G.surface,
    border: `1px solid ${G.border}`, borderRadius: 7,
    padding: 2, gap: 2,
  }}>
    {[["view_list","List","list"],["hub","Map","map"]].map(([icon,label,id]) => (
      <button key={id} style={{
        display: "inline-flex", alignItems: "center", gap: 5,
        background: active === id ? G.amber : "transparent",
        color: active === id ? "#FFFFFF" : G.textMuted,
        border: "none", borderRadius: 5, padding: "3px 9px",
        fontSize: 11, fontWeight: 600, cursor: "pointer",
        fontFamily: "var(--sans)",
      }}>
        <Icon name={icon} size={12} />
        {label}
      </button>
    ))}
  </div>
);

const SuggestBtn = ({ size = "sm" }) => (
  <button style={{
    display: "inline-flex", alignItems: "center", gap: 6,
    background: G.amberDim,
    color: G.amberHi,
    border: `1px solid ${G.amberLine}`,
    borderRadius: 7,
    padding: size === "lg" ? "7px 12px" : "4px 10px",
    fontSize: size === "lg" ? 12.5 : 11,
    fontWeight: 600, cursor: "pointer",
    fontFamily: "var(--sans)",
    whiteSpace: "nowrap",
  }}>
    <Icon name="lightbulb" size={12} fill={1} />
    Suggest a term
  </button>
);

const FilterBar = () => (
  <div style={{
    display: "flex", alignItems: "center", gap: 6,
    padding: "10px 18px 8px",
    borderBottom: `1px solid ${G.border}`,
    background: G.bg,
  }}>
    {[
      { label: "All", count: TERMS.length, active: true },
      { label: "Recent", count: 5, icon: "history" },
      { label: "Pinned", count: 3, icon: "bookmark" },
      { label: "Need review", count: 2, icon: "edit_note" },
    ].map(p => (
      <button key={p.label} style={{
        display: "flex", alignItems: "center", gap: 5,
        background: p.active ? G.amberDim : "transparent",
        color: p.active ? G.amberHi : G.textMuted,
        border: `1px solid ${p.active ? G.amberLine : G.border}`,
        borderRadius: 999, padding: "3px 10px",
        fontSize: 11, fontWeight: p.active ? 600 : 500,
        cursor: "pointer",
      }}>
        {p.icon && <Icon name={p.icon} size={11} />}
        {p.label}
        <span style={{ color: p.active ? G.amberHi : G.textDim, fontFamily: "var(--mono)", fontSize: 10 }}>{p.count}</span>
      </button>
    ))}
    <div style={{ flex: 1 }} />
    <ViewToggle active="list" />
    <SuggestBtn />
  </div>
);

const AlphabetRail = ({ active = "A" }) => {
  const letters = "ABCDEFGHIJKLMNOPRSTVW".split("");
  return (
    <div style={{
      position: "absolute", right: 6, top: 60, bottom: 14,
      display: "flex", flexDirection: "column", justifyContent: "flex-start",
      gap: 1, padding: "4px 0",
    }}>
      {letters.map(l => (
        <button key={l} style={{
          width: 18, height: 18, borderRadius: 4,
          border: "none", background: l === active ? G.amberDim : "transparent",
          color: l === active ? G.amber : G.textDim,
          fontSize: 9.5, fontFamily: "var(--mono)", fontWeight: l === active ? 700 : 500,
          cursor: "pointer", display: "grid", placeItems: "center",
        }}>{l}</button>
      ))}
    </div>
  );
};

const GlossaryOptionA_Index = () => (
  <ModalBackdrop>
    <ModalHeader>
      <NavBtn icon="arrow_back" disabled />
      <NavBtn icon="arrow_forward" disabled />
      <SearchBar />
      <CloseBtn />
    </ModalHeader>
    <FilterBar />
    <div style={{ flex: 1, overflow: "auto", position: "relative", padding: "0 32px 14px 18px" }}>
      <AlphabetRail active="A" />
      {CATS.slice(0, 3).map(cat => {
        const items = termsInCat(cat.id);
        return (
          <div key={cat.id}>
            <CategoryHeader cat={cat} count={items.length} />
            <div style={{
              display: "grid", gridTemplateColumns: "1fr 1fr", gap: 7,
            }}>
              {items.slice(0, cat.id === "agents" ? 14 : 12).map(t => (
                <TermCard key={t.id} term={t} faved={["claude-code","mcp","agentic-loop"].includes(t.id)} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
    <FooterHint shortcuts={[
      ["↑↓", "navigate"],
      ["↵", "open"],
      ["⌘F", "favorite"],
      ["?", "shortcuts"],
    ]} />
  </ModalBackdrop>
);

const FooterHint = ({ shortcuts }) => (
  <div style={{
    borderTop: `1px solid ${G.border}`,
    padding: "8px 18px",
    background: G.bgRaised,
    display: "flex", alignItems: "center", gap: 16,
    fontSize: 11, color: G.textMuted,
  }}>
    {shortcuts.map(([k, l], i) => (
      <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
        <KbdKey>{k}</KbdKey>
        {l}
      </span>
    ))}
    <div style={{ flex: 1 }} />
    <span style={{ fontFamily: "var(--mono)", fontSize: 10.5 }}>{TERMS.length} terms · 5 categories</span>
  </div>
);

const GlossaryOptionA_Detail = () => {
  const term = termById("aider");
  const cat = catById(term.cat);
  return (
    <ModalBackdrop>
      <ModalHeader>
        <NavBtn icon="arrow_back" />
        <NavBtn icon="arrow_forward" />
        <SearchBar />
        <CloseBtn />
      </ModalHeader>
      <div style={{ flex: 1, overflow: "auto" }}>
        {/* Hero */}
        <div style={{
          padding: "22px 28px 18px",
          background: `linear-gradient(180deg, ${cat.soft} 0%, transparent 100%)`,
          borderBottom: `1px solid ${G.border}`,
        }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 14 }}>
            <div style={{
              width: 44, height: 44, borderRadius: 11,
              background: G.surface, border: `1px solid ${G.border}`,
              display: "grid", placeItems: "center", flexShrink: 0,
              boxShadow: "0 1px 2px rgba(60,40,15,0.06)",
            }}>
              <Icon name={cat.icon} size={22} style={{ color: cat.color }} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                <CategoryChip catId={term.cat} />
                <span style={{ color: G.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>· term 02/24</span>
                <div style={{ flex: 1 }} />
                <button style={iconCircleBtn}><Icon name="bookmark_border" size={14} /></button>
                <button style={iconCircleBtn}><Icon name="share" size={13} /></button>
              </div>
              <h1 style={{ margin: 0, color: G.textHi, fontSize: 28, fontWeight: 700, letterSpacing: -0.4 }}>{term.name}</h1>
              <p style={{ margin: "8px 0 0", color: G.text, fontSize: 14.5, lineHeight: 1.5, textWrap: "pretty" }}>
                {term.teaser}
              </p>
            </div>
          </div>
        </div>

        {/* Body */}
        <div style={{ padding: "20px 28px 28px", display: "flex", flexDirection: "column", gap: 22 }}>
          <Section title="What it is">
            <p style={{ margin: 0, color: G.text, fontSize: 13.5, lineHeight: 1.65 }}>{term.body}</p>
          </Section>

          <Section title="Common operations">
            <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
              {[
                "Refactoring complex backend logic with automatic Git commit tracking.",
                "Voice-to-code programming directly in the terminal.",
                "Applying AI code changes safely with easy undo commands.",
              ].map((op, i) => (
                <li key={i} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                  <span style={{
                    flexShrink: 0, marginTop: 6,
                    width: 4, height: 4, borderRadius: 999,
                    background: G.amber,
                  }} />
                  <span style={{ color: G.text, fontSize: 13.5, lineHeight: 1.55 }}>{op}</span>
                </li>
              ))}
            </ul>
          </Section>

          <Section title="When you'd use it">
            <p style={{ margin: 0, color: G.text, fontSize: 13.5, lineHeight: 1.65 }}>{term.use}</p>
          </Section>

          <Section title="Related terms">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {term.related.map(rid => {
                const r = termById(rid);
                if (!r) return null;
                const rc = catById(r.cat);
                return (
                  <button key={rid} style={{
                    display: "inline-flex", alignItems: "center", gap: 7,
                    background: G.surface,
                    border: `1px solid ${G.border}`,
                    borderRadius: 999, padding: "5px 12px 5px 10px",
                    color: G.textHi, fontSize: 12, fontWeight: 600,
                    cursor: "pointer",
                  }}>
                    <span style={{ width: 6, height: 6, borderRadius: 999, background: rc.color }} />
                    {r.name}
                    <Icon name="arrow_forward" size={11} style={{ color: G.textDim }} />
                  </button>
                );
              })}
            </div>
          </Section>

          <Section title="Going deeper">
            <a style={{
              display: "inline-flex", alignItems: "center", gap: 8,
              padding: "10px 14px",
              background: G.surface, border: `1px solid ${G.border}`,
              borderRadius: 9,
              color: G.link, fontSize: 13, textDecoration: "none",
              fontFamily: "var(--mono)",
            }}>
              <Icon name="open_in_new" size={13} />
              {term.deeper}
              <span style={{ flex: 1 }} />
            </a>
          </Section>
        </div>
      </div>
      <FooterHint shortcuts={[
        ["←→", "prev / next term"],
        ["↵", "open related"],
        ["B", "back to index"],
        ["?", "shortcuts"],
      ]} />
    </ModalBackdrop>
  );
};

const Section = ({ title, children }) => (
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

const iconCircleBtn = {
  width: 28, height: 28, borderRadius: 999,
  background: G.surface, border: `1px solid ${G.border}`,
  color: G.textMuted, cursor: "pointer",
  display: "grid", placeItems: "center",
};

// ═══════════════════════════════════════════════════════════════════════════
// OPTION B — "Reference manual" — 3-pane browser (Dash/Apple Mail style)
// ═══════════════════════════════════════════════════════════════════════════
const GlossaryOptionB = () => (
  <ModalBackdrop>
    <ModalHeader padding="11px 14px">
      <NavBtn icon="arrow_back" />
      <NavBtn icon="arrow_forward" />
      <SearchBar large={false} placeholder="Search 47 terms…" />
      <button style={{
        ...iconCircleBtn, borderRadius: 7, width: 30, height: 30,
      }}><Icon name="tune" size={15} /></button>
      <CloseBtn />
    </ModalHeader>
    <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
      {/* Left: category nav */}
      <div style={{
        width: 180, background: G.bgRaised,
        borderRight: `1px solid ${G.border}`,
        padding: "12px 8px",
        overflow: "auto", flexShrink: 0,
        display: "flex", flexDirection: "column", gap: 1,
      }}>
        <div style={{
          color: G.textMuted, fontSize: 9.5, fontWeight: 700,
          letterSpacing: 1.1, textTransform: "uppercase",
          padding: "4px 8px 6px",
        }}>Browse</div>
        <NavRow icon="apps" label="All terms" count={TERMS.length} active />
        <NavRow icon="history" label="Recent" count={5} />
        <NavRow icon="bookmark" label="Pinned" count={3} />
        <NavRow icon="shuffle" label="Random" />
        <div style={{
          color: G.textMuted, fontSize: 9.5, fontWeight: 700,
          letterSpacing: 1.1, textTransform: "uppercase",
          padding: "14px 8px 6px",
        }}>Categories</div>
        {CATS.map(c => (
          <NavRow key={c.id}
            icon={c.icon} iconColor={c.color}
            label={c.short}
            count={termsInCat(c.id).length}
          />
        ))}
        <div style={{ flex: 1 }} />
        <div style={{
          padding: "10px 8px 4px",
          fontSize: 10.5, color: G.textMuted,
          display: "flex", flexDirection: "column", gap: 4,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>contributed</span>
            <span style={{ fontFamily: "var(--mono)" }}>12 this week</span>
          </div>
          <button style={{
            marginTop: 4,
            background: G.surface, border: `1px solid ${G.border}`,
            borderRadius: 6, padding: "5px 8px",
            color: G.textHi, fontSize: 11, fontWeight: 600,
            cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
          }}>
            <Icon name="add" size={12} />
            New term
          </button>
        </div>
      </div>

      {/* Middle: alphabetical term list */}
      <div style={{
        width: 280, borderRight: `1px solid ${G.border}`,
        overflow: "auto", flexShrink: 0,
        background: G.bg,
      }}>
        <TermListGroup letter="A" terms={["agentic-loop","aider"]} active="aider" />
        <TermListGroup letter="B" terms={["base44","bolt"]} />
        <TermListGroup letter="C" terms={["claude-code","cline","codeium","codex-cli","cody","continue","cursor"]} />
        <TermListGroup letter="D" terms={["deepseek","deepseek-r1","deepseek-v4","devin"]} />
        <TermListGroup letter="E" terms={["embedding"]} />
        <TermListGroup letter="F" terms={["fine-tuning","function-calling"]} />
        <TermListGroup letter="G" terms={["gemini-cli","gemini-family","google-ai","gpt-family"]} />
      </div>

      {/* Right: detail */}
      <DetailPane termId="aider" compact />
    </div>
    <FooterHint shortcuts={[
      ["↑↓", "term"],
      ["←→", "category"],
      ["⌘K", "search"],
      ["⌘E", "edit"],
      ["⌘D", "random"],
    ]} />
  </ModalBackdrop>
);

const NavRow = ({ icon, iconColor, label, count, active }) => (
  <div style={{
    display: "flex", alignItems: "center", gap: 9,
    padding: "6px 8px", borderRadius: 6,
    background: active ? G.amberDim : "transparent",
    color: active ? G.amberHi : G.text,
    fontSize: 12, fontWeight: active ? 600 : 500,
    cursor: "pointer",
  }}>
    <Icon name={icon} size={14} style={{ color: iconColor || (active ? G.amber : G.textMuted) }} />
    <span style={{ flex: 1 }}>{label}</span>
    {count != null && (
      <span style={{
        color: active ? G.amberHi : G.textDim,
        fontFamily: "var(--mono)", fontSize: 10.5,
      }}>{count}</span>
    )}
  </div>
);

const TermListGroup = ({ letter, terms, active }) => (
  <div>
    <div style={{
      padding: "10px 14px 4px",
      color: G.textDim, fontSize: 10.5, fontWeight: 700,
      fontFamily: "var(--mono)", letterSpacing: 1,
      background: G.bg, position: "sticky", top: 0,
      borderBottom: `1px solid ${G.border}`,
    }}>{letter}</div>
    {terms.map(tid => {
      const t = termById(tid);
      if (!t) return null;
      const c = catById(t.cat);
      const isActive = tid === active;
      return (
        <div key={tid} style={{
          padding: "8px 14px",
          background: isActive ? G.surface : "transparent",
          borderLeft: isActive ? `3px solid ${G.amber}` : "3px solid transparent",
          paddingLeft: isActive ? 11 : 14,
          cursor: "pointer",
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 2 }}>
            <span style={{ width: 5, height: 5, borderRadius: 999, background: c.color }} />
            <span style={{ color: G.textHi, fontSize: 12.5, fontWeight: isActive ? 600 : 500 }}>{t.name}</span>
          </div>
          <div style={{
            color: G.textMuted, fontSize: 11, lineHeight: 1.35,
            overflow: "hidden", display: "-webkit-box",
            WebkitLineClamp: 1, WebkitBoxOrient: "vertical",
            paddingLeft: 12,
          }}>{t.teaser}</div>
        </div>
      );
    })}
  </div>
);

const DetailPane = ({ termId, compact }) => {
  const term = termById(termId);
  const cat = catById(term.cat);
  return (
    <div style={{ flex: 1, overflow: "auto", background: G.bg, minWidth: 0 }}>
      <div style={{
        padding: "20px 26px 16px",
        borderBottom: `1px solid ${G.border}`,
        background: `linear-gradient(180deg, ${cat.soft} 0%, transparent 100%)`,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <CategoryChip catId={term.cat} />
          <span style={{ color: G.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>·</span>
          <span style={{ color: G.textMuted, fontSize: 11, fontFamily: "var(--mono)" }}>updated 3d ago</span>
          <div style={{ flex: 1 }} />
          <button style={iconCircleBtn}><Icon name="bookmark_border" size={13} /></button>
          <button style={iconCircleBtn}><Icon name="edit" size={13} /></button>
          <button style={iconCircleBtn}><Icon name="open_in_new" size={13} /></button>
        </div>
        <h1 style={{ margin: 0, color: G.textHi, fontSize: 24, fontWeight: 700, letterSpacing: -0.4 }}>{term.name}</h1>
        <p style={{ margin: "6px 0 0", color: G.text, fontSize: 13.5, lineHeight: 1.5 }}>{term.teaser}</p>
      </div>

      <div style={{ padding: "18px 26px 24px", display: "flex", flexDirection: "column", gap: 18 }}>
        <Section title="What it is">
          <p style={{ margin: 0, color: G.text, fontSize: 13, lineHeight: 1.65 }}>{term.body}</p>
        </Section>

        <Section title="When you'd use it">
          <p style={{ margin: 0, color: G.text, fontSize: 13, lineHeight: 1.65 }}>{term.use}</p>
        </Section>

        <Section title="Related">
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {term.related.map(rid => {
              const r = termById(rid);
              if (!r) return null;
              const rc = catById(r.cat);
              return (
                <button key={rid} style={{
                  display: "flex", alignItems: "center", gap: 10,
                  background: G.surface, border: `1px solid ${G.border}`,
                  borderRadius: 7, padding: "8px 12px",
                  cursor: "pointer", textAlign: "left",
                }}>
                  <span style={{ width: 6, height: 6, borderRadius: 999, background: rc.color }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ color: G.textHi, fontSize: 12.5, fontWeight: 600 }}>{r.name}</div>
                    <div style={{ color: G.textMuted, fontSize: 11, marginTop: 1,
                      overflow: "hidden", display: "-webkit-box",
                      WebkitLineClamp: 1, WebkitBoxOrient: "vertical" }}>{r.teaser}</div>
                  </div>
                  <Icon name="arrow_forward" size={13} style={{ color: G.textDim }} />
                </button>
              );
            })}
          </div>
        </Section>

        {term.deeper && (
          <Section title="Going deeper">
            <a style={{
              display: "inline-flex", alignItems: "center", gap: 8,
              color: G.link, fontSize: 12, textDecoration: "none",
              fontFamily: "var(--mono)",
            }}>
              <Icon name="open_in_new" size={12} />
              {term.deeper}
            </a>
          </Section>
        )}
      </div>
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════════════
// OPTION C — "Atlas" — visual knowledge map
// Terms as nodes clustered by category, connections drawn between related.
// ═══════════════════════════════════════════════════════════════════════════
const GlossaryOptionC = () => (
  <ModalBackdrop>
    <ModalHeader>
      <NavBtn icon="arrow_back" />
      <SearchBar />
      <div style={{
        display: "flex", background: G.surface,
        border: `1px solid ${G.border}`, borderRadius: 8,
        padding: 2, gap: 2,
      }}>
        {[["dataset_linked","Map",true],["view_list","List"]].map(([icon,label,active]) => (
          <button key={label} style={{
            display: "flex", alignItems: "center", gap: 5,
            background: active ? G.amber : "transparent",
            color: active ? "#fff" : G.textMuted,
            border: "none", borderRadius: 6, padding: "5px 10px",
            fontSize: 11.5, fontWeight: 600, cursor: "pointer",
          }}>
            <Icon name={icon} size={13} />
            {label}
          </button>
        ))}
      </div>
      <CloseBtn />
    </ModalHeader>

    {/* Filter row */}
    <div style={{
      display: "flex", alignItems: "center", gap: 8,
      padding: "10px 18px", borderBottom: `1px solid ${G.border}`,
      background: G.bg,
    }}>
      <span style={{ color: G.textMuted, fontSize: 10.5, fontWeight: 600, letterSpacing: 0.6, textTransform: "uppercase" }}>show</span>
      {CATS.map(c => (
        <button key={c.id} style={{
          display: "flex", alignItems: "center", gap: 6,
          background: c.soft, color: c.color,
          border: `1px solid ${c.color}33`,
          borderRadius: 999, padding: "3px 10px",
          fontSize: 11, fontWeight: 600, cursor: "pointer",
        }}>
          <span style={{ width: 6, height: 6, borderRadius: 999, background: c.color }} />
          {c.short}
          <span style={{ fontFamily: "var(--mono)", fontSize: 10, opacity: 0.85 }}>{termsInCat(c.id).length}</span>
        </button>
      ))}
      <div style={{ flex: 1 }} />
      <span style={{ color: G.textMuted, fontSize: 11, display: "flex", alignItems: "center", gap: 6 }}>
        <Icon name="hub" size={13} />
        showing relations
      </span>
    </div>

    {/* Body — atlas + side panel */}
    <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
      <AtlasMap />
      <AtlasSidePanel />
    </div>

    <FooterHint shortcuts={[
      ["drag", "pan"],
      ["scroll", "zoom"],
      ["⌘K", "search"],
      ["space", "preview"],
      ["esc", "close"],
    ]} />
  </ModalBackdrop>
);

const AtlasMap = () => {
  // Place clusters at fixed positions. Each cluster is a category; nodes
  // arranged in a loose ring around the cluster center.
  const W = 720, H = 520;
  const clusters = [
    { cat: "agents",   cx: 220, cy: 200, r: 130, label: "Agents",   labelPos: "top" },
    { cat: "models",   cx: 520, cy: 180, r: 130, label: "Models",   labelPos: "top" },
    { cat: "runtime",  cx: 170, cy: 410, r: 80,  label: "Runtime",  labelPos: "bottom" },
    { cat: "concepts", cx: 410, cy: 430, r: 80,  label: "Concepts", labelPos: "bottom" },
    { cat: "software-culture-jargon", cx: 330, cy: 300, r: 95, label: "Culture", labelPos: "top", limit: 20 },
    { cat: "infra",    cx: 600, cy: 410, r: 70,  label: "Infra",    labelPos: "bottom" },
  ];

  // Per-cluster pick 6-9 terms; lay them around center.
  const nodes = [];
  clusters.forEach(cl => {
    const cat = catById(cl.cat);
    const terms = termsInCat(cl.cat).slice(0, cl.limit ?? (cl.cat === "agents" ? 9 : cl.cat === "models" ? 9 : 4));
    terms.forEach((t, i) => {
      const ang = (i / terms.length) * Math.PI * 2 + (cl.cat === "agents" ? -0.6 : 0.2);
      // jitter radius for organic feel
      const rr = cl.r * (0.55 + ((i*37)%100)/250);
      const x = cl.cx + Math.cos(ang) * rr;
      const y = cl.cy + Math.sin(ang) * rr;
      nodes.push({ ...t, x, y, color: cat.color });
    });
  });
  // Highlight selected
  const selectedId = "claude-code";
  const sel = nodes.find(n => n.id === selectedId);
  if (sel) { sel.selected = true; }
  const selTerm = termById(selectedId);

  // Build edges from related-terms among placed nodes
  const placed = Object.fromEntries(nodes.map(n => [n.id, n]));
  const edges = [];
  nodes.forEach(n => {
    (n.related || []).forEach(rid => {
      if (placed[rid] && n.id < rid) edges.push([n, placed[rid]]);
    });
  });
  // Also draw selected node's edges more prominently
  const selEdges = (selTerm.related || []).filter(rid => placed[rid]);

  return (
    <div style={{
      flex: 1, position: "relative", overflow: "hidden",
      background: `
        radial-gradient(ellipse at 30% 35%, rgba(123,79,30,0.04), transparent 50%),
        radial-gradient(ellipse at 75% 70%, rgba(46,93,168,0.04), transparent 55%),
        ${G.bg}
      `,
    }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
        {/* cluster halos */}
        {clusters.map(cl => {
          const c = catById(cl.cat);
          return (
            <g key={cl.cat}>
              <circle cx={cl.cx} cy={cl.cy} r={cl.r}
                fill={c.soft} stroke={c.color} strokeOpacity={0.18}
                strokeDasharray="3 4" />
              <text
                x={cl.cx}
                y={cl.labelPos === "top" ? cl.cy - cl.r - 8 : cl.cy + cl.r + 18}
                textAnchor="middle"
                fill={c.color}
                fontSize="10"
                fontWeight="700"
                style={{ letterSpacing: "1.4px", textTransform: "uppercase", fontFamily: "var(--sans)" }}
              >{cl.label.toUpperCase()} · {termsInCat(cl.cat).length}</text>
            </g>
          );
        })}

        {/* generic faint edges */}
        {edges.map(([a, b], i) => (
          <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
            stroke="rgba(74,63,48,0.10)" strokeWidth="1" />
        ))}

        {/* selected edges */}
        {selEdges.map((rid, i) => {
          const r = placed[rid];
          if (!r || !sel) return null;
          return (
            <line key={"sel"+i}
              x1={sel.x} y1={sel.y} x2={r.x} y2={r.y}
              stroke={G.amber} strokeWidth="1.5" opacity={0.7}
              strokeDasharray="0" />
          );
        })}

        {/* nodes */}
        {nodes.map(n => {
          const isSel = n.selected;
          const radius = isSel ? 9 : 5.5;
          return (
            <g key={n.id} style={{ cursor: "pointer" }}>
              <circle cx={n.x} cy={n.y} r={radius}
                fill={isSel ? n.color : "#FFFFFF"}
                stroke={n.color}
                strokeWidth={isSel ? 2 : 1.5}
              />
              {isSel && (
                <circle cx={n.x} cy={n.y} r={radius + 6}
                  fill="none" stroke={n.color} strokeWidth="1.2" opacity={0.35} />
              )}
              <text x={n.x} y={n.y + radius + 11}
                textAnchor="middle"
                fill={isSel ? G.textHi : G.text}
                fontSize="10.5"
                fontWeight={isSel ? 700 : 500}
                style={{ fontFamily: "var(--sans)", pointerEvents: "none" }}
              >{n.name}</text>
            </g>
          );
        })}
      </svg>

      {/* zoom controls */}
      <div style={{
        position: "absolute", bottom: 14, left: 14,
        background: G.surface,
        border: `1px solid ${G.border}`,
        borderRadius: 8,
        display: "flex", flexDirection: "column", padding: 3,
        boxShadow: "0 2px 6px rgba(60,40,15,0.08)",
      }}>
        {["add", "remove", "fit_screen"].map((i, k) => (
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

      {/* legend */}
      <div style={{
        position: "absolute", bottom: 14, right: 14,
        background: G.surface,
        border: `1px solid ${G.border}`,
        borderRadius: 8,
        padding: "8px 12px",
        fontSize: 11, color: G.textMuted,
        display: "flex", alignItems: "center", gap: 10,
        boxShadow: "0 2px 6px rgba(60,40,15,0.08)",
      }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span style={{ width: 8, height: 8, borderRadius: 999, background: G.amber, border: `1.5px solid ${G.amber}` }} />
          selected
        </span>
        <span style={{ width: 1, height: 12, background: G.border }} />
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span style={{ width: 14, height: 1.5, background: G.amber }} />
          related to selected
        </span>
      </div>
    </div>
  );
};

const AtlasSidePanel = () => {
  const term = termById("claude-code");
  const cat = catById(term.cat);
  return (
    <div style={{
      width: 320, borderLeft: `1px solid ${G.border}`,
      background: G.bgRaised, overflow: "auto", flexShrink: 0,
    }}>
      {/* selected node */}
      <div style={{ padding: "16px 18px 14px", borderBottom: `1px solid ${G.border}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
          <CategoryChip catId={term.cat} />
          <div style={{ flex: 1 }} />
          <button style={iconCircleBtn}><Icon name="bookmark_border" size={13} /></button>
          <button style={iconCircleBtn}><Icon name="open_in_new" size={13} /></button>
        </div>
        <h2 style={{ margin: 0, color: G.textHi, fontSize: 19, fontWeight: 700, letterSpacing: -0.3 }}>{term.name}</h2>
        <p style={{ margin: "6px 0 0", color: G.text, fontSize: 12.5, lineHeight: 1.55 }}>{term.teaser}</p>
      </div>

      <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 16 }}>
        <div>
          <div style={{ color: G.textMuted, fontSize: 9.5, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase", marginBottom: 6 }}>What it is</div>
          <p style={{ margin: 0, color: G.text, fontSize: 12.5, lineHeight: 1.6 }}>{term.body}</p>
        </div>

        <div>
          <div style={{ color: G.textMuted, fontSize: 9.5, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase", marginBottom: 6 }}>Connected to · {term.related.length}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {term.related.map(rid => {
              const r = termById(rid);
              if (!r) return null;
              const rc = catById(r.cat);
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

        <div>
          <div style={{ color: G.textMuted, fontSize: 9.5, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase", marginBottom: 6 }}>Also in {cat.short}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {termsInCat(term.cat).filter(t => t.id !== term.id).slice(0, 6).map(t => (
              <span key={t.id} style={{
                fontSize: 11, padding: "2px 8px",
                background: G.surface, border: `1px solid ${G.border}`,
                borderRadius: 999, color: G.text, cursor: "pointer",
              }}>{t.name}</span>
            ))}
            <span style={{ fontSize: 11, padding: "2px 8px", color: G.textMuted }}>+ {termsInCat(term.cat).length - 7} more</span>
          </div>
        </div>
      </div>
    </div>
  );
};

Object.assign(window, { GlossaryOptionA, GlossaryOptionB, GlossaryOptionC });
