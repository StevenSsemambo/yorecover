// The launch screen: SayMyTech Developers presents YoRecover.
// A plain (non-module) script in <head> so it runs before the first paint: it decides whether the splash
// shows at all, hides the app behind it while it does, and removes it after a moment. It never blocks:
// click, Skip or Escape ends it at once, and it shows once per session, not on every page load.
(function () {
  var KEY = 'yr-splash-seen', root = document.documentElement;
  var seen = false;
  try { seen = sessionStorage.getItem(KEY) === '1'; } catch (e) { /* private window: show it */ }
  if (seen) { root.classList.add('no-splash'); return; }
  root.classList.add('splashing');

  var reduce = false;
  try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }
  var done = false;

  function finish() {
    if (done) return;
    done = true;
    try { sessionStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
    var el = document.getElementById('splash');
    root.classList.remove('splashing');
    if (!el) return;
    el.classList.add('leaving');
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, reduce ? 0 : 400);
    var first = document.querySelector('.card') || document.getElementById('skip-main');
    if (first && first.focus) { try { first.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var el = document.getElementById('splash');
    if (!el) { root.classList.remove('splashing'); return; }
    var skip = document.getElementById('splash-skip');
    if (skip) { skip.addEventListener('click', function (ev) { ev.stopPropagation(); finish(); }); try { skip.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    el.addEventListener('click', finish);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') finish(); });
    setTimeout(finish, reduce ? 1200 : 2400);
  });
})();
