// Extension content script: wires chrome.storage.local into the shared core (core.js loads first).
(function () {
  'use strict';
  var GMM = globalThis.GMM;
  if (!GMM || typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
    console.warn('[GMM] core or chrome.storage unavailable; not starting.');
    return;
  }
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
    },
    onChange: function (cb) {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName === 'local' && changes[GMM.STORAGE_KEY]) cb();
      });
    }
  };
  GMM.start(storage);
})();
