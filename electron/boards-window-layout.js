const MIN_PANE_WIDTH = 320;

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function displayConfigurationKey(displays = []) {
  return (Array.isArray(displays) ? displays : []).map((display) => {
    const size = display?.size || display?.workArea || display?.bounds || {};
    return `${Math.max(0, finite(size.width, 0))}x${Math.max(0, finite(size.height, 0))}`;
  }).sort().join('|') || 'default';
}

export function clampBoundsToDisplays(bounds, displays = []) {
  const available = (Array.isArray(displays) ? displays : []).map((display) => display?.workArea || display?.bounds).filter(Boolean);
  const fallback = available[0] || { x: 0, y: 0, width: 1280, height: 800 };
  const source = bounds && typeof bounds === 'object' ? bounds : fallback;
  const width = Math.max(640, Math.min(finite(source.width, fallback.width), fallback.width));
  const height = Math.max(480, Math.min(finite(source.height, fallback.height), fallback.height));
  const intersects = available.find((area) => {
    const x = finite(source.x, area.x);
    const y = finite(source.y, area.y);
    return x + width >= area.x + 100 && x <= area.x + area.width - 100
      && y + height >= area.y + 50 && y <= area.y + area.height - 50;
  }) || fallback;
  return {
    x: Math.min(Math.max(finite(source.x, intersects.x), intersects.x), intersects.x + intersects.width - width),
    y: Math.min(Math.max(finite(source.y, intersects.y), intersects.y), intersects.y + intersects.height - height),
    width: Math.min(width, intersects.width),
    height: Math.min(height, intersects.height),
  };
}

export function defaultBoardsLayout(displays = []) {
  const area = (Array.isArray(displays) ? displays : [])[0]?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
  return {
    boardIds: [],
    activeBoardId: null,
    collapsed: [],
    dividers: { primary: 0.5, secondary: 0.5 },
    bounds: clampBoundsToDisplays({ x: area.x + 40, y: area.y + 40, width: 1200, height: 800 }, displays),
  };
}

export function restoreBoardsLayout(saved, displays = []) {
  const candidate = saved?.byDisplay?.[displayConfigurationKey(displays)];
  if (!candidate || !Array.isArray(candidate.boardIds)) return defaultBoardsLayout(displays);
  const boardIds = [...new Set(candidate.boardIds.map(String).filter(Boolean))];
  const collapsed = [...new Set((candidate.collapsed || []).map(String).filter((id) => boardIds.includes(id)))];
  return {
    boardIds,
    activeBoardId: boardIds.includes(candidate.activeBoardId) ? candidate.activeBoardId : (boardIds[0] || null),
    collapsed,
    dividers: {
      primary: Math.min(0.8, Math.max(0.2, finite(candidate.dividers?.primary, 0.5))),
      secondary: Math.min(0.8, Math.max(0.2, finite(candidate.dividers?.secondary, 0.5))),
    },
    bounds: clampBoundsToDisplays(candidate.bounds, displays),
  };
}

export function upsertBoardPane(layout, boardId) {
  const id = String(boardId || '').trim();
  const boardIds = [...new Set((layout?.boardIds || []).map(String).filter(Boolean))];
  const added = id.length > 0 && !boardIds.includes(id);
  if (added) boardIds.push(id);
  return { ...layout, boardIds, activeBoardId: id || layout?.activeBoardId || null, added };
}

export function layoutRegions(boardIds = [], bounds = {}, dividers = {}) {
  const ids = boardIds.map(String);
  const width = Math.max(1, finite(bounds.width, 1));
  const height = Math.max(1, finite(bounds.height, 1));
  const primary = Math.round(width * Math.min(1 - (MIN_PANE_WIDTH / width), Math.max(MIN_PANE_WIDTH / width, finite(dividers.primary, 0.5))));
  const secondary = Math.round(height * Math.min(0.8, Math.max(0.2, finite(dividers.secondary, 0.5))));
  if (ids.length === 1) return { [ids[0]]: { x: 0, y: 0, width, height } };
  if (ids.length === 2) return { [ids[0]]: { x: 0, y: 0, width: primary, height }, [ids[1]]: { x: primary, y: 0, width: width - primary, height } };
  if (ids.length === 3) return { [ids[0]]: { x: 0, y: 0, width: primary, height: secondary }, [ids[1]]: { x: 0, y: secondary, width: primary, height: height - secondary }, [ids[2]]: { x: primary, y: 0, width: width - primary, height } };
  const regions = {};
  ids.forEach((id, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    const rows = Math.ceil(ids.length / 2);
    const top = Math.round((height / rows) * row);
    const bottom = Math.round((height / rows) * (row + 1));
    regions[id] = { x: column ? primary : 0, y: top, width: column ? width - primary : primary, height: bottom - top };
  });
  return regions;
}
