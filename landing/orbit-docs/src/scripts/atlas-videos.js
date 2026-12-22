document.addEventListener('click', (event) => {
  const playButton = event.target instanceof Element ? event.target.closest('[data-atlas-video-play]') : null;
  if (!playButton) return;

  const facade = playButton.closest('[data-atlas-video-facade]');
  const youtubeId = facade?.dataset.youtubeId;
  const title = facade?.dataset.youtubeTitle;
  if (!facade || !youtubeId || !title) return;

  const iframe = document.createElement('iframe');
  iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(youtubeId)}?autoplay=1&rel=0`;
  iframe.title = title;
  iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  facade.replaceChildren(iframe);
});
