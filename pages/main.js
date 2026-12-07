// dup-finder のページタブ（sandbox iframe の中で動く。T154）。
// コアから渡される `wcPage` だけが外とのやり取りの口:
//   wcPage.call(api, params) … この Extension 自身の provides（plugins/main.js）を呼ぶ。検索・詳細・削除はすべてこれ
//   wcPage.thumbUrl(id) / openViewer(id, ids) / setTitle(title) / t(key, params) / escapeHtml(s)
// inline の onclick は CSP で動かないので、イベントは addEventListener で付ける。

(function () {
  var t = wcPage.t;
  var esc = wcPage.escapeHtml;

  // ハッシュを頼むときの 1 回分（件数・合計バイト数）。大きな動画が続いても 1 回の呼び出しが長くならないように
  var CHUNK_MAX_FILES = 100;
  var CHUNK_MAX_BYTES = 1024 * 1024 * 1024;
  // 検索の最後にカードの情報を取る 1 回分（1 回の呼び出しが長くならないように）
  var DETAIL_CHUNK = 200;

  var state = {
    // 探し方（T354）: 'hash' = 中身が同じ / 'name' = 名前が似ている。結果はそれぞれ別に持ち、切り替えで入れ替える
    mode: 'hash',
    results: { hash: undefined, name: undefined }, // 読み込んだ結果（undefined = まだ読んでいない）
    sources: [],
    selectedSources: null, // null = すべて
    groups: [], // [{ hash, items: [detail] }]
    scannedAt: null,
    scanning: false,
    stopRequested: false,
    selected: {}, // hash → 選択中の mediaId
    pendingConfirm: null,
    panelId: null, // 右パネルに出しているメディア
  };

  var $ = function (id) { return document.getElementById(id); };

  function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    wcPage.setTitle(t('dupFinder.title'));
  }

  function formatSize(bytes) {
    var n = Number(bytes) || 0;
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (i === 0 ? String(n) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
  }

  function formatDate(value) {
    if (!value) return t('dupFinder.detail.none');
    var d = new Date(value);
    return isNaN(d.getTime()) ? String(value) : d.toLocaleString(wcPage.locale);
  }

  // 見出しの下の 1 行（結果の要約・削除した件数・失敗）。進捗は中央の setLoading に出す
  function setStatus(text) {
    $('df-status-text').textContent = text || '';
  }

  function setScanning(on) {
    state.scanning = on;
    $('df-start').disabled = on;
    $('df-stop').hidden = !on;
  }

  // ── 対象のソース ──────────────────────────────────────────────
  function renderSources() {
    var list = $('df-sources-list');
    list.innerHTML = '';
    state.sources.forEach(function (s) {
      var label = document.createElement('label');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = s.id;
      cb.checked = !state.selectedSources || state.selectedSources.indexOf(s.id) >= 0;
      cb.addEventListener('change', onSourceChange);
      label.appendChild(cb);
      label.appendChild(document.createTextNode(s.name));
      label.title = s.path || '';
      list.appendChild(label);
    });
    updateSourcesSummary();
  }

  function onSourceChange() {
    var checked = Array.prototype.slice.call(document.querySelectorAll('#df-sources-list input:checked'))
      .map(function (cb) { return cb.value; });
    state.selectedSources = checked.length === state.sources.length ? null : checked;
    updateSourcesSummary();
  }

  function updateSourcesSummary() {
    var sel = state.selectedSources;
    $('df-sources-summary').textContent = !sel
      ? t('dupFinder.sources.all')
      : state.sources.filter(function (s) { return sel.indexOf(s.id) >= 0; }).map(function (s) { return s.name; }).join(', ');
  }

  // ── 検索 ──────────────────────────────────────────────────────
  function buildChunks(candidates) {
    var chunks = [];
    var cur = [];
    var bytes = 0;
    candidates.forEach(function (c) {
      if (cur.length > 0 && (cur.length >= CHUNK_MAX_FILES || bytes + c.size > CHUNK_MAX_BYTES)) {
        chunks.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(c.id);
      bytes += c.size;
    });
    if (cur.length > 0) chunks.push(cur);
    return chunks;
  }

  function scan() {
    if (state.scanning) return;
    if (state.mode === 'name') { scanNames(); return; }
    var libraryIds = state.selectedSources || [];
    if (state.selectedSources && state.selectedSources.length === 0) return;
    state.stopRequested = false;
    setScanning(true);
    setStatus('');
    setLoading(t('dupFinder.scan.sizing'));
    var total = 0;
    var failure = null; // 中止・失敗の文言（無ければ終わったあと結果の要約を出す）
    wcPage.call('dupFinder.sizeGroups', { libraryIds: libraryIds })
      .then(function (r) {
        if (!r.candidates.length) {
          return wcPage.call('dupFinder.hashGroups', { libraryIds: libraryIds }).then(completeResult);
        }
        var chunks = buildChunks(r.candidates);
        total = r.candidates.length;
        var done = 0;
        var next = function (i) {
          if (state.stopRequested) return Promise.reject(new Error('__stopped__'));
          if (i >= chunks.length) return Promise.resolve();
          setLoading(t('dupFinder.scan.hashing', { done: done, total: total }), done / total);
          return wcPage.call('dupFinder.hashChunk', { mediaIds: chunks[i], done: done, total: total })
            .then(function () { done += chunks[i].length; return next(i + 1); });
        };
        return next(0).then(function () {
          setLoading(t('dupFinder.scan.grouping'), 1);
          return wcPage.call('dupFinder.hashGroups', { libraryIds: libraryIds }).then(completeResult);
        });
      })
      .catch(function (e) {
        // 中止・失敗したら前の結果のまま一覧に戻す
        setLoading(null);
        if (e && e.message === '__stopped__') {
          failure = t('dupFinder.scan.stopped');
          wcPage.call('dupFinder.cancel', {});
        } else {
          failure = t('dupFinder.scan.failed', { error: e && e.message ? e.message : String(e) });
        }
      })
      .then(function () {
        setScanning(false);
        if (failure) setStatus(failure);
        else updateSummary();
      });
  }

  // 名前が似ているものを探す（T354）。名前は本体の台本が何ページかに分けて集め（途中で止められるように）、最後に組にする
  function selectedTypes() {
    return Array.prototype.slice.call(document.querySelectorAll('#df-types input:checked')).map(function (cb) { return cb.value; });
  }

  function scanNames() {
    var libraryIds = state.selectedSources || [];
    if (state.selectedSources && state.selectedSources.length === 0) return;
    var types = selectedTypes();
    if (types.length === 0) { setStatus(t('dupFinder.types.none')); return; }
    state.stopRequested = false;
    setScanning(true);
    setStatus('');
    var failure = null;
    var count = 0;
    var total = 0;
    var next = function (offset) {
      if (state.stopRequested) return Promise.reject(new Error('__stopped__'));
      setLoading(t('dupFinder.scan.names', { count: count, total: total }), total ? count / total : undefined);
      return wcPage.call('dupFinder.namePage', { libraryIds: libraryIds, types: types, offset: offset }).then(function (r) {
        count += r.read;
        total = r.total || total;
        return r.done ? null : next(offset + r.read);
      });
    };
    next(0)
      .then(function () {
        setLoading(t('dupFinder.scan.grouping'), 1);
        return wcPage.call('dupFinder.nameGroups', { libraryIds: libraryIds }).then(completeResult);
      })
      .catch(function (e) {
        setLoading(null);
        failure = e && e.message === '__stopped__'
          ? t('dupFinder.scan.stopped')
          : t('dupFinder.scan.failed', { error: e && e.message ? e.message : String(e) });
      })
      .then(function () {
        setScanning(false);
        if (failure) setStatus(failure);
        else updateSummary();
      });
  }

  // 保存した結果（{ scannedAt, libraryIds, groups: [{ hash, items }] }。loadResult が今も有効なものだけに絞って返す）を描く
  function showResult(result) {
    state.results[state.mode] = result || null;
    state.selected = {};
    if (state.panelId) showInPanel(null);
    state.scannedAt = result ? result.scannedAt : null;
    state.groups = result && Array.isArray(result.groups) ? result.groups : [];
    setLoading(null);
    render();
  }

  // 探し方を切り替える。まだ読んでいない探し方の結果は、保存したものを読む
  function setMode(mode) {
    if (state.scanning || mode === state.mode) return;
    // 今の探し方の一覧（削除・除外を反映したもの）を覚えてから入れ替える
    if (state.results[state.mode]) state.results[state.mode].groups = state.groups;
    state.mode = mode;
    document.querySelectorAll('.df-mode').forEach(function (b) {
      var on = b.getAttribute('data-mode') === mode;
      b.classList.toggle('df-mode--active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('df-types').hidden = mode !== 'name';
    setStatus('');
    if (state.results[mode] !== undefined) { showResult(state.results[mode]); return; }
    setLoading(t('dupFinder.loadingStart'));
    wcPage.call('dupFinder.loadResult', { mode: mode }).then(showResult).catch(function (e) {
      showResult(null);
      setStatus(t('dupFinder.loadFailed', { error: e && e.message ? e.message : String(e) }));
    });
  }

  // 検索の直後（hashGroups の { scannedAt, libraryIds, groups: [{ hash, mediaIds }] }）: カードの情報を小分けに取って
  // 情報つきの結果を保存してから描く。次に開いたときはこの情報をそのまま使う（1 件ずつ取り直さない）
  function completeResult(raw) {
    var groups = raw && Array.isArray(raw.groups) ? raw.groups : [];
    var all = [];
    var total = groups.length;
    var queue = groups.slice();
    var step = function () {
      setLoading(t('dupFinder.loading', { done: total - queue.length, total: total }), total ? (total - queue.length) / total : 1);
      if (queue.length === 0) return Promise.resolve();
      var batch = [];
      var ids = [];
      while (queue.length > 0 && ids.length < DETAIL_CHUNK) {
        var g = queue.shift();
        batch.push(g);
        ids = ids.concat(g.mediaIds);
      }
      return wcPage.call('dupFinder.details', { mediaIds: ids }).then(function (details) {
        var byId = {};
        (details || []).forEach(function (d) { byId[d.id] = d; });
        batch.forEach(function (g) {
          var items = g.mediaIds.map(function (id) { return byId[id]; }).filter(Boolean);
          // ゴミ箱に入った等で 2 件を割った組は出さない
          if (items.length >= 2) {
            var group = { hash: g.hash, items: items };
            if (g.key) group.key = g.key; // 名前が似ているものの組（T354）は、整えた名前を見出しと除外に使う
            all.push(group);
          }
        });
        return step();
      });
    };
    return step().then(function () {
      var result = { scannedAt: raw.scannedAt, libraryIds: raw.libraryIds || [], groups: all };
      return wcPage.call('dupFinder.saveResult', { mode: state.mode, result: result }).then(function () { showResult(result); });
    });
  }

  // ── 描画 ──────────────────────────────────────────────────────
  // 中央の進捗（検索中・結果の読み込み中）。text が null なら隠して一覧を出す
  function setLoading(text, progress) {
    var box = $('df-loading');
    if (text === null) { box.hidden = true; $('df-groups').hidden = false; return; }
    box.hidden = false;
    $('df-groups').hidden = true;
    $('df-loading-text').textContent = text;
    var bar = $('df-loading-bar');
    bar.parentNode.hidden = typeof progress !== 'number';
    if (typeof progress === 'number') bar.style.width = Math.max(0, Math.min(100, progress * 100)) + '%';
  }

  function updateSummary() {
    if (state.scanning) return;
    var files = state.groups.reduce(function (n, g) { return n + g.items.length; }, 0);
    var byName = state.mode === 'name';
    if (!state.scannedAt) setStatus(t(byName ? 'dupFinder.summary.neverName' : 'dupFinder.summary.never'));
    else if (state.groups.length === 0) setStatus(t(byName ? 'dupFinder.summary.emptyName' : 'dupFinder.summary.empty') + ' — ' + t('dupFinder.summary.scannedAt', { date: formatDate(state.scannedAt) }));
    else setStatus(t('dupFinder.summary', { groups: state.groups.length, files: files }) + ' — ' + t('dupFinder.summary.scannedAt', { date: formatDate(state.scannedAt) }));
  }

  // 一覧はまとめて一度に描く（開いた直後と検索の後だけ。削除や選択では該当する組だけ差し替える）
  function render() {
    updateSummary();
    updateStartLabel();
    $('df-groups').innerHTML = state.groups.map(renderGroup).join('');
  }

  // 結果があるときは「再検索」（計算済みのハッシュは読み直さないので、2 回目からは増えた分だけで終わる）
  function updateStartLabel() {
    $('df-start').textContent = t(state.scannedAt ? 'dupFinder.scan.rescan' : 'dupFinder.scan.start');
  }

  function sectionOf(hash) {
    return document.querySelector('.df-group[data-hash="' + CSS.escape(hash) + '"]');
  }

  function formatDuration(ms) {
    var s = Math.round((Number(ms) || 0) / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return (h > 0 ? h + ':' + pad(m) : String(m)) + ':' + pad(s % 60);
  }

  // カードの下の基本の情報（T354。右パネルを開かなくても見比べられるように）。
  // 0.3 までに保存した結果には解像度・長さ・更新日時が無いので、ある項目だけ出す（再検索で揃う）
  function renderCardInfo(it) {
    var folder = it.folder || (it.path ? String(it.path).replace(/[\\/][^\\/]*$/, '') : '');
    var rows = [[t('dupFinder.card.size'), formatSize(it.size)]];
    if (it.width && it.height) rows.push([t('dupFinder.card.resolution'), it.width + ' × ' + it.height]);
    if (it.durationMs) rows.push([t('dupFinder.card.duration'), formatDuration(it.durationMs)]);
    if (it.mtime) rows.push([t('dupFinder.card.mtime'), formatDate(it.mtime)]);
    if (folder) rows.push([t('dupFinder.card.folder'), folder]);
    return '<span class="df-card__info">' + rows.map(function (r) {
      return '<span class="df-card__row"><span class="df-card__label">' + esc(r[0]) + '</span><span class="df-card__value" title="' + esc(r[1]) + '">' + esc(r[1]) + '</span></span>';
    }).join('') + '</span>';
  }

  function renderGroup(g) {
    var selectedId = state.selected[g.hash];
    var cards = g.items.map(function (it) {
      return '<button type="button" class="df-card' + (it.id === selectedId ? ' df-card--selected' : '') + '"' +
        ' data-act="select" data-hash="' + esc(g.hash) + '" data-id="' + esc(it.id) + '" title="' + esc((it.path || it.filename) + String.fromCharCode(10) + t('dupFinder.item.dblclickHint')) + '">' +
        '<img class="df-card__thumb" alt="" loading="lazy" src="' + esc(wcPage.thumbUrl(it.id)) + '" />' +
        '<span class="df-card__name">' + esc(it.filename) + '</span>' +
        '<span class="df-card__source">' + esc(it.source) + '</span>' +
        renderCardInfo(it) +
        '</button>';
    }).join('');
    var sel = selectedId ? g.items.filter(function (it) { return it.id === selectedId; })[0] : null;
    // 名前が似ているものの組（T354）は大きさが揃わないので、見出しは整えた名前と件数・「別物として除外」を出す
    var head = g.key
      ? t('dupFinder.group.nameHeader', { name: g.key, count: g.items.length })
      : t('dupFinder.group.header', { size: formatSize(g.items[0].size), count: g.items.length });
    var exclude = g.key
      ? '<button type="button" class="df-btn" data-act="exclude-name" data-hash="' + esc(g.hash) + '" title="' + esc(t('dupFinder.group.excludeNameHint')) + '">' + esc(t('dupFinder.group.excludeName')) + '</button>'
      : '';
    return '<section class="df-group" data-hash="' + esc(g.hash) + '">' +
      '<div class="df-group__head"><span class="df-group__title">' + esc(head) + '</span>' + exclude +
      '<button type="button" class="df-btn' + (isPermanent() ? ' df-btn--danger' : '') + '" data-act="trash-group" data-hash="' + esc(g.hash) + '">' + esc(t(isPermanent() ? 'dupFinder.group.deleteAll' : 'dupFinder.group.trashAll')) + '</button></div>' +
      '<div class="df-group__items">' + cards + '</div>' +
      (sel ? renderSelected(g, sel) : '') +
      '</section>';
  }

  // 選んだカードへの操作。情報（場所・サイズ・タグ等）はコアの右パネルに出す（wcPage.panel.setMedia）ので、ここはボタンだけ
  function renderSelected(g, it) {
    var permanent = isPermanent();
    return '<div class="df-selected">' +
      '<span class="df-selected__name" title="' + esc(it.path || it.filename) + '">' + esc(it.filename) + '</span>' +
      '<div class="df-selected__actions">' +
      '<button type="button" class="df-btn df-btn--primary" data-act="keep" data-hash="' + esc(g.hash) + '" data-id="' + esc(it.id) + '">' + esc(t(permanent ? 'dupFinder.item.keepOthersDelete' : 'dupFinder.item.keepOthers')) + '</button>' +
      '<button type="button" class="df-btn' + (permanent ? ' df-btn--danger' : '') + '" data-act="remove" data-hash="' + esc(g.hash) + '" data-id="' + esc(it.id) + '">' +
      esc(t(permanent ? 'dupFinder.item.delete' : 'dupFinder.item.trash')) + '</button>' +
      '<button type="button" class="df-btn" data-act="view" data-hash="' + esc(g.hash) + '" data-id="' + esc(it.id) + '">' + esc(t('dupFinder.item.view')) + '</button>' +
      '</div></div>';
  }

  // 右パネルに出すメディア（最後にクリックしたカード。外したら空にする）
  function showInPanel(id) {
    if (state.panelId === id) return;
    state.panelId = id;
    wcPage.panel.setMedia(id).catch(function () { /* パネルに出せなくてもページの操作は続けられる */ });
  }

  // ── 操作 ──────────────────────────────────────────────────────
  function findGroup(hash) {
    return state.groups.filter(function (g) { return g.hash === hash; })[0] || null;
  }

  function isPermanent() {
    return $('df-permanent').checked;
  }

  // 完全削除は確認を挟む（sandbox では window.confirm が使えないので、ページ内の確認バーで）
  function requestDelete(ids) {
    if (ids.length === 0) return;
    var permanent = $('df-permanent').checked;
    if (!permanent) { doDelete(ids, false); return; }
    state.pendingConfirm = ids;
    $('df-confirm-text').textContent = t('dupFinder.confirm.delete', { count: ids.length });
    $('df-confirm').hidden = false;
  }

  function doDelete(ids, permanent) {
    wcPage.call('dupFinder.delete', { mediaIds: ids, permanent: permanent })
      .then(function () {
        var gone = {};
        ids.forEach(function (id) { gone[id] = true; });
        Object.keys(state.selected).forEach(function (h) { if (gone[state.selected[h]]) delete state.selected[h]; });
        if (state.panelId && gone[state.panelId]) showInPanel(null);
        // 消したファイルを含む組だけ DOM を差し替える（一覧全体は描き直さない）
        var kept = [];
        state.groups.forEach(function (g) {
          var touched = g.items.some(function (it) { return gone[it.id]; });
          if (!touched) { kept.push(g); return; }
          var next = { hash: g.hash, items: g.items.filter(function (it) { return !gone[it.id]; }) };
          if (g.key) next.key = g.key;
          var section = sectionOf(g.hash);
          if (next.items.length >= 2) {
            kept.push(next);
            if (section) section.outerHTML = renderGroup(next);
          } else if (section) {
            section.remove();
          }
        });
        state.groups = kept;
        // もう一方の探し方の結果にも同じファイルがあるかもしれないので、次に切り替えたとき読み直す（本体の台本が両方から外してある）
        state.results[state.mode === 'name' ? 'hash' : 'name'] = undefined;
        updateSummary();
        setStatus(t('dupFinder.deleted', { count: ids.length }));
      })
      .catch(function (e) {
        setStatus(t('dupFinder.deleteFailed', { error: e && e.message ? e.message : String(e) }));
      });
  }

  // 名前が似ている組を「別物」として除外する（T354）。次の検索から出さない（新しいファイルが加わったら、もう一度出る）
  function excludeGroup(g) {
    var ids = g.items.map(function (it) { return it.id; });
    wcPage.call('dupFinder.excludeName', { key: g.key, mediaIds: ids })
      .then(function () {
        if (state.selected[g.hash]) delete state.selected[g.hash];
        if (state.panelId && ids.indexOf(state.panelId) >= 0) showInPanel(null);
        state.groups = state.groups.filter(function (x) { return x.hash !== g.hash; });
        var section = sectionOf(g.hash);
        if (section) section.remove();
        updateSummary();
        setStatus(t('dupFinder.excluded', { name: g.key }));
      })
      .catch(function (e) {
        setStatus(t('dupFinder.excludeFailed', { error: e && e.message ? e.message : String(e) }));
      });
  }

  function onGroupsClick(ev) {
    var el = ev.target.closest('[data-act]');
    if (!el) return;
    var act = el.getAttribute('data-act');
    var hash = el.getAttribute('data-hash');
    var id = el.getAttribute('data-id');
    var g = findGroup(hash);
    if (!g) return;
    if (act === 'select') {
      state.selected[hash] = state.selected[hash] === id ? undefined : id;
      if (!state.selected[hash]) delete state.selected[hash];
      // 外したときは、右パネルに出ているのがそのカードのときだけ空にする（別の組で選んだものは残す）
      if (state.selected[hash]) showInPanel(id);
      else if (state.panelId === id) showInPanel(null);
      updateSelection(g);
    } else if (act === 'keep') {
      requestDelete(g.items.filter(function (it) { return it.id !== id; }).map(function (it) { return it.id; }));
    } else if (act === 'remove') {
      requestDelete([id]);
    } else if (act === 'trash-group') {
      requestDelete(g.items.map(function (it) { return it.id; }));
    } else if (act === 'exclude-name') {
      excludeGroup(g);
    } else if (act === 'view') {
      wcPage.openViewer(id, g.items.map(function (it) { return it.id; }));
    }
  }

  // 選択の見た目だけをその組の中で更新する。一覧を描き直すとカードの要素が入れ替わり、
  // 2 回目のクリックが別の要素に当たってダブルクリックが発生しなくなるため
  function updateSelection(g) {
    var section = sectionOf(g.hash);
    if (!section) return;
    var selectedId = state.selected[g.hash];
    section.querySelectorAll('.df-card').forEach(function (card) {
      card.classList.toggle('df-card--selected', card.getAttribute('data-id') === selectedId);
    });
    var old = section.querySelector('.df-selected');
    if (old) old.remove();
    var sel = selectedId ? g.items.filter(function (it) { return it.id === selectedId; })[0] : null;
    if (sel) section.insertAdjacentHTML('beforeend', renderSelected(g, sel));
  }

  // カードのダブルクリックでビューアーを開く（動画は再生）。前後の送り先は同じ組のファイル
  function onGroupsDblClick(ev) {
    var el = ev.target.closest('.df-card[data-act="select"]');
    if (!el) return;
    var hash = el.getAttribute('data-hash');
    var id = el.getAttribute('data-id');
    var g = findGroup(hash);
    if (!g) return;
    // ダブルクリックの 2 回のクリックで選択が付いて外れるので、開いたファイルを選んだ状態に戻す
    state.selected[hash] = id;
    showInPanel(id);
    updateSelection(g);
    wcPage.openViewer(id, g.items.map(function (it) { return it.id; }));
  }

  // ── 初期化 ────────────────────────────────────────────────────
  applyI18n();
  $('df-start').addEventListener('click', scan);
  $('df-stop').addEventListener('click', function () { state.stopRequested = true; });
  $('df-groups').addEventListener('click', onGroupsClick);
  $('df-groups').addEventListener('dblclick', onGroupsDblClick);
  document.querySelectorAll('.df-mode').forEach(function (b) {
    b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
  });
  // 「完全に削除」を切り替えたら、削除するボタン（組の見出し・選択中のファイル）の文言と色を合わせる。
  // ゴミ箱へ移すのか完全に消すのかを、押す前のボタンで分かるようにする（T189）
  $('df-permanent').addEventListener('change', function () {
    var permanent = isPermanent();
    Array.prototype.forEach.call(document.querySelectorAll('[data-act="trash-group"]'), function (btn) {
      btn.textContent = t(permanent ? 'dupFinder.group.deleteAll' : 'dupFinder.group.trashAll');
      btn.classList.toggle('df-btn--danger', permanent);
    });
    Object.keys(state.selected).forEach(function (h) {
      var g = findGroup(h);
      if (g) updateSelection(g);
    });
  });
  $('df-confirm-ok').addEventListener('click', function () {
    var ids = state.pendingConfirm;
    state.pendingConfirm = null;
    $('df-confirm').hidden = true;
    if (ids) doDelete(ids, true);
  });
  $('df-confirm-cancel').addEventListener('click', function () {
    state.pendingConfirm = null;
    $('df-confirm').hidden = true;
  });

  wcPage.call('dupFinder.sources', {}).then(function (sources) {
    state.sources = sources || [];
    renderSources();
  });
  // タブはすぐ出し、前回の結果を読み終わるまでは中央に進捗を出す
  setLoading(t('dupFinder.loadingStart'));
  wcPage.call('dupFinder.loadResult', {}).then(showResult).catch(function (e) {
    setLoading(null);
    render();
    setStatus(t('dupFinder.loadFailed', { error: e && e.message ? e.message : String(e) }));
  });
})();
