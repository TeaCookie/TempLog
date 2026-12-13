/**
 * Plain-JS twin of src/push/out-of-range.ts for the service worker, which
 * cannot import the TypeScript bundle. Keep the counting rules identical:
 * a value on a bound is in range, empty/not-recorded cells and cells with
 * no configured limit are not checked, and null means "show the generic
 * arrival notice, do not invent a count". Loaded by service-worker.js via
 * importScripts and unit-tested directly (src/push/out-of-range.test.ts).
 */
(function () {
  var FIELDS = ['temp', 'product'];

  function isRange(value) {
    return !!value && typeof value === 'object' &&
      typeof value.min === 'number' && isFinite(value.min) &&
      typeof value.max === 'number' && isFinite(value.max) &&
      value.min <= value.max;
  }

  function isValidLimits(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var row = Number(key);
      if (!isFinite(row) || Math.floor(row) !== row || row < 1 || row > 50 || String(row) !== key) return false;
      var rowLimits = value[key];
      if (!rowLimits || typeof rowLimits !== 'object' || Array.isArray(rowLimits)) return false;
      if (rowLimits.temp !== undefined && !isRange(rowLimits.temp)) return false;
      if (rowLimits.product !== undefined && !isRange(rowLimits.product)) return false;
      if (rowLimits.temp === undefined && rowLimits.product === undefined) return false;
    }
    return true;
  }

  function countOutOfRange(payload, limits) {
    if (!limits || !isValidLimits(limits)) return null;
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.rows)) return null;
    var count = 0;
    var checked = 0;
    payload.rows.forEach(function (rawRow, index) {
      if (!rawRow || typeof rawRow !== 'object') return;
      var number = typeof rawRow.number === 'number' && Math.floor(rawRow.number) === rawRow.number
        ? rawRow.number : index + 1;
      var rowLimits = limits[String(number)];
      if (!rowLimits) return;
      FIELDS.forEach(function (field) {
        var range = rowLimits[field];
        if (!range) return;
        var cell = rawRow[field];
        if (!cell || cell.state !== 'value' || typeof cell.value !== 'number' || !isFinite(cell.value)) return;
        checked += 1;
        if (cell.value < range.min || cell.value > range.max) count += 1;
      });
    });
    return checked > 0 ? { count: count, checked: checked } : null;
  }

  function formatNewUploadBody(count) {
    if (count === null || count === undefined) return 'A new session arrived.';
    return 'A new session arrived. ' + count + ' reading' + (count === 1 ? '' : 's') + ' out of range.';
  }

  globalThis.TempLogPushAlert = {
    countOutOfRange: countOutOfRange,
    formatNewUploadBody: formatNewUploadBody,
    isValidLimits: isValidLimits,
  };
})();
