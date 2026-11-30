/* ==========================================================================
   PMS - Global namespace
   Everything attaches to window.PMS to avoid globals.
   ========================================================================== */
(function () {
  "use strict";
  var storagePrefix = document.documentElement.dataset.zmsGithubPages === "true" ? "zms-v2:" : "";
  window.PMS = {
    storageKey: function (key) { return storagePrefix + key; },
    version: "1.0.0",
    _modules: {},
    def: function (name, module) {
      this._modules[name] = module;
    }
  };
})();