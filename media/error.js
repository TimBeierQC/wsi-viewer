(function () {
  'use strict';
  for (const b of document.querySelectorAll('button[data-msg]')) {
    b.addEventListener('click', () => window.vscode.postMessage({ type: b.dataset.msg }));
  }
})();
