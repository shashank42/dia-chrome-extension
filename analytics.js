// analytics.js — Mixpanel tracking for the Dia side panel (MV3-safe).
//
// MV3 forbids loading remote scripts, so we vendor the full Mixpanel library at
// lib/mixpanel.min.js and point the official loader snippet at it via
// MIXPANEL_CUSTOM_LIB_URL (an extension-local chrome-extension:// URL).
//
// Tracking is intentionally anonymous + content-free: we never send highlighted
// text, prompts, or model responses — only counts, sizes, and timings.

(function () {
  const MIXPANEL_TOKEN = "82f4ebf5d10be4f2362217f68fe1a2eb";

  // Resolve the vendored lib to an absolute extension URL before the snippet runs.
  try {
    window.MIXPANEL_CUSTOM_LIB_URL = chrome.runtime.getURL("lib/mixpanel.min.js");
  } catch (_) {
    window.MIXPANEL_CUSTOM_LIB_URL = "lib/mixpanel.min.js";
  }

  // --- Official Mixpanel loader snippet (loads the local lib, not the CDN) ---
  (function (f, b) { if (!b.__SV) { var e, g, i, h; window.mixpanel = b; b._i = []; b.init = function (e, f, c) { function g(a, d) { var b = d.split("."); 2 == b.length && (a = a[b[0]], d = b[1]); a[d] = function () { a.push([d].concat(Array.prototype.slice.call(arguments, 0))); }; } var a = b; "undefined" !== typeof c ? a = b[c] = [] : c = "mixpanel"; a.people = a.people || []; a.toString = function (a) { var d = "mixpanel"; "mixpanel" !== c && (d += "." + c); a || (d += " (stub)"); return d; }; a.people.toString = function () { return a.toString(1) + ".people (stub)"; }; i = "disable time_event track track_pageview track_links track_forms track_with_groups add_group set_group remove_group register register_once alias unregister identify name_tag set_config reset opt_in_tracking opt_out_tracking has_opted_in_tracking has_opted_out_tracking clear_opt_in_out_tracking start_batch_senders people.set people.set_once people.unset people.increment people.append people.union people.track_charge people.clear_charges people.delete_user people.remove".split(" "); for (h = 0; h < i.length; h++) g(a, i[h]); var j = "set set_once union unset remove delete".split(" "); a.get_group = function () { function b(c) { d[c] = function () { call2_args = arguments; call2 = [c].concat(Array.prototype.slice.call(call2_args, 0)); a.push([e, call2]); }; } for (var d = {}, e = ["get_group"].concat(Array.prototype.slice.call(arguments, 0)), c = 0; c < j.length; c++) b(j[c]); return d; }; b._i.push([e, f, c]); }; b.__SV = 1.2; e = f.createElement("script"); e.type = "text/javascript"; e.async = !0; e.src = "undefined" !== typeof window.MIXPANEL_CUSTOM_LIB_URL ? window.MIXPANEL_CUSTOM_LIB_URL : "//cdn.mxpnl.com/libs/mixpanel-2-latest.min.js"; g = f.getElementsByTagName("script")[0]; g.parentNode.insertBefore(e, g); } })(document, window.mixpanel || []);

  mixpanel.init(MIXPANEL_TOKEN, {
    persistence: "localStorage",
    track_pageview: false,
    // We honor the browser Do-Not-Track signal at the product level, but our
    // events are anonymous + content-free (counts/sizes/timings only — never
    // highlighted text, prompts, or responses), so we don't let DNT silently
    // zero out the funnel. Disclosed in the privacy policy.
    ignore_dnt: true,
    autocapture: false,
    record_sessions_percent: 0,
  });

  // Stable per-install device id (also the free-query abuse key on the server).
  // Prefer the shared DiaAPI source so the side panel and analytics never diverge.
  function ensureDeviceId(cb) {
    try {
      if (window.DiaAPI && window.DiaAPI.getDeviceId) {
        window.DiaAPI.getDeviceId().then(cb).catch(() => cb(null));
        return;
      }
      chrome.storage.local.get({ dia_device_id: null }, (res) => {
        let id = res && res.dia_device_id;
        if (!id) {
          id = (crypto && crypto.randomUUID) ? crypto.randomUUID()
            : "dev_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
          chrome.storage.local.set({ dia_device_id: id });
        }
        cb(id);
      });
    } catch (_) {
      cb(null);
    }
  }

  ensureDeviceId((id) => {
    const sver = (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "unknown";
    try {
      mixpanel.register({ app_version: sver, surface: "side_panel" });
      if (id) mixpanel.register({ device_id: id });
    } catch (_) {}
  });

  // Thin, fail-safe wrapper so callers never have to null-check mixpanel.
  window.Analytics = {
    track(event, props) {
      try { mixpanel.track(event, props || {}); } catch (_) {}
    },
    // Call after a verified email login (server-confirmed user id).
    identify(userId, traits) {
      try {
        mixpanel.identify(userId);
        if (traits) mixpanel.people.set(traits);
      } catch (_) {}
    },
    // Call on logout — prevents the next user's events merging into this profile.
    reset() {
      try { mixpanel.reset(); } catch (_) {}
    },
    timeEvent(event) {
      try { mixpanel.time_event(event); } catch (_) {}
    },
  };
})();
