// dup-finder: 内容が同じファイル（ハッシュ一致）を探して専用タブに並べる Extension（T154。spec-07 §7.8）。
//
// 役割の分け方:
//   - この JS（QuickJS。Extension 本体）: 特権の要る処理。サイズでの前絞り・ハッシュ計算・組にまとめる・詳細・削除・結果の保存
//     （コアの app.media.groupBy / computeHash / delete。権限 media:read / media:delete）
//   - pages/main.js（sandbox iframe のページタブ）: 表示と操作だけ。上の処理は wcPage.call で provides を呼んで頼む
//     （ページ自身は何の権限も持たない。spec-08 §8.3e）
//
// 検索の流れ（ページが進める。1 回の呼び出しを短くして進捗を出し、途中で止められるように）:
//   1. dupFinder.sizeGroups … 同じサイズのファイルが 2 件以上ある組（ここに入らないものは重複しえない）
//   2. dupFinder.hashChunk  … 候補を小分けにしてハッシュを計算（計算済みはコアが読まずに返す）
//   3. dupFinder.hashGroups … ハッシュが同じ組（= 内容が同じ）
//   4. dupFinder.details     … カードに出す情報を小分けに取る → dupFinder.saveResult で情報つきの結果を保存
//      （開くときは保存した情報をそのまま使い、loadResult が SQL 1 回で今も有効かだけ確かめる）
// 書庫内のエントリ（バーチャル子）は対象外（コアの groupBy が除く。重複は親の書庫単位で見る）。

var NOTIFY_ID = 'scan';
var RESULT_KEY = 'result';
// 名前が似ているものの検出の結果（T354。中身が同じものの結果とは別に持つ）と、「別物」として除外した組
var NAME_RESULT_KEY = 'name_result';
var NAME_EXCLUDED_KEY = 'name_excluded';
// 名前を引く 1 ページ（app.media.query の上限）
var NAME_PAGE = 500;
// 数字を除いてこれより短い名前は比べない（001.jpg・第10巻.zip のように、別のフォルダで同じ名前がよく使われるため）
var MIN_NAME_LETTERS = 4;
var NAME_TYPES = ['archive', 'video', 'image'];

function t(key, params) {
  var s = app.i18n.t(key);
  if (params) {
    Object.keys(params).forEach(function (k) {
      s = s.split('{' + k + '}').join(String(params[k]));
    });
  }
  return s;
}

/**
 * ファイルのあるフォルダを、ソースのフォルダからの場所で返す（T354。カードの下に出す。ソースの名前は別の行に出ている）。
 * パスの区切りは / と \ が混ざることがあるので \ にそろえて比べる。ソースのいちばん上なら ''、ソースの外ならフォルダのパスそのまま
 */
function folderInSource(path, root) {
  var dir = String(path).replace(/\//g, '\\').replace(/\\[^\\]*$/, '');
  var base = String(root || '').replace(/\//g, '\\').replace(/\\+$/, '');
  if (base && dir.toLowerCase() === base.toLowerCase()) return '';
  if (base && dir.toLowerCase().indexOf(base.toLowerCase() + '\\') === 0) return dir.slice(base.length + 1);
  return dir;
}

function libraryFilter(params) {
  var ids = params && Array.isArray(params.libraryIds) ? params.libraryIds.filter(function (x) { return typeof x === 'string'; }) : [];
  return ids.length > 0 ? ids : undefined;
}

app.hooks.register('app-started', function () {
  app.ui.registerNavItem({
    id: 'dup-finder',
    icon: '<rect x="3" y="6" width="11" height="14" rx="2" stroke="currentColor" stroke-width="1.5" fill="none"/>' +
      '<path d="M8 6V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5" stroke="currentColor" stroke-width="1.5" fill="none"/>',
    tooltip: t('dupFinder.nav.tooltip'),
    // クリックでページタブを開く（コアの registerNavItem の page。T154）
    page: 'main',
  });
});

// ソース一覧（ページの対象選択用）
app.ext.provide('dupFinder.sources', function () {
  return (app.source.list() || []).map(function (s) {
    return { id: s.library_id, name: s.name, path: s.full_path };
  });
});

// 1. 同じサイズの組。戻り値はハッシュを頼む候補（サイズつき。ページがバイト数で小分けにする）
app.ext.provide('dupFinder.sizeGroups', function (params) {
  var groups = app.media.groupBy('file_size', { libraryIds: libraryFilter(params) }) || [];
  var candidates = [];
  groups.forEach(function (g) {
    g.mediaIds.forEach(function (id) { candidates.push({ id: id, size: Number(g.key) || 0 }); });
  });
  return { groupCount: groups.length, candidates: candidates };
});

// 2. ハッシュを計算する（小分けで呼ばれる）。進捗は通知センターにも出す（spec-07 §7.8.2）
app.ext.provide('dupFinder.hashChunk', function (params) {
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds : [];
  var result = app.media.computeHash(ids) || [];
  var done = Number(params && params.done) || 0;
  var total = Number(params && params.total) || 0;
  if (total > 0) {
    app.notify.post({
      id: NOTIFY_ID,
      type: 'progress',
      title: t('dupFinder.notify.title'),
      body: t('dupFinder.scan.hashing', { done: done + ids.length, total: total }),
      progress: { current: done + ids.length, total: total },
    });
  }
  var failed = result.filter(function (r) { return !r.hash; }).length;
  return { computed: result.length - failed, failed: failed };
});

// 3. ハッシュが同じ組（ID だけ）。ページがカードの情報（dupFinder.details）を小分けに取り足してから saveResult で保存する
app.ext.provide('dupFinder.hashGroups', function (params) {
  var groups = (app.media.groupBy('hash', { libraryIds: libraryFilter(params) }) || []).map(function (g) {
    return { hash: String(g.key), mediaIds: g.mediaIds };
  });
  var files = groups.reduce(function (n, g) { return n + g.mediaIds.length; }, 0);
  var result = {
    scannedAt: new Date().toISOString(),
    libraryIds: libraryFilter(params) || [],
    groups: groups,
  };
  app.notify.post({
    id: NOTIFY_ID,
    type: 'success',
    title: t('dupFinder.notify.doneTitle'),
    body: t('dupFinder.notify.doneBody', { groups: groups.length, files: files }),
  });
  return result;
});

// カードに出す情報（ファイル名・パス・フォルダ・ソース・サイズ・種類・解像度・長さ・更新日時。T354 でカードの下に基本の情報を出す）。
// ゴミ箱に入った / 消えたものは返さない
app.ext.provide('dupFinder.details', function (params) {
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds : [];
  var sources = {};
  var roots = {};
  (app.source.list() || []).forEach(function (s) { sources[s.library_id] = s.name; roots[s.library_id] = s.full_path; });
  var out = [];
  ids.forEach(function (id) {
    var m = app.media.get(id);
    if (!m) return;
    var path = null;
    try { path = app.media.getFilePath(id).path; } catch (e) { path = null; }
    out.push({
      id: m.media_id,
      filename: m.filename,
      mediaType: m.media_type,
      path: path,
      folder: path ? folderInSource(path, roots[m.library_id]) : null,
      source: sources[m.library_id] || '',
      size: m.file_size,
      width: m.width || null,
      height: m.height || null,
      durationMs: m.duration_ms || null,
      mtime: m.mtime || null,
    });
  });
  return out;
});

// 削除（既定はゴミ箱へ。permanent: true でゴミ箱を経由せず実ファイルも消す）。保存した結果からも外す
app.ext.provide('dupFinder.delete', function (params) {
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds : [];
  var r = app.media.delete(ids, { permanent: !!(params && params.permanent) });
  var gone = {};
  ids.forEach(function (id) { gone[id] = true; });
  // 中身が同じものの結果と、名前が似ているものの結果（T354）の両方から外す
  [RESULT_KEY, NAME_RESULT_KEY].forEach(function (storageKey) {
    var raw = app.storage.get(storageKey);
    if (!raw) return;
    try {
      var saved = JSON.parse(raw);
      saved.groups = (saved.groups || [])
        .map(function (g) {
          var next = { hash: g.hash, items: (g.items || []).filter(function (it) { return !gone[it.id]; }) };
          if (g.key) next.key = g.key;
          return next;
        })
        .filter(function (g) { return g.items.length >= 2; });
      app.storage.set(storageKey, JSON.stringify(saved));
    } catch (e) {
      console.warn('[dup-finder] 保存した結果を更新できませんでした: ' + e);
    }
  });
  return r;
});

// 名前が似ているものの前回の結果（T354）。消えた・ゴミ箱に入ったファイルを外す（中身は比べていないので、ハッシュでは確かめない）
function loadNameResult() {
  var raw = app.storage.get(NAME_RESULT_KEY);
  if (!raw) return null;
  var saved;
  try { saved = JSON.parse(raw); } catch (e) { return null; }
  if (!saved || !Array.isArray(saved.groups)) return null;
  var changed = false;
  saved.groups = saved.groups
    .map(function (g) {
      var items = (g.items || []).filter(function (it) { return !!app.media.get(it.id); });
      if (items.length !== (g.items || []).length) changed = true;
      return { hash: g.hash, key: g.key, items: items };
    })
    .filter(function (g) { return g.items.length >= 2; });
  if (changed) app.storage.set(NAME_RESULT_KEY, JSON.stringify(saved));
  return saved;
}

// 前回の結果（次に開いたときはその続きから。spec-07 §7.8.2）。
// カードの情報は保存してあるので、開くたびに 1 件ずつ取り直さない。まだ有効か（ゴミ箱に入った・消えた・中身が変わって
// ハッシュが消えた）は、今のハッシュの組を SQL 1 回（groupBy）で取って突き合わせる。ID を条件に渡さないのは、
// 件数が多いと SQLite のバインド数の上限を超えるため。検索の後で増えた重複は、再検索するまで出さない
app.ext.provide('dupFinder.loadResult', function (params) {
  if (params && params.mode === 'name') return loadNameResult();
  var raw = app.storage.get(RESULT_KEY);
  if (!raw) return null;
  var saved;
  try { saved = JSON.parse(raw); } catch (e) { return null; }
  // 0.2 までの保存形式（ID だけ）は使わず、再検索してもらう
  if (!saved || !Array.isArray(saved.groups) || saved.groups.some(function (g) { return !Array.isArray(g.items); })) return null;
  var libs = Array.isArray(saved.libraryIds) && saved.libraryIds.length > 0 ? saved.libraryIds : undefined;
  var current = {};
  (app.media.groupBy('hash', { libraryIds: libs }) || []).forEach(function (g) {
    g.mediaIds.forEach(function (id) { current[id] = String(g.key); });
  });
  var changed = false;
  saved.groups = saved.groups
    .map(function (g) {
      var items = g.items.filter(function (it) { return current[it.id] === g.hash; });
      if (items.length !== g.items.length) changed = true;
      return { hash: g.hash, items: items };
    })
    .filter(function (g) { return g.items.length >= 2; });
  if (changed) app.storage.set(RESULT_KEY, JSON.stringify(saved));
  return saved;
});

// 検索の結果（カードの情報つき { scannedAt, libraryIds, groups: [{ hash, items }] }）を保存する。
// mode: 'name' は名前が似ているものの結果（T354。中身が同じものの結果とは別に持つ）
app.ext.provide('dupFinder.saveResult', function (params) {
  var key = params && params.mode === 'name' ? NAME_RESULT_KEY : RESULT_KEY;
  if (params && params.result) app.storage.set(key, JSON.stringify(params.result));
  return true;
});

// ページで「中止」したとき。進捗の通知が残らないように消す
app.ext.provide('dupFinder.cancel', function () {
  app.notify.dismiss(NOTIFY_ID);
  return true;
});

// ── 名前が似ているファイル（T354） ─────────────────────────────────
// 中身が違っても、名前の飾り（[サークル名]・(同人誌)・【DL版】など）や拡張子だけが違うものを 1 組にする。
// 名前を整えて「完全に同じ」ものだけを組にする（文字の近さでは比べない: AI 画像の 日時-モデル-シード.png のように、
// 末尾だけ違う名前が大量にあるため）。

/** 名前を整える: 拡張子・括弧の中・空白と記号を外し、全角と半角（NFKC）・大文字小文字をそろえる */
function normalizeName(filename) {
  var s = String(filename || '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
  if (typeof s.normalize === 'function') s = s.normalize('NFKC');
  // 入れ子（[サークル (作者)]）は内側から外れるので、変わらなくなるまでくり返す
  var prev;
  do {
    prev = s;
    s = s.replace(/\[[^\[\]]*\]|\([^()]*\)|\{[^{}]*\}|【[^【】]*】|「[^「」]*」|『[^『』]*』/g, '');
  } while (s !== prev);
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** 比べる対象にするか: 数字を除いて MIN_NAME_LETTERS 文字以上 */
function isComparableName(key) {
  return String(key || '').replace(/\p{N}/gu, '').length >= MIN_NAME_LETTERS;
}

/** 選んだ種類を引く検索の文字（書庫の中の画像 = バーチャル子は外す）。種類が無ければ null */
function nameQuery(types) {
  var ts = (Array.isArray(types) ? types : []).filter(function (x) { return NAME_TYPES.indexOf(x) >= 0; });
  if (ts.length === 0) return null;
  return '( ' + ts.map(function (x) { return 'type:' + x; }).join(' OR ') + ' ) -type:virtual';
}

/**
 * 整えた名前が同じものを組にする（2 件以上）。excluded は key → 「別物」として除外したときの ID。
 * 組の ID がすべて除外したときの ID に含まれていれば出さない（新しいファイルが加わったら、もう一度出す）
 */
function groupByName(items, excluded) {
  var byKey = {};
  var order = [];
  items.forEach(function (it) {
    if (!byKey[it.key]) { byKey[it.key] = []; order.push(it.key); }
    byKey[it.key].push(it.id);
  });
  var out = [];
  order.forEach(function (key) {
    var ids = byKey[key];
    if (ids.length < 2) return;
    var ex = (excluded && excluded[key]) || [];
    if (ids.every(function (id) { return ex.indexOf(id) >= 0; })) return;
    out.push({ hash: 'name:' + key, key: key, mediaIds: ids });
  });
  return out;
}

function loadExcluded() {
  var raw = app.storage.get(NAME_EXCLUDED_KEY);
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

// 名前を 1 ページ引く（ページが offset を進めて呼ぶ。1 回の呼び出しを短くして進捗を出し、途中で止められるように）。
// 比べる対象の名前だけ { id, key } で返す
app.ext.provide('dupFinder.namePage', function (params) {
  var query = nameQuery(params && params.types);
  if (!query) return { items: [], read: 0, done: true };
  var offset = Math.max(0, Number(params && params.offset) || 0);
  var r = app.media.query({
    query: query,
    libraryIds: libraryFilter(params),
    sort: 'imported',
    order: 'asc',
    limit: NAME_PAGE,
    offset: offset,
  }) || {};
  var page = Array.isArray(r.items) ? r.items : [];
  var items = [];
  page.forEach(function (m) {
    var key = normalizeName(m.filename);
    if (isComparableName(key)) items.push({ id: m.media_id, key: key });
  });
  // 集めた名前はこの台本が持ち、最後に nameGroups で組にする（数十万件の名前をページとの間で往復させない）
  if (offset === 0) collectedNames = [];
  collectedNames = collectedNames.concat(items);
  return { items: items, read: page.length, total: Number(r.total) || 0, done: page.length < NAME_PAGE };
});

// namePage で集めた名前（offset 0 で集め直す）
var collectedNames = [];

// 集めた名前を組にする（除外した組は出さない）。戻り値は hashGroups と同じ形 { scannedAt, libraryIds, groups }
app.ext.provide('dupFinder.nameGroups', function (params) {
  var groups = groupByName(collectedNames, loadExcluded());
  collectedNames = [];
  return { scannedAt: new Date().toISOString(), libraryIds: libraryFilter(params) || [], groups: groups };
});

// 「別物」として除外した組（key → ID）
app.ext.provide('dupFinder.nameExcluded', function () {
  return loadExcluded();
});

// 組を「別物」として除外する。保存した結果からも外す
app.ext.provide('dupFinder.excludeName', function (params) {
  var key = params && typeof params.key === 'string' ? params.key : '';
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds.filter(function (x) { return typeof x === 'string'; }) : [];
  if (!key || ids.length === 0) return false;
  var excluded = loadExcluded();
  excluded[key] = ids;
  app.storage.set(NAME_EXCLUDED_KEY, JSON.stringify(excluded));
  var raw = app.storage.get(NAME_RESULT_KEY);
  if (raw) {
    try {
      var saved = JSON.parse(raw);
      saved.groups = (saved.groups || []).filter(function (g) { return g.hash !== 'name:' + key; });
      app.storage.set(NAME_RESULT_KEY, JSON.stringify(saved));
    } catch (e) {
      console.warn('[dup-finder] 保存した結果を更新できませんでした: ' + e);
    }
  }
  return true;
});
