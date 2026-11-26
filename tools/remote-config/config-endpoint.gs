/**
 * Джерело конфігурації застосунку (Google Apps Script + таблиця).
 *
 * Повертає підписану відповідь на запит { login, password, deviceId, nonce }:
 * чи дійсний ключ, у якому вікні дат, і прив'язку до встановлення. Підпис -
 * секретним ключем (властивість PRIVATE_KEY), застосунок перевіряє його вшитим
 * відкритим ключем. Встановлення - tools/remote-config/README.md (приватно).
 *
 * Таблиця (перший аркуш), заголовки:
 *   login | password | from | until | active | device | last_seen | note
 */

var TZ = 'Europe/Kyiv';
var MAX_FAILS = 10;

function doGet() {
  return ContentService.createTextOutput('ok');
}

function doPost(e) {
  var req = {};
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    req = {};
  }
  var now = new Date();
  var props = PropertiesService.getScriptProperties();
  var result;
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    var table = {
      values: sheet.getDataRange().getValues(),
      set: function (row, col, value) {
        sheet.getRange(row + 1, col + 1).setValue(value);
      },
      addColumn: function (name) {
        var col = sheet.getLastColumn();
        sheet.getRange(1, col + 1).setValue(name);
        return col;
      },
    };
    result = decide(table, req, {
      now: now,
      today: Utilities.formatDate(now, TZ, 'yyyy-MM-dd'),
      fails: CacheService.getScriptCache(),
    });
  } finally {
    lock.releaseLock();
  }
  result.contact = props.getProperty('CONTACT') || '';
  return signed(result, props.getProperty('PRIVATE_KEY'));
}

// Рішення без звертань до Google - щоб його можна було перевірити тестами.
function decide(table, req, ctx) {
  var login = String((req && req.login) || '').trim();
  var password = String((req && req.password) || '');
  var deviceId = String((req && req.deviceId) || '');
  var base = {
    nonce: String((req && req.nonce) || ''),
    deviceId: deviceId,
    login: login,
    today: ctx.today,
    serverTime: ctx.now.getTime(),
  };
  if (!login || !password || !/^[0-9a-f]{32}$/.test(deviceId)) return reply(base, false, 'bad_request');

  var failKey = 'fail:' + login.toLowerCase();
  var fails = Number(ctx.fails.get(failKey) || 0);
  if (fails >= MAX_FAILS) return reply(base, false, 'too_many');

  var values = table.values;
  var header = (values[0] || []).map(function (h) {
    return String(h).trim().toLowerCase();
  });
  var col = function (name) {
    return header.indexOf(name);
  };
  var cLogin = col('login');
  var cPassword = col('password');
  if (cLogin < 0 || cPassword < 0) return reply(base, false, 'bad_credentials');
  var cDevice = col('device');
  if (cDevice < 0) cDevice = table.addColumn('device');
  var cSeen = col('last_seen');
  if (cSeen < 0) cSeen = table.addColumn('last_seen');

  var r = -1;
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][cLogin]).trim().toLowerCase() === login.toLowerCase()) {
      r = i;
      break;
    }
  }
  if (r < 0 || cellText(values[r][cPassword]) !== password) {
    ctx.fails.put(failKey, String(fails + 1), 3600);
    return reply(base, false, 'bad_credentials');
  }

  var row = values[r];
  var from = toIsoDate(row[col('from')], ctx);
  var until = toIsoDate(row[col('until')], ctx);
  base.from = from;
  base.until = until;
  if (!until || (col('from') >= 0 && row[col('from')] !== '' && !from)) return reply(base, false, 'bad_period');
  if (!isActive(row[col('active')])) return reply(base, false, 'inactive');

  var bound = String(row[cDevice] || '').trim();
  if (bound && bound !== deviceId) return reply(base, false, 'other_device');
  if (!bound) table.set(r, cDevice, deviceId);
  table.set(r, cSeen, ctx.now);

  if (from && ctx.today < from) return reply(base, false, 'not_started');
  if (ctx.today > until) return reply(base, false, 'expired');
  return reply(base, true, '');
}

function reply(base, ok, reason) {
  var out = {};
  for (var k in base) out[k] = base[k];
  out.ok = ok;
  out.reason = reason;
  return out;
}

function cellText(v) {
  if (v === null || v === undefined) return '';
  return String(v);
}

function isActive(v) {
  if (v === undefined || v === null || v === '') return true;
  if (v === false || v === 0) return false;
  var s = String(v).trim().toLowerCase();
  return ['ні', 'нi', 'no', 'false', '0', '-', 'off'].indexOf(s) < 0;
}

function toIsoDate(v, ctx) {
  if (v === undefined || v === null || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (isNaN(v.getTime())) return '';
    return ctx.formatDate ? ctx.formatDate(v) : Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  }
  var s = String(v).trim();
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
  m = /^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/.exec(s);
  if (m) return m[3] + '-' + pad(m[2]) + '-' + pad(m[1]);
  return '';
}

function pad(n) {
  return ('0' + n).slice(-2);
}

function normalizeKey(key) {
  var body = String(key || '')
    .replace(/-----[^-]+-----/g, '')
    .replace(/[^A-Za-z0-9+\/=]/g, '');
  return '-----BEGIN PRIVATE KEY-----\n' + body.match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
}

function signed(result, privateKey) {
  var payload = JSON.stringify(result);
  var sig = Utilities.base64Encode(
    Utilities.computeRsaSha256Signature(payload, normalizeKey(privateKey), Utilities.Charset.UTF_8),
  );
  return ContentService.createTextOutput(JSON.stringify({ payload: payload, sig: sig })).setMimeType(
    ContentService.MimeType.JSON,
  );
}
