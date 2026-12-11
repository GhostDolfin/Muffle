/*
 * Muffle stand-in for Google Analytics (analytics.js).
 * The real script is never loaded and nothing is sent. Pages that call
 * ga(...) keep working, including buttons that wait for a hitCallback.
 */
(function () {
  'use strict';
  var w = window;
  var noop = function () {};
  var tracker = { get: noop, set: noop, send: noop };

  function runCallbacks(args) {
    var last = args[args.length - 1];
    try {
      if (typeof last === 'function') last(tracker); // ga(function (tracker) { ... })
      else if (last && typeof last.hitCallback === 'function') last.hitCallback();
    } catch (e) {
      /* the page's own callback failed; nothing to do */
    }
  }

  var name = w.GoogleAnalyticsObject || 'ga';
  var queued = w[name] && Array.isArray(w[name].q) ? w[name].q : [];

  var ga = function () {
    runCallbacks(Array.prototype.slice.call(arguments));
  };
  ga.create = function () { return tracker; };
  ga.getByName = function () { return tracker; };
  ga.getAll = function () { return [tracker]; };
  ga.remove = noop;
  ga.loaded = true;
  w[name] = ga;

  for (var i = 0; i < queued.length; i++) runCallbacks(Array.prototype.slice.call(queued[i]));
})();
