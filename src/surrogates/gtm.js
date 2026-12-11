/*
 * Muffle stand-in for Google Tag Manager (gtm.js) and gtag.js.
 * Nothing is loaded or sent. Callbacks that pages attach to dataLayer events
 * still run, so links and checkout buttons that wait for them keep working:
 *   dataLayer.push({ event: 'buy', eventCallback: fn })
 *   gtag('event', 'buy', { event_callback: fn })
 */
(function () {
  'use strict';
  var w = window;

  function later(fn) {
    setTimeout(function () {
      try { fn(); } catch (e) { /* the page's own callback failed */ }
    }, 0);
  }

  function handle(item) {
    if (!item || typeof item !== 'object') return;
    if (typeof item.eventCallback === 'function') later(item.eventCallback);
    if (item.length >= 3 && item[0] === 'event' && item[2] && typeof item[2].event_callback === 'function') {
      later(item[2].event_callback);
    }
  }

  // GTM lets sites rename the data layer with ?l=name on the script URL.
  var layerName = 'dataLayer';
  try {
    var src = document.currentScript && document.currentScript.src;
    var custom = src && new URL(src).searchParams.get('l');
    if (custom && /^[A-Za-z_$][\w$]*$/.test(custom)) layerName = custom;
  } catch (e) { /* keep the default */ }

  var layer = w[layerName];
  if (!Array.isArray(layer)) layer = w[layerName] = [];
  if (!layer.__muffle) {
    for (var i = 0; i < layer.length; i++) handle(layer[i]);
    var push = layer.push;
    layer.push = function () {
      for (var j = 0; j < arguments.length; j++) handle(arguments[j]);
      return push.apply(layer, arguments);
    };
    layer.__muffle = true;
  }

  w.google_tag_manager = w.google_tag_manager || {};
  w.google_tag_data = w.google_tag_data || {};
})();
