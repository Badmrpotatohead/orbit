/* global React */
const { useState, useMemo } = React;

// ─────────────────────────────────────────────────────────────────────────────
// Tokens — Orbit cream/light aesthetic (#F5F0E8 bg + #7B4F1E amber)
// ─────────────────────────────────────────────────────────────────────────────
const T = {
  bg:        "#F5F0E8",   // panel background, warm cream
  bgRaised:  "#EDE5D2",   // header / footer chrome (slightly deeper cream)
  surface:   "#FFFFFF",   // white cards on cream
  surfaceHi: "#FBF6EA",   // hover surface (warmer cream)
  border:    "#E2D7BD",   // hairline borders
  borderHi:  "#C9BB9D",   // stronger separator
  textHi:    "#2A2117",   // primary text (dark warm)
  text:      "#52483A",   // body text
  textMuted: "#8A7E66",   // muted/secondary
  textDim:   "#B5A788",   // very faint
  amber:     "#7B4F1E",   // dark amber primary
  amberHi:   "#9C6428",
  amberDim:  "rgba(123,79,30,0.10)",
  amberSoft: "rgba(123,79,30,0.06)",
  blurple:   "#5865F2",
  blurpleDim:"rgba(88,101,242,0.10)",
  red:       "#B23A3A",
  redDim:    "rgba(178,58,58,0.10)",
  green:     "#3A8758",
  greenDim:  "rgba(58,135,88,0.13)",
  yellow:    "#B58A2E",
  yellowDim: "rgba(181,138,46,0.14)",
  // toggle off-state track (a muted tan, distinct from disabled card)
  trackOff:  "#D6C9AE",
};

// ─────────────────────────────────────────────────────────────────────────────
// Small atoms
// ─────────────────────────────────────────────────────────────────────────────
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

const DiscordMark = ({ size = 14, color = T.blurple }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
    <path d="M19.27 5.33A19.5 19.5 0 0 0 14.6 3.9a.07.07 0 0 0-.08.04c-.2.36-.43.83-.59 1.2a18 18 0 0 0-5.42 0A12.6 12.6 0 0 0 7.9 3.94a.08.08 0 0 0-.08-.04 19.4 19.4 0 0 0-4.66 1.43.07.07 0 0 0-.03.03C.31 9.07-.18 12.7.06 16.28a.08.08 0 0 0 .03.06 19.6 19.6 0 0 0 5.92 2.98.08.08 0 0 0 .08-.03c.46-.62.86-1.27 1.21-1.96a.07.07 0 0 0-.04-.1 12.9 12.9 0 0 1-1.85-.88.07.07 0 0 1-.01-.12c.12-.09.25-.18.36-.27a.07.07 0 0 1 .08-.01c3.88 1.77 8.09 1.77 11.93 0a.07.07 0 0 1 .08.01c.12.09.24.18.36.27.06.05.06.13-.01.12-.59.35-1.2.64-1.85.88a.07.07 0 0 0-.04.1c.36.69.76 1.34 1.21 1.96a.08.08 0 0 0 .08.03 19.5 19.5 0 0 0 5.94-2.98.08.08 0 0 0 .03-.06c.28-4.15-.48-7.74-2.02-10.92a.06.06 0 0 0-.03-.03ZM8.02 14.1c-1.18 0-2.16-1.08-2.16-2.4 0-1.33.96-2.41 2.16-2.41 1.21 0 2.18 1.09 2.16 2.4 0 1.33-.96 2.41-2.16 2.41Zm7.97 0c-1.18 0-2.15-1.08-2.15-2.4 0-1.33.95-2.41 2.15-2.41 1.21 0 2.18 1.09 2.16 2.4 0 1.33-.95 2.41-2.16 2.41Z"/>
  </svg>
);

const Toggle = ({ on, onChange, size = "sm" }) => {
  const W = size === "sm" ? 30 : 36;
  const H = size === "sm" ? 17 : 20;
  const K = H - 4;
  return (
    <button
      onClick={() => onChange && onChange(!on)}
      style={{
        width: W, height: H, borderRadius: 999,
        background: on ? T.amber : T.trackOff,
        border: "none", padding: 0, cursor: "pointer",
        position: "relative", transition: "background 120ms ease",
        flexShrink: 0,
      }}
      aria-pressed={on}
    >
      <span style={{
        position: "absolute", top: 2, left: on ? W - K - 2 : 2,
        width: K, height: K, borderRadius: 999,
        background: "#FFFFFF",
        transition: "left 140ms cubic-bezier(.4,.0,.2,1)",
        boxShadow: "0 1px 2px rgba(0,0,0,0.18), 0 0 0 0.5px rgba(0,0,0,0.04)",
      }} />
    </button>
  );
};

const Dot = ({ color, size = 6, glow = false }) => (
  <span style={{
    width: size, height: size, borderRadius: 999,
    background: color, display: "inline-block", flexShrink: 0,
    boxShadow: glow ? `0 0 6px ${color}` : "none",
  }} />
);

// ─────────────────────────────────────────────────────────────────────────────
// Header + tab strip
// ─────────────────────────────────────────────────────────────────────────────
const PanelHeader = ({ tab, setTab }) => {
  const tabs = [
    { id: "monitor",   label: "Monitor",   badge: 4 },
    { id: "digest",    label: "Digest",    badge: 12 },
    { id: "notify",    label: "Notify",    badge: null },
    { id: "settings",  label: "Settings",  badge: null },
  ];
  return (
    <div style={{ background: T.bgRaised, borderBottom: `1px solid ${T.border}` }}>
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        padding: "11px 14px 10px",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <div style={{
            width: 22, height: 22, borderRadius: 6,
            background: T.blurpleDim,
            display: "grid", placeItems: "center",
            border: `1px solid rgba(88,101,242,0.25)`,
          }}>
            <DiscordMark size={12} />
          </div>
          <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
            <span style={{ color: T.textHi, fontSize: 13, fontWeight: 600, letterSpacing: -0.1 }}>Discord</span>
            <span style={{ color: T.textDim, fontSize: 11, fontFamily: "var(--mono)" }}>plugin</span>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button style={iconBtn}><Icon name="open_in_new" size={14} /></button>
          <button style={iconBtn}><Icon name="more_horiz" size={16} /></button>
          <button style={iconBtn}><Icon name="close" size={15} /></button>
        </div>
      </div>
      <div style={{ display: "flex", padding: "0 6px", gap: 0 }}>
        {tabs.map(t => {
          const active = tab === t.id;
          return (
            <button key={t.id}
              onClick={() => setTab && setTab(t.id)}
              style={{
                flex: 1, background: "transparent", border: "none",
                padding: "7px 4px 9px", cursor: "pointer",
                color: active ? T.textHi : T.textMuted,
                fontSize: 11.5, fontWeight: active ? 600 : 500,
                letterSpacing: 0.1,
                position: "relative",
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                transition: "color 120ms",
              }}
            >
              {t.label}
              {t.badge != null && (
                <span style={{
                  fontSize: 9.5, fontFamily: "var(--mono)",
                  color: active ? T.amber : T.textDim,
                  background: active ? T.amberDim : "transparent",
                  padding: "1px 5px", borderRadius: 4, lineHeight: 1.2,
                  border: active ? "none" : `1px solid ${T.border}`,
                }}>{t.badge}</span>
              )}
              {active && (
                <span style={{
                  position: "absolute", left: 6, right: 6, bottom: -1, height: 2,
                  background: T.amber, borderRadius: 2,
                }} />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

const iconBtn = {
  width: 24, height: 24, display: "grid", placeItems: "center",
  background: "transparent", border: "none", borderRadius: 5,
  color: T.textMuted, cursor: "pointer",
};

// ─────────────────────────────────────────────────────────────────────────────
// MONITOR TAB
// ─────────────────────────────────────────────────────────────────────────────
const ChannelRow = ({ channel, guild, polled, on, dotColor, hover, lastMsg }) => (
  <div style={{
    padding: "10px 12px",
    background: hover ? T.surfaceHi : T.surface,
    border: `1px solid ${hover ? T.borderHi : T.border}`,
    borderRadius: 8,
    display: "flex", flexDirection: "column", gap: 6,
    transition: "background 120ms",
    cursor: "default",
  }}>
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <DiscordMark size={11} />
      <span style={{ color: T.textHi, fontSize: 12.5, fontWeight: 600, letterSpacing: -0.1 }}>
        <span style={{ color: T.blurple }}>#</span>{channel}
      </span>
      <span style={{ color: T.textMuted, fontSize: 11 }}>· {guild}</span>
      <div style={{ flex: 1 }} />
      <Toggle on={on} />
    </div>
    <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 19 }}>
      <Dot color={dotColor} size={5} />
      <span style={{ color: T.textMuted, fontSize: 10.5, fontFamily: "var(--mono)" }}>
        polled {polled}
      </span>
      <span style={{ color: T.textDim, fontSize: 10.5 }}>·</span>
      <span style={{ color: T.textDim, fontSize: 10.5 }}>{lastMsg}</span>
      <div style={{ flex: 1 }} />
      <button style={{ ...iconBtn, width: 18, height: 18, color: T.textDim }}>
        <Icon name="close" size={12} />
      </button>
    </div>
  </div>
);

const MonitorTab = ({ empty = false, hoverFirst = false }) => {
  if (empty) {
    return (
      <div style={{ padding: "16px 14px", flex: 1, display: "flex", flexDirection: "column" }}>
        <SectionLabel>monitored channels</SectionLabel>
        <div style={{
          flex: 1, display: "flex", flexDirection: "column",
          alignItems: "center", justifyContent: "center",
          padding: "40px 20px", textAlign: "center", gap: 14,
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: 14,
            background: T.surface, border: `1px dashed ${T.borderHi}`,
            display: "grid", placeItems: "center",
            position: "relative",
          }}>
            <DiscordMark size={22} color={T.textDim} />
            <span style={{
              position: "absolute", bottom: -4, right: -4,
              width: 20, height: 20, borderRadius: 999,
              background: T.surface, border: `1px solid ${T.borderHi}`,
              display: "grid", placeItems: "center",
            }}>
              <Icon name="add" size={12} style={{ color: T.amber }} />
            </span>
          </div>
          <div>
            <div style={{ color: T.textHi, fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
              No channels monitored
            </div>
            <div style={{ color: T.textMuted, fontSize: 11.5, lineHeight: 1.5, maxWidth: 240 }}>
              Add a Discord channel below to start surfacing mentions in your Orbit digest.
            </div>
          </div>
        </div>
        <AddChannelInput />
      </div>
    );
  }
  return (
    <div style={{ padding: "14px 14px 0", flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <SectionLabel>monitored channels · 4</SectionLabel>
        <button style={textBtn}>
          <Icon name="refresh" size={12} />
          poll all
        </button>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 7, marginBottom: 14, overflow: "auto" }}>
        <ChannelRow channel="orbit-dev"     guild="Orbit Devs"  polled="42s ago" on dotColor={T.green}  hover={hoverFirst} lastMsg="3 new" />
        <ChannelRow channel="releases"      guild="Orbit Devs"  polled="3m ago"  on dotColor={T.green}  lastMsg="quiet" />
        <ChannelRow channel="support"       guild="Customers"   polled="1m ago"  on dotColor={T.yellow} lastMsg="2 flagged" />
        <ChannelRow channel="bug-reports"   guild="Customers"   polled="11m ago" on={false} dotColor={T.textDim} lastMsg="paused" />
      </div>
      <div style={{ marginTop: "auto" }}>
        <AddChannelInput />
      </div>
    </div>
  );
};

const AddChannelInput = () => (
  <div style={{
    borderTop: `1px solid ${T.border}`, paddingTop: 12, paddingBottom: 12,
    display: "flex", flexDirection: "column", gap: 8,
  }}>
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <Icon name="add_circle" size={12} style={{ color: T.amber }} />
      <span style={{ color: T.textMuted, fontSize: 10.5, fontWeight: 600, letterSpacing: 0.7, textTransform: "uppercase" }}>
        add channel
      </span>
    </div>
    <div style={{ display: "flex", gap: 6 }}>
      <div style={{
        flex: 1, display: "flex", alignItems: "center", gap: 6,
        background: T.surface, border: `1px solid ${T.border}`, borderRadius: 7,
        padding: "7px 10px",
        boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
      }}>
        <span style={{ color: T.blurple, fontSize: 12, fontFamily: "var(--mono)" }}>#</span>
        <span style={{ color: T.textDim, fontSize: 11.5, fontFamily: "var(--mono)" }}>channel-name</span>
      </div>
      <button style={{
        background: T.amber, color: "#FFFFFF",
        border: "none",
        borderRadius: 7, padding: "0 14px",
        fontSize: 11.5, fontWeight: 600, cursor: "pointer",
        letterSpacing: 0.2,
        boxShadow: "0 1px 2px rgba(0,0,0,0.08), inset 0 1px 0 rgba(255,255,255,0.12)",
      }}>Add</button>
    </div>
  </div>
);

// ─────────────────────────────────────────────────────────────────────────────
// DIGEST TAB
// ─────────────────────────────────────────────────────────────────────────────
const FilterPill = ({ label, count, active }) => (
  <button style={{
    background: active ? T.amberDim : "transparent",
    color: active ? T.amberHi : T.textMuted,
    border: `1px solid ${active ? "rgba(200,144,96,0.3)" : T.border}`,
    borderRadius: 999, padding: "3px 10px",
    fontSize: 11, fontWeight: active ? 600 : 500,
    cursor: "pointer", display: "flex", alignItems: "center", gap: 5,
    letterSpacing: 0.1,
  }}>
    {label}
    {count != null && <span style={{ color: active ? T.amberHi : T.textDim, fontFamily: "var(--mono)", fontSize: 10 }}>{count}</span>}
  </button>
);

const DigestRow = ({ priority, channel, author, message, time, unseen, hover }) => {
  const colors = {
    high:   { dot: T.red,    accent: T.red },
    mid:    { dot: T.yellow, accent: T.yellow },
    low:    { dot: T.green,  accent: T.green },
  }[priority];
  return (
    <div style={{
      position: "relative",
      padding: "9px 10px 9px 12px",
      background: hover ? T.surfaceHi : (unseen ? T.surface : "transparent"),
      borderRadius: 6,
      borderLeft: unseen ? `2px solid ${colors.accent}` : `2px solid transparent`,
      display: "flex", flexDirection: "column", gap: 4,
      transition: "background 120ms",
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Dot color={colors.dot} size={6} glow={priority === "high" && unseen} />
        <span style={{
          color: T.text, fontSize: 10.5, fontFamily: "var(--mono)",
          background: T.surface, border: `1px solid ${T.border}`,
          padding: "1px 5px", borderRadius: 3,
        }}>
          <span style={{ color: T.blurple }}>#</span>{channel}
        </span>
        <span style={{ color: T.textHi, fontSize: 11.5, fontWeight: 600 }}>@{author}</span>
        <div style={{ flex: 1 }} />
        <span style={{ color: T.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>{time}</span>
      </div>
      <div style={{
        color: unseen ? T.text : T.textMuted, fontSize: 11.5, lineHeight: 1.45,
        paddingLeft: 12,
        textWrap: "pretty",
      }}>
        {message}
      </div>
    </div>
  );
};

const DigestTab = ({ empty = false, hoverIdx = -1 }) => {
  if (empty) {
    return (
      <div style={{ padding: "14px 14px", flex: 1, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", gap: 6, marginBottom: 16 }}>
          <FilterPill label="All" count={0} active />
          <FilterPill label="Unseen" count={0} />
          <FilterPill label="High" count={0} />
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: "40px 20px", textAlign: "center" }}>
          <div style={{ width: 48, height: 48, borderRadius: 12, background: T.surface, display: "grid", placeItems: "center" }}>
            <Icon name="check_circle" size={22} style={{ color: T.green }} />
          </div>
          <div>
            <div style={{ color: T.textHi, fontSize: 13, fontWeight: 600, marginBottom: 4 }}>All caught up</div>
            <div style={{ color: T.textMuted, fontSize: 11.5, lineHeight: 1.5, maxWidth: 220 }}>
              No new flagged messages across the 4 channels you monitor.
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div style={{ padding: "12px 10px 12px", flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", padding: "0 4px", gap: 6, marginBottom: 10 }}>
        <FilterPill label="All" count={24} active />
        <FilterPill label="Unseen" count={12} />
        <FilterPill label="High" count={3} />
        <div style={{ flex: 1 }} />
        <button style={textBtn}>
          <Icon name="done_all" size={12} />
          mark seen
        </button>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 1, overflow: "auto" }}>
        <DigestRow priority="high" unseen channel="support"  author="sarah_k"  time="2m"
          message="Build failing on M1 Macs after the vault refactor — error trace looks like a missing dylib in the sandbox runner."
          hover={hoverIdx===0}
        />
        <DigestRow priority="mid" unseen channel="orbit-dev" author="marcus_t"
          time="14m" message="Anyone want to pair on the auth migration today? I want to land it before the v2.2040 cut." />
        <DigestRow priority="low" unseen channel="releases" author="orbit-bot"
          time="38m" message="✓ deploy v2.2040.0-rc1 → staging completed in 47s" />
        <div style={{ height: 1, background: T.border, margin: "6px 8px" }} />
        <div style={{ padding: "3px 12px 5px", color: T.textDim, fontSize: 10, fontFamily: "var(--mono)", letterSpacing: 0.5 }}>EARLIER · 12 SEEN</div>
        <DigestRow priority="high" channel="support" author="jordan.r" time="1h"
          message="Vault keeps logging me out every 5 minutes, only happens on the windows build." />
        <DigestRow priority="mid"  channel="releases" author="cole_w"  time="2h"
          message="PR #2841 ready for review when you have a min — touches the sandbox promote flow." />
        <DigestRow priority="low"  channel="orbit-dev" author="orbit-bot" time="3h"
          message="audit summary: 5 prompts completed, 0 failed in last hour" />
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATIONS TAB
// ─────────────────────────────────────────────────────────────────────────────
const NotifyRow = ({ icon, label, desc, on, color }) => (
  <div style={{
    display: "flex", alignItems: "flex-start", gap: 10,
    padding: "12px 12px", background: T.surface,
    border: `1px solid ${T.border}`, borderRadius: 8,
  }}>
    <div style={{
      width: 28, height: 28, borderRadius: 7,
      background: `${color}1F`, display: "grid", placeItems: "center", flexShrink: 0,
      marginTop: 1,
    }}>
      <Icon name={icon} size={15} style={{ color }} />
    </div>
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={{ color: T.textHi, fontSize: 12.5, fontWeight: 600, marginBottom: 2 }}>{label}</div>
      <div style={{ color: T.textMuted, fontSize: 11, lineHeight: 1.45 }}>{desc}</div>
    </div>
    <Toggle on={on} />
  </div>
);

const NotifyTab = () => (
  <div style={{ padding: "14px 14px", flex: 1, display: "flex", flexDirection: "column", overflow: "auto" }}>
    <SectionLabel>event triggers</SectionLabel>
    <div style={{ display: "flex", flexDirection: "column", gap: 7, marginTop: 8, marginBottom: 18 }}>
      <NotifyRow icon="error" color={T.red} label="Prompt failed"
        desc="Post to Discord when an agent prompt exits with an error or timeout."
        on />
      <NotifyRow icon="rocket_launch" color={T.green} label="Sandbox promoted"
        desc="Notify when a sandbox session is promoted to a real branch."
        on />
      <NotifyRow icon="task_alt" color={T.amber} label="Prompt completed"
        desc="Every successful prompt run. (Noisy — off by default.)"
        on={false} />
      <NotifyRow icon="package" color={T.yellow} label="Audit threshold hit"
        desc="When unaudited prompts exceeds 10 in a single project."
        on />
    </div>

    <SectionLabel>destination</SectionLabel>
    <div style={{ marginTop: 8, marginBottom: 10 }}>
      <Field label="post to channel" mono>
        <span style={{ color: T.blurple }}>#</span>orbit-alerts
      </Field>
    </div>
    <Field label="mention on high priority" mono>
      <span style={{ color: T.amber }}>@</span>solodev
    </Field>

    <div style={{ marginTop: 18, display: "flex", gap: 8, paddingTop: 14, borderTop: `1px solid ${T.border}` }}>
      <button style={{
        flex: 1, background: "transparent", color: T.text,
        border: `1px solid ${T.borderHi}`, borderRadius: 7,
        padding: "8px 10px", fontSize: 11.5, fontWeight: 600,
        cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
      }}>
        <Icon name="send" size={12} />
        Send test
      </button>
      <button style={{
        background: T.amber, color: "#FFFFFF",
        border: "none", borderRadius: 7,
        padding: "8px 14px", fontSize: 11.5, fontWeight: 600,
        cursor: "pointer",
        boxShadow: "0 1px 2px rgba(0,0,0,0.08), inset 0 1px 0 rgba(255,255,255,0.12)",
      }}>Save</button>
    </div>
  </div>
);

// ─────────────────────────────────────────────────────────────────────────────
// SETTINGS TAB
// ─────────────────────────────────────────────────────────────────────────────
const Field = ({ label, children, mono, masked }) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
    <div style={{ color: T.textMuted, fontSize: 10, fontWeight: 600, letterSpacing: 0.8, textTransform: "uppercase" }}>{label}</div>
    <div style={{
      background: T.surface, border: `1px solid ${T.border}`, borderRadius: 7,
      padding: "8px 10px", display: "flex", alignItems: "center", gap: 6,
      color: T.text, fontSize: mono || masked ? 11.5 : 12,
      boxShadow: "inset 0 1px 0 rgba(0,0,0,0.02)",
      fontFamily: mono || masked ? "var(--mono)" : "inherit",
    }}>
      {children}
    </div>
  </div>
);

const SettingsTab = ({ connected = true }) => (
  <div style={{ padding: "14px 14px", flex: 1, display: "flex", flexDirection: "column", overflow: "auto" }}>
    {/* Status pill */}
    <div style={{
      display: "flex", alignItems: "center", gap: 10,
      padding: "11px 12px",
      background: connected ? T.greenDim : T.redDim,
      border: `1px solid ${connected ? "rgba(111,174,107,0.3)" : "rgba(215,96,96,0.3)"}`,
      borderRadius: 8, marginBottom: 16,
    }}>
      <Dot color={connected ? T.green : T.red} size={8} glow />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ color: T.textHi, fontSize: 12, fontWeight: 600 }}>
          {connected ? "Connected" : "Not connected"}
        </div>
        <div style={{ color: T.textMuted, fontSize: 10.5, fontFamily: "var(--mono)", marginTop: 1 }}>
          {connected ? "OrbitBot#4421 · 2 guilds · 4 channels" : "configure a bot token to begin"}
        </div>
      </div>
      <button style={{
        ...textBtn, color: connected ? T.green : T.amber,
      }}>
        <Icon name={connected ? "sync" : "link"} size={12} />
        {connected ? "reauth" : "connect"}
      </button>
    </div>

    <SectionLabel>credentials</SectionLabel>
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8, marginBottom: 18 }}>
      <Field label="bot token" masked>
        <Icon name="key" size={12} style={{ color: T.textMuted }} />
        <span style={{ flex: 1, color: T.text }}>MTI0NTY3ODkw•••••••••••••••••••</span>
        <button style={{ ...iconBtn, width: 18, height: 18 }}><Icon name="visibility_off" size={13} /></button>
        <button style={{ ...iconBtn, width: 18, height: 18 }}><Icon name="content_copy" size={12} /></button>
      </Field>
      <Field label="webhook url" masked>
        <Icon name="link" size={12} style={{ color: T.textMuted }} />
        <span style={{ flex: 1, color: T.text }}>https://discord.com/api/webhooks/•••</span>
        <button style={{ ...iconBtn, width: 18, height: 18 }}><Icon name="content_copy" size={12} /></button>
      </Field>
    </div>

    <SectionLabel>watch rules · 3</SectionLabel>
    <div style={{
      marginTop: 8, marginBottom: 14,
      background: T.surface, border: `1px solid ${T.border}`,
      borderRadius: 8, overflow: "hidden",
    }}>
      <WatchRule when="prompt.failed"     where="#orbit-alerts" />
      <WatchRule when="sandbox.promoted"  where="#releases" />
      <WatchRule when="audit.threshold"   where="#orbit-alerts" last />
    </div>

    <button style={{
      background: "transparent", color: T.textMuted,
      border: `1px dashed ${T.borderHi}`, borderRadius: 7,
      padding: "8px", fontSize: 11.5, fontWeight: 500,
      cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
      marginBottom: 18,
    }}>
      <Icon name="add" size={13} />
      Add rule
    </button>

    <div style={{ marginTop: "auto", paddingTop: 12, borderTop: `1px solid ${T.border}`,
      display: "flex", justifyContent: "space-between", alignItems: "center" }}>
      <span style={{ color: T.textDim, fontSize: 10.5, fontFamily: "var(--mono)" }}>plugin v0.4.2</span>
      <button style={{
        background: "transparent", color: T.red,
        border: "none", padding: "4px 8px",
        fontSize: 11, fontWeight: 500, cursor: "pointer",
      }}>
        Disconnect
      </button>
    </div>
  </div>
);

const WatchRule = ({ when, where, last }) => (
  <div style={{
    display: "flex", alignItems: "center", gap: 8,
    padding: "9px 12px",
    borderBottom: last ? "none" : `1px solid ${T.border}`,
    fontSize: 11.5,
  }}>
    <Icon name="bolt" size={12} style={{ color: T.amber }} />
    <span style={{ color: T.text, fontFamily: "var(--mono)" }}>{when}</span>
    <Icon name="arrow_forward" size={11} style={{ color: T.textDim }} />
    <span style={{ color: T.blurple, fontFamily: "var(--mono)" }}>{where}</span>
    <div style={{ flex: 1 }} />
    <button style={{ ...iconBtn, width: 18, height: 18 }}><Icon name="edit" size={11} /></button>
  </div>
);

// ─────────────────────────────────────────────────────────────────────────────
// shared bits
// ─────────────────────────────────────────────────────────────────────────────
const SectionLabel = ({ children }) => (
  <div style={{
    color: T.textMuted, fontSize: 10, fontWeight: 600,
    letterSpacing: 0.9, textTransform: "uppercase",
    display: "flex", alignItems: "center", gap: 6,
  }}>
    <span style={{ width: 4, height: 4, borderRadius: 999, background: T.amber }} />
    {children}
  </div>
);

const textBtn = {
  background: "transparent", border: "none",
  color: T.textMuted, fontSize: 10.5, fontWeight: 500,
  cursor: "pointer", padding: 0,
  display: "flex", alignItems: "center", gap: 4,
  letterSpacing: 0.2,
  fontFamily: "var(--mono)",
};

// ─────────────────────────────────────────────────────────────────────────────
// PANEL FOOTER (mini live indicator)
// ─────────────────────────────────────────────────────────────────────────────
const PanelFooter = ({ tab }) => {
  const msg = {
    monitor:  ["sync", "next poll in 38s", T.green],
    digest:   ["bolt", "live · 24 events today", T.amber],
    notify:   ["notifications_active", "4 of 4 hooks active", T.green],
    settings: ["check_circle", "all systems nominal", T.green],
  }[tab] || ["", "", T.textMuted];
  return (
    <div style={{
      borderTop: `1px solid ${T.border}`,
      background: T.bgRaised,
      padding: "8px 14px",
      display: "flex", alignItems: "center", gap: 8,
    }}>
      <Dot color={msg[2]} size={6} glow />
      <Icon name={msg[0]} size={11} style={{ color: T.textMuted }} />
      <span style={{ color: T.textMuted, fontSize: 10.5, fontFamily: "var(--mono)", letterSpacing: 0.2 }}>{msg[1]}</span>
      <div style={{ flex: 1 }} />
      <button style={{ ...iconBtn, width: 18, height: 18 }}><Icon name="settings" size={11} /></button>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// MAIN PANEL
// ─────────────────────────────────────────────────────────────────────────────
const DiscordPanel = ({ initialTab = "monitor", hoverFirstRow = false, hoverDigestIdx = -1, empty = false, disconnected = false, height = 820 }) => {
  const [tab, setTab] = useState(initialTab);
  return (
    <div style={{
      width: 360, height,
      background: T.bg,
      color: T.text,
      fontFamily: "var(--sans)",
      display: "flex", flexDirection: "column",
      borderLeft: `1px solid ${T.border}`,
      borderRight: `1px solid ${T.border}`,
      overflow: "hidden",
      position: "relative",
    }}>
      {/* subtle warm glow */}
      <div style={{
        position: "absolute", top: -60, left: -40, right: -40, height: 160,
        background: "radial-gradient(ellipse at top, rgba(123,79,30,0.05), transparent 60%)",
        pointerEvents: "none",
      }} />
      <PanelHeader tab={tab} setTab={setTab} />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", position: "relative", zIndex: 1 }}>
        {tab === "monitor"  && <MonitorTab empty={empty} hoverFirst={hoverFirstRow} />}
        {tab === "digest"   && <DigestTab empty={empty} hoverIdx={hoverDigestIdx} />}
        {tab === "notify"   && <NotifyTab />}
        {tab === "settings" && <SettingsTab connected={!disconnected} />}
      </div>
      <PanelFooter tab={tab} />
    </div>
  );
};

Object.assign(window, { DiscordPanel, DiscordTokens: T });
