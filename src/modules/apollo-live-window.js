/* #8213 — dedicated renderer for the same private meeting conversation. */
(function () {
  'use strict';
  const bridge = window.orbit?.apolloLive;
  const root = document.getElementById('apollo-live-window');
  const mode = window.ApolloLiveMode.mount({ root, titlebar: document.getElementById('apollo-live-titlebar'), chatBody: document.getElementById('apollo-live-placeholder'), standalone: true });
  document.getElementById('apollo-live-minimize').onclick = () => Promise.resolve().then(() => bridge?.minimize?.()).catch(() => {});
  document.getElementById('apollo-live-close').onclick = () => Promise.resolve().then(() => bridge?.close?.()).catch(() => {});
  window.ApolloLiveWindow = mode;
  // mount subscribes to onOpen before main delivers the pending session.
  Promise.resolve().then(() => bridge?.ready?.()).catch(() => {});
})();
