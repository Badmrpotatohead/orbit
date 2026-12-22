import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, Project, QueueEntry } from '../services/api';
import { PipeIcon, SectionLabel, orbitTokens } from './mobile';
import ProjectDetail from './ProjectDetail';

const COLOR_POOL = ['#0EA5E9', '#8B5CF6', '#F59E0B', '#10B981', '#EF4444', '#EC4899', '#6366F1'];
const SORT_STORAGE_KEY = 'orbit-pwa-projects-sort';
const FILTER_STORAGE_KEY = 'orbit-pwa-projects-filter';
const CUSTOM_ORDER_STORAGE_KEY = 'orbit-project-order';
const HIDDEN_PROJECTS_STORAGE_KEY = 'orbit-pwa-hidden-projects';
const SORT_OPTIONS = ['Config', 'Name', 'Custom'] as const;
const FILTER_OPTIONS = ['all', 'active', 'paused', 'shipped'] as const;
const JIGGLE_LONG_PRESS_MS = 600;
const TOUCH_DRAG_MOVE_TOLERANCE_PX = 8;
const GROUP_COLLAPSED_STORAGE_PREFIX = 'orbit-group-collapsed-';

type SortMode = typeof SORT_OPTIONS[number];
type FilterMode = typeof FILTER_OPTIONS[number];
type ProjectMeta = Project & {
  updated?: string;
  created?: string;
  created_at?: string;
  last_activity_minutes?: number;
  lastActivityMinutes?: number;
  pinned?: boolean;
  favorite?: boolean;
  starred?: boolean;
  group?: string;
};

interface Props {
  resetKey?: number;
}

function safeReadStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Restricted or full storage should not break the Projects tab.
  }
}

function safeRemoveStorage(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Restricted storage should not break the Projects tab.
  }
}

function safeParseOrder(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeStatus(status: string | undefined): Exclude<FilterMode, 'all'> {
  const normalized = (status || '').trim().toLowerCase();
  if (normalized === 'paused') return 'paused';
  if (normalized === 'shipped') return 'shipped';
  return 'active';
}

function statusLabel(status: string | undefined): string {
  const normalized = normalizeStatus(status);
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function sortStorageValue(value: string | null): SortMode {
  return SORT_OPTIONS.includes(value as SortMode) ? (value as SortMode) : 'Config';
}

function filterStorageValue(value: string | null): FilterMode {
  const normalized = (value || '').trim().toLowerCase();
  return FILTER_OPTIONS.includes(normalized as FilterMode) ? (normalized as FilterMode) : 'all';
}

function groupStorageKey(groupName: string): string {
  return `${GROUP_COLLAPSED_STORAGE_PREFIX}${groupName}`;
}

function jiggleDelayForSlug(slug: string): string {
  let hash = 0;
  for (let index = 0; index < slug.length; index += 1) {
    hash = ((hash << 5) - hash + slug.charCodeAt(index)) | 0;
  }
  return `${Math.abs(hash) % 201}ms`;
}

function isAttentionEntry(entry: QueueEntry): boolean {
  const status = String(entry.status || '').trim().toLowerCase();
  return status === 'pending_approval' || status === 'pending_review' || status === 'needs_input';
}

function projectColor(project: Project, index: number): string {
  return project.color || COLOR_POOL[index % COLOR_POOL.length];
}

function projectSubtitle(project: ProjectMeta, attention: number): string {
  const pieces = [statusLabel(project.status)];
  if (attention > 0) pieces.push(`${attention} awaiting attention`);
  const lastActivity = project.last_activity_minutes ?? project.lastActivityMinutes;
  if (typeof lastActivity === 'number' && Number.isFinite(lastActivity)) {
    pieces.push(lastActivity < 1 ? 'active now' : `${Math.round(lastActivity)}m ago`);
  }
  return pieces.join(' · ');
}

export default function Projects({ resetKey }: Props) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [queueEntries, setQueueEntries] = useState<QueueEntry[]>([]);
  const [selected, setSelected] = useState<{ project: Project; accent: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const projectRequestRef = useRef<Promise<void> | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>(() => sortStorageValue(safeReadStorage(SORT_STORAGE_KEY)));
  const [filterMode, setFilterMode] = useState<FilterMode>(() => filterStorageValue(safeReadStorage(FILTER_STORAGE_KEY)));
  const [customOrder, setCustomOrder] = useState<string[]>(() => safeParseOrder(safeReadStorage(CUSTOM_ORDER_STORAGE_KEY)));
  const [hiddenProjectSlugs, setHiddenProjectSlugs] = useState<string[]>(() => safeParseOrder(safeReadStorage(HIDDEN_PROJECTS_STORAGE_KEY)));
  const [visibilityPickerOpen, setVisibilityPickerOpen] = useState(false);
  const [draftHiddenProjectSlugs, setDraftHiddenProjectSlugs] = useState<string[]>([]);
  const [touchDragSlug, setTouchDragSlug] = useState<string | null>(null);
  const [jiggleMode, setJiggleMode] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [search, setSearch] = useState('');
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const previousFilteredRef = useRef<string[]>([]);
  const previousProjectsRef = useRef<Project[]>([]);
  const dragSlugRef = useRef<string | null>(null);
  const customOrderRef = useRef(customOrder);
  const jiggleStartOrderRef = useRef<string[] | null>(null);
  const touchStartYRef = useRef(0);
  const touchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchMoveFrameRef = useRef<number | null>(null);
  const pendingTouchPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const fetchProjects = useCallback(() => {
    if (projectRequestRef.current) return projectRequestRef.current;
    const pending = (async () => {
      try {
        const projectData = await api.getProjects();
        if (!Array.isArray(projectData)) throw new Error('Orbit returned an invalid project list.');
        setProjects(projectData);
        setLoadError(null);
        // Attention counts enrich the list; they cannot gate its availability.
        void api.getQueueAll().then(setQueueEntries).catch(() => {
          setNotice('Projects loaded; attention counts could not be refreshed.');
        });
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : 'Could not load projects. Retry when connected.');
      } finally {
        setLoading(false);
        projectRequestRef.current = null;
      }
    })();
    projectRequestRef.current = pending;
    return pending;
  }, []);

  useEffect(() => {
    setSelected(null);
  }, [resetKey]);

  useEffect(() => {
    fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    let sseDebounce: ReturnType<typeof setTimeout> | null = null;
    const onSse = () => {
      if (sseDebounce) return;
      sseDebounce = setTimeout(() => {
        sseDebounce = null;
        fetchProjects();
      }, 400);
    };
    window.addEventListener('orbit:sse', onSse);
    window.addEventListener('online', onSse);
    return () => {
      window.removeEventListener('orbit:sse', onSse);
      window.removeEventListener('online', onSse);
      if (sseDebounce) clearTimeout(sseDebounce);
    };
  }, [fetchProjects]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === SORT_STORAGE_KEY) setSortMode(sortStorageValue(event.newValue));
      if (event.key === FILTER_STORAGE_KEY) setFilterMode(filterStorageValue(event.newValue));
      if (event.key === CUSTOM_ORDER_STORAGE_KEY) setCustomOrder(safeParseOrder(event.newValue));
      if (event.key === HIDDEN_PROJECTS_STORAGE_KEY) setHiddenProjectSlugs(safeParseOrder(event.newValue));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    customOrderRef.current = customOrder;
  }, [customOrder]);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const updatePreference = () => setPrefersReducedMotion(query.matches);
    updatePreference();
    query.addEventListener('change', updatePreference);
    return () => query.removeEventListener('change', updatePreference);
  }, []);

  useEffect(() => {
    safeWriteStorage(SORT_STORAGE_KEY, sortMode);
  }, [sortMode]);

  useEffect(() => {
    safeWriteStorage(FILTER_STORAGE_KEY, filterMode);
  }, [filterMode]);

  useEffect(() => {
    const projectSlugs = new Set(projects.map((project) => project.slug));
    const ordered = [
      ...customOrder.filter((slug) => projectSlugs.has(slug)),
      ...projects.map((project) => project.slug).filter((slug) => !customOrder.includes(slug)),
    ];
    if (ordered.join('|') !== customOrder.join('|')) {
      customOrderRef.current = ordered;
      setCustomOrder(ordered);
    }
  }, [customOrder, projects]);

  const attentionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    queueEntries.forEach((entry) => {
      if (!isAttentionEntry(entry)) return;
      counts.set(entry.project, (counts.get(entry.project) ?? 0) + 1);
    });
    return counts;
  }, [queueEntries]);

  const visibleProjects = useMemo(() => {
    const query = search.trim().toLowerCase();
    const hiddenSlugs = new Set(hiddenProjectSlugs);
    const indexed = projects.map((project, index) => ({ project: project as ProjectMeta, index }));
    const filtered = indexed.filter(({ project }) => {
      if (hiddenSlugs.has(project.slug)) return false;
      if (filterMode !== 'all' && normalizeStatus(project.status) !== filterMode) return false;
      if (!query) return true;
      return project.name.toLowerCase().includes(query) || project.slug.toLowerCase().includes(query);
    });

    return [...filtered]
      .sort((a, b) => {
        if (sortMode === 'Name') {
          return a.project.name.localeCompare(b.project.name) || a.index - b.index;
        }
        if (sortMode === 'Custom') {
          const aOrder = customOrder.indexOf(a.project.slug);
          const bOrder = customOrder.indexOf(b.project.slug);
          const normalizedA = aOrder === -1 ? Number.MAX_SAFE_INTEGER : aOrder;
          const normalizedB = bOrder === -1 ? Number.MAX_SAFE_INTEGER : bOrder;
          return normalizedA - normalizedB || a.index - b.index;
        }
        return a.index - b.index;
      })
      .map(({ project, index }) => ({ project, accent: projectColor(project, index), index }));
  }, [customOrder, filterMode, hiddenProjectSlugs, projects, search, sortMode]);

  const groups = useMemo(() => {
    const grouped = new Map<string, typeof visibleProjects>();
    visibleProjects.forEach((item) => {
      const groupName = item.project.group?.trim() || 'Projects';
      const current = grouped.get(groupName) ?? [];
      grouped.set(groupName, [...current, item]);
    });
    return [...grouped.entries()].map(([name, items]) => ({ name, items }));
  }, [visibleProjects]);

  useEffect(() => {
    const previousProjects = previousProjectsRef.current;
    const hadProjects = previousProjects.length > 0;
    const currentStatuses = new Map(projects.map((project) => [project.slug, normalizeStatus(project.status)]));
    const previousStatuses = new Map(previousProjects.map((project) => [project.slug, normalizeStatus(project.status)]));
    const currentVisible = visibleProjects.map(({ project }) => project.slug);
    const disappearedByStatus = previousFilteredRef.current.filter((slug) => {
      if (currentVisible.includes(slug)) return false;
      if (!currentStatuses.has(slug)) return false;
      return previousStatuses.get(slug) !== currentStatuses.get(slug);
    });

    if (hadProjects && filterMode !== 'all' && disappearedByStatus.length > 0) {
      setNotice('Project status changed and was removed from this filter');
    }

    previousProjectsRef.current = projects;
    previousFilteredRef.current = currentVisible;
  }, [filterMode, projects, visibleProjects]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2400);
    return () => clearTimeout(timer);
  }, [notice]);

  const handleSortChange = (mode: SortMode) => {
    setSortMode(mode);
    safeWriteStorage(SORT_STORAGE_KEY, mode);
  };

  const handleFilterChange = (mode: FilterMode) => {
    setFilterMode(mode);
    safeWriteStorage(FILTER_STORAGE_KEY, mode);
  };

  const openVisibilityPicker = () => {
    setDraftHiddenProjectSlugs(hiddenProjectSlugs);
    setVisibilityPickerOpen(true);
  };

  const toggleProjectVisibility = (slug: string) => {
    setDraftHiddenProjectSlugs((current) => (
      current.includes(slug) ? current.filter((item) => item !== slug) : [...current, slug]
    ));
  };

  const saveProjectVisibility = () => {
    const validSlugs = new Set(projects.map((project) => project.slug));
    const next = draftHiddenProjectSlugs.filter((slug) => validSlugs.has(slug));
    setHiddenProjectSlugs(next);
    safeWriteStorage(HIDDEN_PROJECTS_STORAGE_KEY, JSON.stringify(next));
    setVisibilityPickerOpen(false);
  };

  const swapProject = (sourceSlug: string, targetSlug: string) => {
    if (sourceSlug === targetSlug) return;
    setCustomOrder((current) => {
      const allSlugs = projects.map((project) => project.slug);
      const order = [...current.filter((slug) => allSlugs.includes(slug)), ...allSlugs.filter((slug) => !current.includes(slug))];
      const from = order.indexOf(sourceSlug);
      const to = order.indexOf(targetSlug);
      if (from === -1 || to === -1) return current;
      [order[from], order[to]] = [order[to], order[from]];
      customOrderRef.current = order;
      return order;
    });
  };

  const isGroupCollapsed = (groupName: string): boolean => {
    if (jiggleMode) return false;
    if (Object.prototype.hasOwnProperty.call(collapsedGroups, groupName)) return collapsedGroups[groupName];
    return safeReadStorage(groupStorageKey(groupName)) === 'true';
  };

  const toggleGroup = (groupName: string) => {
    setCollapsedGroups((current) => {
      const nextValue = !isGroupCollapsed(groupName);
      const next = { ...current, [groupName]: nextValue };
      if (nextValue) safeWriteStorage(groupStorageKey(groupName), 'true');
      else safeRemoveStorage(groupStorageKey(groupName));
      return next;
    });
  };

  const enterJiggleMode = (slug: string) => {
    jiggleStartOrderRef.current = customOrderRef.current;
    dragSlugRef.current = slug;
    setTouchDragSlug(slug);
    setJiggleMode(true);
    setCollapsedGroups({});
    setSortMode('Custom');
    safeWriteStorage(SORT_STORAGE_KEY, 'Custom');
  };

  const exitJiggleMode = (save: boolean) => {
    clearTouchTimer();
    if (touchMoveFrameRef.current != null) {
      window.cancelAnimationFrame(touchMoveFrameRef.current);
      touchMoveFrameRef.current = null;
    }
    pendingTouchPointRef.current = null;
    dragSlugRef.current = null;
    setTouchDragSlug(null);
    if (save) {
      safeWriteStorage(CUSTOM_ORDER_STORAGE_KEY, JSON.stringify(customOrderRef.current));
    } else if (jiggleStartOrderRef.current) {
      customOrderRef.current = jiggleStartOrderRef.current;
      setCustomOrder(jiggleStartOrderRef.current);
    }
    jiggleStartOrderRef.current = null;
    setJiggleMode(false);
    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 250);
  };

  const clearTouchTimer = () => {
    if (!touchTimerRef.current) return;
    clearTimeout(touchTimerRef.current);
    touchTimerRef.current = null;
  };

  const clearTouchDrag = () => {
    clearTouchTimer();
    dragSlugRef.current = null;
    setTouchDragSlug(null);
  };

  const handleTouchStart = (slug: string, clientY: number) => {
    clearTouchTimer();
    dragSlugRef.current = slug;
    touchStartYRef.current = clientY;
    setTouchDragSlug(slug);
    if (!jiggleMode) touchTimerRef.current = setTimeout(() => {
      enterJiggleMode(slug);
      touchTimerRef.current = null;
    }, JIGGLE_LONG_PRESS_MS);
  };

  const handleTouchMove = (clientX: number, clientY: number) => {
    if (!jiggleMode) {
      if (Math.abs(clientY - touchStartYRef.current) > TOUCH_DRAG_MOVE_TOLERANCE_PX) clearTouchTimer();
      return;
    }
    pendingTouchPointRef.current = { x: clientX, y: clientY };
    if (touchMoveFrameRef.current != null) return;
    touchMoveFrameRef.current = window.requestAnimationFrame(() => {
      touchMoveFrameRef.current = null;
      const point = pendingTouchPointRef.current;
      const sourceSlug = dragSlugRef.current;
      if (!point || !sourceSlug) return;
      const target = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>('[data-project-slug]');
      const targetSlug = target?.dataset.projectSlug;
      if (targetSlug && targetSlug !== sourceSlug) swapProject(sourceSlug, targetSlug);
    });
  };

  const handleTouchEnd = () => {
    clearTouchTimer();
    if (!jiggleMode) clearTouchDrag();
  };

  if (selected) {
    return <ProjectDetail project={selected.project} accentColor={selected.accent} onBack={() => setSelected(null)} />;
  }

  const renderProjectRow = ({ project, accent }: { project: ProjectMeta; accent: string }, renderKey: string) => {
    const attention = attentionCounts.get(project.slug) ?? 0;
    const isTouchDragging = jiggleMode && touchDragSlug === project.slug;
    const showDragHandle = jiggleMode;

    return (
      <button
        key={renderKey}
        type="button"
        data-project-slug={project.slug}
        onClick={() => {
          if (suppressClickRef.current) return;
          if (jiggleMode) return;
          setSelected({ project, accent });
        }}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          if (touch) handleTouchStart(project.slug, touch.clientY);
        }}
        onTouchMove={(event) => {
          const touch = event.touches[0];
          if (!touch) return;
          if (jiggleMode) event.preventDefault();
          handleTouchMove(touch.clientX, touch.clientY);
        }}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={clearTouchDrag}
        onContextMenu={(event) => event.preventDefault()}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '14px',
          minHeight: 64,
          border: 0,
          borderBottom: `1px solid ${orbitTokens.border}`,
          background: orbitTokens.bg,
          color: orbitTokens.text,
          textAlign: 'left',
          cursor: 'pointer',
          fontFamily: orbitTokens.sans,
          position: 'relative',
          overflow: 'hidden',
          transform: 'scale(1)',
          boxShadow: isTouchDragging ? '0 12px 26px rgba(0,0,0,0.24)' : 'none',
          zIndex: isTouchDragging ? 2 : 1,
          transition: 'transform 120ms ease, box-shadow 120ms ease',
          touchAction: jiggleMode ? 'none' : 'pan-y',
          WebkitTouchCallout: 'none',
          animation: jiggleMode && !prefersReducedMotion ? 'jiggle 0.25s ease-in-out infinite' : undefined,
          animationDelay: jiggleMode && !prefersReducedMotion ? jiggleDelayForSlug(project.slug) : undefined,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: 3,
            borderRadius: '2px 0 0 2px',
            background: accent,
          }}
        />
        {showDragHandle && (
          <span
            aria-label="Drag to reorder"
            role="button"
            tabIndex={-1}
            style={{
              position: 'absolute',
              left: 8,
              top: '50%',
              transform: 'translateY(-50%)',
              width: 28,
              height: 38,
              display: 'grid',
              placeItems: 'center',
              color: orbitTokens.textDim,
              cursor: 'grab',
              flexShrink: 0,
              fontSize: 18,
              lineHeight: 1,
            }}
          >
            ☰
          </span>
        )}
        <span
          style={{
            marginLeft: showDragHandle ? 28 : 0,
            width: 38,
            height: 38,
            borderRadius: 10,
            background: accent,
            display: 'grid',
            placeItems: 'center',
            color: '#fff',
            fontSize: 15,
            fontWeight: 700,
            flexShrink: 0,
            boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.18)',
          }}
        >
          {project.name.charAt(0).toUpperCase()}
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span
              style={{
                color: orbitTokens.textHi,
                fontSize: 15,
                fontWeight: 650,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {project.name}
            </span>
            {attention > 0 && <PipeIcon size={19} badge={attention} badgeBg={orbitTokens.amber} />}
          </span>
          <span
            style={{
              display: 'block',
              marginTop: 3,
              color: attention > 0 ? orbitTokens.amberHi : orbitTokens.textMuted,
              fontFamily: orbitTokens.mono,
              fontSize: 11,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {projectSubtitle(project, attention)}
          </span>
        </span>
        <span style={{ color: orbitTokens.textDim, fontSize: 20, lineHeight: 1 }}>›</span>
      </button>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: orbitTokens.bg }}>
      <div style={{ flexShrink: 0, display: 'flex', gap: 8, padding: '10px 14px', borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised }}>
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search projects"
          aria-label="Search projects"
          style={{ width: '100%', minWidth: 0, height: 38, boxSizing: 'border-box', borderRadius: 10, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.surface, color: orbitTokens.textHi, padding: '0 12px', fontSize: 14, fontFamily: orbitTokens.sans, outline: 'none' }}
        />
        <button type="button" onClick={() => setViewOptionsOpen(true)} aria-haspopup="dialog" style={{ minHeight: 38, flexShrink: 0, borderRadius: 10, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.surface, color: orbitTokens.text, padding: '0 11px', fontSize: 12, fontWeight: 700, fontFamily: orbitTokens.sans }}>
          ☷ View options
        </button>
      </div>

      {loadError && <div role="alert" style={{ padding: 14, color: orbitTokens.red }}>
        {loadError} <button type="button" onClick={() => { setLoading(true); void fetchProjects(); }}>Retry projects</button>
      </div>}
      {notice && (
        <div
          role="status"
          style={{
            margin: '10px 14px 0',
            borderRadius: 9,
            border: `1px solid ${orbitTokens.border}`,
            background: orbitTokens.surface,
            color: orbitTokens.textMuted,
            padding: '9px 11px',
            fontSize: 12,
            fontFamily: orbitTokens.sans,
          }}
        >
          {notice}
        </div>
      )}

      <div
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (jiggleMode && !target.closest('[data-project-slug], button')) exitJiggleMode(false);
        }}
        style={{ flex: 1, overflow: 'auto' }}
      >
        {loading ? (
          <div style={{ display: 'grid', placeItems: 'center', height: 140, color: orbitTokens.textMuted }}>Loading...</div>
        ) : projects.length === 0 && loadError ? null : projects.length === 0 ? (
          <div style={{ display: 'grid', placeItems: 'center', height: 140, color: orbitTokens.textMuted }}>No projects found</div>
        ) : visibleProjects.length === 0 ? (
          <div style={{ display: 'grid', placeItems: 'center', height: 140, color: orbitTokens.textMuted }}>No projects match your filters</div>
        ) : (
          <>
            {groups.map((group) => {
              const collapsed = isGroupCollapsed(group.name);
              return (
                <div key={group.name}>
                  <SectionLabel
                    trailing={
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.name)}
                        aria-expanded={!collapsed}
                        className="rounded-lg px-2 py-1 text-xs font-semibold"
                      >
                        {collapsed ? 'Show' : 'Hide'}
                      </button>
                    }
                  >
                    {group.name}
                  </SectionLabel>
                  {!collapsed && group.items.map((item) => renderProjectRow(item, `${group.name}-${item.project.slug}`))}
                </div>
              );
            })}
            <div style={{ height: 14 }} />
          </>
        )}
      </div>

      {visibilityPickerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="visible-projects-title"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 30,
            padding: 14,
            justifyContent: 'flex-end',
            background: 'rgba(42,33,23,0.42)',
            display: 'flex',
            flexDirection: 'column',
            pointerEvents: 'none',
          }}
        >
          <div style={{ pointerEvents: 'auto', width: '100%', maxHeight: 'min(76dvh, 620px)', display: 'flex', flexDirection: 'column', overflow: 'hidden', borderRadius: 14, background: orbitTokens.bg, border: `1px solid ${orbitTokens.border}`, boxShadow: orbitTokens.shadowSheet }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px', borderBottom: `1px solid ${orbitTokens.border}` }}>
            <div style={{ minWidth: 0, flex: 1 }}><div id="visible-projects-title" style={{ color: orbitTokens.textHi, fontSize: 15, fontWeight: 750 }}>Visible projects</div><div style={{ color: orbitTokens.textMuted, fontSize: 12 }}>Checked projects are shown. Ordering stays unchanged.</div></div>
            <button type="button" onClick={saveProjectVisibility} style={{ border: 0, background: 'transparent', color: orbitTokens.amberHi, fontSize: 13, fontWeight: 750 }}>Done</button>
            <button type="button" onClick={() => setVisibilityPickerOpen(false)} style={{ border: 0, background: 'transparent', color: orbitTokens.textMuted, fontSize: 13, fontWeight: 700 }}>Cancel</button>
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {projects.map((project, index) => {
              const checked = !draftHiddenProjectSlugs.includes(project.slug);
              const accent = projectColor(project, index);
              return (
                <label
                  key={project.slug}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    minHeight: 58,
                    padding: '10px 14px',
                    borderBottom: `1px solid ${orbitTokens.border}`,
                    color: orbitTokens.textHi,
                    fontFamily: orbitTokens.sans,
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleProjectVisibility(project.slug)}
                    aria-label={`Show ${project.name}`}
                    style={{ width: 18, height: 18, accentColor: orbitTokens.amber }}
                  />
                  <span style={{ width: 10, height: 10, borderRadius: '50%', background: accent, flexShrink: 0 }} />
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, fontWeight: 600 }}>
                    {project.name}
                  </span>
                </label>
              );
            })}
          </div>
          </div>
        </div>
      )}
      {viewOptionsOpen && (
        <div role="dialog" aria-modal="true" aria-labelledby="project-view-options-title" style={{ position: 'fixed', inset: 0, zIndex: 25, display: 'flex', alignItems: 'flex-end', background: 'rgba(42,33,23,0.42)' }} onClick={() => setViewOptionsOpen(false)}>
          <div style={{ width: '100%', maxHeight: '78dvh', overflowY: 'auto', borderRadius: '16px 16px 0 0', background: orbitTokens.bg, border: `1px solid ${orbitTokens.border}`, boxShadow: orbitTokens.shadowSheet, padding: '16px 14px calc(16px + var(--orbit-safe-area-bottom, 0px))' }} onClick={(event) => event.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}><div id="project-view-options-title" style={{ flex: 1, color: orbitTokens.textHi, fontSize: 16, fontWeight: 750 }}>View options</div><button type="button" onClick={() => setViewOptionsOpen(false)} style={{ border: 0, background: 'transparent', color: orbitTokens.textMuted, fontSize: 13, fontWeight: 700 }}>Done</button></div>
            <OptionGroup label="Show" options={[['all', 'All projects'], ['active', 'Active'], ['paused', 'Paused'], ['shipped', 'Shipped']] as const} value={filterMode} onChange={(value) => handleFilterChange(value as FilterMode)} />
            <OptionGroup label="Sort by" options={[['Config', 'Orbit order'], ['Name', 'A–Z'], ['Custom', 'My order']] as const} value={sortMode} onChange={(value) => handleSortChange(value as SortMode)} />
            <button type="button" onClick={() => { setViewOptionsOpen(false); openVisibilityPicker(); }} style={{ width: '100%', minHeight: 44, borderRadius: 10, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.surface, color: orbitTokens.text, fontSize: 13, fontWeight: 700, fontFamily: orbitTokens.sans, textAlign: 'left', padding: '0 12px' }}>Choose visible projects</button>
          </div>
        </div>
      )}
    </div>
  );
}

function OptionGroup({ label, options, value, onChange }: { label: string; options: readonly (readonly [string, string])[]; value: string; onChange: (value: string) => void }) {
  return <section style={{ marginBottom: 18 }}><div style={{ marginBottom: 8, color: orbitTokens.textMuted, fontSize: 11, fontWeight: 750, letterSpacing: 0.8, textTransform: 'uppercase' }}>{label}</div><div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>{options.map(([option, optionLabel]) => <button key={option} type="button" onClick={() => onChange(option)} aria-pressed={value === option} style={{ minHeight: 40, borderRadius: 9, border: `1px solid ${value === option ? orbitTokens.amberLine : orbitTokens.border}`, background: value === option ? orbitTokens.amberDim : orbitTokens.surface, color: value === option ? orbitTokens.amberHi : orbitTokens.text, fontSize: 12.5, fontWeight: value === option ? 750 : 600, fontFamily: orbitTokens.sans }}>{optionLabel}</button>)}</div></section>;
}
