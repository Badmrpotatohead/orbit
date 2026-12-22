export const OFFICE_CUE_COPY = Object.freeze({
  desktop: 'Scroll down to move through the office →',
  touch: 'Swipe up to move through the office →',
});

export const OFFICE_CUE_PROGRESS = Object.freeze({
  meaningful: 0.06,
  initial: 0.01,
});

export function getOfficeCueCopy(isTouch) {
  return isTouch ? OFFICE_CUE_COPY.touch : OFFICE_CUE_COPY.desktop;
}

export function getOfficeCueVisibility(progress, wasDismissed = false) {
  const current = Number.isFinite(progress) ? progress : 0;
  if (current <= OFFICE_CUE_PROGRESS.initial) return 'visible';
  return current > OFFICE_CUE_PROGRESS.meaningful || wasDismissed ? 'dismissed' : 'visible';
}
