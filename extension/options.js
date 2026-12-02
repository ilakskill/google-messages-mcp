// Options page: mounts the shared manager UI on chrome.storage.local.
(function () {
  'use strict';
  var area = chrome.storage.local;
  var storage = {
    get: function (key) {
      return new Promise(function (resolve, reject) {
        area.get(key, function (res) {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(res ? res[key] : undefined);
        });
      });
    },
    set: function (key, value) {
      return new Promise(function (resolve, reject) {
        var o = {}; o[key] = value;
        area.set(o, function () {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve();
        });
      });
    }
  };
  globalThis.GMM.mountManager(document.getElementById('app'), storage, {});
})();
