(function () {
  'use strict';
  const banner = document.getElementById('mobile-connectivity');
  function updateConnection() { banner.hidden = navigator.onLine !== false; }
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  updateConnection();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      // The authenticated panel remains usable online if installation is unavailable.
    });
  }
})();
