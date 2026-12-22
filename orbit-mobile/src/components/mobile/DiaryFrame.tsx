import { useMemo } from 'react';

type DiaryFrameProps = {
  projectSlug: string;
  preferActive?: boolean;
  diaryFile?: string;
};

/** Keeps the served, merged run diary within the authenticated mobile PWA. */
export function DiaryFrame({ projectSlug, preferActive = false, diaryFile }: DiaryFrameProps) {
  const src = useMemo(() => {
    const query = diaryFile ? `?file=${encodeURIComponent(diaryFile)}` : preferActive ? '?active=1' : '';
    return `/projects/${encodeURIComponent(projectSlug)}/diary${query}`;
  }, [projectSlug, preferActive, diaryFile]);

  return (
    <iframe
      title={`${projectSlug} run diary`}
      src={src}
      className="block h-full w-full border-0 bg-orbit-bg"
    />
  );
}
