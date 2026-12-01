// ==UserScript==
// @name         企联网 - 成本价自动填入批量改价
// @namespace    https://workbuddy.local/nxin-auto-price
// @version      1.11
// @description  严格按商品代号精确匹配成本价；成本表按 colspan 展开后的真实列号提取期末单位成本；执行前确认日期区间；逐行填价并保存，支持暂停/停止；保存失败自动重试；动态定位弹窗列；可查看已抓取成本价；完成后列出未写入价格的商品代号
// @author       WorkBuddy
// @match        https://qlw.nxin.com/*
// @match        https://pmqlw.nxin.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  var STORAGE_KEY = 'nxin_cost_price_map';
  var paused = false;
  var running = false;
  var stopRequested = false;

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function updateControlButtons() {
    var pb = document.getElementById('nxin-pause-btn');
    if (pb) {
      pb.disabled = !running;
      pb.textContent = paused ? '继续自动填价' : '暂停自动填价';
      pb.style.opacity = running ? '1' : '0.55';
      pb.style.cursor = running ? 'pointer' : 'not-allowed';
    }
    var sb = document.getElementById('nxin-stop-btn');
    if (sb) {
      sb.disabled = !running;
      sb.style.opacity = running ? '1' : '0.55';
      sb.style.cursor = running ? 'pointer' : 'not-allowed';
    }
  }

  function togglePause() {
    if (!running) return;
    paused = !paused;
    updateControlButtons();
  }

  function requestStop() {
    if (!running) return;
    stopRequested = true;
    paused = false;
    updateControlButtons();
  }

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  // 严格精确匹配的键：去所有空白、统一大小写、统一全角/半角字符
  function key(s) {
    var v = norm(s).replace(/\s+/g, '').toLowerCase();
    v = v.replace(/[\uFF01-\uFF5E]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
    });
    return v;
  }

  function makeButton(id, text, bg, handler, bottom) {
    if (document.getElementById(id)) return;
    var btn = document.createElement('button');
    btn.id = id;
    btn.textContent = text;
    btn.style.cssText = [
      'position:fixed',
      'right:18px',
      'bottom:' + bottom + 'px',
      'z-index:2147483647',
      'padding:10px 16px',
      'font-size:14px',
      'color:#fff',
      'background:' + bg,
      'border:0',
      'border-radius:4px',
      'box-shadow:0 2px 10px rgba(0,0,0,.25)',
      'cursor:pointer'
    ].join(';');
    btn.addEventListener('click', handler);
    document.body.appendChild(btn);
  }

  function findTable(predicate) {
    var tables = document.querySelectorAll('table');
    for (var i = 0; i < tables.length; i++) {
      if (predicate(tables[i])) return tables[i];
    }
    return null;
  }

  function colIndex(cells, title) {
    for (var i = 0; i < cells.length; i++) {
      if (norm(cells[i].innerText || cells[i].textContent) === title) return i;
    }
    return -1;
  }

  function colIndexLike(cells, word) {
    for (var i = 0; i < cells.length; i++) {
      var t = norm(cells[i].innerText || cells[i].textContent);
      if (t && t.indexOf(word) >= 0) return i;
    }
    return -1;
  }

  // 按 colspan 展开后的真实列号定位表头，避免合并单元格导致列错位
  function dataColIndex(headerCells, title) {
    var pos = 0;
    for (var i = 0; i < headerCells.length; i++) {
      var t = norm(headerCells[i].innerText || headerCells[i].textContent);
      var span = parseInt(headerCells[i].getAttribute('colspan') || '1', 10);
      if (!span || isNaN(span) || span < 1) span = 1;
      if (t === title) return pos;
      pos += span;
    }
    return -1;
  }

  function loadMap() {
    try {
      return JSON.parse(GM_getValue(STORAGE_KEY, '{}') || '{}');
    } catch (e) {
      return {};
    }
  }

  // 查看已抓取的成本价列表
  function showCostPrices() {
    var map = loadMap();
    var keys = Object.keys(map);
    var old = document.getElementById('nxin-view-panel');
    if (old && old.parentNode) old.parentNode.removeChild(old);

    var panel = document.createElement('div');
    panel.id = 'nxin-view-panel';
    panel.style.cssText = [
      'position:fixed',
      'right:18px',
      'bottom:170px',
      'width:380px',
      'max-height:70vh',
      'overflow:auto',
      'background:#fff',
      'border:1px solid #ccc',
      'border-radius:6px',
      'box-shadow:0 4px 18px rgba(0,0,0,.25)',
      'z-index:2147483647',
      'font-size:13px',
      'color:#222'
    ].join(';');

    var head = document.createElement('div');
    head.style.cssText = 'position:sticky;top:0;background:#f5f5f5;padding:8px 10px;border-bottom:1px solid #ddd;font-weight:bold;';
    head.textContent = '已抓取成本价（' + keys.length + ' 条）';

    var close = document.createElement('button');
    close.textContent = '关闭';
    close.style.cssText = 'float:right;padding:2px 8px;cursor:pointer;';
    close.onclick = function () {
      if (panel.parentNode) panel.parentNode.removeChild(panel);
    };
    head.appendChild(close);
    panel.appendChild(head);

    var body = document.createElement('pre');
    body.style.cssText = 'margin:0;padding:10px;white-space:pre-wrap;word-break:break-all;';
    body.textContent = keys.length
      ? keys.map(function (k) { return k + ' = ' + map[k]; }).join('\n')
      : '尚未抓取成本价。';
    panel.appendChild(body);

    document.body.appendChild(panel);
  }

  // 读取采购单页面上筛选的开始/结束日期
  function getDateRange() {
    var dates = [];
    var inputs = document.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) {
      var v = norm(inputs[i].value);
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) dates.push(v);
    }
    return dates.slice(0, 2);
  }

  // 查找页面上可见的错误提示文字
  function findVisibleError() {
    var words = ['失败', '错误', '不能', '不允许', '请检查', '必填', '重复', '异常', '无效'];
    var nodes = document.querySelectorAll(
      '[class*=error], [class*=warn], [class*=msg], [class*=toast], [class*=alert], [role=alert], .layui-layer'
    );
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.offsetParent === null && el !== document.body) continue;
      var t = norm(el.innerText || el.textContent || '');
      if (!t || t.length > 200) continue;
      for (var j = 0; j < words.length; j++) {
        if (t.indexOf(words[j]) >= 0) return t;
      }
    }
    return '';
  }

  /* ===== 来源页：成本汇总表 ===== */
  function grabCostPrices() {
    var table = findTable(function (t) {
      var txt = t.innerText || t.textContent || '';
      return txt.indexOf('商品代号') >= 0 && txt.indexOf('期末单位成本') >= 0;
    });
    if (!table) {
      alert('未找到成本汇总表，请确认当前页面筛选出了数据。');
      return;
    }

    // 每次抓取前先清空旧数据，避免新旧成本价混用
    if (!confirm('将清空之前抓取的成本价，并重新抓取当前页面的成本价。\n确认继续？')) {
      return;
    }
    GM_setValue(STORAGE_KEY, '{}');

    var rows = table.querySelectorAll('tr');
    var codeIdx = -1;
    var priceIdx = -1;
    for (var r = 0; r < rows.length; r++) {
      var ths = rows[r].querySelectorAll('th');
      if (ths.length > 3) {
        codeIdx = dataColIndex(ths, '商品代号');
        priceIdx = dataColIndex(ths, '期末单位成本');
        if (codeIdx < 0) codeIdx = colIndex(ths, '商品代号');
        if (priceIdx < 0) priceIdx = colIndex(ths, '期末单位成本');
        if (codeIdx >= 0 && priceIdx >= 0) break;
      }
    }
    if (codeIdx < 0 || priceIdx < 0) {
      var firstTds = rows[0] ? rows[0].querySelectorAll('td') : [];
      codeIdx = colIndex(firstTds, '商品代号');
      priceIdx = colIndex(firstTds, '期末单位成本');
    }
    if (codeIdx < 0 || priceIdx < 0) {
      alert('未识别到「商品代号」或「期末单位成本」列。');
      return;
    }

    var map = {};
    var duplicates = [];
    var sampleText = '';
    for (var i = 0; i < rows.length; i++) {
      var tds = rows[i].querySelectorAll('td');
      if (tds.length <= Math.max(codeIdx, priceIdx)) continue;
      var code = norm(tds[codeIdx].innerText || tds[codeIdx].textContent);
      var raw = norm(tds[priceIdx].innerText || tds[priceIdx].textContent).replace(/,/g, '');
      var price = parseFloat(raw);
      var k = key(code);
      if (!k || isNaN(price)) continue;
      if (!sampleText) sampleText = code + ' = ' + price;
      if (map[k] !== undefined && map[k] !== price) {
        duplicates.push(code);
      }
      map[k] = price;
    }

    GM_setValue(STORAGE_KEY, JSON.stringify(map));
    var msg = '已清空旧数据并重新抓取 ' + Object.keys(map).length + ' 条成本价。' +
      '\n取数列：商品代号=第 ' + (codeIdx + 1) + ' 列，期末单位成本=第 ' + (priceIdx + 1) + ' 列' +
      '\n示例：' + (sampleText || '无');
    if (duplicates.length) {
      msg += '\n注意：成本表中有 ' + duplicates.length + ' 个重复商品代号，已保留最后一条：' + duplicates.slice(0, 5).join('、');
    }
    msg += '\n请到采购单页面打开批量改价弹窗。';
    alert(msg);
  }

  /* ===== 目标页：采购单批量改价弹窗 ===== */
  function findPopupTable() {
    return findTable(function (t) {
      var txt = t.innerText || t.textContent || '';
      if (txt.indexOf('商品代号') < 0 || txt.indexOf('价格') < 0) return false;
      if (txt.indexOf('保存') < 0) return false;
      return !!t.querySelector('input') && !!t.querySelector('button, a');
    });
  }

  // 按表头文字动态定位「商品代号」「价格」列，找不到才回退到默认位置
  function getPopupColumns(table) {
    var trs = table.querySelectorAll('tr');
    for (var r = 0; r < trs.length; r++) {
      var cells = trs[r].querySelectorAll('th, td');
      if (cells.length < 3) continue;
      var ci = colIndex(cells, '商品代号');
      var pi = colIndex(cells, '价格');
      if (pi < 0) pi = colIndexLike(cells, '价格');
      if (ci >= 0 && pi >= 0) return { codeIdx: ci, priceIdx: pi };
    }
    return { codeIdx: 1, priceIdx: -1 };
  }

  function rowInfo(tr, cols) {
    var tds = tr.querySelectorAll('td');
    if (!tds.length) return null;

    var input = null;
    if (cols.priceIdx >= 0 && tds.length > cols.priceIdx) {
      input = tds[cols.priceIdx].querySelector('input[type=text], input:not([type])');
    }
    if (!input) input = tr.querySelector('input[type=text], input:not([type])');

    var saveBtn = null;
    var btns = tr.querySelectorAll('button, a');
    for (var b = 0; b < btns.length; b++) {
      if (norm(btns[b].innerText || btns[b].textContent) === '保存') {
        saveBtn = btns[b];
        break;
      }
    }
    if (!input || !saveBtn) return null;

    var code = '';
    if (cols.codeIdx >= 0 && tds.length > cols.codeIdx) {
      code = norm(tds[cols.codeIdx].innerText || tds[cols.codeIdx].textContent);
    }
    if (!code && tds.length > 1) {
      code = norm(tds[1].innerText || tds[1].textContent);
    }
    if (!code) {
      for (var c = 0; c < tds.length; c++) {
        var t = norm(tds[c].innerText || tds[c].textContent);
        if (t && t !== '0' && /[^\d.,\-]/.test(t) && t.indexOf('保存') < 0) {
          code = t;
          break;
        }
      }
    }
    return { input: input, saveBtn: saveBtn, code: code };
  }

  // 严格精确匹配：只认完全相同的键，绝不使用包含/相似匹配来取价格
  function lookup(map, info) {
    var k = key(info.code);
    if (!k) return { skipped: '(空商品代号)' };
    if (map[k] !== undefined) {
      return { code: info.code, key: k, price: map[k] };
    }
    var near = [];
    for (var mk in map) {
      if (!Object.prototype.hasOwnProperty.call(map, mk)) continue;
      if (mk.indexOf(k) >= 0 || k.indexOf(mk) >= 0) near.push(mk);
    }
    return {
      skipped: info.code + (near.length ? '（疑似相似代号：' + near.slice(0, 5).join('、') + '，已跳过，未填价）' : '')
    };
  }

  // 处理一行：填入价格 -> 点保存 -> 检查错误提示；失败返回可重试
  async function processOneRow(map, cols, done, retries, rowIndex) {
    var table = findPopupTable();
    if (!table) return { error: '未找到「批量改价」弹窗。请先点开批量改价按钮。' };

    var trs = table.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      var info = rowInfo(trs[i], cols);
      if (!info || !info.code || done[info.code]) continue;

      var r = lookup(map, info);
      if (r.skipped) {
        done[info.code] = true;
        return { skipped: r.skipped };
      }

      var rowId = 'nxin_' + rowIndex + '_' + i;
      trs[i].setAttribute('data-nxin-row', rowId);
      info.input.value = String(r.price);
      info.input.dispatchEvent(new Event('input', { bubbles: true }));
      info.input.dispatchEvent(new Event('change', { bubbles: true }));
      info.saveBtn.click();

      await sleep(400);
      var err = findVisibleError();
      if (err) {
        retries[info.code] = (retries[info.code] || 0) + 1;
        if (retries[info.code] <= 2) {
          return { saveError: info.code, message: err, price: r.price };
        }
        done[info.code] = true;
        return { skipped: info.code + '（保存失败：' + err + '）' };
      }

      done[info.code] = true;
      return { code: info.code, price: r.price };
    }
    return { empty: true };
  }

  // 逐行填、逐行保存，每行之间间隔 1 秒
  function fillAndSave() {
    var map = loadMap();
    if (!Object.keys(map).length) {
      alert('还没有成本价数据，请先在「成本汇总表」页面点击「① 抓取成本价」。');
      return;
    }

    var dates = getDateRange();
    var rangeText = dates.length >= 2
      ? (dates[0] + ' 至 ' + dates[1])
      : (dates[0] || '未识别到日期区间');

    var table = findPopupTable();
    if (!table) {
      alert('未找到「批量改价」弹窗。请先点开批量改价按钮。');
      return;
    }
    var cols = getPopupColumns(table);

    var confirmText = '当前采购单筛选日期区间：' + rangeText +
      '\n\n批量改价只会修改该区间内的记录。' +
      '\n点“确定”开始逐行保存，点“取消”不修改任何数据。';

    if (!confirm(confirmText)) return;

    running = true;
    paused = false;
    stopRequested = false;
    updateControlButtons();

    var filled = 0;
    var skipped = [];
    var saveErrors = [];
    var done = {};
    var retries = {};

    async function waitWhilePaused() {
      while (paused && !stopRequested) {
        await sleep(200);
      }
    }

    async function run() {
      for (var i = 0; i < 500; i++) {
        if (stopRequested) break;
        await waitWhilePaused();
        if (stopRequested) break;

        var r = await processOneRow(map, cols, done, retries, i);
        if (r.error || r.empty) break;
        if (r.saveError) {
          saveErrors.push(r.saveError + '：' + r.message);
          continue;
        }
        if (r.skipped) {
          skipped.push(r.skipped);
          continue;
        }
        if (r.code) {
          filled++;
          await sleep(1000);
        }
      }

      var wasStopped = stopRequested;
      running = false;
      paused = false;
      stopRequested = false;
      updateControlButtons();

      var msg = (wasStopped ? '已停止自动填价。' : '自动填价完成。') +
        '\n已逐行保存 ' + filled + ' 行。';
      if (saveErrors.length) {
        msg += '\n\n保存时遇到错误并已重试：\n' + saveErrors.slice(0, 10).join('\n') +
          (saveErrors.length > 10 ? '\n……（共 ' + saveErrors.length + ' 次）' : '');
      }
      msg += '\n\n未写入价格的商品代号：\n';
      if (skipped.length) {
        msg += skipped.slice(0, 20).join('\n') +
          (skipped.length > 20 ? '\n……（共 ' + skipped.length + ' 行）' : '');
      } else {
        msg += '无';
      }
      alert(msg);
    }
    run();
  }

  function boot() {
    if (/qlw\.nxin\.com/.test(location.hostname) &&
        (/CostSummary/i.test(location.pathname) || /成本汇总表/.test(document.title))) {
      makeButton('nxin-source-btn', '① 抓取成本价', '#2e7d32', grabCostPrices, 70);
      makeButton('nxin-view-btn', '③ 查看成本价', '#1565c0', showCostPrices, 122);
    } else if (/pmqlw\.nxin\.com/.test(location.hostname)) {
      makeButton('nxin-target-btn', '② 自动填价并保存', '#c62828', fillAndSave, 18);
      makeButton('nxin-pause-btn', '暂停自动填价', '#6d4c41', togglePause, 70);
      makeButton('nxin-stop-btn', '停止自动填价', '#8e0000', requestStop, 122);
      makeButton('nxin-view-btn', '④ 查看成本价', '#1565c0', showCostPrices, 174);
      updateControlButtons();
    }
  }

  boot();
  setTimeout(boot, 1000);
  setTimeout(boot, 3000);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  }
})();
