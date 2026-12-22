import { frameHandle, mobileCredential } from '../services/accountSession';
import { useState, useEffect, useCallback, useMemo, useRef, type ChangeEvent, type CSSProperties, type TouchEvent } from 'react';
import { ChipRow, IconBtn, SectionLabel, TopBar, orbitTokens, type ChipItem } from './mobile';
import { Icon } from './mobile/Icon';
import { fetchWithTimeout } from '../services/api';

interface Capture {
  id: string;
  originalFilename?: string;
  filename?: string;
  label?: string;
  source?: string;
  project?: string;
  capturedAt?: string;
  savedAt?: string;
  createdAt?: string;
  fileSize?: number;
  tags?: string[];
  notes?: string;
  ext?: string;
}

type UploadKind = 'share-target';
type UploadState = 'preparing' | 'uploading' | 'success' | 'error';

interface UploadItem {
  id: string;
  name: string;
  kind: UploadKind;
  progress: number;
  state: UploadState;
  message: string;
}

interface StagedFile {
  id: string;
  file: File;
  previewUrl: string;
  selected: boolean;
  state: 'pending' | 'uploading' | 'success' | 'error';
  progress: number;
  error?: string;
}

type UploadError = { type: 'auth' | 'rate' | 'disk' | 'network' | 'generic'; message: string };
type DeleteTarget = { ids: string[]; detail?: boolean } | null;

const SOURCE_SET = ['mobile', 'desktop', 'clipboard', 'share', 'upload', 'photo_library'] as const;
const SOURCE_STYLES: Record<string, { bg: string; color: string; border: string }> = {
  mobile: { bg: orbitTokens.blueDim, color: orbitTokens.blue, border: 'rgba(46,93,168,0.28)' },
  desktop: { bg: orbitTokens.purpleDim, color: orbitTokens.purple, border: 'rgba(124,74,142,0.28)' },
  clipboard: { bg: orbitTokens.yellowDim, color: orbitTokens.yellow, border: 'rgba(181,138,46,0.30)' },
  share: { bg: orbitTokens.greenDim, color: orbitTokens.green, border: 'rgba(58,135,88,0.30)' },
  upload: { bg: orbitTokens.amberDim, color: orbitTokens.amberHi, border: orbitTokens.amberLine },
  photo_library: { bg: orbitTokens.redDim, color: orbitTokens.red, border: 'rgba(178,58,58,0.26)' },
};

const buttonBase: CSSProperties = {
  minHeight: 42,
  borderRadius: 10,
  padding: '0 12px',
  fontFamily: orbitTokens.sans,
  fontSize: 12.5,
  fontWeight: 750,
  cursor: 'pointer',
};

async function compressImage(file: File): Promise<Blob> {
  if (file.size < 500 * 1024) return file;

  const img = new Image();
  img.src = URL.createObjectURL(file);
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Image decode failed'));
  });
  URL.revokeObjectURL(img.src);

  const maxDim = 1200;
  let { width, height } = img;
  if (Math.max(width, height) > maxDim) {
    const scale = maxDim / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')?.drawImage(img, 0, 0, width, height);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Image compression failed'));
    }, 'image/jpeg', 0.85);
  });
}

function getUploadToken(): string | null {
  return frameHandle() || localStorage.getItem('orbit_upload_token');
}

function clearUploadToken() {
  if (!frameHandle()) localStorage.removeItem('orbit_upload_token');
}

function authHeaders(): Record<string, string> {
  const authToken = mobileCredential();
  return authToken ? { Authorization: `Bearer ${authToken}` } : {};
}

async function fetchUploadToken(): Promise<string | null> {
  if (frameHandle()) return frameHandle();
  const res = await fetchWithTimeout(`${window.location.origin}/api/captures/token`, { headers: authHeaders() });
  if (!res.ok) return null;
  const data = await res.json();
  if (data.token) {
    localStorage.setItem('orbit_upload_token', data.token);
    return data.token;
  }
  return null;
}

function uploadViaXhr({
  url,
  fieldName,
  blob,
  filename,
  token,
  onProgress,
}: {
  url: string;
  fieldName: string;
  blob: Blob;
  filename: string;
  token?: string;
  onProgress: (progress: number) => void;
}): Promise<{ success: boolean; error?: UploadError }> {
  return new Promise((resolve) => {
    const fd = new FormData();
    fd.append(fieldName, blob, filename);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.timeout = 60_000;
    xhr.ontimeout = () => resolve({ success: false, error: { type: 'network', message: 'Upload timed out. Check your connection and retry.' } });
    xhr.onabort = () => resolve({ success: false, error: { type: 'network', message: 'Upload cancelled. You can retry.' } });
    if (frameHandle()) xhr.setRequestHeader('Authorization', 'Bearer ' + frameHandle());
    else if (token) xhr.setRequestHeader('X-Upload-Token', token);
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress(Math.max(12, Math.min(96, Math.round((event.loaded / event.total) * 100))));
    };
    xhr.onerror = () => resolve({ success: false, error: { type: 'network', message: "Can't reach Orbit. Check your connection." } });
    xhr.onload = () => {
      if (xhr.status === 401) return resolve({ success: false, error: { type: 'auth', message: 'Upload token invalid. Reloading token.' } });
      if (xhr.status === 429) return resolve({ success: false, error: { type: 'rate', message: 'Too many uploads. Wait a minute and try again.' } });
      if (xhr.status === 507) return resolve({ success: false, error: { type: 'disk', message: 'Orbit disk is full. Free up space in Settings.' } });
      if (xhr.status >= 200 && xhr.status < 300) return resolve({ success: true });
      let message = 'Upload failed.';
      try {
        message = JSON.parse(xhr.responseText).error || message;
      } catch {
        if (xhr.responseText) message = xhr.responseText;
      }
      return resolve({ success: false, error: { type: 'generic', message } });
    };
    xhr.send(fd);
  });
}

function relativeTime(dateStr?: string): string {
  if (!dateStr) return '';
  const time = new Date(dateStr).getTime();
  if (Number.isNaN(time)) return '';
  const diff = Date.now() - time;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function dayLabel(dateStr?: string): string {
  if (!dateStr) return 'Undated';
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return 'Undated';
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

function captureDate(cap: Capture): string | undefined {
  return cap.capturedAt || cap.savedAt || cap.createdAt;
}

function captureTitle(cap: Capture): string {
  return cap.label || cap.originalFilename || cap.filename || cap.id;
}

function usePhase3FullscreenBack(isOpen: boolean, onPopClose: () => void) {
  const pushedRef = useRef(false);

  useEffect(() => {
    if (!isOpen || pushedRef.current) return;
    window.history.pushState({ orbitMobileFullscreen: true }, '', window.location.href);
    pushedRef.current = true;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      pushedRef.current = false;
      return;
    }

    const onPopState = () => {
      pushedRef.current = false;
      onPopClose();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [isOpen, onPopClose]);

  return useCallback(() => {
    if (pushedRef.current) {
      window.history.back();
      return;
    }
    onPopClose();
  }, [onPopClose]);
}

export default function Captures() {
  const [activeTab, setActiveTab] = useState<'screenshots' | 'orbit-captures'>('screenshots');
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([]);
  const [stagingUploading, setStagingUploading] = useState(false);

  // Orbit Captures tab state
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [activeFilter, setActiveFilter] = useState('all');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const [detail, setDetail] = useState<Capture | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [editTags, setEditTags] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploads, setUploads] = useState<UploadItem[]>([]);

  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const touchStartY = useRef(0);
  const pullDistance = useRef(0);
  const [pullIndicator, setPullIndicator] = useState(0);
  const galleryPickerRef = useRef<HTMLInputElement>(null);

  const showToast = useCallback((message: string, type: 'success' | 'error') => {
    setToast({ message, type });
    window.setTimeout(() => setToast(null), 3000);
  }, []);

  const ensureUploadToken = useCallback(async () => {
    let token = getUploadToken();
    if (token) return token;
    token = await fetchUploadToken();
    return token;
  }, []);

  const fetchCaptures = useCallback(async () => {
    try {
      const res = await fetchWithTimeout(`${window.location.origin}/api/captures?limit=60&sort=desc`, { headers: authHeaders() });
      if (!res.ok) throw new Error(`Could not load captures (${res.status}). Retry when connected.`);
      if (res.ok) {
        const data = await res.json();
        if (!Array.isArray(data.captures)) throw new Error('Orbit returned an invalid capture list.');
        setCaptures(data.captures);
        setLoadError(null);
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load captures. Retry when connected.');
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await fetchCaptures();
  }, [fetchCaptures]);

  useEffect(() => {
    void refreshAll();
    void ensureUploadToken().catch(() => { /* Upload preparation retries when a file is selected. */ });
  }, [ensureUploadToken, refreshAll]);

  const updateUpload = useCallback((id: string, patch: Partial<UploadItem>) => {
    setUploads((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  // Handles share-target background uploads only
  const uploadOne = useCallback(async (file: File) => {
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setUploads((items) => [
      { id, name: file.name || `capture-${Date.now()}.jpg`, kind: 'share-target', progress: 4, state: 'preparing', message: 'Saving shared screenshot...' },
      ...items,
    ]);

    try {
      updateUpload(id, { progress: 10, state: 'uploading', message: 'Saving shared screenshot...' });

      const result = await uploadViaXhr({
        url: `${window.location.origin}/share-target/save`,
        fieldName: 'file',
        blob: file,
        filename: file.name || `shared-${Date.now()}.jpg`,
        onProgress: (progress) => updateUpload(id, { progress }),
      });

      if (result.success) {
        updateUpload(id, { progress: 100, state: 'success', message: 'Shared screenshot saved.' });
        showToast('Shared capture saved', 'success');
        await refreshAll();
      } else {
        updateUpload(id, { state: 'error', message: result.error?.message || 'Upload failed.' });
        showToast(result.error?.message || 'Upload failed', 'error');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Upload failed.';
      updateUpload(id, { state: 'error', message });
      showToast(message, 'error');
    }
  }, [refreshAll, showToast, updateUpload]);

  useEffect(() => {
    const handler = async (event: MessageEvent) => {
      if (event.data?.type === 'SHARED_IMAGE' && event.data.file instanceof File) {
        await uploadOne(event.data.file);
      }
    };
    navigator.serviceWorker?.addEventListener('message', handler);
    return () => navigator.serviceWorker?.removeEventListener('message', handler);
  }, [uploadOne]);

  const closeDetail = useCallback(() => {
    setDetail(null);
    setDetailLoading(false);
  }, []);
  const closeDetailByHistory = usePhase3FullscreenBack(Boolean(detail), closeDetail);

  const tokenParam = useCallback(() => {
    const token = mobileCredential();
    return token ? `token=${encodeURIComponent(token)}` : '';
  }, []);

  const imageUrl = useCallback((cap: Capture, kind: 'thumb' | 'file') => {
    const token = tokenParam();
    const path = kind === 'thumb' ? 'thumb' : 'file';
    return `${window.location.origin}/api/captures/${encodeURIComponent(cap.id)}/${path}${token ? `?${token}` : '?token='}`;
  }, [tokenParam]);

  const openDetail = useCallback(async (cap: Capture) => {
    setDetail(cap);
    setEditTags((cap.tags || []).join(', '));
    setEditNotes(cap.notes || '');
    setDetailLoading(true);
    try {
      const res = await fetchWithTimeout(`${window.location.origin}/api/captures/${encodeURIComponent(cap.id)}`, { headers: authHeaders() });
      if (res.ok) {
        const next = await res.json();
        setDetail(next);
        setEditTags((next.tags || []).join(', '));
        setEditNotes(next.notes || '');
      }
    } catch {
      // Grid metadata is enough to render the detail shell.
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const filteredCaptures = useMemo(() => {
    if (activeFilter === 'all') return captures;
    const [kind, value] = activeFilter.split(':');
    if (kind === 'source') return captures.filter((cap) => (cap.source || 'upload') === value);
    if (kind === 'project') return captures.filter((cap) => cap.project === value);
    return captures.filter((cap) => cap.tags?.includes(value));
  }, [activeFilter, captures]);

  const filterItems = useMemo<ChipItem[]>(() => {
    const items: ChipItem[] = [{ id: 'all', label: 'All', count: captures.length }];
    SOURCE_SET.forEach((source) => {
      const count = captures.filter((cap) => (cap.source || 'upload') === source).length;
      if (count) items.push({ id: `source:${source}`, label: source.replace('_', ' '), count });
    });
    const projects = Array.from(new Set(captures.map((cap) => cap.project).filter(Boolean) as string[]));
    projects.forEach((project) => items.push({ id: `project:${project}`, label: project, count: captures.filter((cap) => cap.project === project).length }));
    return items;
  }, [captures]);

  const groupedCaptures = useMemo(() => {
    const groups = new Map<string, Capture[]>();
    filteredCaptures.forEach((cap) => {
      const label = dayLabel(captureDate(cap));
      groups.set(label, [...(groups.get(label) || []), cap]);
    });
    return Array.from(groups.entries());
  }, [filteredCaptures]);

  const selectedCount = selectedIds.size;

  const onGalleryFilesSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []).filter((file) => file.type.startsWith('image/'));
    if (!files.length) return;
    const newStaged: StagedFile[] = files.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      selected: true,
      state: 'pending',
      progress: 0,
    }));
    setStagedFiles((prev) => [...prev, ...newStaged]);
    event.target.value = '';
  };

  const toggleStagedSelected = (id: string) => {
    setStagedFiles((prev) => prev.map((f) => (f.id === id ? { ...f, selected: !f.selected } : f)));
  };

  const clearStaged = () => {
    setStagedFiles((prev) => {
      prev.forEach((f) => URL.revokeObjectURL(f.previewUrl));
      return [];
    });
  };

  const uploadStaged = useCallback(async () => {
    const toUpload = stagedFiles.filter((f) => f.selected && f.state === 'pending');
    if (!toUpload.length) return;

    setStagingUploading(true);
    setStagedFiles((prev) =>
      prev.map((f) => (f.selected && f.state === 'pending' ? { ...f, state: 'uploading', progress: 4 } : f)),
    );

    let successCount = 0;

    for (const sf of toUpload) {
      const updateStaged = (patch: Partial<StagedFile>) =>
        setStagedFiles((prev) => prev.map((f) => (f.id === sf.id ? { ...f, ...patch } : f)));

      try {
        const compressed = await compressImage(sf.file);
        updateStaged({ progress: 10 });

        let token = await ensureUploadToken();
        if (!token) {
          updateStaged({ state: 'error', error: 'Could not load upload token.' });
          continue;
        }

        let result = await uploadViaXhr({
          url: `${window.location.origin}/api/captures/upload`,
          fieldName: 'image',
          blob: compressed,
          filename: `capture-${Date.now()}.jpg`,
          token,
          onProgress: (progress) => updateStaged({ progress }),
        });

        if (!result.success && result.error?.type === 'auth') {
          clearUploadToken();
          token = await fetchUploadToken();
          if (token) {
            result = await uploadViaXhr({
              url: `${window.location.origin}/api/captures/upload`,
              fieldName: 'image',
              blob: compressed,
              filename: `capture-${Date.now()}.jpg`,
              token,
              onProgress: (progress) => updateStaged({ progress }),
            });
          }
        }

        if (result.success) {
          successCount++;
          updateStaged({ state: 'success', progress: 100 });
        } else {
          updateStaged({ state: 'error', error: result.error?.message || 'Upload failed.' });
        }
      } catch (err) {
        updateStaged({ state: 'error', error: err instanceof Error ? err.message : 'Upload failed.' });
      }
    }

    setStagingUploading(false);

    if (successCount > 0) {
      const total = toUpload.length;
      showToast(
        successCount === total ? `${successCount} uploaded to Orbit` : `${successCount} of ${total} uploaded to Orbit`,
        successCount > 0 ? 'success' : 'error',
      );
      await fetchCaptures();
    }

    // Clear only successful files; keep errors visible
    setStagedFiles((prev) => {
      const keep = prev.filter((f) => f.state !== 'success');
      prev.filter((f) => f.state === 'success').forEach((f) => URL.revokeObjectURL(f.previewUrl));
      return keep;
    });
  }, [stagedFiles, ensureUploadToken, fetchCaptures, showToast]);

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (scrollRef.current && scrollRef.current.scrollTop <= 0) touchStartY.current = event.touches[0].clientY;
  };

  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    if (!touchStartY.current) return;
    const diff = event.touches[0].clientY - touchStartY.current;
    if (diff > 0 && scrollRef.current && scrollRef.current.scrollTop <= 0) {
      pullDistance.current = Math.min(diff, 120);
      setPullIndicator(pullDistance.current);
    }
  };

  const onTouchEnd = async () => {
    if (pullDistance.current > 60 && !refreshing) {
      setRefreshing(true);
      await refreshAll();
      setRefreshing(false);
    }
    touchStartY.current = 0;
    pullDistance.current = 0;
    setPullIndicator(0);
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const enterSelection = (id: string) => {
    setSelectMode(true);
    setSelectedIds(new Set([id]));
  };

  const saveDetail = async () => {
    if (!detail) return;
    setSaving(true);
    try {
      const tags = editTags.split(',').map((tag) => tag.trim()).filter(Boolean);
      const res = await fetchWithTimeout(`${window.location.origin}/api/captures/${encodeURIComponent(detail.id)}`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags, notes: editNotes }),
      });
      if (!res.ok) throw new Error('Save failed.');
      const updated = await res.json();
      setDetail(updated);
      setCaptures((items) => items.map((item) => (item.id === updated.id ? updated : item)));
      showToast('Capture updated', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Save failed', 'error');
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const ids = deleteTarget.ids;
    setDeleteTarget(null);
    try {
      for (const id of ids) {
        const res = await fetchWithTimeout(`${window.location.origin}/api/captures/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: authHeaders(),
        });
        if (!res.ok) throw new Error(`Delete failed for ${id}.`);
      }
      setCaptures((items) => items.filter((item) => !ids.includes(item.id)));
      setSelectedIds(new Set());
      setSelectMode(false);
      if (deleteTarget.detail) closeDetailByHistory();
      showToast(ids.length === 1 ? 'Capture deleted' : `${ids.length} captures deleted`, 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Delete failed', 'error');
    }
  };

  const selectedStagedCount = stagedFiles.filter((f) => f.selected && f.state === 'pending').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: orbitTokens.bg, fontFamily: orbitTokens.sans, color: orbitTokens.textHi, position: 'relative' }}>
      {/* Tab toggle */}
      <div style={{ display: 'flex', padding: '8px 14px 0', gap: 8, borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised }}>
        {(['screenshots', 'orbit-captures'] as const).map((tab) => {
          const label = tab === 'screenshots' ? 'Screenshots' : 'Orbit Captures';
          const active = activeTab === tab;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              style={{
                ...buttonBase,
                minHeight: 34,
                flex: 1,
                fontSize: 13,
                fontWeight: active ? 800 : 600,
                background: active ? orbitTokens.amber : 'transparent',
                border: active ? 'none' : `1px solid ${orbitTokens.border}`,
                color: active ? '#fff' : orbitTokens.textMuted,
                borderRadius: 8,
                marginBottom: 8,
              }}
            >
              {label}
            </button>
          );
        })}
      </div>

      {selectMode && activeTab === 'orbit-captures' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 38, padding: '0 14px', borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised }}>
          <span style={{ flex: 1, color: orbitTokens.text, fontSize: 12.5, fontWeight: 700 }}>{selectedCount} selected</span>
          <button type="button" onClick={() => { setSelectMode(false); setSelectedIds(new Set()); }} style={{ border: 0, background: 'transparent', color: orbitTokens.amberHi, fontSize: 13, fontWeight: 750 }}>Done</button>
        </div>
      )}

      {/* Hidden gallery picker — no capture attribute so it opens the gallery */}
      <input
        ref={galleryPickerRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: 'none' }}
        onChange={onGalleryFilesSelected}
      />

      {activeTab === 'screenshots' ? (
        <div style={{ flex: 1, overflow: 'auto', paddingBottom: 18 }}>
          {stagedFiles.length === 0 ? (
            <GalleryPickerCard onPick={() => galleryPickerRef.current?.click()} />
          ) : (
            <StagingArea
              files={stagedFiles}
              uploading={stagingUploading}
              selectedCount={selectedStagedCount}
              onToggle={toggleStagedSelected}
              onUpload={() => void uploadStaged()}
              onClear={clearStaged}
              onAddMore={() => galleryPickerRef.current?.click()}
            />
          )}
        </div>
      ) : (
        <div
          ref={scrollRef}
          style={{ flex: 1, overflow: 'auto', paddingBottom: selectMode ? 126 : 18 }}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
        >
          {(pullIndicator > 0 || refreshing) && (
            <div style={{ height: 30, display: 'grid', placeItems: 'center', fontFamily: orbitTokens.mono, fontSize: 10.5, color: pullIndicator > 60 ? orbitTokens.amberHi : orbitTokens.textMuted }}>
              {refreshing ? 'Refreshing...' : pullIndicator > 60 ? 'Release to refresh' : 'Pull to refresh'}
            </div>
          )}

          {uploads.length > 0 && (
            <UploadProgressList
              uploads={uploads}
              onClear={() => setUploads((items) => items.filter((item) => item.state === 'uploading' || item.state === 'preparing'))}
            />
          )}

          <div style={{ borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised, paddingBottom: 6 }}>
            <ChipRow items={filterItems} active={activeFilter} onChange={setActiveFilter} />
          </div>

          {loadError && <div role="alert" style={{ padding: 14, color: orbitTokens.red }}>{loadError} <button type="button" onClick={() => { setLoading(true); void refreshAll(); }}>Retry captures</button></div>}
          {loading ? (
            <EmptyState title="Loading captures..." body="Checking the desktop capture store." />
          ) : filteredCaptures.length === 0 && loadError ? null : filteredCaptures.length === 0 ? (
            <EmptyState title="No captures yet" body="Upload screenshots from the Screenshots tab or share an image to Orbit from the OS share sheet." />
          ) : (
            groupedCaptures.map(([label, group]) => (
              <section key={label}>
                <SectionLabel trailing={<span style={{ fontFamily: orbitTokens.mono, fontSize: 10.5, color: orbitTokens.textMuted }}>{group.length}</span>}>{label}</SectionLabel>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, padding: '0 14px 8px' }}>
                  {group.map((cap) => {
                    const selected = selectedIds.has(cap.id);
                    return (
                      <CaptureTile
                        key={cap.id}
                        cap={cap}
                        selected={selected}
                        selectMode={selectMode}
                        src={imageUrl(cap, 'thumb')}
                        onOpen={() => openDetail(cap)}
                        onToggle={() => toggleSelected(cap.id)}
                        onLongPress={() => enterSelection(cap.id)}
                      />
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>
      )}

      {selectMode && activeTab === 'orbit-captures' && (
        <SelectionBar
          count={selectedCount}
          total={filteredCaptures.length}
          onSelectAll={() => setSelectedIds(new Set(filteredCaptures.map((cap) => cap.id)))}
          onDelete={() => selectedCount > 0 && setDeleteTarget({ ids: Array.from(selectedIds) })}
        />
      )}

      {detail && (
        <DetailView
          cap={detail}
          imageSrc={imageUrl(detail, 'file')}
          loading={detailLoading}
          tags={editTags}
          notes={editNotes}
          saving={saving}
          onTags={setEditTags}
          onNotes={setEditNotes}
          onBack={closeDetailByHistory}
          onSave={saveDetail}
          onDelete={() => setDeleteTarget({ ids: [detail.id], detail: true })}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          count={deleteTarget.ids.length}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {toast && (
        <div style={{ position: 'fixed', left: 14, right: 14, bottom: 'calc(82px + var(--orbit-safe-area-bottom, 0px))', zIndex: 80, background: toast.type === 'success' ? orbitTokens.green : orbitTokens.red, color: '#fff', borderRadius: 10, padding: '11px 14px', textAlign: 'center', fontSize: 13, fontWeight: 700, boxShadow: orbitTokens.shadowCard }}>
          {toast.message}
        </div>
      )}
    </div>
  );
}

function GalleryPickerCard({ onPick }: { onPick: () => void }) {
  return (
    <div style={{ margin: '16px 14px 8px' }}>
      <button
        type="button"
        onClick={onPick}
        style={{
          width: '100%',
          background: orbitTokens.surface,
          border: `1px solid ${orbitTokens.border}`,
          borderRadius: 14,
          padding: 20,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 10,
          cursor: 'pointer',
          textAlign: 'center',
          boxShadow: orbitTokens.shadowCard,
        }}
      >
        <Icon name="photo_library" size={40} style={{ color: orbitTokens.amber }} />
        <div style={{ color: orbitTokens.textHi, fontSize: 15, fontWeight: 750 }}>Tap to select screenshots</div>
        <div style={{ color: orbitTokens.textMuted, fontSize: 12.5, lineHeight: 1.45, maxWidth: 260 }}>
          Opens your phone's photo gallery — select one or more screenshots
        </div>
      </button>
    </div>
  );
}

function StagingArea({
  files,
  uploading,
  selectedCount,
  onToggle,
  onUpload,
  onClear,
  onAddMore,
}: {
  files: StagedFile[];
  uploading: boolean;
  selectedCount: number;
  onToggle: (id: string) => void;
  onUpload: () => void;
  onClear: () => void;
  onAddMore: () => void;
}) {
  const hasAnyActive = files.some((f) => f.state === 'uploading');
  const allDone = files.every((f) => f.state === 'success' || f.state === 'error');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, padding: '14px 14px 10px' }}>
        {files.map((sf) => (
          <StagedTile key={sf.id} file={sf} onToggle={() => onToggle(sf.id)} />
        ))}
      </div>

      <div style={{ padding: '0 14px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {!allDone && (
          <button
            type="button"
            onClick={onUpload}
            disabled={uploading || selectedCount === 0}
            style={{
              width: '100%',
              height: 52,
              borderRadius: 14,
              border: 'none',
              background: uploading || selectedCount === 0 ? orbitTokens.amberDim : orbitTokens.amber,
              color: uploading || selectedCount === 0 ? orbitTokens.amberHi : '#fff',
              fontSize: 15,
              fontWeight: 700,
              fontFamily: orbitTokens.sans,
              cursor: uploading || selectedCount === 0 ? 'not-allowed' : 'pointer',
              opacity: uploading || selectedCount === 0 ? 0.7 : 1,
            }}
          >
            {uploading ? 'Uploading…' : `Upload ${selectedCount} screenshot${selectedCount === 1 ? '' : 's'} to Orbit`}
          </button>
        )}

        <div style={{ display: 'flex', gap: 8 }}>
          {!hasAnyActive && (
            <button
              type="button"
              onClick={onAddMore}
              style={{
                ...buttonBase,
                flex: 1,
                background: 'transparent',
                border: `1px solid ${orbitTokens.border}`,
                color: orbitTokens.textMuted,
              }}
            >
              Add more
            </button>
          )}
          <button
            type="button"
            onClick={onClear}
            disabled={hasAnyActive}
            style={{
              ...buttonBase,
              flex: 1,
              background: 'transparent',
              border: `1px solid ${orbitTokens.border}`,
              color: orbitTokens.textMuted,
              opacity: hasAnyActive ? 0.4 : 1,
              cursor: hasAnyActive ? 'not-allowed' : 'pointer',
            }}
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  );
}

function StagedTile({ file, onToggle }: { file: StagedFile; onToggle: () => void }) {
  const isPending = file.state === 'pending';
  const isUploading = file.state === 'uploading';
  const isSuccess = file.state === 'success';
  const isError = file.state === 'error';

  return (
    <div
      style={{
        position: 'relative',
        aspectRatio: '9 / 16',
        borderRadius: 8,
        overflow: 'hidden',
        background: orbitTokens.surfaceLo,
        border: file.selected && isPending ? `3px solid ${orbitTokens.amber}` : `1px solid ${orbitTokens.border}`,
        cursor: isPending ? 'pointer' : 'default',
        boxShadow: file.selected && isPending ? '0 4px 12px rgba(123,79,30,0.28)' : 'none',
      }}
      onClick={isPending ? onToggle : undefined}
    >
      <img src={file.previewUrl} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />

      {/* Selection checkmark (pending only) */}
      {isPending && (
        <span
          style={{
            position: 'absolute',
            top: 6,
            right: 6,
            width: 24,
            height: 24,
            borderRadius: 999,
            background: file.selected ? orbitTokens.amber : 'rgba(255,255,255,0.88)',
            border: file.selected ? 'none' : '1px solid rgba(42,33,23,0.24)',
            color: '#fff',
            display: 'grid',
            placeItems: 'center',
            fontSize: 14,
            fontWeight: 900,
          }}
        >
          {file.selected ? '✓' : ''}
        </span>
      )}

      {/* Progress bar while uploading */}
      {isUploading && (
        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 4, background: 'rgba(0,0,0,0.3)' }}>
          <div style={{ width: `${file.progress}%`, height: '100%', background: orbitTokens.amber, transition: 'width 160ms ease' }} />
        </div>
      )}

      {/* Success overlay */}
      {isSuccess && (
        <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'grid', placeItems: 'center' }}>
          <span style={{ fontSize: 28, color: orbitTokens.green }}>✓</span>
        </div>
      )}

      {/* Error overlay */}
      {isError && (
        <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, padding: 6 }}>
          <span style={{ fontSize: 22, color: orbitTokens.red }}>✕</span>
          {file.error && (
            <span style={{ fontSize: 9.5, color: '#fff', textAlign: 'center', lineHeight: 1.3 }}>{file.error}</span>
          )}
        </div>
      )}
    </div>
  );
}

function UploadProgressList({ uploads, onClear }: { uploads: UploadItem[]; onClear: () => void }) {
  return (
    <section>
      <SectionLabel trailing={<button type="button" onClick={onClear} style={{ border: 0, background: 'transparent', color: orbitTokens.textMuted, fontSize: 11, fontWeight: 700 }}>Clear done</button>}>
        Upload progress
      </SectionLabel>
      <div style={{ padding: '0 14px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {uploads.slice(0, 5).map((item) => {
          const done = item.state === 'success';
          const failed = item.state === 'error';
          return (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 11, padding: 11, background: orbitTokens.surface, border: `1px solid ${failed ? 'rgba(178,58,58,0.28)' : orbitTokens.border}`, borderRadius: 8 }}>
              <div style={{ width: 36, height: 54, borderRadius: 6, background: orbitTokens.greenDim, border: '1px solid rgba(58,135,88,0.25)', flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontFamily: orbitTokens.mono, fontSize: 11.5, color: orbitTokens.textHi, fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</div>
                <div style={{ height: 4, borderRadius: 999, background: orbitTokens.border, overflow: 'hidden', marginTop: 7 }}>
                  <div style={{ width: `${item.progress}%`, height: '100%', background: done ? orbitTokens.green : failed ? orbitTokens.red : orbitTokens.amber, transition: 'width 160ms ease' }} />
                </div>
                <div style={{ marginTop: 5, fontFamily: orbitTokens.mono, fontSize: 10.5, color: done ? orbitTokens.green : failed ? orbitTokens.red : orbitTokens.textMuted }}>{item.message}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function CaptureTile({ cap, src, selected, selectMode, onOpen, onToggle, onLongPress }: { cap: Capture; src: string; selected: boolean; selectMode: boolean; onOpen: () => void; onToggle: () => void; onLongPress: () => void }) {
  const longPressRef = useRef<number | null>(null);
  const sourceStyle = SOURCE_STYLES[cap.source || 'upload'] || SOURCE_STYLES.upload;
  const date = relativeTime(captureDate(cap));

  const clearLongPress = () => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current);
    longPressRef.current = null;
  };

  return (
    <button
      type="button"
      onClick={selectMode ? onToggle : onOpen}
      onTouchStart={() => {
        if (selectMode) return;
        longPressRef.current = window.setTimeout(onLongPress, 240);
      }}
      onTouchMove={clearLongPress}
      onTouchEnd={clearLongPress}
      onMouseDown={() => {
        if (selectMode) return;
        longPressRef.current = window.setTimeout(onLongPress, 360);
      }}
      onMouseUp={clearLongPress}
      onMouseLeave={clearLongPress}
      style={{ position: 'relative', aspectRatio: '9 / 16', borderRadius: 8, padding: 0, overflow: 'hidden', background: orbitTokens.surfaceLo, border: selected ? `3px solid ${orbitTokens.amber}` : `1px solid ${orbitTokens.border}`, boxShadow: selected ? '0 4px 12px rgba(123,79,30,0.28)' : 'none', cursor: 'pointer' }}
    >
      <img src={src} alt={captureTitle(cap)} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      <span style={{ position: 'absolute', left: 6, right: 6, bottom: 6, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
        <span style={{ maxWidth: '100%', background: 'rgba(42,33,23,0.78)', color: '#fff', borderRadius: 5, padding: '2px 6px', fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{date || captureTitle(cap)}</span>
        <span style={{ background: sourceStyle.bg, color: sourceStyle.color, border: `1px solid ${sourceStyle.border}`, borderRadius: 999, padding: '2px 6px', fontSize: 9.5, fontFamily: orbitTokens.mono, fontWeight: 750, textTransform: 'uppercase' }}>{cap.source || 'upload'}</span>
      </span>
      {(selectMode || selected) && (
        <span style={{ position: 'absolute', top: 6, right: 6, width: 24, height: 24, borderRadius: 999, background: selected ? orbitTokens.amber : 'rgba(255,255,255,0.88)', border: selected ? 'none' : '1px solid rgba(42,33,23,0.24)', color: '#fff', display: 'grid', placeItems: 'center', fontSize: 14, fontWeight: 900 }}>
          {selected ? '✓' : ''}
        </span>
      )}
    </button>
  );
}

function SelectionBar({ count, total, onSelectAll, onDelete }: { count: number; total: number; onSelectAll: () => void; onDelete: () => void }) {
  return (
    <div style={{ position: 'absolute', left: 14, right: 14, bottom: 'calc(12px + var(--orbit-safe-area-bottom, 0px))', zIndex: 40, display: 'flex', gap: 8, background: orbitTokens.surface, border: `1px solid ${orbitTokens.border}`, borderRadius: 10, boxShadow: orbitTokens.shadowSheet, padding: 8 }}>
      <button type="button" onClick={onSelectAll} style={{ ...buttonBase, flex: 1, minHeight: 38, background: 'transparent', border: `1px solid ${orbitTokens.border}`, color: orbitTokens.text }}>Select all ({total})</button>
      <button type="button" onClick={onDelete} disabled={count === 0} style={{ ...buttonBase, flex: 1, minHeight: 38, background: orbitTokens.redDim, border: `1px solid rgba(178,58,58,0.28)`, color: orbitTokens.red, opacity: count === 0 ? 0.5 : 1 }}>Delete ({count})</button>
    </div>
  );
}

function DetailView({ cap, imageSrc, loading, tags, notes, saving, onTags, onNotes, onBack, onSave, onDelete }: { cap: Capture; imageSrc: string; loading: boolean; tags: string; notes: string; saving: boolean; onTags: (value: string) => void; onNotes: (value: string) => void; onBack: () => void; onSave: () => void; onDelete: () => void }) {
  const sourceStyle = SOURCE_STYLES[cap.source || 'upload'] || SOURCE_STYLES.upload;
  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 60, display: 'flex', flexDirection: 'column', background: orbitTokens.bg, fontFamily: orbitTokens.sans }}>
      <TopBar
        title="Capture detail"
        subtitle={loading ? 'Loading metadata...' : relativeTime(captureDate(cap))}
        leading={<IconBtn icon="x" label="Back to captures" onClick={onBack} />}
        actions={<button type="button" onClick={onDelete} style={{ ...buttonBase, minHeight: 36, background: orbitTokens.redDim, border: `1px solid rgba(178,58,58,0.28)`, color: orbitTokens.red }}>Delete</button>}
      />
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ background: '#000', minHeight: 220, maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.52)', display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
          <img src={imageSrc} alt={captureTitle(cap)} style={{ width: '100%', height: '100%', maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.52)', objectFit: 'contain', display: 'block' }} />
        </div>
        <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ background: orbitTokens.surface, border: `1px solid ${orbitTokens.border}`, borderRadius: 8, padding: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ background: sourceStyle.bg, color: sourceStyle.color, border: `1px solid ${sourceStyle.border}`, borderRadius: 999, padding: '3px 8px', fontSize: 10.5, fontFamily: orbitTokens.mono, fontWeight: 750 }}>{cap.source || 'upload'}</span>
              <span style={{ fontFamily: orbitTokens.mono, fontSize: 10.5, color: orbitTokens.textMuted }}>{formatBytes(cap.fileSize)}</span>
            </div>
            <h3 style={{ margin: '10px 0 0', color: orbitTokens.textHi, fontSize: 15, overflowWrap: 'anywhere' }}>{captureTitle(cap)}</h3>
          </div>
          <Field label="Tags">
            <input value={tags} onChange={(event) => onTags(event.target.value)} placeholder="bug, ui, mobile" style={inputStyle} />
          </Field>
          <Field label="Notes">
            <textarea value={notes} onChange={(event) => onNotes(event.target.value)} placeholder="What should Apollo know about this capture?" rows={4} style={{ ...inputStyle, minHeight: 92, resize: 'vertical' }} />
          </Field>
          <ActionButton label={saving ? 'Saving...' : 'Save changes'} onClick={onSave} primary disabled={saving} />
        </div>
      </div>
    </div>
  );
}

function ConfirmDialog({ count, onCancel, onConfirm }: { count: number; onCancel: () => void; onConfirm: () => void }) {
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 90, background: 'rgba(42,33,23,0.48)', display: 'grid', placeItems: 'center', padding: 18 }}>
      <div style={{ width: '100%', maxWidth: 330, background: orbitTokens.surface, border: `1px solid ${orbitTokens.border}`, borderRadius: 8, padding: 18, boxShadow: orbitTokens.shadowSheet }}>
        <h3 style={{ margin: 0, color: orbitTokens.textHi, fontSize: 17 }}>Delete {count} capture{count === 1 ? '' : 's'}?</h3>
        <p style={{ margin: '8px 0 16px', color: orbitTokens.text, fontSize: 13, lineHeight: 1.45 }}>This permanently removes the selected capture{count === 1 ? '' : 's'} from Orbit.</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <ActionButton label="Cancel" onClick={onCancel} />
          <ActionButton label="Delete" onClick={onConfirm} danger />
        </div>
      </div>
    </div>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: 180, padding: 24, textAlign: 'center', color: orbitTokens.textMuted }}>
      <div>
        <div style={{ color: orbitTokens.textHi, fontWeight: 750, fontSize: 15 }}>{title}</div>
        <p style={{ maxWidth: 280, margin: '7px 0 0', lineHeight: 1.45, fontSize: 13 }}>{body}</p>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 10.5, color: orbitTokens.textMuted, fontWeight: 750, letterSpacing: 1.1, textTransform: 'uppercase' }}>{label}</span>
      {children}
    </label>
  );
}

function ActionButton({ label, onClick, primary = false, danger = false, disabled = false }: { label: string; onClick: () => void; primary?: boolean; danger?: boolean; disabled?: boolean }) {
  const color = danger ? orbitTokens.red : orbitTokens.amber;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        ...buttonBase,
        width: '100%',
        background: primary || danger ? color : orbitTokens.surfaceLo,
        border: `1px solid ${primary || danger ? color : orbitTokens.border}`,
        color: primary || danger ? '#fff' : orbitTokens.text,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {label}
    </button>
  );
}

const inputStyle: CSSProperties = {
  width: '100%',
  background: orbitTokens.surface,
  border: `1px solid ${orbitTokens.border}`,
  borderRadius: 8,
  padding: '10px 11px',
  color: orbitTokens.textHi,
  fontFamily: orbitTokens.sans,
  fontSize: 13.5,
  outline: 'none',
  boxSizing: 'border-box',
};
