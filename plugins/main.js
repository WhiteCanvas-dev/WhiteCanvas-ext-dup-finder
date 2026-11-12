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

function t(key, params) {
  var s = app.i18n.t(key);
  if (params) {
    Object.keys(params).forEach(function (k) {
      s = s.split('{' + k + '}').join(String(params[k]));
    });
  }
  return s;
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

// カードに出す情報（ファイル名・パス・ソース・サイズ）。それ以外の情報はページがコアの右パネルに出す。ゴミ箱に入った / 消えたものは返さない
app.ext.provide('dupFinder.details', function (params) {
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds : [];
  var sources = {};
  (app.source.list() || []).forEach(function (s) { sources[s.library_id] = s.name; });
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
      source: sources[m.library_id] || '',
      size: m.file_size,
    });
  });
  return out;
});

// 削除（既定はゴミ箱へ。permanent: true でゴミ箱を経由せず実ファイルも消す）。保存した結果からも外す
app.ext.provide('dupFinder.delete', function (params) {
  var ids = params && Array.isArray(params.mediaIds) ? params.mediaIds : [];
  var r = app.media.delete(ids, { permanent: !!(params && params.permanent) });
  var raw = app.storage.get(RESULT_KEY);
  if (raw) {
    try {
      var saved = JSON.parse(raw);
      var gone = {};
      ids.forEach(function (id) { gone[id] = true; });
      saved.groups = (saved.groups || [])
        .map(function (g) { return { hash: g.hash, items: (g.items || []).filter(function (it) { return !gone[it.id]; }) }; })
        .filter(function (g) { return g.items.length >= 2; });
      app.storage.set(RESULT_KEY, JSON.stringify(saved));
    } catch (e) {
      console.warn('[dup-finder] 保存した結果を更新できませんでした: ' + e);
    }
  }
  return r;
});

// 前回の結果（次に開いたときはその続きから。spec-07 §7.8.2）。
// カードの情報は保存してあるので、開くたびに 1 件ずつ取り直さない。まだ有効か（ゴミ箱に入った・消えた・中身が変わって
// ハッシュが消えた）は、今のハッシュの組を SQL 1 回（groupBy）で取って突き合わせる。ID を条件に渡さないのは、
// 件数が多いと SQLite のバインド数の上限を超えるため。検索の後で増えた重複は、再検索するまで出さない
app.ext.provide('dupFinder.loadResult', function () {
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

// 検索の結果（カードの情報つき { scannedAt, libraryIds, groups: [{ hash, items }] }）を保存する
app.ext.provide('dupFinder.saveResult', function (params) {
  if (params && params.result) app.storage.set(RESULT_KEY, JSON.stringify(params.result));
  return true;
});

// ページで「中止」したとき。進捗の通知が残らないように消す
app.ext.provide('dupFinder.cancel', function () {
  app.notify.dismiss(NOTIFY_ID);
  return true;
});
