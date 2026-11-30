// #776: lib/web-storage.ts imports @tallyui/storage-sqlite/web, which pulls in
// rxdb-premium/plugins/storage-worker and its require('web-worker'). Native never
// calls web storage: webStorageAvailable() is web only. Babel's unstable_transformImportMeta
// still leaves a computed import() in web-worker's Node build that Metro rejects.
const NATIVE_EMPTY_MODULES = Object.freeze(['web-worker']);

function nativeEmptyModule(moduleName, platform) {
  if ((platform === 'ios' || platform === 'android') && NATIVE_EMPTY_MODULES.includes(moduleName)) {
    return { type: 'empty' };
  }
  return null;
}

module.exports = { NATIVE_EMPTY_MODULES, nativeEmptyModule };
