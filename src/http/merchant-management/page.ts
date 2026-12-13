/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 商家工作台同源页面（BD 设计 §9.1 的 `/merchant/` 静态资源；BD-03）。
 *
 * 形态：**单文件静态壳**——无框架、无构建步、无外部资源；以 TS 模板常量随
 * Runtime 编译进制品（不设第二份 web/ 拷贝，避免两处漂移；也不把 Node/Pi/
 * 秘密带进浏览器产物——红线 9，verify:package 会核）。
 *
 * 边界（BD §9.1）：页面壳本身不含业务数据也不做鉴权判断——所有数据经
 * `/merchant/api/*` 取得，未持会话一律 401，页面只展示「请登录」入口
 * （/admin/login）。`/merchant/api/*` 的 `Cache-Control: no-store` 同样
 * 适用于本页（壳内嵌确认流程的中间态不留缓存）。
 */

import type { PublicProductField } from "../../commerce/data-source.js";

// Kept inline so the browser artifact stays self-contained.
const shopDeskScript = String.raw`
function ownerDesk() { return FILE_PRODUCTS && ROLE === 'owner' && !WEIXIN_ONLY; }
async function productPages(sequence) {
  var items = [], cursor = '', pending;
  for (var page = 0; page <= 50; page++) {
    var path = '/products?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    var result = await call('GET',path,undefined,FILE_PRODUCTS ? '/merchant/api' : API);
    if (sequence !== viewSequence) return null;
    if (!result || !Array.isArray(result.items)) throw new Error('未取得商品列表。');
    if (!page) pending = result.pending_product || null;
    items = items.concat(result.items);
    cursor = result.next_cursor;
    if (!cursor) return {items:items,pending:pending,truncated:false};
    if (typeof cursor !== 'string') throw new Error('商品分页待核对。');
  }
  return {items:items,pending:pending,truncated:true};
}
function homeFilterMatches(p,filter,at) {
  if (p.test || (p.status !== 'active' && p.status !== 'expired')) return false;
  var until = Date.parse(p.valid_until);
  if (filter === 'expiry') return p.status === 'expired' || until <= at + 7 * 86400000;
  if (filter === 'emptyStock') return p.stock === 0;
  return false;
}
function homeAction(label,action,primary) {
  return '<button type="button" class="act' + (primary ? ' primary' : '') + '" onclick="openProducts(&quot;' + action + '&quot;)">' + esc(label) + '</button>';
}
function homeTrial() {
  return '<form class="first-step" onsubmit="event.preventDefault();startFirstItem()">' +
    '<label for="home-product">请添加第一件商品</label><textarea id="home-product" rows="2" maxlength="256" required placeholder="我卖得力中性笔，每支 2.50 元，库存 500 支"></textarea>' +
    '<div class="row"><button class="act primary" type="submit">试算并核对商品</button>' + homeAction('直接填写','manual') + '</div>' +
    '<p class="muted">这里只生成草稿。保存和公开都需要你另行确认。</p></form>';
}
function startFirstItem() {
  var text = $('home-product').value.trim();
  if (!ownerDesk() || current !== 'status' || !text) return;
  openProducts({text:text,owner:guideOwner});
}
function storeGuide(s, data, pub, connection) {
  if (!ownerDesk()) return "";
  var rows = data.items, at = Date.now(), known = !!pub.known;
  var active = known ? rows.filter(function(p) { return !p.test && String(pub.published[p.sku]).toUpperCase() === 'ACTIVE' && !pub.blocked[p.sku]; }).length : null;
  var fresh = known ? rows.filter(function(p) { return !p.test && !pub.published[p.sku] && p.status === 'active' && Date.parse(p.valid_until) > at; }) : [];
  var official = rows.some(function(p) { return !p.test; });
  var card = connection && connection.published === true;
  var resume = !!resumeDraft || !!publicationDraft;
  var heading = '店内经营', hint = '', action = '', guide = '';
  var preview = known && pub.pendingPreview && (!resume || (pub.pendingPreview === resumeDraft && !awaitingPublicationRead && !publicationBusy));
  if (resume && !preview) {
    heading = '上次商品发布还需核对'; hint = '先查询原记录，不要重复提交。'; action = homeAction('核对上次发布','resume',true);
  } else if (preview) {
    heading = '有一份未提交的发布预览';
    hint = resume ? '请先核对或取消这份预览，再添加商品。确认发布后才会公开。' : '请核对商品和公开范围，确认后才会发布。';
    action = homeAction('继续查看预览','preview',true);
  } else if (s.service_state !== 'OPERATING') {
    heading = '接待状态：' + statePill(s.service_state); hint = '店内资料已保留。请先核对接待开关与运行状态。';
    action = '<a class="act" href="#runtime-settings">查看运行状态</a>';
  } else if (savedStep && savedStep.status === 'draft') {
    heading = '已有未提交的商品草稿'; hint = '核对原草稿后再决定是否保存，不会自动公开。'; action = homeAction('继续核对草稿','resume',true);
  } else if (!official && !data.truncated) {
    heading = '三分钟开店'; hint = rows.length ? '测试品不能代替正式商品。请录入要出售的商品。' : '先说商品名和单价，库存不确定可以不填。'; action = homeTrial();
  } else if (CATALOG_CONNECT && !connection) {
    heading = '店铺连接待核对'; hint = '暂时无法读取原店连接，请先刷新，不要重复开店。'; action = '<button class="act" onclick="refresh()">刷新状态</button>';
  } else if (CATALOG_CONNECT && !card) {
    if (s.merchant_name_needs_update && s.merchant_name_editable && !connection.bindingId && !waitingForCatalogConfirmation(connection)) {
      heading = '设置店铺名称'; hint = '商品已保存在店内。先核对用于名片的显示名。'; action = '<button class="act primary" onclick="$(\'merchant-name-edit\').click()">填写店名</button>';
    } else {
      heading = '核对店铺与名片'; hint = '名片和商品分别确认。店铺连接后，再预览买家能看到的商品。'; action = '<a class="act primary" href="#store-connect">查看店铺与名片</a>';
    }
  } else if (CATALOG_CONNECT && !known) {
    heading = '目录展示待核对'; hint = '暂时无法核对公开记录，不代表商品已经下架。'; action = homeAction('核对商品状态','all',true);
  } else if (known && !active && fresh.length) {
    heading = '商品已保存，尚未公开'; hint = '核对公开资料后，再由你确认发布。'; action = homeAction('查看待公开商品','pending',true);
  } else if (!s.readiness || !s.readiness.ready) {
    heading = productReason(s) ? readyHint(productReason(s)) : '接待条件待核对'; action = homeAction('核对商品资料','all',true);
  } else {
    heading = active ? '店内经营' : '我的商品'; hint = '报价服务已就绪，买家能否搜到商品和收到回复需要单独验证。';
  }
  if (CATALOG_CONNECT && (!active || resume)) {
    guide = '<ol class="shop-steps" aria-label="开店进度"><li>1 · ' + (official ? '正式商品已保存' : data.truncated ? '商品待核对' : '录入正式商品') + '</li>' +
      '<li>2 · ' + (card ? '名片已发布' : '确认店铺与名片') + '</li><li>3 · ' + (active ? '已有公开商品' : known ? '确认商品公开' : '公开状态待核对') + '</li></ol>';
  }
  var tasks = [['expiry','已过期或 7 天内到期'],['emptyStock','无库存']].map(function(pair) {
    var n = rows.filter(function(p) { return homeFilterMatches(p,pair[0],at); }).length;
    return n ? homeAction(pair[1] + ' · ' + n + ' 件',pair[0]) : '';
  }).join('');
  var name = s.merchant_name && s.merchant_name !== DISPLAY_NAME_PLACEHOLDER && !s.merchant_name_needs_update ? esc(s.merchant_name) + ' · ' : '';
  return '<h2>' + name + heading + '</h2>' + guide + (hint ? '<p>' + esc(hint) + '</p>' : '') + action +
    (rows.length ? '<p>' + (data.truncated ? '仅统计已加载的 ' : '本店 ') + rows.length + ' 件商品' +
      (CATALOG_CONNECT ? ' · ' + (known ? '目录展示 ' + active + ' 件' : '目录展示待核对') : '') + '</p>' +
      '<div class="row">' + tasks + homeAction('管理商品','all') +
      (resume || publicationBusy || savedStep ? '' : homeAction('添加商品','add')) + '</div>' : '') +
    (official ? staffForm(rows) : '');
}
function managerFigures(report,overview) {
  var metrics = report && report.metrics || {}, approvals = overview && overview.approvals;
  var date = report && report.window && report.window.basis === 'UTC' && report.window.since;
  function count(n) { return Number.isSafeInteger(n) && n >= 0 ? String(n) : '待核对'; }
  function metric(key) { var m = metrics[key]; return count(date && m && m.available === true ? m.value : null); }
  var pending = count(approvals && approvals.observable === true ? approvals.pending : null);
  return '<div class="manager-counts"><button onclick="REP_PERIOD=\'day\';goToPage(\'reports\')">询价买家<strong>' + metric('inquiry_buyers') + '</strong></button>' +
    '<button onclick="goToPage(\'negotiations\')">询价次数<strong>' + metric('inquiry_events') + '</strong></button>' +
    '<button onclick="goToPage(\'approvals\')">当前待审批<strong>' + pending + '</strong></button></div>' +
    '<p class="muted">' + (date ? esc(date) + '（UTC，北京时间 08:00 起）' : '当日统计待核对') + '。询价含询报单，按买家身份去重计人数，不含本店登记的测试询价。待审批为当前操作数。</p>';
}
function mountManager(sequence,s) {
  var box = $('manager-home'), figures = $('manager-figures'), connection = catalogConnectionState;
  if (!ownerDesk() || !box || !s) return;
  function active() { return sequence === viewSequence && current === 'status' && ownerDesk() && box === $('manager-home'); }
  Promise.all([call('GET','/reports?period=day').catch(function(){return null;}),call('GET','/overview').catch(function(){return null;})]).then(function(pair) {
    if (active() && figures) figures.innerHTML = managerFigures(pair[0],pair[1]);
  });
  Promise.all([productPages(sequence),CATALOG_CONNECT && connection && connection.published ? fetchPublicationStatus() : {known:false}]).then(function(pair) {
    if (!active() || !pair[0]) return;
    if (pair[1].known && pair[1].scopeId) selectPublicationScope(pair[1].scopeId,false);
    box.innerHTML = storeGuide(s,pair[0],pair[1],connection);
  }).catch(function() {
    if (active()) box.innerHTML = '<h2>店内商品待核对</h2><p>暂时无法读取商品，未按空店处理。</p>' + homeAction('查看商品','all');
  });
}
var managerRuntime = null;

var staffScenarios = [
  ['price','单件核价'],['bulk','批量采购'],['bargain','买家还价'],['stock','超库存采购'],
  ['delivery','承诺交期'],['knowledge','商品问答'],['escalation','超权限转人工'],['privacy','敏感信息']
];
function staffForm(rows) {
  var options = rows.filter(function(p) { return !p.test; }).map(function(p) {
    return '<option value="' + esc(p.sku) + '">' + esc(p.title) + ' · ' + esc(p.sku) + '</option>';
  }).join('');
  if (!ownerDesk() || !options) return '';
  return '<form id="staff-form" class="staff-form" onsubmit="event.preventDefault();checkStaff(this)" oninput="clearStaff(this)">' +
    '<h3>AI 店员体检</h3><p>用店内资料和报价规则演练 8 个场景。不调用模型，不发送询价，不创建审批。</p>' +
    '<div class="row"><label>体检商品<select name="sku">' + options + '</select></label>' +
    '<label>模拟采购数量<input name="quantity" type="number" min="1" max="1000000" step="1" value="12" required></label>' +
    '<button class="act" type="submit">开始体检</button></div><div role="status" aria-live="polite" id="staff-result"></div></form>';
}
function openStaff(index) {
  if (!ownerDesk() || current !== 'products') return;
  var p = productRows[index], box = $('staff-panel');
  if (!box || !p || p.test) return;
  box.innerHTML = staffForm([p]);
  box.scrollIntoView({block:'nearest'});
  $('staff-form').elements.quantity.focus();
}
function clearStaff(form) {
  form.activeCheck = null;
  form.querySelector('button[type=submit]').disabled = false;
  $('staff-result').textContent = '';
}
function staffResults(r, sku, quantity) {
  var labels = {pass:'演练通过',attention:'需处理',unknown:'未验证'};
  if (!r || r.sku !== sku || r.quantity !== quantity || typeof r.title !== 'string' || !r.title.trim() ||
      typeof r.checked_at !== 'string' || !Number.isFinite(Date.parse(r.checked_at)) ||
      !Array.isArray(r.checks) || r.checks.length !== staffScenarios.length) throw new Error('体检结果不匹配');
  var counts = {pass:0,attention:0,unknown:0};
  var rows = staffScenarios.map(function(scene,i) {
    var item = r.checks[i];
    if (!item || item.id !== scene[0] || typeof item.status !== 'string' || !Object.hasOwn(labels,item.status) || typeof item.detail !== 'string' || !item.detail.trim()) throw new Error('场景未核实');
    counts[item.status]++;
    return '<li><strong>' + scene[1] + ' · ' + labels[item.status] + '</strong><br>' + esc(item.detail) + '</li>';
  });
  return '<p><strong>演练通过 ' + counts.pass + ' 项 · 需处理 ' + counts.attention + ' 项 · 未验证 ' + counts.unknown + ' 项</strong></p>' +
    '<p class="muted">' + esc(r.title) + ' · ' + esc(productTime(Date.parse(r.checked_at))) + '。仅限本次规则演练，不代表真实买家收到的回复。</p>' +
    '<ol>' + rows.join('') + '</ol><div class="row">' + (current === 'status' ? homeAction('核对商品资料','all') : '') +
    '<button type="button" class="act" onclick="goToPage(\'policy\')">查看报价规则</button></div>' +
    '<p class="muted">如需核对真实单价回复，请在「我的商品」打开买家视角，另行确认测试询价。</p>';
}
async function checkStaff(form) {
  if (!ownerDesk() || form.activeCheck || form !== $('staff-form')) return;
  var sku = form.elements.sku.value, quantity = Number(form.elements.quantity.value), result = $('staff-result');
  if (!sku || !validTrialQuantity(quantity)) { result.textContent = '请选择商品并填写 1 至 1000000 的整数数量。'; return; }
  var seq = viewSequence, owner = guideOwner, scope = guideScope, token = {}, button = form.querySelector('button[type=submit]');
  function active() {
    return ownerDesk() && seq === viewSequence && owner === guideOwner && scope === guideScope && form === $('staff-form') &&
      form.activeCheck === token && sku === form.elements.sku.value && quantity === Number(form.elements.quantity.value);
  }
  form.activeCheck = token; button.disabled = true; result.textContent = '正在核对店内资料和规则…';
  try {
    var r = await call('POST','/staff-check',{sku:sku,quantity:quantity});
    if (active()) result.innerHTML = staffResults(r,sku,quantity);
  } catch (_) {
    if (active()) result.textContent = '暂时无法核实体检结果。请刷新，确认店铺、商品和接待状态后重试。';
  } finally {
    if (form.activeCheck === token) { form.activeCheck = null; button.disabled = false; }
  }
}
`;

const firstProductScript = String.raw`
// The workbench is a single, server-rendered document. Only opaque draft
// references and the last selected SKU survive reload, never codes or prices.
var guideScope = "", nextProduct = "", resumeDraft = "", pendingTable = null;
var guideOwner = "", lastCheck = null, checkBusy = Object.create(null);
var publicationReceipts = [], publicationRepair = false, awaitingPublicationRead = false;
var pendingProduct = null, savedStep = null, transferred = null, trialShop = "", transferredQuantity;
// Keep only a correlation id across login. No product or credential travels in a link.
function captureTrialId() {
  try {
    if (!window.opener || !FILE_PRODUCTS || WEIXIN_ONLY) return "";
    var m = /^#kiwi-trial=([a-f0-9-]{36})$/.exec(window.location.hash);
    if (m) {
      sessionStorage.setItem("kiwi-trial-id", m[1]);
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    return sessionStorage.getItem("kiwi-trial-id") || "";
  } catch (_) { return ""; }
}
var trialId = captureTrialId();
function receiveTrial() {
  if (!trialId || ROLE !== "owner" || !window.opener || !FILE_PRODUCTS || WEIXIN_ONLY) return;
  var sender = window.opener, until = Date.now() + 60000;
  function stop() {
    window.removeEventListener("message", receive);
    try { sessionStorage.removeItem("kiwi-trial-id"); } catch (_) {}
  }
  function receive(event) {
    var data = event.data;
    if (event.source !== sender || event.origin !== "null" || !data || data.type !== "kiwi-trial" ||
        data.id !== trialId || !Number.isFinite(data.expires) || data.expires <= Date.now() ||
        data.expires > Date.now() + 3600000 || Date.now() > until ||
        typeof data.shop !== "string" || data.shop.length > 80 || /[\r\n\t]/.test(data.shop) ||
        typeof data.paste !== "string" || data.paste.length > 2048) return;
    var lines = data.paste.split("\n");
    if (lines.length !== 2 || !/^商品名\t单价(?:\t币种)?(?:\t单位)?(?:\t类目)?$/.test(lines[0]) ||
        lines[0].split("\t").length !== lines[1].split("\t").length || /[\r\u0000]/.test(data.paste)) return;
    stop();
    // The only messages back to a local file are non-sensitive correlation acknowledgments.
    sender.postMessage({type:"kiwi-trial-view", id:trialId},"*");
    trialShop = data.shop;
    transferredQuantity = data.quantity === undefined ? undefined : validTrialQuantity(data.quantity) ? data.quantity : null;
    transferred = data.paste;
    openProducts();
  }
  window.addEventListener("message", receive);
  window.setTimeout(stop, 60000);
  sender.postMessage({type:"kiwi-trial-ready", id:trialId},"*");
}
function showProductCandidate(sequence) {
  if (transferred && $("try-input")) {
    var field = $("try-input");
    $("try-item").open = true;
    field.value = transferred;
    transferred = null;
    field.focus();
    bar("已带入试算资料，请核对商品和店铺。尚未保存或发布。");
    trialImport(false, transferredQuantity);
    transferredQuantity = undefined;
    return true;
  }
  if (!savedStep || savedStep.status !== "draft" || resumeDraft || publicationBusy || publicationDraft) return false;
  if (!pendingProduct || pendingProduct.draft_id !== savedStep.draft_id) {
    savedStep = null;
    bar("原草稿对应的商品表或任务已变化。请核对本店最新商品后再导入。",true);
    return true;
  }
  var pending = pendingProduct;
  pendingProduct = null;
  savedStep = null;
  invalidateImportPreview();
  guidedImport({ok:true,table:pending.table,report:{defaulted_fields:[]}, source_digest:pending.source_digest},
    {sequence:importPreviewSequence,view:sequence,filename:"原店未提交的草稿",trial:true});
  bar("已找回上次的商品草稿，请重新核对。未提交保存。");
  return true;
}
function rememberStep(kind, value) {
  if (kind === "sku") nextProduct = value;
  if (kind === "publication") resumeDraft = value;
  if (!guideScope) return;
  try {
    if (value) sessionStorage.setItem(guideScope + kind, value);
    else sessionStorage.removeItem(guideScope + kind);
  } catch (_) {}
}
function stepOwner(session) {
  return session && typeof session.merchant_id === "string" && session.merchant_id &&
    typeof session.actor_id === "string" && session.actor_id ? JSON.stringify([session.merchant_id,session.actor_id]) : "";
}
function loadSteps(session) {
  if (!FILE_PRODUCTS || ROLE !== "owner" || WEIXIN_ONLY) return;
  guideOwner = stepOwner(session);
  // A committed first_product identifies a local import, not the current binding.
  savedStep = session.first_product && session.first_product.status === "draft" ? session.first_product : null;
}
function selectPublicationScope(scopeId, reload) {
  // Never consult old merchant-only keys. Legacy servers allow in-page actions
  // but cannot establish which binding a saved step belongs to after reload.
  var scope = guideOwner && typeof scopeId === "string" && scopeId.trim()
    ? "kiwi-first:v2:" + guideOwner + ":" + JSON.stringify(scopeId) + ":" : "";
  if (scope === guideScope && (scope || !reload)) return;
  if (scope !== guideScope) {
    productPicks.clear();
    productQuery = "";
    productFilter = "all";
    if ($("buyer-experience")) $("buyer-experience").textContent = "";
    if ($("staff-panel")) $("staff-panel").textContent = "";
    if (guideScope) {
      productEdit = null;
      invalidateImportPreview();
    }
  }
  awaitingPublicationRead = false;
  guideScope = scope;
  nextProduct = resumeDraft = publicationResult = "";
  publicationDraft = lastCheck = null;
  publicationReceipts = [];
  publicationRepair = false;
  if (!scope) return;
  try {
    nextProduct = sessionStorage.getItem(scope + "sku") || "";
    resumeDraft = sessionStorage.getItem(scope + "publication") || "";
    var checked = JSON.parse(sessionStorage.getItem(scope + "check") || "null");
    if (checked && /^flp_[a-z0-9]+_[0-9a-f]{12}$/.test(checked.id) && Array.isArray(checked.skus) &&
        checked.skus.length && checked.skus.every(function(s) { return typeof s === "string" && s; })) lastCheck = checked;
  } catch (_) {}
}
function goToPage(name, task) {
  var tabs = document.querySelectorAll("#tabs button");
  Array.prototype.forEach.call(tabs, function(b) {
    var selected = b.getAttribute("data-v") === name;
    b.className = selected ? "on" : "";
    if (selected) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  current = name;
  refresh(task);
}
function openProducts(task) { goToPage("products",task); }
function openStore() { goToPage("status"); }
function productReason(s) {
  var readiness = s.readiness || {}, checks = readiness.failed_checks || [];
  return readiness.product_reason || (checks.indexOf("PRODUCTS_NOT_CONFIGURED") >= 0
    ? "PRODUCTS_NOT_CONFIGURED" : checks.indexOf("products") >= 0 ? "PRODUCTS_UNAVAILABLE" : "");
}
function readyHint(reason) {
  var messages = {
    PRODUCTS_NOT_CONFIGURED:"请添加第一件商品",
    PRODUCT_TEST_ONLY:"店里只有测试品，请添加正式商品",
    CATALOG_BINDING_REQUIRED:"商品已保存，请确认店铺归属和公开资料",
    PRODUCT_EXPIRED:"报价已过期，请更新商品有效期",
    PRODUCT_PAUSED:"商品已暂停，请核实在售状态",
    PRODUCT_TABLE_INVALID:"商品资料未通过校验，请检查商品表",
    PRODUCT_TABLE_ERROR:"商品表暂时无法读取，请稍后重试"
  };
  return messages[reason] || "商品状态待核验，请查看商品列表";
}
// Only a popup created by an owner gesture at the canonical portal can request
// one proof. The normal noreferrer link remains available in every other case.
var cancelHandoff = null;
function attachHandoff(link, url, sequence) {
  if (!link || !link.addEventListener || typeof window === "undefined" || !window.open ||
      !WORKBUDDY_ACCESS || url.origin !== "https://catalog.kiwi.harrylabsj.com" ||
      url.search || url.hash || !/^\/portal\/connect\/enr_[a-zA-Z0-9_-]{10,90}$/.test(url.pathname)) return;
  var id = url.pathname.split("/").pop();
  link.addEventListener("click", function(e) {
    if (sequence !== viewSequence || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (cancelHandoff) cancelHandoff();
    var popup;
    try { popup = window.open(url.href, "_blank"); } catch (_) { return; }
    if (!popup) return;
    e.preventDefault();
    var pending = false, alive = true, timer;
    function stop() {
      alive = false; clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    }
    async function onMessage(event) {
      var msg = event.data;
      if (!alive || event.source !== popup || event.origin !== url.origin || sequence !== viewSequence ||
          !msg || msg.enrollment_id !== id) return;
      if (msg.type === "kiwi-store-confirmed") { stop(); if (wakeStore) wakeStore(); else refresh(); return; }
      if (pending || msg.type !== "kiwi-owner-challenge" || typeof msg.challenge !== "string" || msg.challenge.length > 200) return;
      pending = true;
      try {
        var payload = await call("POST", "/catalog/connect/owner-proof", {enrollment_id:id,challenge:msg.challenge});
        if (alive && sequence === viewSequence && !popup.closed) {
          popup.postMessage({type:"kiwi-owner-proof",enrollment_id:id,challenge:msg.challenge,proof:payload.proof}, url.origin);
        }
      } catch (_) { /* Manual confirmation is always available. */ }
      finally { pending = false; }
    }
    window.addEventListener("message", onMessage);
    timer = setTimeout(stop, 10 * 60000);
    cancelHandoff = stop;
  });
}
// Poll only a pending request. Never restart deployment, pairing or publication
// from a read callback. Invalidate every event and response on navigation.
var cancelWatch = null, wakeStore = null;
function watchStore(sequence, state) {
  if (!state || state.published || !(waitingForCatalogConfirmation(state) ||
      state.status === "authorized" || state.status === "bound")) return;
  var timer, busy = false, stopped = false, last = 0, until = Date.now() + 11 * 60000;
  function stop() {
    stopped = true; clearTimeout(timer);
    if (wakeStore === resume) wakeStore = null;
    if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("focus", resume);
    if (document.removeEventListener) document.removeEventListener("visibilitychange", resume);
  }
  function active() { return !stopped && sequence === viewSequence && current === "status"; }
  function message(text) { var p = $("store-progress"); if (p && active()) p.textContent = text; }
  function schedule() {
    clearTimeout(timer);
    if (!active() || document.hidden) return;
    timer = setTimeout(poll, last ? Math.max(0, 5000 - (Date.now() - last)) : 5000);
    if (timer && timer.unref) timer.unref();
  }
  function resume() {
    if (document.hidden) { clearTimeout(timer); return; }
    if (active() && !busy) { if (Date.now() - last >= 5000) poll(); else schedule(); }
  }
  async function poll() {
    if (!active() || busy || document.hidden) return;
    if (Date.now() >= until) { message("连接状态待核验，请刷新状态。已保存的商品会保留。"); stop(); return; }
    clearTimeout(timer); busy = true; last = Date.now();
    try {
      var result = await call("GET", "/catalog/connect");
      if (!active() || document.hidden) return;
      if (result.published || ["expired","blocked","revoked","paused","idle"].indexOf(result.status) >= 0) {
        stop();
        if (result.published || result.status === "expired") {
          catalogBeginKey = "";
          try { sessionStorage.removeItem("kiwi-catalog-connect-key"); } catch (_) {}
        }
        if (result.published && (nextProduct || resumeDraft)) openProducts();
        else refresh();
        return;
      }
      if (!waitingForCatalogConfirmation(result)) {
        var pair = $("catalog-pairing");
        if (pair) pair.textContent = "店铺已确认，正在发布名片…";
      }
      message(result.errorCode ? "连接暂未完成，正在自动复核。" : catalogStatusText(result) + "，稍后自动更新。");
    } catch (_) { message("暂时无法核验连接，稍后自动重试。"); }
    finally { busy = false; schedule(); }
  }
  cancelWatch = stop; wakeStore = resume;
  if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("focus", resume);
  if (document.addEventListener) document.addEventListener("visibilitychange", resume);
  schedule();
}
function trialControls(empty) {
  if (!FILE_PRODUCTS || ROLE !== "owner") return "";
  return '<details class="first-step" id="try-item"' + (empty ? ' open' : '') +
    '><summary>说一件商品</summary><p>只做试算，不会自动保存或公开。也可粘贴带表头的商品表。</p>' +
    '<label for="try-input">你卖什么？每件多少钱？</label><textarea id="try-input" rows="2" maxlength="200000" placeholder="我卖得力中性笔，每支 2.50 元" oninput="invalidateImportPreview()"></textarea>' +
    '<div class="row"><button class="act primary" type="button" onclick="trialImport()">试算报价</button>' +
    '<button class="act" type="button" onclick="manualTrial()">直接填写</button></div></details>';
}
function csvCell(text) { return '"' + String(text).replace(/"/g, '""') + '"'; }
function checkTrialText(raw) {
  if (/成本|底价|进价|采购价|密码|密钥|令牌|配对码|美元|港币|欧元|[$€]|(?:USD|HKD|EUR)\b/i.test(raw)) {
    throw new Error("请仅填写商品名称和人民币售价。其他币种请用带币种列的商品表。");
  }
}
function trialCsv(text) {
  var raw = text.trim();
  if (/[\n\r]/.test(raw)) {
    if (!raw.includes("\t")) return raw;
    return raw.split(/\r?\n/).map(function(line) { return line.split("\t").map(csvCell).join(","); }).join("\n");
  }
  checkTrialText(raw);
  if (raw.length > 256) throw new Error("一句话太长，请直接填写商品资料。");
  raw = raw.replace(/[。.]$/, '').replace(/[，,]\s*帮我开一家\s*(?:AI\s*)?店铺$/i,'').trim();
  var category = /^我是做([一-鿿A-Za-z]{1,24})的[，,]\s*(?:我卖|卖)/.exec(raw);
  raw = category ? raw.slice(category[0].length).trim() : raw.replace(/^(?:我卖|我销售|商品名[：:])/, '').trim();
  var stock = /[，,]\s*库存\s*[：:]?\s*(\d+)\s*([一-鿿A-Za-z]{1,8})?$/.exec(raw);
  if (stock) raw = raw.slice(0,stock.index).trim();
  if (/库存/.test(raw)) throw new Error('请分开填写单价和库存，库存只填非负整数。');
  // Match the entire trailing numeric token before treating commas as punctuation.
  var match = /([0-9][0-9,.]*)\s*(?:元(?:\s*(?:[／/]|一)\s*([一-鿿A-Za-z]{1,8}))?)?$/.exec(raw);
  var invalid = "没看准商品单价或计价单位，请直接填写。";
  if (!match || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(match[1])) throw new Error(invalid);
  var prefix = raw.slice(0,match.index);
  var marker = /(?:每([一-鿿A-Za-z]{1,8})|售价|单价|价格)\s*[：:]?\s*[￥¥]?\s*$/.exec(prefix);
  var unit = match[2] || (marker && marker[1]);
  if (marker && marker[1] && match[2] && marker[1] !== match[2]) throw new Error(invalid);
  if (!marker && !unit && !/[，,\s￥¥]$/.test(prefix)) throw new Error(invalid);
  var title = (marker ? prefix.slice(0,marker.index) : prefix.replace(/[￥¥]\s*$/, "")).replace(/[，,\s]+$/, "");
  if (!title || /[￥¥]|\d\s*元|[.+\-−／/]$|\d\s*[,，]\s*\d|\d+\s*(?:支|个|件|盒|包|箱|台|瓶|本)\s*$/.test(title) ||
      (!marker && /[0-9０-９]$/.test(title)) || /[0-9０-９][，\s]+$/.test(prefix)) throw new Error(invalid);
  var price = match[1].replace(/,/g, "");
  if (stock && (!Number.isSafeInteger(Number(stock[1])) || (stock[2] && stock[2] !== unit))) {
    throw new Error('请核对库存数量，计价单位和库存单位必须一致。');
  }
  if (category || stock) {
    var columns = ['商品名','单价'], values = [title,price];
    if (unit) { columns.push('单位'); values.push(unit); }
    if (category) { columns.push('类目'); values.push(category[1]); }
    if (stock) { columns.push('库存'); values.push(stock[1]); }
    return columns.join(',') + "\n" + values.map(csvCell).join(',');
  }
  return unit ? "商品名,单价,单位,币种\n" + [title, price, unit, "CNY"].map(csvCell).join(",")
    : "商品名,单价\n" + [title,price].map(csvCell).join(",");
}
function manualTrial(message) {
  invalidateImportPreview();
  $("presult").innerHTML = '<section class="first-step"><p>' + esc(message || "填写商品和每个单位的人民币售价。") + '</p>' +
    '<div class="product-edit-grid"><label>商品名称<input id="manual-title" maxlength="120"></label>' +
    '<label>单价（元）<input id="manual-price" inputmode="decimal" placeholder="例如 1200.00"></label>' +
    '<label>计价单位<input id="manual-unit" placeholder="例如 支、盒、台" maxlength="40"></label></div>' +
    '<button class="act primary" type="button" onclick="trialImport(true)">试算报价</button><p role="alert" id="manual-error"></p></section>';
  var target = $(message ? "manual-price" : "manual-title");
  if (target.focus) target.focus();
}
function parseTrialPrice(raw) {
  if (!/^\d{1,11}(?:\.\d{1,2})?$/.test(raw)) throw new Error("请填写单价，最多两位小数，不含单位和分隔符。");
  return Number(raw);
}
async function trialImport(manual, quantity) {
  var text;
  try {
    if (manual) {
      var title = $("manual-title").value.trim(), unit = $("manual-unit").value.trim();
      var price = parseTrialPrice($("manual-price").value.trim());
      checkTrialText(title + " " + unit);
      if (!title || !unit) throw new Error("请填写商品名称和计价单位。");
      text = "商品名,单价,单位,币种\n" + [title,price,unit,"CNY"].map(csvCell).join(",");
    } else text = trialCsv($("try-input").value);
  } catch (e) {
    if (manual) $("manual-error").textContent = e.message;
    else manualTrial(e.message);
    return;
  }
  invalidateImportPreview();
  var attempt = { sequence: importPreviewSequence, view: viewSequence, filename: "", trial: true, quantity:quantity };
  try {
    var result = await sendUpload("csv", text, true);
    if (importPreviewActive(attempt)) return guidedImport(result, attempt);
  } catch (e) { if (importPreviewActive(attempt)) $("presult").textContent = e.message; }
}
function validTrialQuantity(q) { return Number.isSafeInteger(q) && q > 0 && q <= 1000000; }
function trialQuote(p, qty) {
  if (qty === undefined) qty = 100;
  var price = String(p.price);
  if (!validTrialQuantity(qty) || !/^\d{1,11}(?:\.\d{1,2})?$/.test(price)) return "请核对金额和数量（1 至 1000000 的整数）。";
  var parts = price.split(".");
  var total = (BigInt(parts[0]) * 100n + BigInt((parts[1] || "").padEnd(2,"0"))) * BigInt(qty);
  var label = p.currency === "CNY" ? "元" : " " + p.currency;
  var pending = p.stock == null ? "库存和交期待确认。" : p.stock < qty ? "现有库存不足，需店主确认。" : "交期待店主确认。";
  if (p.moq > qty) pending += "未达到起订量，需重新核价。";
  return "模拟询价 · " + p.title + "，" + qty + " " + p.unit + " 按单价合计 " +
    String(total/100n) + "." + String(total%100n).padStart(2,"0") + label + "，运费另计。" + pending + " 尚未向买家报价。";
}
function renderBuyerEstimate(index) {
  var p = productRows[index];
  if (!p || p.price == null || !p.currency || !p.price_unit) return "";
  return '<details class="first-step"><summary>模拟购买试算 · 不发送询价</summary>' +
    '<label>示例数量（' + esc(p.price_unit) + '）<input type="number" min="1" max="1000000" step="1" value="100" oninput="updateEstimate(this,' + index + ')"></label>' +
    '<p aria-live="polite">' + esc(estimateFor(p,100)) + '</p></details>';
}
function estimateFor(p, quantity) {
  return trialQuote({title:p.title,price:p.price,currency:p.currency,unit:p.price_unit,stock:p.stock,moq:p.min_order_qty},quantity);
}
function updateEstimate(input,index) {
  var p = productRows[index];
  input.closest("details").querySelector("p").textContent = p ? estimateFor(p,Number(input.value)) : "请重新核对商品。";
}
function guidedImport(result, attempt) {
  if (!result.ok) { renderParseErrors(result); return; }
  var rows = result.table.products || [], fields = (result.report || {}).defaulted_fields || [];
  attempt.sourceDigest = result.source_digest;
  if ((!attempt.trial || !rows.length) && !fields.some(function(k) { return ["sku","currency","unit","valid_until"].includes(k); })) {
    return submitImportTable(result.table, result.report, attempt);
  }
  var editable = !!attempt.trial && rows.length === 1;
  pendingTable = { result: result, attempt: attempt, editable: editable };
  var first = rows[0];
  var input = function(field, title, type, initial, limit) {
    if (rows.length > 1 && fields.indexOf(field) === -1) return "";
    return '<label>' + title + '<input id="guide-' + field + '" type="' + type + '" maxlength="' +
      limit + '" value="' + esc(initial) + '"></label>';
  };
  $("presult").innerHTML = '<section class="first-step"><h3>核对商品草稿 · ' + rows.length + ' 件</h3>' +
    (trialShop ? '<p>草稿店名建议为「' + esc(trialShop) + '」。请核对当前店铺，已有名片保持原样。</p>' : '') +
    (editable ? '' : '<p>' + esc(trialQuote(first)) + '</p>') +
    (rows.length > 1 ? '<p>试算只展示首行。以下补充项应用到全部缺列的商品。</p>' : '') +
    '<div class="product-edit-grid" oninput="updateTrialCard()">' +
    (editable ? input("title","商品名称","text",first.title,120) + input("price","商品单价","text",first.price,14) : '') +
    input("category","商品类目（发布前填写）","text",first.category || "",120) +
    (editable ? input("stock","库存（未知请留空）","text",first.stock == null ? "" : first.stock,16) : '') +
    input("currency","币种","text",first.currency,3) + input("unit","计价单位","text",first.unit,40) +
    input("valid_until","报价有效期至（UTC）","date",first.valid_until.slice(0,10),10) + '</div>' +
    (editable ? trialQuantityControls(attempt.quantity) : '') +
    '<p class="muted">未提供编号时按名称生成。请核对币种、计价单位和有效期。库存留空表示待确认。</p>' +
    '<p role="alert" id="guide-error"></p><button class="act primary" id="guide-review" onclick="reviewGuided()">核对导入明细</button></section>';
  if (editable) updateTrialCard();
}
function trialQuantityControls(quantity) {
  var qty = quantity === undefined ? 100 : quantity;
  return '<div class="row"><label>' + (quantity === undefined ? "示例数量" : "试算数量") +
    ' <input id="guide-quantity" type="number" min="1" max="1000000" value="' + (validTrialQuantity(qty) ? qty : '') + '" oninput="updateTrialCard()"></label>' +
    [1,10,100].map(function(n){ return '<button type="button" class="act" onclick="updateTrialCard(' + n + ')">' + n + '</button>'; }).join("") +
    '</div><p id="guide-quote" aria-live="polite"></p><p class="muted">仅试算，数量不写入库存或商品资料。</p>';
}
function trialCardValues() {
  var p = Object.assign({},pendingTable.result.table.products[0]);
  p.title = $("guide-title").value.trim();
  p.unit = $("guide-unit").value.trim();
  p.currency = $("guide-currency").value.trim().toUpperCase();
  var qty = Number($("guide-quantity").value);
  p.price = parseTrialPrice($("guide-price").value.trim());
  var stock = $("guide-stock").value.trim();
  if (!stock) delete p.stock;
  else if (/^\d+$/.test(stock) && Number.isSafeInteger(Number(stock))) p.stock = Number(stock);
  else throw new Error('库存请填写非负整数，暂不确定请留空。');
  if (!p.title || !p.unit || !/^[A-Z]{3}$/.test(p.currency)) throw new Error("请核对商品名称、计价单位和币种。");
  checkTrialText(p.title + " " + p.unit + " " + $("guide-category").value);
  if (!validTrialQuantity(qty)) throw new Error("请填写试算数量（1 至 1000000 的整数）。");
  return {product:p, quantity:qty};
}
function updateTrialCard(quantity) {
  if (!pendingTable || !pendingTable.editable) return;
  if (quantity !== undefined) $("guide-quantity").value = String(quantity);
  pendingTable.attempt.sequence = ++importPreviewSequence;
  pendingImport = null;
  $("guide-quote").textContent = "";
  $("guide-error").textContent = "";
  try {
    var values = trialCardValues();
    $("guide-quote").textContent = trialQuote(values.product,values.quantity);
  } catch (error) { $("guide-error").textContent = error.message; }
}
async function reviewGuided() {
  var pending = pendingTable;
  if (!pending || pending.busy || !importPreviewActive(pending.attempt)) return;
  var r = pending.result, attempt = Object.assign({},pending.attempt);
  var edited;
  if (pending.editable) {
    try { edited = trialCardValues().product; }
    catch (e) { $("guide-error").textContent = e.message; return; }
  }
  var rows = r.table.products.map(function(p) {
    var copy = edited || Object.assign({}, p);
    ["category","currency","unit","valid_until"].forEach(function(k) {
      if (r.table.products.length > 1 && r.report.defaulted_fields.indexOf(k) < 0) return;
      var input = $("guide-" + k);
      if (!input) return;
      var value = input.value.trim();
      if (k === "valid_until" && value === p.valid_until.slice(0,10)) return;
      if (k === "valid_until" && value) value += "T23:59:59.000Z";
      if (k === "currency") value = value.toUpperCase();
      if (k === "category" && !value) delete copy.category;
      else copy[k] = value;
    });
    return copy;
  });
  if (rows.some(function(p) { return !p.unit || !/^[A-Z]{3}$/.test(p.currency) || !p.valid_until; })) {
    bar("请核对币种、单位和报价有效期", true); return;
  }
  pending.busy = true;
  var button = $("guide-review");
  if (button) button.disabled = true;
  try {
    // The server derives suggested SKUs from the name and checks collisions against the original store.
    if (edited && edited.title !== r.table.products[0].title && r.report.defaulted_fields.includes("sku")) {
      var text = "商品名,单价,单位,币种\n" + [edited.title,edited.price,edited.unit,edited.currency].map(csvCell).join(",");
      var fresh = await sendUpload("csv",text,true);
      if (!importPreviewActive(attempt)) return;
      if (!fresh.ok) throw new Error(fresh.errors[0].message);
      if (fresh.source_digest !== attempt.sourceDigest) throw new Error("商品表已变化，请重新试算。");
      rows[0].sku = fresh.table.products[0].sku;
    }
    await submitImportTable(Object.assign({},r.table,{products:rows}), r.report, attempt);
  } catch (e) {
    if (importPreviewActive(attempt)) $("guide-error").textContent = e.message;
  } finally {
    pending.busy = false;
    if (button) button.disabled = false;
  }
}
function reviewCard(sku,title,fields) {
  return '<article class="product-review"><strong>' + esc(title) + '</strong><dl>' +
    fields.map(function(pair) { return '<dt>' + esc(pair[0]) + '</dt><dd>' + productValue(pair[1]) + '</dd>'; }).join('') +
    '</dl><details><summary>查看商品编号</summary>' + esc(sku) + '</details></article>';
}
function reviewShop() {
  var who = $("who");
  return who && who.textContent ? '<p>当前店铺：' + esc(who.textContent) + '</p>' : '';
}
function importDetails(table) {
  var rows = table.products || [];
  return reviewShop() + '<details' + (rows.length === 1 ? ' open' : '') + '><summary>核对本次保存的 ' + rows.length +
    ' 件商品</summary>' + rows.map(function(p) {
      var until = Date.parse(p.valid_until);
      return reviewCard(p.sku,p.title,[['单价',productMoney(p.price,p.currency) + ' / ' + p.unit],
        ['类目',p.category || '发布前补充'],['库存',p.stock == null ? '未知' : p.stock + ' ' + p.unit],
        ['有效期',Number.isFinite(until) ? productTime(until) : p.valid_until]]);
    }).join('') + '</details>';
}

function listingSlots(slots) {
  if (!slots || !Number.isSafeInteger(slots.total) || !Number.isSafeInteger(slots.used) ||
      slots.used < 0 || slots.total < 0 || typeof slots.enabled !== "boolean") return "发布名额待核验。";
  if (!slots.enabled) return "新增发布已暂停，请在商家后台核对。";
  var free = Math.max(0, slots.total - slots.used);
  return "全店共用 " + slots.total + " 个名额，已用 " + slots.used + " 个，剩余 " + free + " 个。" +
    (free === 0 ? "新增商品需先释放名额或联系运营调整。" : "");
}
function viewRecentPublication(preview) {
  var ref = preview ? productPublication.pendingPreview : productPublication.recentDraft;
  if (publicationBusy || publicationDraft || resumeDraft || !ref) return;
  rememberStep("publication", ref);
  return restorePublication(viewSequence);
}
function singleStep(list, pub) {
  if (!pub.canPublish || !list.length || publicationDraft || resumeDraft) return "";
  var i = list.findIndex(function(p) { return p.sku === nextProduct; });
  if (i < 0 && list.length === 1) i = 0;
  if (i < 0) return "";
  var p = list[i];
  if (!pub.known) return '<section class="first-step"><h3>' + esc(p.title) +
    '已保存</h3><p>请先确认店铺与名片，再单独确认商品。已开通的店铺可重新核对发布状态。</p>' +
    '<button class="act primary" onclick="openStore()">查看店铺与名片</button></section>';
  if (pub.published[p.sku]) return "";
  if (p.test || p.status === "paused" || Date.parse(p.valid_until) <= Date.now()) {
    var reason = p.test ? "测试品不能公开，请添加正式商品" :
      p.status === "paused" ? "商品已暂停，请先核实在售状态" : "报价已过期，请先更新有效期";
    return '<p>' + esc(p.title) + ' · ' + reason + '。</p>';
  }
  return '<section class="first-step"><h3>首件发布 · ' + esc(p.title) + '</h3>' +
    (p.category ? '<button class="act primary" onclick="publishOne(' + i + ')">只预览这 1 件</button>' :
      '<p>首次发布还缺类目。</p><button class="act primary" onclick="editProduct(' + i + ')">补充类目</button>') + '</section>';
}
function publishOne(index) {
  var p = productRows[index], pub = productPublication;
  if (!p || !pub.canPublish || publicationBusy || publicationDraft || resumeDraft || productEdit) return;
  if (!pub.known) { bar("请先核对店铺连接和发布状态。",true); return; }
  var status = String(pub.published[p.sku] || "").toLowerCase();
  var repair = pub.repairs && pub.repairs[p.sku] === true;
  if (!repair && status && status !== "active") { bar("商品已暂停或撤回，请先在网关核对。", true); return; }
  if (p.test || ((!status || repair) && (p.status === "paused" || Date.parse(p.valid_until) <= Date.now()))) {
    bar("测试品、已过期或暂停的商品不能首次发布。",true); return;
  }
  var category = p.category || (pub.categories || {})[p.sku];
  if (!category) { bar("请先填写商品类目", true); return editProduct(index); }
  var selection = {sku:p.sku,category:category};
  if (repair) {
    if (!window.confirm("确认已修正商品「" + p.sku + "」的公开资料？将单独预览，确认重新发布后可恢复上架。")) return;
    selection.repair_quarantine = true;
  }
  rememberStep("sku",p.sku);
  return publishProducts(selection);
}
function restorePublication(sequence) {
  if (!resumeDraft || publicationBusy || !productPublication.canPublish || !productPublication.known) return;
  if (publicationDraft) {
    if (publicationExpired(publicationDraft)) presentPublication(publicationDraft,publicationReceipts,"上次发布回执");
    return;
  }
  if (!/^flp_[a-z0-9]+_[0-9a-f]{12}$/.test(resumeDraft)) { rememberStep("publication",""); return; }
  return readPublication(sequence, false);
}
function rememberCheck(draft, results) {
  var experience = $("buyer-experience");
  if (experience) experience.innerHTML = "";
  buyerFocus = null;
  var revisions = new Map(draft.items.map(function(item) { return [item.sku,item.listing_digest]; }));
  var skus = [], items = Object.create(null);
  results.forEach(function(r) {
    if (r.status !== "succeeded" || !r.listing_id || !revisions.has(r.sku)) return;
    // Reconciliation may insert earlier SKUs, so array positions cannot identify prior checks.
    var prior = lastCheck && lastCheck.items && lastCheck.items[r.sku];
    var version = revisions.get(r.sku) || draft.draft_id;
    items[r.sku] = prior && prior.listing === r.listing_id && prior.version === version ? prior :
      {listing:r.listing_id,version:version};
    skus.push(r.sku);
  });
  lastCheck = skus.length ? {id:draft.draft_id,skus:skus,items:items} : null;
  rememberStep("check",lastCheck ? JSON.stringify(lastCheck) : "");
}
// A fresh search enables only the current DOM panel, never a restored session.
var buyerFocus = null, buyerReady = new WeakMap();
function checkId(index,detail) { return detail ? "buyer-experience-check" : index ? "buyer-check-" + index : "buyer-check"; }
function buyerItem(ref,index) {
  var sku = ref && ref.skus[index], item = sku && ref.items && ref.items[sku];
  return item && ref.skus.indexOf(sku) === ref.skus.lastIndexOf(sku) &&
    typeof item.listing === "string" && item.listing && typeof item.version === "string" && item.version ? item : null;
}
function buyerTitle(sku) {
  var index = buyerRowIndex(sku);
  return index < 0 ? sku : productRows[index].title || sku;
}
function buyerHeading(sku,detail) {
  return detail ? '' : '<h3 data-check-sku="' + esc(sku) + '">买家端验证 · ' + esc(buyerTitle(sku)) + '</h3>';
}
function buyerPanel(sku,index,detail) {
  var item = buyerItem(lastCheck,index);
  var body = item && item.result ? renderBuyerResult(sku,index,item.result,true,detail) :
    buyerHeading(sku,detail) + '<p>搜索和询价待核验。</p>' +
    (item ? '<button type="button" class="act" onclick="checkBuyer(false,' + index + (detail ? ',true' : '') + ')">核对搜索结果</button>' : '缺少可核实的发布回执。');
  return '<section id="' + checkId(index,detail) + '" aria-live="polite">' + body + '</section>';
}
function buyerRowIndex(sku) {
  var index = productRows.findIndex(function(p) { return p.sku === sku; });
  return index < 0 || productRows.some(function(p,i) { return i !== index && p.sku === sku; }) ? -1 : index;
}
function verificationHint() {
  if (!lastCheck || ROLE !== "owner") return "";
  return lastCheck.skus.map(function(sku,index) {
    var row = buyerRowIndex(sku);
    return buyerPanel(sku,index,false) + (row >= 0 ? renderBuyerEstimate(row) : "");
  }).join("");
}
function openBuyerExperience(index) {
  var p = productRows[index], box = $("buyer-experience"), ref = lastCheck;
  if (!box || !p || ROLE !== "owner" || !productPublication.canPublish) return;
  var pos = ref ? ref.skus.indexOf(p.sku) : -1;
  var found = productPublication.known && buyerRowIndex(p.sku) === index && buyerItem(ref,pos);
  buyerFocus = {sku:p.sku,id:ref && ref.id};
  // Drop previous live replies and stale send controls when changing products.
  var panel = $("publication-result");
  if (panel && ref && panel.querySelector && panel.querySelector("#buyer-check")) panel.innerHTML = publicationPanel();
  box.innerHTML = '<section class="card"><h2>体验我的店 · ' + esc(p.title) + '</h2><details><summary>查看商品编号</summary>' + esc(p.sku) + '</details>' +
    (found ? buyerPanel(p.sku,pos,true) : '<p>' + (!productPublication.known ? '发布状态待核实。' : '本商品暂无可核实的成功发布回执。') +
      '无法确认公开搜索结果或实测询价，未发送询价。</p>') + renderBuyerEstimate(index) + '</section>';
  if (box.scrollIntoView) box.scrollIntoView({block:"nearest"});
  if (found) return checkBuyer(false,pos,true);
}
function buyerMaySend(r) {
  return !r.historical && !r.sent_at && !r.receipt && r.search === "found" && r.inquiry === "not_sent";
}
function renderBuyerResult(sku,index,r,historical,detail) {
  var args = index + (detail ? ',true' : '');
  var text = r.search === "found" ? "买家搜索已命中本店商品" :
    r.search === "not_found" ? "按此名称搜索，前 50 条未找到本店商品，不能据此判断已下架" : "搜索暂未核实";
  var card = !historical && r.search === "found" && r.card;
  var prior = historical || r.historical;
  var reply = !prior && r.search === "found" && r.inquiry === "received" && r.receipt && r.sent_at &&
    typeof r.reply_text === "string" && r.reply_text.trim();
  var labels = {not_sent:"尚未实测询价", unavailable:"暂不能测试，请核对商品、开放询价和店铺状态",
    received:"已收到测试任务，回复内容尚未核实", waiting:"测试任务等待处理，请勿重复发送", declined:"测试询价已被拒绝",
    failed:"测试询价失败",unknown:"暂时无法确认，请勿重复发送"};
  var history = '';
  if (prior && (r.sent_at || r.receipt || r.inquiry === "received")) {
    var row = productRows.find(function(p) { return p.sku === sku; });
    history = '<p>历史结果，未核实当前报价。' + (row && Date.parse(r.sent_at) < Date.parse(row.updated_at)
      ? '上次实际测试早于本次修改，不能证明新价已生效。' : '') + '未保留回复正文，不会补发。</p>';
  }
  return buyerHeading(sku,detail) + '<p>' + (historical ? '上次核对：' : '') + text +
    (!historical && r.keyword ? ' · 搜索词「' + esc(r.keyword) + '」' : '') + '</p><p class="muted">搜索核对时间 ' + esc(new Date(r.checked_at).toLocaleString()) + '</p>' +
    (card ? '<p><strong>公开展示</strong> · ' + esc(card.merchant) + ' · ' + esc(card.title) + ' · ' + esc(card.category) + '</p>' : '') +
    '<button type="button" class="act" onclick="checkBuyer(false,' + args + ')">重新核对搜索</button>' +
    '<h4>实际测试 · 单价询问</h4>' + (r.inquiry === "received" ? '<p>已收到任务回执</p>' : '') +
    (reply ? '<p>测试买家：请问这件商品的单价是多少？</p><p>AI 店员：</p><blockquote style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc(reply) +
      '</blockquote><p>仅店主可见 · ' + esc(new Date(r.received_at || r.sent_at).toLocaleString()) + ' 收到回复，待店主核对。</p>' :
      '<p>' + esc(labels[r.inquiry] || "状态待核验") + '</p>') + history +
    (r.sent_at || r.receipt ? '<p class="muted">' + (r.sent_at ? '询价时间 ' + esc(new Date(r.sent_at).toLocaleString()) : '') +
      '</p>' + (r.receipt ? '<details><summary>查看询价回执</summary>' + esc(r.receipt) + '</details>' : '') : '') +
    (!historical && buyerMaySend(r) ? '<button type="button" class="act primary" onclick="checkBuyer(true,' + args + ')">发一次单价测试询价</button>' : '');
}
async function checkBuyer(send, index, detail) {
  if (index === undefined) index = 0;
  var ref = lastCheck, id = checkId(index,detail), box = $(id), sku = ref && ref.skus[index];
  var item = buyerItem(ref,index), scope = guideScope, owner = guideOwner, view = viewSequence, focus = buyerFocus;
  if (!sku || !box || !item || ROLE !== "owner" || !productPublication.canPublish || !/^flp_[a-z0-9]+_[0-9a-f]{12}$/.test(ref.id)) return;
  if (detail && (!focus || focus.id !== ref.id || focus.sku !== sku || buyerRowIndex(sku) < 0)) return;
  if (!productPublication.known) { bar("请先刷新并核对商品发布状态。",true); return; }
  var busy = JSON.stringify([scope,sku,item.listing,item.version]);
  if (checkBusy[busy]) return;
  if (send && (buyerReady.get(box) !== item.result || !item.result || !buyerMaySend(item.result) ||
      !window.confirm("以店主身份向本店商品「" + buyerTitle(sku) + "」（编号：" + sku + "）发送一次真实测试：请问这件商品的单价是多少？\n可能产生会话记录；不下单、不付款、不占库存，不计入真实客户询价。确认发送一次单价测试？"))) return;
  function attached() {
    return ref === lastCheck && buyerItem(ref,index) === item && scope === guideScope && owner === guideOwner &&
      ROLE === "owner" && view === viewSequence && $(id) === box && focus === buyerFocus && productPublication.known;
  }
  buyerReady.delete(box);
  checkBusy[busy] = true;
  box.innerHTML = '<p>' + (send ? '正在核实单价测试，请勿重复发送…' : '正在核对公开搜索…') + '</p>';
  try {
    var r = await call("POST","/products/publication-drafts/" + encodeURIComponent(ref.id) + "/buyer-check",
      {sku:sku, confirm_test_inquiry:send === true});
    if (!attached()) return;
    if (!r || r.sku !== sku || item.listing !== r.listing_id || (r.listing_digest && item.version !== r.listing_digest)) throw new Error("验证回执不匹配");
    item.result = {search:r.search,inquiry:r.inquiry,checked_at:r.checked_at,sent_at:r.sent_at,receipt:r.receipt};
    rememberStep("check",JSON.stringify(ref));
    if (buyerMaySend(r)) buyerReady.set(box,item.result);
    // A pre-upgrade server can return status, but cannot prove a fresh reply.
    if (!send || r.historical !== false || r.listing_digest !== item.version) delete r.reply_text;
    if (r.historical == null && (r.receipt || r.sent_at || r.inquiry === "received")) r.historical = true;
    box.innerHTML = renderBuyerResult(sku,index,r,false,detail);
    var other = $(checkId(index,!detail));
    if (other && (detail || (focus && focus.sku === sku))) {
      buyerReady.delete(other);
      other.innerHTML = renderBuyerResult(sku,index,item.result,true,!detail);
    }
  } catch (_) {
    if (!attached()) return;
    box.innerHTML = buyerHeading(sku,detail) + '<p>买家端结果待核验，发布回执已保留。请勿重复发送。</p>' +
      '<button class="act" onclick="checkBuyer(false,' + index + (detail ? ',true' : '') + ')">重新核对搜索</button>';
  } finally { delete checkBusy[busy]; }
}
`;

/** Mounted only for the direct owner of a configured managed instance. */
export const managedUpgradePanel = '<section class="card" id="runtime-upgrade"><h2>运行时升级</h2>' +
  '<p id="runtime-upgrade-status" role="status">正在读取升级状态…</p><div id="runtime-upgrade-actions" class="row"></div></section>';

export const managedUpgradeClientScript = (conversation = false) => String.raw`
function mountRuntimeUpgrade(sequence) {
  var panel = $("runtime-upgrade");
  if (!panel) return;
  var report = $("runtime-upgrade-status"), actions = $("runtime-upgrade-actions");
  var base = "/runtime-upgrade", busy = false, timer, lastKey = "", reconnectUntil = 0;
  var operationId = "";
  try { operationId = sessionStorage.getItem("kiwi-runtime-upgrade-operation") || ""; } catch (_) {}
  if (!/^[a-f0-9-]{36}$/.test(operationId)) operationId = "";
  function track(id) {
    operationId = id || "";
    try {
      if (operationId) sessionStorage.setItem("kiwi-runtime-upgrade-operation", operationId);
      else sessionStorage.removeItem("kiwi-runtime-upgrade-operation");
    } catch (_) {}
  }
  var labels = {
    preparing: "正在下载并验证官方版本", prepared: "候选版本已验证，等待店主确认",
    applying: "正在切换版本", succeeded: "已升级，就绪检查通过",
    rolled_back: "候选启动失败，已恢复上一版本", failed: "升级未完成", already_current: "当前已是最新版本"
  };
  function attached() { return sequence === viewSequence && $("runtime-upgrade") === panel; }
  function later(ms) {
    clearTimeout(timer);
    timer = setTimeout(function () { if (attached()) void load(); }, ms);
  }
  // Each running version owns its own CSRF key. A durable owner session can outlive a switch.
  async function postUpgrade(route, payload) {
    await refreshCsrf();
    return call("POST", base + route, payload);
  }
  function button(text, onClick, primary) {
    var b = document.createElement("button");
    b.type = "button"; b.className = primary ? "act primary" : "act"; b.textContent = text;
    b.onclick = function () {
      if (busy || !attached()) return;
      busy = true; clearTimeout(timer);
      Array.prototype.forEach.call(actions.querySelectorAll("button"), function (item) { item.disabled = true; });
      Promise.resolve().then(onClick).catch(function (error) {
        if (!attached()) return;
        if (heldForStoreWork(error.code)) reconnectUntil = 0;
        report.textContent = errorText(error);
        actions.replaceChildren();
        button("查询当前状态", load, false);
        if (Date.now() < reconnectUntil) later(2500);
      }).finally(function () { busy = false; });
    };
    actions.appendChild(b);
  }
  function heldForStoreWork(code) {
    return ["UPGRADE_PUBLICATION_PENDING", "UPGRADE_PUBLICATION_STATE_UNVERIFIED",
      "UPGRADE_APPROVAL_PENDING", "UPGRADE_APPROVAL_STATE_UNVERIFIED"].includes(code);
  }
  function errorText(error) {
    var messages = {
      workbuddy_verification_required: "请重新验证绑定的 WorkBuddy 账号。",
      bootstrap_required: "首次授权码无效，请向部署者核对。",
      account_mismatch: "当前 WorkBuddy 账号与本店绑定的账号不符。",
      binding_mismatch: "当前商家身份与已登记的升级授权不符。",
      UPGRADE_PUBLICATION_PENDING: "商品预览尚有效，或有未办结的发布、上下架操作。请核对原批次结果，勿重复提交。仅预览可等到过期后再升级。",
      UPGRADE_PUBLICATION_STATE_UNVERIFIED: "无法核对原店商品发布记录，请保留原程序和原始回执，暂缓换版。",
      UPGRADE_APPROVAL_PENDING: "本店还有待签名或未核实的操作，请先核对原申请。不要重复提交或清空待办。",
      UPGRADE_APPROVAL_STATE_UNVERIFIED: "暂时无法核实本店审批状态，请保留原版本。",
      UPGRADE_BUSY: "本店已有升级在进行，请查询原操作。",
      OPERATION_NOT_PREPARED: "升级状态已变化，请重新查询。"
    };
    return messages[error.code] || "暂时无法确认结果，请查询原操作后再继续。";
  }
  async function load() {
    clearTimeout(timer);
    try {
      var s = await call("GET", base + "/status" + (operationId ? "?operation_id=" + encodeURIComponent(operationId) : ""));
      if (!attached()) return;
      var op = s.operation, pending = op && (op.state === "preparing" || op.state === "applying");
      var tracked = !!operationId;
      if ((operationId && (!op || op.id !== operationId)) ||
          (op && (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(op.id) ||
            !Object.prototype.hasOwnProperty.call(labels,op.state) ||
            (op.state === "succeeded" && (!op.toVersion || op.toVersion !== s.runtimeVersion)) ||
            (op.state === "rolled_back" && op.fromVersion !== s.runtimeVersion) ||
            (op.state === "prepared" && (!op.toVersion || op.fromVersion !== s.runtimeVersion))))) {
        report.textContent = "升级记录与运行版本不一致，请核对原操作。";
        actions.replaceChildren();button("刷新升级状态",load,false);return;
      }
      if (op && (pending || op.state === "prepared")) track(op.id);
      else track("");
      var message = op ? (labels[op.state] || "升级状态待核对") : "当前运行版本 " + s.runtimeVersion;
      ${conversation ? `if (op && !tracked && !pending && op.state !== "prepared")
        message = "当前运行版本 " + s.runtimeVersion + "。上次记录 · " +
          (op.state === "already_current" ? "当时未发现更新" : labels[op.state]);` : ""}
      if (op) {
        if ((op.state === "failed" || op.state === "rolled_back") && heldForStoreWork(op.code))
          message = "暂缓换版，当前仍运行 " + s.runtimeVersion + "。" + errorText(op);
        message += "（" + op.fromVersion + (op.toVersion ? " → " + op.toVersion : "") + "）";
        if (op.state === "failed" || op.state === "rolled_back") message += op.code ? " · " + op.code : "";
      }
      report.textContent = message;
      actions.replaceChildren();
      if (pending) { reconnectUntil = Date.now() + 90000; later(2500); return; }
      reconnectUntil = 0;
      ${conversation ? `if (tracked && op && op.state !== "prepared") {
        var hint = $("upgrade-hint");
        if (hint) hint.textContent = "当前运行版本 " + s.runtimeVersion + "。";
        if (op.state === "succeeded" || op.state === "already_current") return;
        button("重新核对版本",load,false);
        return;
      }` : ""}
      if (!s.verified) {
        var pin;
        if (s.needs_bootstrap) {
          var label = document.createElement("label");
          label.textContent = "${conversation ? "首次升级授权码（仅在本页输入）" : "首次绑定码 "}";
          pin = document.createElement("input");
          pin.type = "password"; pin.autocomplete = "off"; pin.maxLength = 43;
          label.appendChild(pin); actions.appendChild(label);
        }
        button(s.needs_bootstrap ? "${conversation ? "授权本店升级" : "绑定 WorkBuddy 账号"}" : "验证 WorkBuddy 账号", async function () {
          var data = pin ? {bootstrapToken:pin.value} : {};
          if (pin) pin.value = "";
          const result = await postUpgrade("/workbuddy/authorize", data);
          var url = new URL(result.authorization_url);
          if (url.origin !== "https://www.workbuddy.cn" || url.username || url.password ||
              url.pathname !== "/openapi/v2/authorize") throw new Error("invalid_authorization_url");
          window.location.assign(url.href);
        }, true);
      } else if (op && op.state === "prepared") {
        report.textContent += "。确认后本店将短暂重启。";
        button("升级到 " + op.toVersion, async function () {
          reconnectUntil = Date.now() + 90000;
          await postUpgrade("/apply", {operation_id: op.id});
          if (attached()) { report.textContent = "已提交，正在等待本店恢复接待…"; actions.replaceChildren(); later(1800); }
        }, true);
      } else {
        button("检查可用版本", async function () {
          lastKey = lastKey || key("runtime-upgrade");
          var checked = await postUpgrade("/prepare", {idempotency_key:lastKey});
          if (checked.operation) track(checked.operation.id);
          lastKey = "";
          if (attached()) await load();
        }, true);
      }
    } catch (error) {
      if (!attached()) return;
      if (error.code === "OPERATION_NOT_FOUND") {
        report.textContent = "未找到原升级记录。";
        actions.replaceChildren();
        button("查看最近的升级", function () { track(""); return load(); }, false);
        return;
      }
      report.textContent = "${conversation ? "正在等待原店恢复连接，请勿重复提交。" : "正在等待原工作台响应。"}";
      actions.replaceChildren();
      button("刷新升级状态", load, false);
      if (Date.now() < reconnectUntil && error.status !== 401) later(2500);
    }
  }
  void load();
}
`;

const PUBLIC_DETAIL_LABELS = {
  features: "特点", capacity: "容量", material: "材质", dimensions: "尺寸",
  weight: "重量", color: "颜色", customization: "定制说明",
} satisfies Record<Exclude<PublicProductField, "title" | "overview">, string>;

export const MERCHANT_PRODUCT_HELP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>商品导入与发布使用说明</title>
  <style>
    body { max-width: 44rem; margin: 3rem auto; padding: 0 1rem; color: #203329; font: 1rem/1.7 system-ui, sans-serif; }
    a { color: #176044; }
    h2 { margin-top: 1.8rem; }
    code { overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <a href="/merchant/">返回商家工作台</a>
    <h1>商品导入与发布使用说明</h1>
    <h2>导入文件</h2>
    <p>支持 CSV、Excel（.xlsx）和商品表 JSON。选择文件后点「导入文件」，核对新增、更新和未导入的列，再确认导入。新商品至少填写商品名和单价。简表将建议编号、人民币、每件和 30 天有效期，请先核对再保存。已有商品按原编号使用完整模板更新。库存留空会将本次更新的库存改为未知，0 表示无库存。支持「类目」「分类」「category」。</p>
    <p><a href="/merchant/api/v1/products/import-template?format=csv" download="kiwi-product-import-template.csv">下载 CSV 模板</a> ·
      <a href="/merchant/api/v1/products/import-template?format=xlsx" download="kiwi-product-import-template.xlsx">下载 Excel 模板</a></p>
    <p>导入按 SKU 新增或更新商品，文件未包含的商品会保留。请勿在表格中填写底价、进价或成本。</p>
    <h2>在页面修改</h2>
    <p>在商品行点击「修改」，调整商品名称、库存、介绍或规格，然后点击「保存」。</p>
    <p>也可以在商品表 JSON 中填写 <code>"public_details": {"overview": "商品简介", "capacity": "450 mL"}</code>。
      支持 overview、${Object.keys(PUBLIC_DETAIL_LABELS).join("、")}，每项最多 360 字。省略此对象会保留已有介绍与规格，填入空对象会清空这些资料。</p>
    <h2>发布商品</h2>
    <p>首次发布请填写商品类目。在目标商品行点「更多」中的「预览公开内容」，核对公开内容和剩余名额后点「确认发布这 1 件」。批量发布可点「预览待发布商品」，核对清单后点「确认发布这批商品」。缺少类目的商品会跳过，补齐后可另行发布。</p>
    <p>商品名称、类目、交易平台和上架状态会出现在目录中。价格、库存、介绍、规格和交易链接留在工作台。实际成交条件和付款结果由交易平台确认。</p>
  </main>
</body>
</html>`;

/** 页面按 owner 视角展示管理动作；角色由服务端权限逐次裁决，前端只是提示。 */
export function renderMerchantManagementPage(options: {
  productAuthority?: "file" | "exact";
  catalogConnection?: boolean;
  workbuddyAccess?: boolean;
  weixinChannel?: boolean;
  weixinOnly?: boolean;
  manualSupport?: boolean;
  buyerFollowups?: boolean;
  merchantDisplayNamePlaceholder?: string;
  alipayQrLimits?: { maxBytes: number; maxSide: number };
} = {}): string {
  const displayNamePlaceholder = JSON.stringify(options.merchantDisplayNamePlaceholder ?? null).replace(/</g, "\\u003c");
  const alipayQrLimits = JSON.stringify(options.alipayQrLimits ?? null).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${options.weixinOnly ? "连接店主微信" : "商家工作台"} — Kiwi</title>
<style>
  #weixin-qr{max-width:100%;height:auto}#weixin-preview-text{white-space:pre-wrap}
  :root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #23342d; background: #f5f7f4; font-size: 14px; line-height: 1.6; --kiwi: #205c43; --border: #dce4de; --muted: #5e7066; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; grid-template-columns: 216px minmax(0, 1fr); grid-template-rows: 76px 1fr; }
  button, input, select, textarea { font: inherit; }
  button, a, input, select, textarea { -webkit-tap-highlight-color: transparent; }
  a { color: var(--kiwi); text-underline-offset: 3px; }
  button { cursor: pointer; }
  button:disabled { cursor: not-allowed; opacity: .55; }
  .act.primary:disabled { background: #a4aea7; border-color: #a4aea7; color: #fff; }
  :focus-visible { outline: 3px solid #9b7214; outline-offset: 3px; }
  .skip-link { position: fixed; left: 16px; top: -80px; z-index: 20; padding: 10px 16px; background: #fff; border: 2px solid var(--kiwi); border-radius: 8px; }
  .skip-link:focus { top: 12px; }
  header { grid-column: 1 / -1; background: #fff; border-bottom: 1px solid var(--border); padding: 0 32px; display: flex; justify-content: space-between; align-items: center; gap: 24px; }
  .brand { display: flex; align-items: center; gap: 16px; }
  .brand-name { color: var(--kiwi); font-size: 30px; font-weight: 750; letter-spacing: -1.6px; line-height: 1; }
  .brand-title { font-size: 14px; font-weight: 600; padding-left: 16px; border-left: 1px solid var(--border); }
  header .who { font-size: 12px; color: var(--muted); padding: 7px 12px; border: 1px solid var(--border); border-radius: 8px; max-width: 50%; overflow-wrap: anywhere; }
  header .who:empty { display: none; }
  nav { padding: 28px 16px; background: #fff; border-right: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; align-self: stretch; }
  .nav-label { margin: 0 12px 12px; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: 1.4px; }
  nav button { border: 1px solid transparent; padding: 12px 16px; border-radius: 8px; background: transparent; color: #53665b; text-align: left; font-weight: 500; line-height: 1.4; }
  nav button:hover { background: #f3f7f3; color: var(--kiwi); }
  nav button.on { background: #eaf2ec; color: #174c35; border-color: #d9e8dd; font-weight: 650; box-shadow: inset 3px 0 #2e7050; }
  .nav-foot { margin: auto 12px 0; padding-top: 40px; color: var(--muted); font-size: 11px; }
  .workspace { min-width: 0; padding: 32px clamp(20px, 3vw, 48px) 72px; width: 100%; max-width: 1400px; margin: 0 auto; }
  .page-head { margin-bottom: 24px; }
  .eyebrow { margin: 0 0 6px; color: var(--kiwi); font-size: 11px; letter-spacing: 1.8px; font-weight: 650; }
  .page-head h1 { margin: 0 0 6px; font-size: 26px; line-height: 1.35; letter-spacing: -.6px; font-weight: 650; }
  .page-head p:last-child { margin: 0; color: var(--muted); font-size: 13px; }
  main { min-width: 0; }
  .card { background: #fff; border: 1px solid var(--border); border-radius: 12px; padding: 24px; margin-bottom: 20px; box-shadow: 0 3px 12px #243b2b04; min-width: 0; }
  .card h2 { font-size: 16px; line-height: 1.5; margin: 0 0 18px; color: #233b2d; font-weight: 650; }
  .card p { margin: 12px 0; overflow-wrap: anywhere; }
  .card > :last-child { margin-bottom: 0; }
  #page-description:empty { display: none; }
  .product-name { width: 12em; overflow-wrap: anywhere; }
  .product-name-preview { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .product-name summary .product-name-collapse,
  .product-name[open] summary .product-name-expand,
  .product-name[open] .product-name-preview { display: none; }
  .product-name[open] summary .product-name-collapse { display: inline; }
  .product-review { border: 1px solid #d6e6dc; border-radius: 10px; padding: 12px; margin: 10px 0; overflow-wrap: anywhere; }
  .product-review dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 8px 0; }
  .product-review dt { color: #52655a; }
  .product-review dd { margin: 0; }
  .product-review details { margin: 0; }
  .table-scroll { width: 100%; overflow-x: auto; border: 1px solid #e4eae5; border-radius: 8px; margin: 12px 0 18px; }
  table { width: 100%; min-width: 620px; border-collapse: collapse; font-size: 13px; line-height: 1.6; }
  th, td { text-align: left; padding: 12px 16px; border-bottom: 1px solid #e9eee9; vertical-align: middle; }
  th { color: #53665b; font-weight: 600; white-space: nowrap; background: #f7f9f6; }
  tr:last-child > th, tr:last-child > td { border-bottom: 0; }
  tr:hover > td { background: #fafcf9; }
  .detail-table { min-width: 0; }
  .detail-table th { width: 190px; }
  td { overflow-wrap: anywhere; }
  .pill { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 5px; font-size: 12px; line-height: 1.7; font-weight: 550; background: #edf1ed; color: #53665b; white-space: nowrap; }
  .ok { background: #e9f4ec; color: #24623b; } .warn { background: #fcf2de; color: #795309; } .bad { background: #fcebea; color: #a03933; }
  .act { display: inline-flex; align-items: center; justify-content: center; border: 1px solid #c8d5cc; background: #fff; color: #344c3d; border-radius: 7px; padding: 8px 14px; min-height: 38px; text-decoration: none; font-size: 13px; font-weight: 550; line-height: 1.5; }
  .act[hidden] { display: none; }
  .act:hover { background: #f4f8f3; border-color: #8ba695; }
  .act.primary { background: var(--kiwi); color: #fff; border-color: var(--kiwi); }
  .act.primary:hover { background: #164a34; }
  .act.danger { color: #a03933; border-color: #e5c2bd; }
  .act.danger:hover { background: #fff4f2; }
  #bar { position: fixed; left: 240px; right: 24px; bottom: 20px; max-width: 760px; margin: auto; padding: 14px 20px; font-size: 13px; background: #244b36; color: #fff; border-radius: 9px; box-shadow: 0 6px 24px #233b2d26; display: none; z-index: 10; overflow-wrap: anywhere; }
  #bar.err { background: #89372f; }
  textarea, input[type=text] { width: 100%; max-width: 100%; border: 1px solid #c8d5cc; border-radius: 7px; padding: 10px 12px; color: #23342d; background: #fcfdfb; font: 13px ui-monospace, SFMono-Regular, monospace; line-height: 1.6; }
  textarea { resize: vertical; }
  input::placeholder, textarea::placeholder { color: #69796e; }
  input[type=file] { min-width: 0; max-width: 100%; border: 1px dashed #b4c9b9; border-radius: 8px; padding: 10px; background: #f7faf5; font-size: 13px; }
  input[type=file]::file-selector-button { border: 1px solid #c8d5cc; border-radius: 5px; background: #fff; color: #344c3d; padding: 6px 10px; margin-right: 10px; cursor: pointer; }
  input[type=checkbox] { accent-color: var(--kiwi); width: 16px; height: 16px; vertical-align: middle; }
  .muted { color: var(--muted); font-size: 12px; line-height: 1.8; }
  .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .consent-label { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
  .consent-label span { flex: 1; min-width: 0; }
  .consent-label input { flex: none; margin: 3px 0 0; }
  .catalog-settings { margin-block: 12px; }
  details summary { cursor: pointer; color: var(--kiwi); text-decoration: underline; text-underline-offset: 3px; }
  .row > .muted { flex: 1 1 180px; }
  pre.digest { font: 11px ui-monospace, monospace; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0; max-width: 320px; }
  label { font-size: 13px; }
  select { border: 1px solid #c8d5cc; border-radius: 7px; padding: 8px 12px; font-size: 13px; color: #23342d; background: #fff; max-width: 100%; }
  .trendrow { display: flex; align-items: center; gap: 12px; margin: 10px 0; font-size: 12px; }
  .trendrow > span:first-child { width: 44px; color: var(--muted); }
  .trendbar { flex: 1; height: 8px; background: #edf2eb; border-radius: 4px; overflow: hidden; }
  .trendfill { height: 100%; background: #4b815c; }
  .login-card { max-width: 600px; padding: 32px; }
  .empty-state { padding: 24px 16px; background: #f8faf6; border: 1px dashed #d5e1d5; border-radius: 8px; }
  @media (max-width: 900px) {
    body { grid-template-columns: 176px minmax(0, 1fr); }
    header { padding: 0 24px; }
    nav { padding: 24px 10px; }
    nav button { padding: 12px; }
    .workspace { padding: 26px 24px 64px; }
    .card { padding: 20px; }
    #bar { left: 196px; }
  }
  @media (max-width: 640px) {
    body { display: block; }
    header { min-height: 72px; padding: 16px; gap: 12px; flex-wrap: wrap; }
    .brand-name { font-size: 27px; }
    header .who { max-width: 100%; padding: 0; border: 0; font-size: 11px; }
    nav { padding: 12px 16px; border-right: 0; border-bottom: 1px solid var(--border); display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
    .nav-label, .nav-foot { display: none; }
    nav button { padding: 10px 4px; font-size: 12px; text-align: center; min-height: 40px; }
    nav button.on { box-shadow: none; }
    .workspace { padding: 24px 16px 64px; }
    .page-head { margin-bottom: 20px; }
    .page-head h1 { font-size: 23px; }
    .card, .login-card { padding: 20px 16px; border-radius: 10px; margin-bottom: 16px; }
    .card h2 { font-size: 15px; margin-bottom: 14px; }
    .detail-table th { width: 110px; white-space: normal; }
    th, td { padding: 10px 12px; }
    .detail-table td { word-break: break-word; }
    #bar { left: 16px; right: 16px; bottom: 16px; }
    .row { gap: 10px; }
  }
  .collection-form { display: grid; gap: 12px; }
  .collection-form input:not([type=checkbox]) { display: block; max-width: 100%; }
  .collection-form img { display: block; max-width: min(100%, 280px); height: auto; }
  .collection-form [hidden] { display: none; }
  @media (prefers-reduced-motion: no-preference) { .act, nav button { transition: background-color .15s, border-color .15s; } }
  body.weixin-only { grid-template-columns: minmax(0, 1fr); }
  body.weixin-only .workspace { grid-column: 1; width: 100%; max-width: 760px; margin: 0 auto; }
.manager-counts,.shop-steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.manager-counts button,.shop-steps li{border:1px solid var(--border);background:#f4fbf7;border-radius:10px;color:inherit;padding:12px;text-align:left;overflow-wrap:anywhere}
.manager-counts button:hover{border-color:#087645}.manager-counts strong{display:block;font-size:22px;margin-top:6px}
.shop-steps{list-style:none;padding:0}.shop-steps li{border-left:3px solid #087645}
.staff-form{margin:18px 0;padding-top:12px;border-top:1px solid var(--border)}.staff-form .row{align-items:end}
.staff-form label{display:grid;gap:5px;min-width:0;max-width:100%}.staff-form select,.staff-form input{min-width:0;max-width:100%;min-height:44px}.staff-form input{width:9em}
#staff-result ol{padding-left:1.5em}#staff-result li{margin:10px 0;overflow-wrap:anywhere}#manager-home .act,.staff-form .act{min-height:44px}
@media(max-width:600px){.shop-steps{grid-template-columns:1fr;gap:4px}.shop-steps li{padding:6px 10px}.manager-counts{gap:4px}.manager-counts button{font-size:12px;padding:9px 5px}.manager-counts strong{font-size:18px}.staff-form label:first-child{width:100%}}
.first-step{padding:18px;border:1px solid #badbcc;border-radius:12px;background:#f4fbf7;margin-bottom:16px}
.first-step summary{cursor:pointer;color:#12563d;font-weight:650}.first-step textarea{box-sizing:border-box;width:100%;max-width:680px;display:block;margin:8px 0 12px;padding:12px;font:inherit;border:1px solid #a1c7b0;border-radius:8px;resize:vertical}
.first-step .act,#presult .act,#publication-result .act{min-height:44px}.first-step input{min-width:0;max-width:100%}#guide-price,#guide-quote{color:#12563d;font-size:16px;font-weight:650}#guide-quantity{width:8em}.receipt-items{list-style:none;padding:0;overflow-wrap:anywhere}.receipt-items li{padding:12px 0;border-bottom:1px solid var(--border)}.receipt-items summary{cursor:pointer}#guide-error,#manual-error{color:#983b21}.first-step p:empty{display:none}#presult,#publication-result{scroll-margin-top:14px}#presult:not(:empty),#publication-result:not(:empty){margin:14px 0}
.product-edit-grid{max-width:1000px;display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-bottom:16px}.product-edit-grid label{display:flex;flex-direction:column;gap:6px}.product-edit-grid input,.product-edit-grid select{width:100%;box-sizing:border-box}.product-edit-grid input[type=checkbox]{width:auto;align-self:flex-start}
  .product-list .act, .product-list summary, .product-list select, .product-list input:not([type=checkbox]),
  .product-check { min-height: 44px; min-width: 44px; }
  .product-list summary { display: flex; align-items: center; flex-wrap: wrap; }
  .product-list .act { padding: 8px 10px; max-width: 100%; }
  .product-actions .act { white-space: nowrap; }
  .product-list .product-table tr:focus { outline: 2px solid var(--kiwi); outline-offset: -2px; }
  .product-list .product-name { width: auto; min-width: 0; }
  .product-list .product-name-preview { width: 100%; }
  .product-list .product-name-expand, .product-list .product-name-collapse { font-size: 12px; }
  .product-tools { margin: 12px 0; }
  .product-tools input { flex: 1 1 210px; border: 1px solid #c8d5cc; border-radius: 7px; padding: 8px 12px; max-width: 100%; }
  .product-list [hidden] { display: none !important; }
  .product-list .product-table { table-layout: fixed; min-width: 0; }
  .product-table :is(td, th) { padding: 10px 8px; vertical-align: top; }
  .product-table th:first-child { width: 25%; }
  .product-table th:nth-child(2) { width: 15%; }
  .product-table th:nth-child(3) { width: 11%; }
  .product-table th:last-child { width: 23%; }
  .product-title { display: flex; align-items: start; }
  .product-title > div { min-width: 0; }
  .product-check { display: inline-flex; flex: none; align-items: center; justify-content: center; cursor: pointer; }
  .product-price { color: var(--kiwi); font-size: 16px; font-variant-numeric: tabular-nums; }
  .product-more { margin-top: 6px; }
  .product-more .row, .product-actions .row { gap: 6px; }
  .product-more .pub-action { display: contents; }
  .product-more summary::after { content: ' ＋'; }
  .product-more[open] summary::after { content: ' −'; }
  .product-mobile { display: none; }
  .product-selection:not(:empty), #product-feedback:not(:empty) { padding: 12px; background: #f4fbf7; border-radius: 8px; overflow-wrap: anywhere; }
  #product-dialog { width: min(500px, 100%); max-width: 100%; height: 100%; max-height: 100%; margin: 0 0 0 auto; border: 0; padding: 24px; color: inherit; overflow-wrap: anywhere; overscroll-behavior: contain; }
  #product-dialog::backdrop { background: #182c2466; }
  #product-dialog fieldset { padding: 0; border: 0; min-width: 0; margin: 0; }
  #product-dialog input:not([type=checkbox]), #product-dialog select { width: 100%; padding: 10px; border-radius: 7px; border: 1px solid #abc1b2; }
  #product-dialog .product-error { color: #a03933; display: block; }
  .product-compare { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 12px; background: #fcf2de; margin-bottom: 16px; }
  .product-compare > strong { grid-column: 1 / -1; }
  @media (max-width: 1080px) {
    .product-list .table-scroll:has(.product-table) { border: 0; }
    .product-table, .product-table tbody { display: block; }
    .product-table thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
    .product-table tbody tr { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 10px; border: 1px solid var(--border); border-radius: 10px; margin-bottom: 12px; padding: 14px; }
    .product-table td { display: block; border: 0; padding: 0; }
    .product-table .pub-state { grid-area: 1 / 2; text-align: right; }
    .product-table .product-stock { text-align: right; }
    .product-table .product-actions, .product-table .product-quote { grid-column: 1 / -1; }
    .product-mobile { display: inline; }
    #product-dialog { margin: auto 0 0; width: 100%; height: auto; max-height: 90dvh; border-radius: 14px 14px 0 0; padding: 20px 16px; }
  }
</style>
</head>
<body${options.weixinOnly ? ' class="weixin-only"' : ""}>
<a href="#view" class="skip-link">跳至工作区</a>
<header><div class="brand"><span class="brand-name" aria-label="Kiwi">kiwi</span><span class="brand-title">${options.weixinOnly ? "连接店主微信" : "商家工作台"}</span></div><span class="who" id="who"></span></header>
${options.weixinOnly ? "" : `<nav id="tabs" aria-label="工作台导航">
  <p class="nav-label">工作空间</p>
  <button data-v="status" class="on" aria-current="page">服务状态</button>
  <button data-v="products">我的商品</button>
  <button data-v="approvals">待审批</button>
  <button data-v="negotiations">会话旁观</button>
  ${options.buyerFollowups ? '<button data-v="buyerFollowups" id="buyer-followups-tab" hidden>买家待确认</button>' : ""}
  <button data-v="reports">运营报告</button>
  <button data-v="policy">报价规则</button>
  <button data-v="collection" id="collection-tab" hidden>收款方式</button>
  <button data-v="operating">商品经营</button>
  <button data-v="sales">销售工作台</button>
  <button data-v="outcomes">经营结果</button>
  <button data-v="weixin" id="weixin-tab" hidden>微信通道</button>
  <button data-v="support" id="support-tab" hidden>售后工单</button>
  <p class="nav-foot">日常经营，井然有序。<br>Kiwi Merchant</p>
</nav>`}
<div class="workspace">
  <section class="page-head" aria-labelledby="page-title"><p class="eyebrow">${options.weixinOnly ? "KIWI WEIXIN" : "MERCHANT WORKSPACE"}</p><h1 id="page-title">${options.weixinOnly ? "连接店主微信" : "服务状态"}</h1><p id="page-description">${options.weixinOnly ? "扫码连接、授权对话或恢复连接。" : "掌握接待状态，管理店铺与名片发布。"}</p></section>
  <main id="view" tabindex="-1" aria-label="商家工作区"><div class="card">加载中…</div></main>
</div>
<div id="bar" role="status" aria-live="polite" aria-atomic="true"></div>
<script>
"use strict";
var CSRF = "";
var ROLE = "";
var API = "/merchant/api/v1";
var FILE_PRODUCTS = ${options.productAuthority === "file"};
var DISPLAY_NAME_PLACEHOLDER = ${displayNamePlaceholder};
var CATALOG_CONNECT = ${options.catalogConnection === true};
var WORKBUDDY_ACCESS = ${options.workbuddyAccess === true};
var WEIXIN_ONLY = ${options.weixinOnly === true};
var WEIXIN_CHANNEL = ${options.weixinChannel === true || options.weixinOnly === true};
var MANUAL_SUPPORT = ${options.manualSupport === true};
var viewSequence = 0;
// 与 cloud/access/workbuddy-share-link 的 WORKBUDDY_CUSTODY_TERMS_VERSION 同值；
// 浏览器产物必须自包含（verify:browser-artifact 禁止模块导入），所以这里是字面量，
// 由 tests/merchant-management-api 断言两者一致。
var ACCESS_CONSENT_TERMS = "workbuddy-share-v1-2026-10-27";
var catalogBeginKey = "";
var catalogBeginPending = false;
var catalogConnectionState = null;
var publicationDraft = null;
var publicationResult = "";
var publicationBusy = false;
var POLICY_SUMMARY = null;
var POLICY_PRODUCTS = [];
var $ = function (id) { return document.getElementById(id); };
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function marketplaceLink(it) {
  var value = it.platform_product_url;
  if (typeof value !== "string") return "-";
  try {
    var url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return "-";
    // 链接由服务端按运营配置的模板生成；这里仍拒绝仿冒已知平台的域名
    // （如 item.jd.com.evil.example），避免页面为冒名站点背书。
    var labels = url.hostname.split(".");
    var knownDomains = [["jd", "com"], ["taobao", "com"], ["tmall", "com"]];
    var allowedHosts = ["item.jd.com", "item.taobao.com", "detail.tmall.com"];
    var looksLikeKnown = knownDomains.some(function (d) {
      for (var i = 0; i + 1 < labels.length; i += 1) {
        if (labels[i] === d[0] && labels[i + 1] === d[1]) return true;
      }
      return false;
    });
    if (looksLikeKnown && allowedHosts.indexOf(url.hostname) < 0) return "-";
    return '<a href="' + esc(value) + '" target="_blank" rel="noopener noreferrer">' + esc(value) + '</a>';
  } catch (_) { return "-"; }
}
var barTimer = null;
function dismissBar() {
  if (barTimer !== null) {
    clearTimeout(barTimer);
    barTimer = null;
  }
  var b = $("bar");
  b.style.display = "none";
  b.textContent = "";
  b.className = "";
}
function bar(msg, isErr) {
  dismissBar();
  var b = $("bar");
  b.textContent = msg;
  b.className = isErr ? "err" : "";
  b.style.display = "block";
  barTimer = setTimeout(dismissBar, isErr ? 6000 : 4000);
}
function recoveryHint(action) {
  return {
    none: "请勿重复操作。",
    reauthenticate: "请重新登录后再试。",
    refresh_resource: "请刷新页面并核对最新状态。",
    confirm: "请在可信确认页完成授权。",
    query_operation: "结果尚未确认，请先查询原操作状态，不要重新提交。",
    retry_same_operation: "服务确认操作未生效；如需重试，请沿用原操作。",
    resync_feed: "请重新同步资料游标。",
    open_support: "请联系支持并提供请求编号。",
    unknown: "恢复方式尚不明确，请勿自动重试。",
  }[action] || "恢复方式尚不明确，请勿自动重试。";
}
async function apiError(res) {
  var problem;
  if ((res.headers.get("content-type") || "").toLowerCase().indexOf("application/problem+json") >= 0) {
    try { problem = await res.clone().json(); } catch (_) { problem = null; }
  }
  if (problem && typeof problem === "object" && typeof problem.detail === "string") {
    var text = problem.detail;
    if (problem.operation_id) text += "（操作 " + problem.operation_id + "）";
    if (problem.request_id) text += "（请求 " + problem.request_id + "）";
    var error = new Error(text + " " + recoveryHint(problem.recovery_action));
    // 写门令牌失效（运行时重启或重新登录后页面仍持旧令牌）。该 403 在业务逻辑
    // 之前抛出，重试不会产生第二次效果；标记后由调用方刷新令牌重试一次。
    error.status = res.status;
    error.code = problem.code;
    error.operation_id = problem.operation_id;
    error.recovery_action = problem.recovery_action;
    error.csrf = problem.detail === "missing or invalid CSRF token";
    return error;
  }
  var fallback = await res.json().catch(function () { return {}; });
  var fallbackError = new Error((fallback.message || fallback.detail || fallback.code || ("HTTP " + res.status)) + "。请勿自动重复提交。");
  fallbackError.status = res.status; fallbackError.code = fallback.code;
  return fallbackError;
}
function refreshCsrf() {
  return fetch("/merchant/api/session", { credentials: "same-origin" }).then(function (res) {
    if (res.status === 401) { showLogin(); throw new Error("需要登录"); }
    if (!res.ok) throw new Error("会话刷新失败，请重新登录后再试。");
    return res.json();
  }).then(function (session) {
    if (guideOwner && stepOwner(session) !== guideOwner) {
      showLogin();
      throw new Error("登录账号已变化，请刷新页面后再操作。");
    }
    CSRF = session && session.csrf_token ? session.csrf_token : "";
    if (!CSRF) throw new Error("会话刷新失败，请重新登录后再试。");
  });
}
function csrfRetry(error, retry, again) {
  if (!again || !error.csrf) return Promise.reject(error);
  return refreshCsrf().then(retry);
}
function call(method, path, body, apiBase) {
  return send(method, path, body, apiBase, true);
}
function send(method, path, body, apiBase, again) {
  var headers = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    if (CSRF) headers["x-csrf-token"] = CSRF;
  }
  return fetch((apiBase || API) + path, {
    method: method,
    credentials: "same-origin",
    headers: headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(function (res) {
    if (!res.ok) {
      if (res.status === 401) { showLogin(); throw new Error("需要登录"); }
      return apiError(res).then(function (error) {
        return csrfRetry(error, function () { return send(method, path, body, apiBase, false); }, again);
      });
    }
    return res.json();
  });
}
${managedUpgradeClientScript()}
${shopDeskScript}
${firstProductScript}
function showLogin() {
  viewSequence++;
  managerRuntime = null;
  selectPublicationScope("",true);
  productRows = []; productPublication = {}; productEdit = null;
  guideOwner = trialShop = ROLE = "";
  savedStep = transferred = pendingProduct = null;
  invalidateImportPreview();
  if (WEIXIN_CHANNEL && !WEIXIN_ONLY) $("weixin-tab").hidden = true;
  if (MANUAL_SUPPORT && !WEIXIN_ONLY) $("support-tab").hidden = true;
  $("view").innerHTML = '<div class="card login-card"><h2>' + (WEIXIN_ONLY ? '登录后连接店主微信' : '登录你的商家工作台') + '</h2>' +
    '<p class="muted">请使用商家管理员口令登录后回到本页。</p>' +
    '<p><a class="act primary" href="/admin/login?next=' + (WEIXIN_ONLY ? '%2Fmerchant%2Fweixin' : '%2Fmerchant%2F') + '">去登录</a></p></div>';
}
function key(p) { return p + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8); }
function statePill(state) {
  var map = { OPERATING: ["ok", "营业中"], PAUSED: ["warn", "已暂停"], WITHDRAWN: ["bad", "已撤回"], DEGRADED: ["warn", "降级"] };
  var it = map[state] || ["warn", state];
  return '<span class="pill ' + it[0] + '">' + esc(it[1]) + "</span>";
}

var PAIRING_CODE_HINTS = {
  PAIRING_WINDOW_EXPIRED: "上次授权已过期：请重新发起，并在 10 分钟内到Kiwi网关完成确认",
  BIND_REJECTED: "Kiwi网关拒绝了本次绑定请求：请重新发起，反复出现请联系管理员",
  BIND_CLAIM_CARD_URL_MISMATCH: "Kiwi网关名片地址与已确认的公开预览不一致：请重新核对后再发起",
  BIND_CLAIM_FIELD_MISMATCH: "Kiwi网关绑定材料与预览不一致：请重新发起",
  BIND_CLAIM_INVALID: "Kiwi网关签名材料未通过本机校验：请重新发起",
  CARD_PUBLISH_REJECTED: "名片发布被Kiwi网关拒绝：请稍后重试或联系管理员",
  CARD_PUBLISH_INVALID: "名片发布回执不完整：请刷新后重试",
  PRODUCT_TABLE_INVALID: "商品表无法校验或与当前商家不匹配，请先修复原实例的商品表",
  MERCHANT_DISPLAY_NAME_REQUIRED: "请先在原实例配置商家显示名，无需在聊天里重填",
  CATALOG_RUNTIME_NOT_READY: "名片发布前的运行时检查未通过，请核对实例状态",
  PAIRING_COMMUNICATION_FAILED: "与Kiwi网关通信暂时失败：请稍后刷新重试"
};

function catalogStatusText(s) {
  if (s.published) return "名片已发布";
  var labels = { idle: "待发布名片", preparing: "待确认", pending: "待确认", awaiting_confirmation: "待确认",
    authorized: "发布中", bound: "发布中", expired: "发布失败：授权已过期，请重新发起",
    blocked: "发布失败", paused: "Kiwi网关服务已暂停", revoked: "授权已撤销" };
  if (s.errorCode && (s.status === "authorized" || s.status === "bound")) return "发布失败，可刷新续办";
  return labels[s.status] || "名片尚未发布";
}
function waitingForCatalogConfirmation(s) {
  return !s.bindingId && ["preparing", "pending", "awaiting_confirmation"].indexOf(s.status) >= 0;
}
function appendCatalogSetup(html) {
  if (!CATALOG_CONNECT || ROLE !== "owner") return Promise.resolve(html);
  var sequence = viewSequence;
  catalogConnectionState = null;
  return call("GET", "/catalog/connect").then(function (s) {
    return call("GET", "/catalog/access").then(function (result) {
      return result.access || null;
    }).catch(function () { return null; }).then(function (a) {
      if (sequence === viewSequence) catalogConnectionState = s;
      return html + renderCatalogSetup(s, a);
    });
  }).catch(function () {
    return html + '<div class="card"><h2>Kiwi网关</h2><p>暂时无法读取连接状态。</p>' +
      '<button class="act" onclick="refresh()">刷新状态</button></div>';
  });
}
function renderCatalogSetup(s, a) {
  var waiting = waitingForCatalogConfirmation(s);
  var canBegin = !s.published && !s.bindingId && !waiting && s.status !== "authorized";
  var shareForm = a ? renderShareSettings(a, WORKBUDDY_ACCESS && canBegin) : "";
  return '<div class="card" id="store-connect"><h2>店铺与名片</h2><p id="catalog-status">' + esc(catalogStatusText(s)) + '</p>' +
    (s.bindingId ? '<p>Kiwi 账户 <span id="bound-account">正在核对…</span></p>' : '') +
    (s.errorCode ? '<p class="muted">' + (PAIRING_CODE_HINTS[s.errorCode] ? esc(PAIRING_CODE_HINTS[s.errorCode]) + ' ' : '') +
      '[' + esc(s.errorCode) + ']</p>' : '') +
    (s.published ? '<p id="public-inquiry-status" class="muted" aria-live="polite">正在读取开放询价状态…</p>' :
      '<p class="muted">' + (WORKBUDDY_ACCESS
        ? '首次发布后将尝试开启开放询价；商品发布后，请在买家端实测。可在高级设置暂停。'
        : '发布后，采购方可在Kiwi网关发现本店。') + '</p>') +
    (waiting ? '<div id="catalog-pairing" aria-live="polite">正在读取配对信息…</div>' : '') +
    (WORKBUDDY_ACCESS && canBegin ? shareForm : '') +
    '<div class="row">' +
    (canBegin ? '<button id="catalog-begin" class="act primary" onclick="connectCatalog()">发布名片</button>' : '') +
    '<button class="act" onclick="refreshCatalogSetup()">刷新状态</button></div>' +
    (WORKBUDDY_ACCESS && !canBegin ? shareForm : '') +
    (a || s.published ? '<details class="catalog-settings"><summary>高级设置</summary>' +
      (a ? renderAccessSettings(a) : '<p class="muted">暂时无法读取接入设置。</p>') +
      (!WORKBUDDY_ACCESS ? shareForm : '') +
      (s.published ? '<div class="catalog-settings"><h3>开放询价</h3>' +
        '<p class="muted">买家可通过Kiwi网关询价，无需注册或逐个审批。Kiwi网关转发询价与报价，可读取报文，不保存磋商内容。</p>' +
        '<button id="inquiry-toggle" class="act" onclick="togglePublicInquiry()" disabled>正在读取状态…</button></div>' : '') +
      '</details>' : '') + '</div>';
}
function accessModeLabel(mode) {
  return { auto: "自动检测（默认）", share_code: "使用分享码", no_share_code: "无分享码（直连）" }[mode] || "自动检测（默认）";
}
function safeAccessMode(mode) {
  return ["auto", "share_code", "no_share_code"].indexOf(mode) >= 0 ? mode : "auto";
}
function detectionText(d) {
  if (!d) return "";
  if (d.status === "direct_ok") return "本次可直接访问公开名片。平台白名单需由 WorkBuddy 确认。";
  if (d.status === "share_code_ok") return "本次分享码可通过平台门禁。";
  return d.guidance || "暂时无法确认接入方式，请检查公网服务或分享链接。";
}
function showAccessDetection(d) {
  var target = $("access-detection");
  if (target) target.textContent = detectionText(d);
}
function accessStatusText(a) {
  if (!a) return "分享链接状态暂不可用。";
  if (a.statusReason === "catalog_access_exists") return "Kiwi网关保留了原分享码。更换请粘贴新链接并保存。";
  if (a.statusReason === "local_saved_not_used" || (a.status === "active" && a.mode === "no_share_code")) {
    return "分享码已保存，当前接入方式为无分享码。";
  }
  if (a.status === "active") return "分享码已生效。";
  if (a.status === "pending" && a.statusReason === "local_staged") return "分享码已加密保存，发布时由Kiwi网关校验。";
  if (a.status === "pending") return "分享码等待平台校验。";
  if (a.status === "invalid") return "分享码校验未通过，请更新分享链接。";
  if (a.status === "revoked") return "分享码已撤销。";
  return "平台要求分享码时，请填写本应用的分享链接。";
}
function accessSyncText(a) {
  var state = a && a.catalogSync;
  if (state === "synced") return "Kiwi网关路由已同步。";
  var retryHint = "接入方式已保存在本机。买家仍按Kiwi网关原有设置接入，可刷新重试。";
  if (state === "failed") return "同步失败（" + (a.catalogSyncError || "SYNC_FAILED") + "）。" + retryHint;
  if (state === "pending") return retryHint;
  if (state === "unsupported") return "当前Kiwi网关暂不支持同步接入方式。";
  if (state === "unbound") return "接入方式将在完成名片发布后同步。";
  return "";
}
function renderAccessSettings(a) {
  var mode = safeAccessMode(a.mode);
  var options = ["auto", "share_code", "no_share_code"].map(function (value) {
    return '<option value="' + value + '"' + (mode === value ? ' selected' : '') + '>' + accessModeLabel(value) + '</option>';
  }).join("");
  return '<h3>接入方式</h3><div class="row"><label for="access-mode">买家接入</label>' +
    '<select id="access-mode">' + options + '</select>' +
    '<button class="act" onclick="saveAccessMode()">保存</button>' +
    '<button class="act" onclick="detectAccessMode()">检测</button></div>' +
    '<p id="access-detection" class="muted">' + esc(a.detection ? detectionText(a.detection) : "") + '</p>' +
    '<p id="access-sync" class="muted">' + esc(accessSyncText(a)) + '</p>' +
    '<p class="muted">自动检测优先尝试直接访问。切换接入方式会保留分享码；撤销代管可清除。平台白名单需由 WorkBuddy 确认。</p>' +
    (a.modeInvalid ? '<p class="warn">已将无法识别的接入方式恢复为自动检测。</p>' : '');
}
function renderShareSettings(a, connectUsesLink) {
  var needsLink = a.status === "invalid" || (a.mode === "share_code" && !a.consentGranted);
  return '<details class="catalog-settings" id="access-share-settings"' + (needsLink ? ' open' : '') + '>' +
    '<summary>WorkBuddy 分享链接' + (a.statusReason === "local_staged" ? '（已保存）' : connectUsesLink ? '（按需填写）' : '') + '</summary>' +
    '<p id="access-status" class="muted">' + esc(accessStatusText(a)) + '</p>' +
    (a.custodyEnabled === false ? '<p class="warn">分享码代管暂不可用。</p>' : '') +
    '<input id="access-link" type="text" oninput="updateAccessButton()" autocomplete="off" spellcheck="false" aria-label="WorkBuddy 分享链接" placeholder="粘贴本应用的 WorkBuddy 分享链接">' +
    '<p><label class="consent-label"><input id="access-consent" type="checkbox" aria-label="同意分享码代管授权">' +
    '<span>我同意Kiwi网关代管分享码，用于通过平台门禁转发询价，并按需向已接受的采购方出示。</span></label></p>' +
    '<details class="catalog-settings"><summary>查看代管授权与使用说明</summary>' +
    '<p class="muted">WorkBuddy 要求分享码时，请填写本应用的分享链接。链接失效或换码后，请在此更新。撤销代管会清除已保存的分享码。</p></details>' +
    '<div class="row">' +
    (connectUsesLink ? '<p class="muted">填写后，点击下方「发布名片」。</p>' : '<button id="access-submit" class="act" onclick="submitAccessLink()" disabled>保存分享链接</button>') +
    '<button id="access-revoke" class="act danger" onclick="revokeAccess()"' + (a.consentGranted ? '' : ' hidden') + '>撤销代管</button>' +
    '</div>' +
    (a.recentFaults > 0 ? '<p class="warn">最近 24 小时有 ' + esc(a.recentFaults) + ' 次门禁失败，请检查分享链接。</p>' : '') +
    '</details>';
}
var publicInquiryConsent = null;
function showPublicInquiryStatus(consent) {
  publicInquiryConsent = consent || null;
  var target = $("public-inquiry-status"), button = $("inquiry-toggle");
  var text = !consent ? "开放询价状态暂不可用" :
    consent.pending && consent.granted && !consent.policyActive ? "开放询价暂未生效，请检查接入方式和分享链接" :
    consent.pending ? "开放询价正在开通或待同步，请稍后刷新" :
    !consent.granted ? "开放询价已暂停" :
    consent.policyActive && consent.localEnabled ? "开放询价已开启" : "开放询价暂不可用，请检查接入方式和分享链接";
  if (target) target.textContent = text;
  if (button) {
    button.textContent = consent && (consent.granted || consent.pending) ? "暂停开放询价" : "开启开放询价";
    button.disabled = !consent;
  }
}
function refreshPublicInquiry(sequence) {
  var button = $("inquiry-toggle"); if (button) button.disabled = true;
  return call("POST", "/catalog/public-inquiry/status", {}).then(function (result) {
    if (sequence === viewSequence) showPublicInquiryStatus(result.consent);
  }).catch(function () {
    if (sequence === viewSequence) showPublicInquiryStatus(null);
  });
}
function togglePublicInquiry() {
  var button = $("inquiry-toggle");
  if (!button || button.disabled || !publicInquiryConsent) return;
  var granted = !publicInquiryConsent.granted && !publicInquiryConsent.pending;
  button.disabled = true;
  var sequence = viewSequence;
  return call("POST", "/catalog/public-inquiry/consent", { granted: granted, terms_version: "open-inquiry-v1" }).then(function (result) {
    if (sequence === viewSequence) showPublicInquiryStatus(result.consent);
  }).catch(function () {
    bar("开放询价状态尚未确认，请刷新状态。", true);
    if (sequence === viewSequence) showPublicInquiryStatus(null);
  });
}
function accessSummaryBar(a, verb) {
  var target = $("access-status"); if (target) target.textContent = accessStatusText(a);
  var sync = $("access-sync"); if (sync) sync.textContent = accessSyncText(a);
  if (a && a.detection !== undefined) showAccessDetection(a.detection);
  var revoke = $("access-revoke"); if (revoke && a) revoke.hidden = !a.consentGranted;
  bar(verb + "：" + accessStatusText(a) + " " + accessSyncText(a), a && (a.status === "invalid" || (a.catalogSync && a.catalogSync !== "synced")));
}
function saveAccessMode() {
  var select = $("access-mode");
  var mode = select ? String(select.value || "") : "";
  if (["auto", "share_code", "no_share_code"].indexOf(mode) < 0) {
    bar("请选择自动检测、使用分享码或无分享码。", true);
    return;
  }
  return call("POST", "/catalog/access/mode", { mode: mode }).then(function (result) {
    var a = result.access || {};
    var status = $("access-status"); if (status) status.textContent = accessStatusText(a);
    var sync = $("access-sync"); if (sync) sync.textContent = accessSyncText(a);
    showAccessDetection(a.detection);
    bar("已保存接入方式。" + accessSyncText(a));
    if (catalogConnectionState && catalogConnectionState.published) refreshPublicInquiry(viewSequence);
  }).catch(function (error) {
    bar(error && error.message ? error.message : "接入方式未保存，请刷新后重试。", true);
  });
}
function detectAccessMode() {
  return call("POST", "/catalog/access/detect", {}).then(function (result) {
    showAccessDetection(result.detection);
    bar(detectionText(result.detection), !!(result.detection && result.detection.status === "uncertain"));
  }).catch(function () {
    var target = $("access-detection");
    if (target) target.textContent = "检测结果：不确定。单次 401/403、网络错误或不完整响应不能判定实例未加白。请确认服务已启动、公网入口与 TLS 正常后重试；如平台门禁拦截，可提交分享链接。已保存的分享码不会被删除。";
    bar("接入方式检测未完成，请按页面提示核对后重试。", true);
  });
}
var accessSubmitPending = false;
function updateAccessButton() {
  var button = $("access-submit"), input = $("access-link");
  if (button) button.disabled = accessSubmitPending || !input || !input.value.trim();
}
function saveShareLink(link) {
  var input = $("access-link"), consent = $("access-consent");
  return call("POST", "/catalog/access/share-link", { link: link, consent_terms_version: ACCESS_CONSENT_TERMS }).then(function (result) {
    if (input) input.value = "";
    if (consent) consent.checked = false;
    return result.access;
  });
}
function submitAccessLink() {
  if (accessSubmitPending) return;
  var input = $("access-link"), consent = $("access-consent");
  var link = input ? input.value.trim() : "";
  if (!link) return;
  if (!consent || !consent.checked) { bar("请先勾选并同意分享码代管。", true); return; }
  accessSubmitPending = true;
  updateAccessButton();
  return saveShareLink(link).then(function (a) {
    accessSummaryBar(a, "已保存");
    if (catalogConnectionState && catalogConnectionState.published) refreshPublicInquiry(viewSequence);
  }).catch(function (error) {
    bar(error.message || "保存未完成，请重试。", true);
  }).finally(function () {
    accessSubmitPending = false;
    updateAccessButton();
  });
}
function refreshCatalogSetup() {
  if (!catalogConnectionState || !catalogConnectionState.bindingId) return refresh();
  return call("POST", "/catalog/access/refresh", {}).catch(function () {
    bar("暂时无法同步接入设置。", true);
  }).then(refresh);
}
function revokeAccess() {
  if (!window.confirm("撤回授权后：采购方将无法经 WorkBuddy 访问本店，Kiwi网关会清空已保存的分享码。确定撤回？")) return;
  call("POST", "/catalog/access/revoke", {}).then(function (result) {
    accessSummaryBar(result.access, "已撤销");
    var button = $("access-revoke"); if (button) button.disabled = true;
    refresh();
  }).catch(function () { bar("撤销未完成，请稍后重试。", true); });
}
function connectCatalog() {
  if (catalogBeginPending) return;
  var input = $("access-link"), consent = $("access-consent"), button = $("catalog-begin");
  var link = WORKBUDDY_ACCESS && input ? input.value.trim() : "";
  if (link && (!consent || !consent.checked)) { bar("请先勾选并同意分享码代管。", true); return; }
  catalogBeginPending = true;
  if (button) button.disabled = true;
  var stage = link ? saveShareLink(link).then(function (a) { accessSummaryBar(a, "已保存"); }) : Promise.resolve();
  return stage.then(beginCatalogConnect).catch(function (error) {
    bar(error.message || "分享链接保存未确认，请重试。", true);
  }).finally(function () {
    catalogBeginPending = false;
    if (button) button.disabled = false;
  });
}
function beginCatalogConnect() {
  try { if (!catalogBeginKey) catalogBeginKey = sessionStorage.getItem("kiwi-catalog-connect-key") || ""; } catch (_) {}
  if (!catalogBeginKey) catalogBeginKey = key("catalog-connect");
  try { sessionStorage.setItem("kiwi-catalog-connect-key", catalogBeginKey); } catch (_) {}
  return call("POST", "/catalog/connect/begin", { idempotency_key: catalogBeginKey }).then(function (receipt) {
    if (receipt.status === "succeeded") { catalogBeginKey = ""; try { sessionStorage.removeItem("kiwi-catalog-connect-key"); } catch (_) {} }
    bar(receipt.status === "succeeded" ? "连接申请已准备。请在确认页核对店铺和公开资料，按提示输入配对码。" : "连接结果尚未确认，请先查看状态，不要重复提交。");
    refresh();
  }).catch(function (error) {
    var message = error && error.message ? error.message : "连接申请暂未完成，请先刷新状态后再试。";
    // 连接时的公开探测失败同样只能呈现“不确定”，不能把单次失败说成未加白。
    if (/接入方式|公开名片|公网入口|商家服务|分享码|不确定|超时/.test(message)) {
      var share = $("access-share-settings"); if (share) share.open = true;
      showAccessDetection({
        status: "uncertain",
        guidance: message + " 单次失败不能判定实例未加白；已保存的分享码不会被删除。"
      });
    }
    bar(message, true);
  });
}
function showCatalogPairing(sequence) {
  return call("GET", "/catalog/connect/pairing").then(function (result) {
    if (sequence !== viewSequence) return;
    var box = $("catalog-pairing");
    if (!box) return;
    var p = result.pairing;
    if (!p) { box.textContent = "当前没有待确认的配对信息，请先发起连接或刷新状态。"; return; }
    var url = new URL(p.verification_uri);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("invalid link");
    box.innerHTML = '<p>请前往确认页核对店铺和公开资料。若页面要求手输，请使用配对码 <strong>' + esc(p.user_code) + '</strong></p>' +
      '<p class="muted">有效期至 ' + esc(new Date(p.expires_at).toLocaleString()) + '。请勿转发配对码。</p>' +
      '<p><a id="store-confirm" class="act primary" target="_blank" rel="noopener noreferrer" href="' + esc(url.href) + '">前往Kiwi网关确认发布</a></p>';
    attachHandoff($("store-confirm"),url,sequence);
  }).catch(function () {
    var box = $("catalog-pairing");
    if (sequence === viewSequence && box) box.textContent = "无法读取配对信息，请刷新状态。";
  });
}

function productStatusLabel(it) {
  if (!it) return "资料待核对";
  if (it.test) return "测试商品";
  if (it.status === "paused") return "暂停报价";
  if (it.status === "expired" || Date.parse(it.valid_until) <= Date.now()) return "报价已过期";
  if (it.stock === 0) return "无库存";
  if (it.stock == null) return "库存待确认";
  return it.status === "active" && Number.isFinite(Date.parse(it.valid_until)) && it.price != null ? "条件正常" : "资料待核对";
}
function publicationStateLabel(state, known, change, sku) {
  if (!known) return "待核验";
  var normalized = String(state || "").toLowerCase();
  if ((productPublication.repairs || {})[sku]) return "已暂停 · 需单件修正";
  if (normalized === "active" && (productPublication.blocked || {})[sku]) return "展示受限 · 待核对";
  if (normalized === "paused" || normalized === "suspended") return "已暂停";
  if (normalized === "withdrawn") return "已下架";
  if (!normalized) return "未公开";
  if (normalized !== "active") return "待核验";
  if (change === "content") return "已公开 · 内容待更新";
  if (change === "revision") return "已公开 · 仅来源版本变化";
  if (change !== "none") return "已公开 · 差异待核对";
  return "已公开";
}
function lockPublicationSelection(locked) {
  document.querySelectorAll(".pub-one").forEach(function (el) { el.disabled = locked; });
  var batch = $("pub-submit");
  if (batch) {
    batch.disabled = locked;
    batch.hidden = !!productPicks.size || !!publicationDraft || !!resumeDraft;
  }
  if ($("pub-first")) $("pub-first").hidden = !!publicationDraft || !!resumeDraft;
}
var showBuyerChecks = false;
function publicationPanel() {
  var includeChecks = publicationResult ? showBuyerChecks : !resumeDraft;
  return publicationResult + (includeChecks ? verificationHint() : "");
}
function showPublicationResult(html, includeChecks) {
  publicationResult = html;
  showBuyerChecks = !!includeChecks;
  var result = $("publication-result");
  if (result) result.innerHTML = publicationPanel();
}
function resetPublication() {
  if (publicationBusy) return;
  publicationDraft = null;
  awaitingPublicationRead = false;
  publicationReceipts = [];
  publicationRepair = false;
  rememberStep("publication", "");
  rememberStep("sku", "");
  lockPublicationSelection(false);
  showPublicationResult("");
}
function renderPublicationReceipts(receipts, heading, counts, draft) {
  var titles = new Map(draft.items.map(function(it) { return [it.sku,(it.listing || {}).title]; }));
  var messages = {
    LISTING_INACTIVE:"商品已撤回或暂停，本次发布已停止。请先在商家后台核对展示状态。",
    PUBLISH_UNCERTAIN:"尚未收到明确回执，请仅核对发布结果，不要重复发布。",
    LISTINGS_CAPACITY_EXCEEDED:"公开名额不足，请减少首次公开的商品或先释放名额。",
    LISTINGS_ENTITLEMENT_SUSPENDED:"公开权限已暂停，请联系运营人员。",
    LISTINGS_ACCOUNT_NOT_READY:"店铺未就绪，请先核对账户和名片。",
    LISTINGS_GOVERNANCE_HOLD:"运营已暂停展示，请联系运营人员。",
    PRODUCT_TEST_ONLY:"测试品不能公开。", PRODUCT_PAUSED:"请核对店内报价状态。",
    PRODUCT_EXPIRED:"请先更新报价有效期。", SKU_UNKNOWN:"请核对最新商品资料。"
  };
  var rows = (receipts || []).map(function (r) {
    var label = r.status === "succeeded" ? "已确认" : r.status === "pending" ? r.code ? "待确认" : "未提交" : "失败";
    var detail = r.code ? messages[r.code] || "请先核对商品和目录状态。" : r.status === "succeeded" ? "已取得公开回执" : "未尝试发布";
    return '<li><strong>' + esc(titles.get(r.sku) || r.sku) + ' · ' + esc(label) + '</strong><p>' + esc(detail) +
      '</p><details><summary>查看详情</summary>商品编号：' + esc(r.sku) + (r.listing_id ? ' · 公开编号：' + esc(r.listing_id) : '') + '</details></li>';
  }).join("");
  return "<h3>" + esc(heading) + "</h3>" + (counts ? "<p>" + esc(counts) + "</p>" : "") +
    '<ul class="receipt-items">' + rows + '</ul>';
}

// SKU is the persistent product identity; public links and source revisions are derived.
var productRows = [];
var productPublication = {};
var productEdit = null;
var productFields = [
  ["title", "名称", "text", true], ["category", "类目（发布必填）", "text"], ["currency", "币种", "text", true],
  ["unit", "计价单位", "text", true], ["price", "单价（按所选币种）", "number", true],
  ["moq", "起订量", "integer"], ["stock", "库存", "integer"],
  ["supply_note", "供货说明", "text"], ["updated_at", "更新时间（ISO）", "text", true],
  ["valid_until", "数据有效期（ISO）", "text", true], ["status", "状态", "status", true],
  ["trade_platform", "交易平台", "platform"], ["platform_product_id", "平台商品ID", "text"],
  ["test", "测试商品", "boolean"]
];
function productValue(value) { return value == null || value === "" ? "未填写" : esc(value); }
// 库存未知与无库存不同：未知（null）渲染为「未知」，不得按 0 展示或保存。
function productStock(value) { return value == null || value === "" ? null : value; }
function productDetailCells(details) {
  var labels = ${JSON.stringify({ overview: "商品简介", ...PUBLIC_DETAIL_LABELS })};
  return Object.keys(labels).map(function (key) {
    return '<div><strong>' + esc(labels[key]) + '：</strong>' + productValue((details || {})[key]) + '</div>';
  }).join("");
}
var productQuery = '', productFilter = 'all', productPicks = new Set();
function productMatches(it) {
  if (productQuery && ![it.title,it.sku].some(function (v) { return String(v || '').toLowerCase().includes(productQuery.trim().toLowerCase()); })) return false;
  var pub = productPublication, state = (pub.published || {})[it.sku], change = (pub.changes || {})[it.sku];
  if (productFilter === 'expiry' || productFilter === 'emptyStock') return homeFilterMatches(it,productFilter,Date.now());
  if (productFilter === 'quote') return productStatusLabel(it) !== '条件正常';
  if (productFilter === 'check') return !pub.known || change === 'unknown' || (pub.blocked || {})[it.sku] === true;
  if (productFilter === 'pending') return pub.known && (!state || (String(state).toUpperCase() === 'ACTIVE' && ['revision','content'].includes(change)));
  return true;
}
function productSkipReason(it) {
  var pub = productPublication, state = (pub.published || {})[it.sku];
  if (!pub.known) return '目录状态待核对';
  if (it.test) return '测试品不能公开';
  if ((pub.repairs || {})[it.sku]) return '需单件修正后确认';
  if ((pub.blocked || {})[it.sku] || (state && String(state).toUpperCase() !== 'ACTIVE')) return '目录已下架、暂停或受限，请到商家后台核对';
  if (!state && (it.status === 'paused' || it.status === 'expired' || Date.parse(it.valid_until) <= Date.now())) return '首次公开前请恢复报价并核对有效期';
  if (!(it.category || (pub.categories || {})[it.sku])) return '缺类目';
  if (state && (pub.changes || {})[it.sku] === 'none') return '无需更新公开内容';
  return '';
}
function productSelection() {
  var indices = [], labels = [], added = 0, hidden = 0, slots = productPublication.slots;
  productRows.forEach(function (it, i) {
    if (!productPicks.has(it.sku)) return;
    var skip = productSkipReason(it), first = !(productPublication.published || {})[it.sku];
    if (!productMatches(it)) hidden++;
    if (!skip) { indices.push(i); if (first) added++; }
    labels.push('<li>' + esc(it.title) + ' · ' + esc(it.sku) + '：' + (skip ? '跳过，' + skip : first ? '首次公开' : '更新核对') + '</li>');
  });
  var quota = listingSlots(slots), problem = '';
  if (indices.length > 100) problem = '一次最多预览 100 件，请减少选择。';
  else if (added && slots && (slots.enabled === false || (Number.isSafeInteger(slots.total) && Number.isSafeInteger(slots.used) && added > slots.total - slots.used))) {
    problem = '可用名额不足，请减少首次公开的商品。';
  }
  var html = labels.length ? '<details><summary>已选 ' + labels.length + ' 件（当前筛选外 ' + hidden + ' 件），查看明细</summary><ul>' + labels.join('') + '</ul></details>' +
    '<p>' + added + ' 件首次公开，' + (indices.length-added) + ' 件更新核对，跳过 ' + (labels.length-indices.length) + ' 件。预计占用 ' + added + ' 个新名额。' + quota + '以服务端最新校验为准。</p>' +
    (problem ? '<p class="bad">' + problem + '</p>' : '') + '<div class="row">' +
    (indices.length && !problem ? '<button class="act primary pub-one" onclick="previewProductPicks()"' + (publicationBusy || publicationDraft || resumeDraft ? ' disabled' : '') + '>预览可公开的 ' + indices.length + ' 件</button>' : '') +
    '<button class="act pub-one" onclick="changeProductPicks(false)">清空选择</button></div>' : '';
  return {html:html, indices:problem ? [] : indices};
}
function previewProductPicks() {
  if (publicationBusy || publicationDraft || productEdit || resumeDraft || !productPublication.canPublish) return;
  var selection = productSelection();
  $('product-selection').innerHTML = selection.html;
  if (selection.indices.length) return publishSelectedProducts(selection.indices);
}
function changeProductPicks(checked, index) {
  if (publicationBusy || publicationDraft || resumeDraft || !productPublication.known) return;
  if (index == null && !checked) productPicks.clear();
  else if (index == null) productRows.forEach(function (it) { if (productMatches(it)) productPicks.add(it.sku); });
  else if (checked) productPicks.add(productRows[index].sku);
  else productPicks.delete(productRows[index].sku);
  applyProductFilter();
}
function applyProductFilter() {
  var count = 0;
  document.querySelectorAll('#pub-rows tr').forEach(function (row, index) {
    var it = productRows[index]; if (!it) return;
    row.hidden = !productMatches(it);
    if (!row.hidden) count++;
    var pick = row.querySelector('.pub-pick');
    if (pick) pick.checked = productPicks.has(it.sku);
  });
  if ($('product-count')) $('product-count').textContent = '匹配 ' + count + ' 件';
  if ($('product-selection')) $('product-selection').innerHTML = productSelection().html;
  if ($('pub-submit')) $('pub-submit').hidden = !!productPicks.size || !!publicationDraft || !!resumeDraft;
}
function productMoney(price,currency) {
  if (price == null || !Number.isFinite(Number(price))) return '未填写';
  return (currency === 'CNY' ? '¥' : (currency || '') + ' ') + Number(price).toFixed(2);
}
function productNameCell(title) {
  var name = String(title == null ? '' : title), characters = Array.from(name);
  if (characters.length <= 12) return '<strong>' + productValue(name) + '</strong>';
  return '<details class="product-name"><summary>' +
    '<span class="product-name-preview">' + esc(characters.slice(0, 12).join('')) + '…</span>' +
    '<span class="product-name-expand">查看全名</span><span class="product-name-collapse">收起</span>' +
    '</summary><div>' + esc(name) + '</div></details>';
}
function publicationAction(sku, index) {
  var pub = productPublication, it = productRows[index];
  if (!pub.known || !it || it.test) return '';
  var repair = pub.repairs && pub.repairs[sku] === true;
  if (!repair && ((pub.blocked || {})[sku] || (pub.published[sku] && String(pub.published[sku]).toUpperCase() !== 'ACTIVE'))) return '请在商家后台管理展示';
  return '<button class="act pub-one" onclick="publishOne(' + index + ')">' +
    (repair ? '修正后重新发布此件' : it.category || (pub.categories || {})[sku] ? '预览公开内容' : '补充类目') + '</button>';
}
function productDetails(it) {
  var platform = it.trade_platform_label || ({jd:'京东',taobao:'淘宝',tmall:'天猫'})[it.trade_platform] || it.trade_platform;
  return '<h3>' + esc(it.title) + '</h3><p>商品编号：' + esc(it.sku) + '</p><p>类目：' + productValue(it.category || (productPublication.categories || {})[it.sku]) + '</p>' +
    '<p>单价：' + productValue(it.currency) + ' ' + productValue(it.price) + ' / ' + productValue(it.price_unit) + ' · 起订量：' + productValue(it.min_order_qty) + '</p>' +
    '<p>交易平台：' + productValue(platform) + ' · 平台商品ID：' + productValue(it.platform_product_id) + '</p><p>平台商品页链接：' + (it.platform_product_url ? marketplaceLink(it) : '未填写') + '</p>' +
    '<p>供货说明：' + productValue(it.supply_note) + '</p><p>更新时间：' + productValue(it.updated_at) + '</p><p>报价有效期：' + productValue(it.valid_until) + '</p>' +
    '<p>测试商品：' + (it.test ? '是' : '否') + '</p>' + productDetailCells(it.public_details);
}
function fileProductRow(it, index, canPublish, published, known, duplicate) {
  var sku = esc(it.sku), stock = productStock(it.stock), editable = ROLE === 'owner' || ROLE === 'operator';
  var spec = it.public_details || {}, hint = [spec.color,spec.capacity,spec.dimensions].filter(Boolean).join(' · ');
  var pick = canPublish ? '<label class="product-check"><input type="checkbox" class="pub-pick pub-one" aria-label="选择 ' + sku + '"' +
    (productPicks.has(it.sku) ? ' checked' : '') + (!known ? ' disabled' : '') + ' onchange="changeProductPicks(this.checked,' + index + ')"></label>' : '';
  var state = publicationStateLabel(published[it.sku], known, (productPublication.changes || {})[it.sku],it.sku);
  var quick = function (field,label) { return '<button class="act" onclick="editProduct(' + index + ',&quot;' + field + '&quot;)">' + label + '</button>'; };
  var expired = it.status === 'expired' || Date.parse(it.valid_until) <= Date.now();
  return '<tr data-sku="' + sku + '" tabindex="-1"' + (productMatches(it) ? '' : ' hidden') + '><td><div class="product-title">' + pick + '<div>' + productNameCell(it.title) +
    (duplicate ? '<div class="muted">' + (hint ? esc(hint) + ' · ' : '') + '尾号 ' + esc(String(it.sku).slice(-6)) + '</div>' : '') + '</div></div></td>' +
    '<td><strong class="product-price">' + esc(productMoney(it.price,it.currency)) + '</strong> / ' + productValue(it.price_unit) + '</td>' +
    '<td class="product-stock"><span class="product-mobile">库存 </span>' + (stock == null ? '未知' : esc(stock) + (it.price_unit ? ' ' + esc(it.price_unit) : '')) + '</td>' +
    '<td class="pub-state">' + esc(state) + '</td><td class="product-quote"><span class="product-mobile">店内报价：</span>' + esc(productStatusLabel(it)) + '</td>' +
    '<td class="product-actions"><div class="row">' + (editable ? quick('price','改价') + quick('stock','改库存') + (expired ? quick('valid_until','更新有效期') : '') : '只读') +
    (canPublish && ROLE === 'owner' ? '<button class="act" onclick="openBuyerExperience(' + index + ')">买家视角</button>' : '') + '</div>' +
    '<details class="product-more"><summary>更多</summary><div class="row">' + (editable ? (!expired ? quick('valid_until','改有效期') : '') +
    '<button type="button" class="act" onclick="editProduct(' + index + ')">完整修改</button>' : '') +
    (canPublish ? '<span class="pub-action">' + publicationAction(it.sku,index) + '</span>' : '') +
    (ownerDesk() && !it.test ? '<button class="act" onclick="openStaff(' + index + ')">店员体检</button>' : '') +
    '<button class="act" onclick="showProductDetails(' + index + ')">商品详情</button></div></details><template id="product-details-' + index + '">' + productDetails(it) + '</template></td></tr>';
}
function productTime(ms) {
  return new Date(ms).toLocaleString(undefined, {timeZoneName:'short'}) + '（' + Intl.DateTimeFormat().resolvedOptions().timeZone + '）';
}
function quickProductFields(edit) {
  var p = edit.table.products[0], known = productStock(p.stock) != null;
  if (edit.field === 'price') return '<p>原价 ' + esc(productMoney(p.price,p.currency)) + ' / ' + esc(p.unit) + '。不影响已发出的报价。</p>' +
    '<label>新单价（' + esc(p.currency) + ' / ' + esc(p.unit) + '）<input type="number" inputmode="decimal" min="0" step="0.01" id="product-edit-price" value="' + esc(p.price) + '" oninput="previewQuickEdit()"></label>' +
    '<label id="price-warning" hidden><input type="checkbox" id="price-review">价格变化较大，我已复核币种、单位和小数点</label>';
  if (edit.field === 'stock') return '<p>原库存：' + (known ? esc(p.stock) + ' ' + esc(p.unit) : '未知') + '。0 表示无库存，暂不确定时需另行确认库存。</p>' +
    '<label>库存状态<select id="stock-mode" onchange="previewQuickEdit()"><option value="known">数量已知</option><option value="unknown"' + (known ? '' : ' selected') + '>暂不确定</option></select></label>' +
    '<label>库存数量（' + esc(p.unit) + '）<input type="number" inputmode="numeric" min="0" step="1" id="product-edit-stock" value="' + esc(p.stock) + '" oninput="previewQuickEdit()"></label>';
  return '<p>原截止时间：' + esc(productTime(Date.parse(p.valid_until))) + '。未过期从原截止时刻延长，已过期从本次操作时刻起算。</p>' +
    '<label>调整报价有效期<select id="valid-mode" onchange="previewQuickEdit()"><option value="7">延长 7 天</option><option value="30">延长 30 天</option><option value="90">延长 90 天</option><option value="custom">自定义日期时间</option></select></label>' +
    '<label id="valid-custom" hidden>本地截止时间<input type="datetime-local" step="1" id="product-edit-valid_until" oninput="previewQuickEdit()"></label>';
}
function quickProductValue(edit) {
  var p = edit.table.products[0], raw = $('product-edit-' + edit.field).value, value = Number(raw), message = '';
  if (edit.field === 'price') {
    var minor = Math.round(value * 100), old = Math.round(p.price * 100);
    if (!raw.trim() || value < 0 || !Number.isSafeInteger(minor * 12) || minor / 100 !== value) throw new Error('请输入非负单价，最多保留两位小数，金额不能超出安全范围。');
    var pct = old ? (minor - old) * 100 / old : null;
    var warning = pct == null ? minor !== 0 : Math.abs(pct) >= 50;
    $('price-warning').hidden = !warning;
    message = '新价 ' + productMoney(value,p.currency) + '/' + p.unit + (pct == null ? '（原价为零）' : pct === 0 ? '，价格不变' : (pct > 0 ? '，上涨 ' : '，下降 ') + Number(Math.abs(pct).toFixed(2)) + '%') +
      '。12 ' + p.unit + ' 小计 ' + productMoney(old*12/100,p.currency) + ' → ' + productMoney(minor*12/100,p.currency) + '。';
    if (warning && !$('price-review').checked) return {message:message, review:true};
  } else if (edit.field === 'stock') {
    var unknown = $('stock-mode').value === 'unknown';
    $('product-edit-stock').disabled = unknown;
    if (unknown) value = null;
    else if (!raw.trim() || !Number.isSafeInteger(value) || value < 0) throw new Error('请输入非负整数，或明确选择「暂不确定」。');
    if (productStock(p.stock) != null && value !== p.stock) message = value == null ? '保存后将清除原库存数量，报价时需确认库存。' : '保存后将覆盖原库存数量，不是增减数量。';
    if (value === 0) message += '库存为 0 时不能自动报价。';
  } else {
    var mode = $('valid-mode').value, custom = mode === 'custom';
    $('valid-custom').hidden = !custom;
    var end = custom ? Date.parse(raw) : Math.max(edit.opened, Date.parse(p.valid_until)) + Number(mode) * 86400000;
    if (!Number.isFinite(end) || end <= Date.now()) throw new Error('请选择未来的有效截止时间。');
    value = new Date(end).toISOString();
    message = '新截止时间：' + productTime(end);
  }
  return {value:value, message:message};
}
function previewQuickEdit() {
  if ($('price-review')) $('price-review').checked = false;
  var box = $('quick-preview'), error = $('product-error-' + productEdit.field);
  error.textContent = ''; box.textContent = '';
  try { box.textContent = quickProductValue(productEdit).message; }
  catch (e) { error.textContent = e.message; }
}
function renderProductEditor() {
  var record = productEdit.table.products[0];
  var frozen = productEdit.commit != null;
  var fields = productEdit.field ? quickProductFields(productEdit) + '<span class="product-error" id="product-error-' + productEdit.field + '"></span><p id="quick-preview" aria-live="polite"></p>' : productFields.map(function (field) {
    var key = field[0], type = field[2], value = key === 'stock' ? productStock(record.stock) : record[key];
    var common = ' id="product-edit-' + key + '"' + (frozen ? ' disabled' : '') + (field[3] ? ' required' : '');
    var platforms = productEdit.platforms || [];
    var platformOptions = '<option value="">未填写</option>' + platforms.map(function (platform) {
      return '<option value="' + esc(platform.id) + '"' + (value === platform.id ? ' selected' : '') + '>' + esc(platform.label) + '</option>';
    }).join('');
    if (type === 'platform' && value && !platforms.some(function (platform) { return platform.id === value; })) {
      platformOptions += '<option value="' + esc(value) + '" selected disabled>' + esc(value) + '（已停用，请重新选择）</option>';
    }
    var input = type === 'platform' ? '<select' + common + '>' + platformOptions + '</select>' : type === 'status' ? '<select' + common + '><option value="active"' + (value === 'active' ? ' selected' : '') + '>在售</option><option value="paused"' + (value === 'paused' ? ' selected' : '') + '>暂停</option></select>'
      : type === 'boolean' ? '<input type="checkbox"' + common + (value ? ' checked' : '') + '>'
      : '<input type="' + (type === 'integer' ? 'number' : type) + '"' + common + (type === 'number' ? ' min="0" step="0.01"' : type === 'integer' ? ' min="' + (key === 'moq' ? '1' : '0') + '" step="1"' : '') + ' value="' + esc(value == null ? '' : value) + '">';
    return '<label>' + esc(field[1]) + input + '<span class="product-error" id="product-error-' + key + '"></span></label>';
  }).join('');
  var labels = ${JSON.stringify({ overview: "商品简介", ...PUBLIC_DETAIL_LABELS })};
  if (!productEdit.field) fields += Object.keys(labels).map(function (key) {
    return '<label>' + esc(labels[key]) + '<input type="text" maxlength="360" id="product-detail-' + key + '" value="' + esc((record.public_details || {})[key] || '') + '"' + (frozen ? ' disabled' : '') + '></label>';
  }).join('');
  var label = {price:'保存新单价',stock:'保存库存',valid_until:'保存有效期'}[productEdit.field] || '保存';
  return '<h3 id="product-dialog-title">' + esc(record.title) + ' · ' + esc(record.sku) + '</h3>' +
    (productEdit.field ? '' : '<p class="muted">SKU 是商品唯一编号，不可修改。商品页链接由交易平台与商品ID生成。商品名和价格必填；库存留空表示库存未知。</p>') +
    '<div id="product-comparison"></div><fieldset id="product-inputs"><div' + (productEdit.field ? '' : ' class="product-edit-grid"') + '>' + fields + '</div></fieldset>' +
    '<p id="product-edit-message" role="status">只保存到店内，不自动更新公开内容。</p><div class="row">' +
    '<button type="button" class="act primary" id="product-edit-save" onclick="saveProduct()">' + label + '</button>' +
    '<button type="button" class="act" id="product-edit-cancel" onclick="cancelProductEdit()">取消</button></div>';
}
function showProductDialog(html) {
  var dialog = $('product-dialog');
  dialog.innerHTML = html;
  if (dialog.showModal) dialog.showModal();
}
function showProductDetails(index) {
  showProductDialog('<h2 id="product-dialog-title">商品详情</h2>' + $('product-details-' + index).innerHTML + '<button class="act" onclick="cancelProductEdit()">关闭</button>');
}
async function readProductEdit(sku) {
  var state = await call('GET', '/products/edit-state?sku=' + encodeURIComponent(sku));
  if (!state.base_digest || state.table.products.length !== 1 || state.table.products[0].sku !== sku) throw new Error('未能核对商品，请刷新列表。');
  return state;
}
async function editProduct(index, field) {
  if (!FILE_PRODUCTS || (ROLE !== 'owner' && ROLE !== 'operator')) return;
  if (productEdit || publicationBusy || publicationDraft) { bar('请先完成当前修改或发布', true); return; }
  var item = productRows[index], sequence = viewSequence; if (!item) return;
  try {
    var state = await readProductEdit(item.sku);
    if (sequence !== viewSequence || productEdit || publicationBusy || publicationDraft || current !== 'products') return;
    if (!field && !state.table.products[0].category) state.table.products[0].category = (productPublication.categories || {})[item.sku];
    productEdit = { sku:item.sku, field:field, opened:Date.now(), scroll:window.scrollY, table:state.table, platforms:state.platforms, base_digest:state.base_digest, commit:null, busy:false };
    showProductDialog(renderProductEditor());
    if (field) previewQuickEdit();
  } catch (error) { bar(error.message, true); }
}
function cancelProductEdit() {
  if (productEdit && (productEdit.busy || productEdit.commit)) return;
  productEdit = null;
  var dialog = $('product-dialog');
  if (dialog.close) dialog.close();
  dialog.innerHTML = '';
}
async function compareProductEdit(edit) {
  var latest;
  try { latest = (await readProductEdit(edit.sku)).table.products[0]; } catch (_) { latest = null; }
  var attempted = edit.table.products[0];
  var fields = productFields.concat([['public_details','公开资料']]);
  var html = fields.filter(function (field) {
    return edit.field ? field[0] === edit.field : !latest || JSON.stringify(latest[field[0]]) !== JSON.stringify(attempted[field[0]]);
  }).map(function (field) {
    var key = field[0];
    function display(p) { return key === 'public_details' ? productDetailCells(p[key]) : key === 'stock' && productStock(p.stock) == null ? '未知' : productValue(p[key]); }
    return '<strong>' + esc(field[1]) + '</strong><div>最新值：' + (latest ? display(latest) : '未能读取') + '</div><div>拟改值：' + display(attempted) + '</div>';
  }).join('');
  $('product-comparison').innerHTML = '<div class="product-compare"><strong>商品表已变化，请取消后重新修改</strong>' + html + '</div>';
  if ($('product-comparison').scrollIntoView) $('product-comparison').scrollIntoView({block:'nearest'});
}
async function finishProductEdit(edit) {
  var sequence = viewSequence, html;
  try { html = await views.products(); }
  catch (_) { html = ''; }
  productEdit = null;
  if (sequence !== viewSequence || current !== 'products') return;
  cancelProductEdit();
  if (html) $('view').innerHTML = html;
  var pub = productPublication, change = (pub.changes || {})[edit.sku];
  var message = '店内资料已保存。';
  if (!html) message += '列表刷新失败，请重新加载。';
  else if (pub.canPublish) {
    if (!pub.known) message += '目录状态待核对。';
    else if ((pub.blocked || {})[edit.sku]) message += publicationStateLabel(pub.published[edit.sku],true,change,edit.sku) + '。';
    else if (String(pub.published[edit.sku]).toUpperCase() === 'ACTIVE') {
      message += ({none:'无需更新公开内容。',revision:'公开内容相同，来源版本有变化。',content:'目录仍显示原内容，请预览更新。'})[change] || '公开内容是否变化待核对。';
    } else message += '目录展示：' + publicationStateLabel(pub.published[edit.sku],pub.known,change) + '。';
  }
  var index = productRows.findIndex(function (p) { return p.sku === edit.sku; });
  var row = document.querySelectorAll('#pub-rows tr')[index], notice = $('product-feedback');
  if (row && row.hidden) message += '该商品已不符合当前筛选条件。';
  else if (index < 0) message += '该商品不在当前已加载范围内。';
  notice.textContent = (index < 0 ? edit.sku : productRows[index].title) + ' · ' + message;
  if (window.scrollTo) window.scrollTo(0,edit.scroll);
  var target = row && !row.hidden ? row : notice;
  if (target.focus) target.focus({preventScroll:true});
  if (target.scrollIntoView) target.scrollIntoView({block:'nearest'});
  bar(message);
}
async function saveProduct() {
  var edit = productEdit; if (!edit || edit.busy) return;
  if (edit.stale) { bar('商品已被更新，请取消后重新修改', true); return; }
  edit.busy = true;
  var save = $('product-edit-save'), cancel = $('product-edit-cancel'), inputs = $('product-inputs');
  var invalid = edit.field, message = $('product-edit-message');
  save.disabled = cancel.disabled = inputs.disabled = true;
  message.textContent = edit.operation ? '正在查询原保存结果…' : '正在保存…';
  try {
    if (!edit.commit) {
      var record = Object.assign({}, edit.table.products[0]);
      if (edit.field) {
        var next = quickProductValue(edit);
        if (next.review) throw new Error('请先复核新单价并勾选确认。');
        if (next.value == null) delete record[edit.field];
        else record[edit.field] = next.value;
      } else productFields.forEach(function (field) {
        var key = field[0], input = $('product-edit-' + key), type = field[2];
        invalid = key;
        $('product-error-' + key).textContent = '';
        var valueText = String(input.value || '');
        if (key === 'title' && valueText === record.title) return;
        var raw = valueText.trim();
        if (type === 'boolean') { record[key] = input.checked; return; }
        if (key === 'stock' && input.validity && input.validity.badInput) throw new Error(field[1] + '格式不正确');
        if (raw === '') {
          // 库存留空表示未知（删除该字段），不按 0 保存——0 会让报价门禁恒拒绝。
          if (field[3]) throw new Error(field[1] + '不能为空');
          else delete record[key];
          return;
        }
        if (type === 'number' || type === 'integer') {
          var value = Number(raw);
          if (!Number.isFinite(value) || value < 0 || (type === 'integer' && !Number.isSafeInteger(value)) || (key === 'moq' && value < 1)) throw new Error(field[1] + '格式不正确');
          record[key] = value;
        } else record[key] = raw;
      });
      invalid = '';
      if (!edit.field) {
        var details = {}; var labels = ${JSON.stringify({ overview: "商品简介", ...PUBLIC_DETAIL_LABELS })};
        Object.keys(labels).forEach(function (key) { var value = String($('product-detail-' + key).value || '').trim(); if (value) details[key] = value; });
        record.public_details = details;
      }
      var table = Object.assign({}, edit.table, { products: [record] });
      edit.table = table;
      var draft = await call('POST', '/products/import-drafts', { table: table, base_digest: edit.base_digest });
      edit.commit = { path: '/products/import-drafts/' + encodeURIComponent(draft.draft_id) + '/commit', body: { expected_draft_digest: draft.digest, idempotency_key: key('product-edit') } };
    }
    var receipt = edit.operation ? await call('GET', '/operations/' + encodeURIComponent(edit.operation)) : await call('POST', edit.commit.path, edit.commit.body);
    if (edit.operation && receipt.operation_id !== edit.operation) throw new Error('原操作回执不匹配');
    if (receipt.status !== 'succeeded') {
      if (receipt.operation_id) edit.operation = receipt.operation_id;
      throw new Error('保存结果待确认');
    }
    await finishProductEdit(edit);
  } catch (error) {
    if (!edit.operation && error.status === 409 && (error.code === 'precondition_changed' || error.code === 'VERSION_CONFLICT')) {
      edit.commit = null; edit.stale = true;
      await compareProductEdit(edit);
    } else if (edit.commit && error.operation_id && error.recovery_action === 'query_operation') {
      edit.operation = error.operation_id;
    }
    if (invalid && !edit.commit) $('product-error-' + invalid).textContent = error.message;
    if (edit.commit) save.textContent = edit.operation ? '查询原保存结果' : '重试原保存';
    message.textContent = error.message + (edit.stale ? '；请取消后重新修改以读取最新商品。' : edit.commit ? '；请' + save.textContent + '。' : '；未保存，请修正后重试。');
  } finally {
    edit.busy = false;
    save.disabled = !!edit.stale;
    cancel.disabled = !!edit.commit;
    inputs.disabled = !!edit.commit || !!edit.stale;
    var target = invalid && !inputs.disabled && $('product-edit-' + invalid);
    if (target && target.focus) target.focus();
  }
}
/** 商品页统一渲染：一张表同时承载商品信息、目录发布状态与发布选择。 */
function publicationSummary(list, pub) {
  var known = pub.known, publishedCount = 0, unpublished = 0;
  for (var n = 0; n < list.length; n++) {
    var sku = list[n].sku, state = pub.published[sku];
    if (!state) unpublished++;
    else if (String(state).toLowerCase() === "active" && !(pub.blocked || {})[sku]) publishedCount++;
  }
  var inactive = list.length - publishedCount - unpublished;
  return '<p class="muted">' + (known ? "已公开 " + publishedCount + " 件，未公开 " + unpublished + " 件。" +
      (inactive ? "下架、暂停或受限 " + inactive + " 件。" : "") + listingSlots(pub.slots)
      : "本店 " + list.length + " 件。Kiwi网关发布状态暂不可读取，请重新核对。") + "</p>" +
      (known && pub.pendingPreview ? '<button class="act" onclick="viewRecentPublication(true)">继续核对上次预览</button>' : "") +
      (known ? (pub.recentDraft ? '<button class="act" onclick="viewRecentPublication()">查看上次发布回执</button>' : "")
        : '<button class="act" onclick="refresh()">重新核对</button>');
}
function renderProducts(items, publication) {
  var list = items || [];
  var pub = publication || {};
  productRows = list; productPublication = pub;
  var canPublish = pub.canPublish === true;
  var known = pub.known === true;
  var published = pub.published || {};
  var titles = new Map(), available = new Set();
  if (FILE_PRODUCTS) {
    list.forEach(function (it) { titles.set(it.title, (titles.get(it.title) || 0) + 1); available.add(it.sku); });
    productPicks.forEach(function (sku) { if (!canPublish || !available.has(sku)) productPicks.delete(sku); });
    if (!canPublish && !['quote','expiry','emptyStock'].includes(productFilter)) productFilter = 'all';
  }
  var rows = list.map(function (it, index) {
    var sku = esc(it.sku);
    if (FILE_PRODUCTS) return fileProductRow(it, index, canPublish, published, known, titles.get(it.title) > 1);
    var money = it.money || {};
    return "<tr><td>" + sku + "</td><td>" + esc(it.title) + "</td><td>" +
      esc(money.currency || "-") + " " + esc(money.amount_minor == null ? "-" : money.amount_minor) +
      "（最小币单位）</td><td>" + (it.stock == null ? "未知" : esc(it.stock)) + "</td><td>" +
      esc(it.authority_version == null ? "-" : it.authority_version) + "</td></tr>";
  }).join("");
  var summary = canPublish ? '<div id="pub-summary">' + publicationSummary(list,pub) + '</div>' : "";
  var header = FILE_PRODUCTS
    ? '<thead><tr><th>商品</th><th>单价</th><th>库存</th><th>目录展示</th><th>店内报价</th><th>操作</th></tr></thead>'
    : '<tr><th>SKU</th><th>名称</th><th>价格（最小币单位）</th><th>库存</th><th>版本</th></tr>';
  var table = '<div class="table-scroll"><table' + (FILE_PRODUCTS ? ' class="product-table"' : '') + (canPublish ? ' id="pub-table"' : '') + '>' + header +
    (FILE_PRODUCTS ? '<tbody id="pub-rows">' + rows + "</tbody>" : rows) + "</table></div>";
  var importControls = '<div class="row"><input type="file" id="pfile" aria-label="选择商品导入文件" accept=".json,.csv,.xlsx" onchange="invalidateImportPreview()">' +
    '<button type="button" class="act" onclick="previewImport()">导入文件</button> ' +
    '<a href="/merchant/product-help.html" target="_blank" rel="noopener">使用说明</a></div><div id="presult" aria-live="polite"></div>';
  var publishControls = canPublish
    ? (known && list.length > 0 ? '<button type="button" class="act" id="pub-submit" onclick="publishProducts()"' + (productPicks.size ? ' hidden' : '') + '>预览待发布商品（全表）</button>' : '') +
      '<div id="publication-result" role="status">' + publicationPanel() + '</div>'
    : '';
  var truncated = pub.truncated ? '<p class="muted">此处仅显示前 ' + list.length + ' 件商品。搜索、筛选和勾选仅限已加载范围。' + (canPublish ? '全表预览不受筛选限制。' : '') + '</p>' : '';
  var tools = '', extras = '';
  if (FILE_PRODUCTS) {
    var filters = [['all',pub.truncated ? '已加载' : '全部'],['quote','报价异常'],['expiry','过期或 7 天内到期'],['emptyStock','无库存']];
    if (canPublish) filters.push(['pending','待公开'],['check','待核对']);
    tools = '<div class="row product-tools"><input type="search" aria-label="搜索名称或商品编号" placeholder="搜索名称或商品编号" value="' + esc(productQuery) + '" oninput="productQuery=this.value;applyProductFilter()">' +
      '<select aria-label="筛选商品" onchange="productFilter=this.value;applyProductFilter()">' + filters.map(function (f) {
        return '<option value="' + f[0] + '"' + (productFilter === f[0] ? ' selected' : '') + '>' + f[1] + '</option>';
      }).join('') + '</select><span id="product-count" role="status">匹配 ' + list.filter(productMatches).length + ' 件</span>' +
      (ROLE === 'owner' ? '<button class="act primary" onclick="addProduct()">＋添加商品</button>' : '') + '</div>';
    extras = '<dialog id="product-dialog" aria-labelledby="product-dialog-title" oncancel="event.preventDefault();cancelProductEdit()"></dialog>' +
      '<div id="product-feedback" role="status" tabindex="-1"></div><div id="buyer-experience"></div><div id="staff-panel"></div>' +
      (canPublish ? '<button class="act pub-one" onclick="changeProductPicks(true)"' + (!known ? ' disabled' : '') + '>选择当前筛选结果</button><div class="product-selection" id="product-selection" aria-live="polite">' + productSelection().html + '</div>' : '');
    if (ROLE !== 'owner' && ROLE !== 'operator') importControls = '';
  }
  return '<section class="card' + (FILE_PRODUCTS ? ' product-list' : '') + '"><h2>商品列表（' + list.length + '）</h2>' + truncated + tools + trialControls(!list.length) + importControls + '<div id="pub-first">' + singleStep(list, pub) + '</div>' + summary + extras +
    (rows ? table : '<p class="muted">还没有商品。' + (importControls ? '试一件商品，或直接上传文件。' : '') + '</p>') + publishControls + '</section>';
}
function addProduct() {
  $('try-item').open = true;
  $('try-input').focus();
}

${collectionControls(alipayQrLimits)}
function mountSupport(sequence) {
  var root = $("support-content");
  var idPattern = /^CS-[0-9a-f-]{36}$/;
  var labels = { WAITING_MERCHANT: "等待领取", IN_PROGRESS: "人工处理中", RESOLVED: "本地工单已解决" };
  var selection = 0;
  function visible() { return current === "support" && sequence === viewSequence; }
  function problem(error) { if (visible()) bar(error.message, true); }
  function text(parent, tag, value) {
    var node = document.createElement(tag); node.textContent = value; parent.appendChild(node); return node;
  }
  function button(parent, title, action) {
    var node = text(parent, "button", title);
    node.type = "button"; node.className = "act"; node.onclick = action; return node;
  }
  function detail(id) {
    if (!idPattern.test(id)) return;
    var selected = ++selection;
    var panel = $("support-detail"); panel.textContent = "";
    call("GET", "/support/cases/" + id).then(function (item) {
      if (!visible() || selection !== selected) return;
      text(panel, "h3", item.case_id + " · " + labels[item.state]);
      if (item.sku) text(panel, "p", "SKU：" + item.sku);
      text(panel, "p", item.description);
      item.replies.forEach(function (entry) {
        text(panel, "p", (entry.kind === "resolved" ? "解决说明：" : "已保存：") + entry.text);
      });
      if (!item.access_active) { text(panel, "p", "买家原会话不可继续，不代表工单已关闭。"); return; }
      function change(action, payload) {
        var controls = Array.from(panel.querySelectorAll("button"));
        controls.forEach(function (control) { control.disabled = true; });
        payload.expected_revision = item.revision;
        call("POST", "/support/cases/" + id + "/" + action, payload).then(function () {
          if (!visible() || selection !== selected) return;
          bar(action === "reply" ? "已保存，可供原会话查看；未核实交付。" : "工单已更新。", false);
          load(); detail(id);
        }).catch(function (error) {
          if (selection === selected) problem(error);
        }).finally(function () { controls.forEach(function (control) { control.disabled = false; }); });
      }
      if (item.state === "WAITING_MERCHANT") {
        button(panel, "领取工单", function () { change("claim", {}); });
      } else if (item.state === "IN_PROGRESS" && item.held_by_me) {
        var label = text(panel, "label", "人工说明 ");
        var field = document.createElement("textarea"); field.maxLength = 2000; label.appendChild(field);
        function save(action) {
          if (!field.value.trim()) { bar("请先填写人工说明。", true); return; }
          if (!window.confirm(action === "reply" ? "将说明保存为买家在原会话可见的人工回复？" : "标记本地工单已解决并保存处理说明？")) return;
          change(action, { text: field.value });
        }
        button(panel, "保存给买家查看", function () { save("reply"); });
        button(panel, "记录解决", function () { save("resolve"); });
      }
      button(panel, "撤销买家会话访问", function () {
        if (window.confirm("使同一浏览器会话无法继续查看所有关联工单？此操作不会关闭工单。")) change("revoke", {});
      });
    }).catch(function (error) { if (selection === selected) problem(error); });
  }
  function load() {
    call("GET", "/support/cases").then(function (data) {
      if (!visible()) return;
      root.textContent = "";
      if (!data.cases.length) text(root, "p", "没有已登记的工单。");
      data.cases.forEach(function (item) {
        button(root, item.case_id + " · " + labels[item.state], function () { detail(item.case_id); });
      });
    }).catch(problem);
  }
  $("support-refresh").onclick = load;
  load();
}

function mountBuyerFollowups(sequence) {
  var root = $("buyer-followups-content");
  if (!root) return;
  call("GET", "/buyer-followups").then(function (data) {
    if (sequence !== viewSequence) return;
    root.textContent = "";
    var cases = data.cases || [];
    if (!cases.length) { root.textContent = "暂无待确认事项。"; return; }
    cases.forEach(function (item) {
      var section = document.createElement("section"); section.className = "card";
      var title = document.createElement("p");
      var topics = { quote_request: "人工报价", customization: "定制", capacity: "容量", features: "特点", overview: "简介", material: "材质", dimensions: "尺寸", weight: "重量", color: "颜色", delivery: "交期", stock: "备货", title: "名称" };
      var states = { pending: "待认领", in_progress: "处理中", answered: "已确认", closed_without_answer: "已关闭" };
      title.textContent = item.sku + " · " + (topics[item.topic] || item.topic) + " · " + (states[item.status] || item.status) + (item.quantity == null ? "" : " · 数量 " + item.quantity);
      section.appendChild(title);
      var ref = document.createElement("p"); ref.className = "muted";
      ref.textContent = item.case_ref + " · " + item.negotiation_id; section.appendChild(ref);
      var draft;
      function act(kind, label) {
        var button = document.createElement("button"); button.type = "button"; button.className = "act"; button.textContent = label;
        button.onclick = function () {
          var body = { version: item.version };
          if (kind === "answer") { body.answer = draft.value.trim(); if (!body.answer) { bar("请输入确认内容", true); return; } }
          button.disabled = true;
          call("POST", "/buyer-followups/" + encodeURIComponent(item.case_ref) + "/" + kind, body)
            .then(function () { if (sequence === viewSequence) mountBuyerFollowups(sequence); })
            .catch(function (e) { if (sequence === viewSequence) { bar(e.message, true); button.disabled = false; } });
        };
        section.appendChild(button);
      }
      if (item.status === "pending") act("claim", "认领");
      if (item.status === "in_progress" && item.topic !== "quote_request") {
        draft = document.createElement("textarea"); draft.maxLength = 600;
        draft.setAttribute("aria-label", "对买家的事实答复"); draft.placeholder = "仅填写本问题的事实答复，不要填写报价、隐私或内部条款。";
        section.appendChild(draft); act("answer", "确认供原买家查阅");
      }
      if (item.status === "pending" || item.status === "in_progress") act("close", "关闭（无答案）");
      if (item.status === "answered") act("close", "撤回已确认答案");
      root.appendChild(section);
    });
  }).catch(function (e) { if (sequence === viewSequence) root.textContent = e.message; });
}
function bindMerchantDisplayName(sequence) {
  var edit = $("merchant-name-edit");
  var form = $("merchant-name-form");
  if (!edit || !form) return;
  var input = $("merchant-name-input");
  var save = $("merchant-name-save");
  var cancel = $("merchant-name-cancel");
  if (trialShop && !input.value) {
    input.value = trialShop;
    form.hidden = false;
    edit.hidden = true;
  }
  edit.onclick = function () { form.hidden = false; edit.hidden = true; input.focus(); };
  cancel.onclick = function () { form.reset(); form.hidden = true; edit.hidden = false; edit.focus(); };
  form.onsubmit = function (event) {
    event.preventDefault();
    var name = input.value.trim();
    if (!name) { bar("请输入商家显示名。", true); return; }
    save.disabled = cancel.disabled = input.disabled = true;
    call("POST", "/runtime/display-name", { display_name: name }).then(function () {
      if (sequence !== viewSequence) return;
      bar("商家显示名已保存。", false);
      refresh();
    }).catch(function (error) {
      if (sequence !== viewSequence) return;
      save.disabled = cancel.disabled = input.disabled = false;
      bar(error.message, true);
    });
  };
}
var views = {
  buyerFollowups: function () {
    return Promise.resolve('<section class="card"><h2>买家待确认</h2><p>确认后只供原买家主动查询，不发微信、不改变报价。</p><div id="buyer-followups-content">加载中…</div></section>');
  },
  support: function () {
    return Promise.resolve('<section class="card"><h2>人工售后</h2><p>仅本地预览：不验证订单，不代表外部平台处理。</p>' +
      '<button class="act" type="button" id="support-refresh">刷新待办</button><div id="support-content"></div><div id="support-detail"></div></section>');
  },
${weixinView()}
${collectionView}
  status: function () {
    var seq = viewSequence;
    return call("GET", "/runtime/status").then(function (s) {
      if (seq !== viewSequence) return "";
      managerRuntime = s;
      var failed = s.readiness && s.readiness.failed_checks || [];
      var nameEditor = s.merchant_name_editable && ROLE === "owner"
        ? ' <button id="merchant-name-edit" type="button" class="act">编辑显示名</button>' +
          '<form id="merchant-name-form" hidden>' +
          '<label for="merchant-name-input">商家显示名</label> ' +
          '<input type="text" id="merchant-name-input" required maxlength="80" value="' +
          esc(s.merchant_name === ${displayNamePlaceholder} ? "" : s.merchant_name || "") + '">' +
          '<div class="row"><button id="merchant-name-save" class="act primary" type="submit">保存</button>' +
          '<button id="merchant-name-cancel" class="act" type="button">取消</button></div>' +
          '<p class="muted">' + (s.merchant_name_needs_update
            ? '首次设置的名称可用于名片预览。保存不会发布名片或改动已确认的公开资料。'
            : '此处只改工作台显示名，不会改动公开名片。') + '</p></form>'
        : "";
      var home = ownerDesk() ? '<section class="card"><div id="manager-home">正在核对店铺和商品…</div>' +
        '<p id="store-progress" class="muted" aria-live="polite"></p></section>' +
        '<section class="card"><h2>询价与待办</h2><div id="manager-figures">正在读取经营数据…</div></section>' : '';
      var html = home + '<div class="card" id="runtime-settings"><h2>运行状态</h2><table>' +
        "<tr><th>商家显示名</th><td>" + esc(s.merchant_name || "-") + nameEditor + "</td></tr>" +
        "<tr><th>接待开关</th><td>" + (s.service_state === "OPERATING" ? "已开启" : statePill(s.service_state)) + "</td></tr></table>" +
        "<details><summary>版本与诊断</summary><table>" +
        "<tr><th>部署代次</th><td>" + esc(s.generation) + "</td></tr>" +
        "<tr><th>Runtime</th><td>" + esc(s.runtime_version) + "（管理 API v" + esc(s.api_version) + "）</td></tr>" +
        "<tr><th>就绪</th><td>" + (s.readiness && s.readiness.ready
          ? '<span class="pill ok">就绪</span>'
          : '<span class="pill bad">未就绪</span> ' + esc(failed.join("、"))) + "</td></tr>" +
        "<tr><th>能力</th><td>管理页 " + (s.capabilities.management_page ? "✓" : "✗") +
        "；对话工具 " + (s.capabilities.dialog_tools ? "实例已提供，授权请在会话核实" : "未启用") + "</td></tr>" +
        '</table><p class="muted">更新于 ' + esc(s.observed_at) + "</p></details>";
      if (s.merchant_name_needs_update) {
        html += '<p class="muted">发布名片前，请先设置用于公开资料的商家显示名。</p>';
      }
      if (productReason(s) === "PRODUCTS_NOT_CONFIGURED") {
        html += '<p class="muted">可先保存商品，再确认店铺。只有经本人确认发布的商品才会公开。</p>';
      }
      if (s.service_state === "OPERATING") {
        html += '<div class="row"><button class="act danger" onclick="pauseService()">暂停接待</button>' +
          '<span class="muted">暂停后拒新询价；既有会话不受影响。</span></div>';
      } else if (s.service_state === "PAUSED") {
        if (ROLE === "owner") {
          html += '<div class="row"><button class="act primary" onclick="resumeService()">恢复接待</button>' +
            '<span class="muted">恢复需通过就绪检查（owner）。</span></div>';
        } else {
          html += '<p class="muted">恢复接待需要 owner 角色。</p>';
        }
      }
      return appendCatalogSetup(html + "</div>" + (s.runtime_upgrade_available ? ${JSON.stringify(managedUpgradePanel)} : ""));
    });
  },
  products: function (task) {
    var canPublish = FILE_PRODUCTS && CATALOG_CONNECT && ROLE === "owner";
    var sequence = viewSequence;
    return Promise.all([productPages(sequence), canPublish ? fetchPublicationStatus() : null]).then(function (results) {
      if (sequence !== viewSequence || !results[0]) return "";
      var data = results[0], pub = results[1] || {published:Object.create(null)};
      pendingProduct = data.pending;
      if (canPublish) selectPublicationScope(pub.scopeId, true);
      if (ownerDesk() && task) {
        productQuery = '';
        productFilter = ['expiry','emptyStock','pending'].includes(task) ? task : 'all';
      }
      pub.canPublish = canPublish;
      pub.truncated = data.truncated;
      return renderProducts(data.items, pub);
    });
  },
  approvals: function () {
    return call("GET", "/approvals").then(function (p) {
      var rows = (p.items || []).map(function (it) {
        return "<tr><td>" + esc(it.candidate_id) + "</td><td>" + esc(it.summary) + "</td><td>" +
          '<span class="pill warn">' + esc(it.status) + "</span></td><td>" + esc(it.expires_at) + "</td>" +
          '<td><pre class="digest">' + esc(it.arguments_hash) + "</pre></td>" +
          '<td><button class="act primary" onclick="decide(\\'' + esc(it.candidate_id) + '\\',true)">批准</button> ' +
          '<button class="act danger" onclick="decide(\\'' + esc(it.candidate_id) + '\\',false)">拒绝</button></td></tr>';
      }).join("");
      return '<div class="card"><h2>待审批（' + (p.items || []).length + "）</h2>" +
        (rows ? "<table><tr><th>候选</th><th>内容</th><th>状态</th><th>有效期</th><th>参数摘要</th><th>操作</th></tr>" + rows + "</table>"
              : '<p class="muted">暂无待审批请求。</p>') +
        '<p class="muted">批准/拒绝只在本页完成；对话里的“同意”不构成批准。</p></div>';
    });
  },
  negotiations: function () {
    var qs = "/negotiations?limit=20&status=" + encodeURIComponent(NEG_STATUS) +
      (NEG_CURSOR ? "&cursor=" + encodeURIComponent(NEG_CURSOR) : "");
    return call("GET", qs).then(function (page) {
      if (NEG_OPEN) return negotiationDetail(NEG_OPEN);
      var filters = [["all", "全部"], ["active", "进行中"], ["agreement", "已达成"]].map(function (f) {
        return '<button class="act' + (NEG_STATUS === f[0] ? " primary" : "") + '" onclick="setNegStatus(\\'' + f[0] + '\\')">' + f[1] + "</button>";
      }).join(" ");
      var rows = (page.items || []).map(function (it) {
        return "<tr><td>" + esc(it.recorded_at) + "</td><td>" + esc(it.negotiation_id) + "</td>" +
          "<td>" + phasePill(it.phase, it.agreement) + "</td><td>" + esc(it.sku || "-") + "</td>" +
          "<td>" + esc(it.quantity == null ? "-" : it.quantity) + "</td>" +
          "<td>" + esc(it.price_minor == null ? "-" : it.price_minor) + "</td>" +
          "<td>" + (it.needs_attention ? '<span class="pill warn">待回应</span>' : '<span class="muted">—</span>') + "</td>" +
          '<td><button class="act" onclick="openNegotiation(\\'' + esc(it.negotiation_id) + '\\')">查看时间线</button></td></tr>';
      }).join("");
      var pager = '<div class="row" style="margin-top:8px">' +
        (NEG_CURSOR ? '<button class="act" onclick="negPage(\\'\\')">上一页</button>' : "") +
        (page.next_cursor ? '<button class="act" onclick="negPage(\\'' + esc(page.next_cursor) + '\\')">下一页</button>' : "") +
        '<span class="muted">共 ' + (page.total == null ? "-" : page.total) + " 条</span></div>";
      return '<div class="card"><h2>会话旁观（只读）</h2>' +
        '<div class="row" style="margin-bottom:8px">' + filters + "</div>" +
        (rows ? "<table><tr><th>最近活动</th><th>磋商</th><th>相位</th><th>SKU</th><th>数量</th><th>单价（最小币单位）</th><th>待回应</th><th>操作</th></tr>" + rows + "</table>"
              : '<p class="muted">当前过滤条件下没有磋商记录。</p>') + pager +
        '<p class="muted">本页仅旁观：不能在这里向买家发送消息；回复都在接待会话内完成。买家只以协议身份出现，不展示私密联系方式。</p></div>';
    });
  },
  reports: function () {
    var periods = [["day", "今日"], ["week", "本周"], ["month", "本月"]].map(function (p) {
      return '<button class="act' + (REP_PERIOD === p[0] ? " primary" : "") + '" onclick="setRepPeriod(\\'' + p[0] + '\\')">' + p[1] + "</button>";
    }).join(" ");
    return call("GET", "/reports?period=" + encodeURIComponent(REP_PERIOD)).then(function (r) {
      var names = {
        distinct_buyers: "去重买家数",
        inquiry_buyers: "询价买家数",
        inquiry_events: "询价次数（含询报单）",
        contact_events: "全部触达事件",
        negotiations: "磋商数",
        agreements_reached: "达成非绑定协议",
        human_escalations: "进入人工处理",
      };
      var rows = Object.keys(names).map(function (key) {
        var m = (r.metrics || {})[key] || {};
        if (!m.available) {
          return "<tr><th>" + names[key] + "</th><td>" + esc(UNAVAILABLE_LABEL) +
            '</td><td class="muted">' + esc(unavailableReason(m.reason)) + "</td><td>-</td></tr>";
        }
        var pct = m.change_pct == null ? "-" : (m.change_pct > 0 ? "+" : "") + m.change_pct + "%";
        var delta = m.delta > 0 ? "+" + m.delta : String(m.delta);
        return "<tr><th>" + names[key] + "</th><td>" + esc(m.value) + "</td><td>" + esc(m.previous) +
          "</td><td>" + esc(delta) + "（" + esc(pct) + "）</td></tr>";
      }).join("");
      var skuRows = (r.top_skus || []).map(function (s) {
        return "<tr><td>" + esc(s.sku) + "</td><td>" + esc(s.contact_events) + "</td><td>" +
          esc(s.distinct_buyers) + "</td><td>" + esc(s.negotiations) + "</td></tr>";
      }).join("");
      var terms = (r.recent_inquiry_terms || []).map(function (t) {
        return "<tr><td>" + esc(t.token) + "</td><td>" + esc(t.count) + "</td></tr>";
      }).join("");
      var trend = (r.series || []).map(function (p) {
        var max = 1;
        (r.series || []).forEach(function (q) { if (q.contact_events > max) max = q.contact_events; });
        var w = Math.round((p.contact_events / max) * 100);
        return '<div class="trendrow"><span class="muted">' + esc(p.day.slice(5)) + "</span>" +
          '<div class="trendbar"><div class="trendfill" style="width:' + w + '%"></div></div>' +
          "<span>" + esc(p.contact_events) + "</span></div>";
      }).join("");
      return '<div class="card"><h2>运营报告</h2><div class="row" style="margin-bottom:8px">' + periods + "</div>" +
        '<p class="muted">窗口 ' + esc(r.window && r.window.since) + " 至 " + esc(r.window && r.window.until_exclusive) +
        "（UTC）；对比上一周期 " + esc(r.previous_window && r.previous_window.since) + " 至 " +
        esc(r.previous_window && r.previous_window.until_exclusive) + "。</p>" +
        "<table><tr><th>指标</th><th>本周期</th><th>上一周期</th><th>变化</th></tr>" + rows + "</table>" +
        '<p class="muted">「进入人工处理」= 磋商进入澄清等待或生成人工交接候选；非绑定协议按账本 AGREEMENT_REACHED 事实统计。</p></div>' +
        '<div class="card"><h2>SKU 热度 Top 10</h2>' +
        (skuRows ? "<table><tr><th>SKU</th><th>触达</th><th>去重买家</th><th>磋商</th></tr>" + skuRows + "</table>"
                 : '<p class="muted">' + esc(UNAVAILABLE_LABEL) + "（没有触达统计数据）</p>") + "</div>" +
        '<div class="card"><h2>最近询价关键词（原文计数）</h2>' +
        (terms ? "<table><tr><th>问题 code</th><th>次数</th></tr>" + terms + "</table>"
               : '<p class="muted">当前窗口没有询价问题记录。</p>') +
        '<p class="muted">仅统计买家询价问题 code 原文出现次数；主题归纳（LLM）属后续工作。</p></div>' +
        '<div class="card"><h2>触达趋势（按日）</h2>' +
        (trend || '<p class="muted">' + esc(UNAVAILABLE_LABEL) + "</p>") + "</div>";
    });
  },
  policy: function () {
    return Promise.all([
      call("GET", "/policy"),
      // 商品源不可读时仍保留高级 JSON 模式；规则页不应整体 503。
      call("GET", "/products?limit=100").catch(function () { return { items: [] }; }),
    ]).then(function (results) {
      var pol = results[0] || {};
      var products = (results[1] && results[1].items) || [];
      POLICY_SUMMARY = pol;
      POLICY_PRODUCTS = products;
      var autoOn = pol.auto_quote !== false;
      var productRows = products.map(function (it) {
        var sku = String(it.sku || "");
        var currentDiscount = pol.sku_discounts && pol.sku_discounts[sku] != null
          ? String(pol.sku_discounts[sku]) : "";
        var floorConfigured = (pol.sku_floors_configured || []).indexOf(sku) !== -1;
        var price = it.money && it.money.amount_minor != null
          ? esc(it.money.currency || "") + " " + (Number(it.money.amount_minor) / 100).toFixed(2)
          : (it.currency ? esc(it.currency) + " " + esc(it.price) : "-");
        return '<tr data-sku="' + esc(sku) + '" data-current-discount="' + esc(currentDiscount) +
          '" data-floor-configured="' + (floorConfigured ? "1" : "0") + '">' +
          '<td class="mono">' + esc(sku) + '<input type="hidden" class="sku-rule-sku" value="' + esc(sku) + '"></td>' +
          '<td>' + esc(it.title || "-") + '<div class="muted">' + esc(productStatusLabel(it)) + "</div></td>" +
          '<td>' + price + "</td>" +
          '<td>' + esc(currentDiscount === "" ? "继承全局 " + (pol.global_discount == null ? 0 : pol.global_discount) + "%" : currentDiscount + "%") + "</td>" +
          '<td><input type="text" class="sku-rule-discount" inputmode="decimal" placeholder="新折扣 %" aria-label="' + esc(sku) + ' 新折扣"></td>' +
          '<td>' + esc(floorConfigured ? "已设置（不显示）" : "未设置") + "</td>" +
          '<td><input type="text" class="sku-rule-floor" inputmode="decimal" placeholder="新底价（元）" aria-label="' + esc(sku) + ' 新底价"></td>' +
          '<td><label class="consent-label"><input type="checkbox" class="sku-rule-clear-floor"' + (floorConfigured ? "" : " disabled") + "> 清除</label></td>" +
          '<td><label class="consent-label"><input type="checkbox" class="sku-rule-clear-discount"' + (currentDiscount === "" ? " disabled" : "") + "> 清除</label></td>" +
          "</tr>";
      }).join("");
      var skuTable = products.length
        ? '<div class="table-scroll"><table id="pf-sku-rules"><thead><tr><th>SKU</th><th>商品</th><th>当前价</th><th>当前折扣</th><th>新折扣</th><th>当前底价</th><th>新底价</th><th>清除底价</th><th>清除折扣</th></tr></thead><tbody>' +
          productRows + "</tbody></table></div>" +
          '<button class="act" type="button" onclick="addSkuRuleRow()">添加未列出的 SKU</button>'
        : '<p class="muted">商品源暂不可读；仍可用下方高级 JSON 模式。恢复商品源后这里会按商品逐行显示。</p>';
      return '<div class="card"><h2>当前报价规则</h2><table>' +
        "<tr><th>规则版本</th><td>" + esc(pol.policy_revision) + "</td></tr>" +
        '<tr><th>内容摘要</th><td><pre class="digest">' + esc(pol.digest) + "</pre></td></tr></table>" +
        '<p class="muted">底价等敏感值不出现在本页接口；提交草稿后由系统校验并原子生效。' +
        "上架/下架在Kiwi网关商家后台设置；商品上架后长期有效。数据有效期只影响自动报价，不改变上架状态。</p></div>" +
        (ROLE === "owner" || ROLE === "operator"
          ? '<div class="card"><h2>常用规则表单</h2>' +
            '<p class="muted">留空的全局字段不会写进补丁；按商品规则只提交你填写或勾选清除的行。提交后生成规则变更草稿，再确认才生效。</p>' +
            '<table>' +
            '<tr><th>自动应价</th><td><select id="pf-auto">' +
            '<option value="on"' + (autoOn ? " selected" : "") + ">开启</option>" +
            '<option value="off"' + (autoOn ? "" : " selected") + ">关闭</option></select>" +
            '<span class="muted">关闭后需人工确认价格。是否已登记跟进请查看待办</span></td></tr>' +
            '<tr><th>全局最低单价（元）</th><td><input type="text" id="pf-floor" placeholder="留空不修改"></td></tr>' +
            '<tr><th>最大自动折扣（%）</th><td><input type="text" id="pf-discount" placeholder="0–100，留空不修改"></td></tr>' +
            '<tr><th>交期承诺（天）</th><td><input type="text" id="pf-lead" placeholder="正数，留空不修改"></td></tr>' +
            '<tr><th>报价有效期（秒）</th><td><input type="text" id="pf-ttl" placeholder="正数，留空不修改"></td></tr>' +
            '<tr><th>按商品规则</th><td>' + skuTable +
            '<span class="muted">为每件商品单独设置常态折扣与私有底价；未填写的行保持原值。当前底价金额不回显（隐私），只显示是否已设置。</span></td></tr>' +
            '<tr><th>超出范围转人工</th><td><span class="row">' +
            '<label><input type="checkbox" id="pf-hr-below" checked> 低于底价</label>' +
            '<label><input type="checkbox" id="pf-hr-warranty"> 特殊售后条款</label>' +
            '<label><input type="checkbox" id="pf-hr-suspicious"> 可疑内容</label></span>' +
            '<select id="pf-hr"><option value="">不修改</option><option value="set">按左侧勾选设置</option></select></td></tr>' +
            "</table>" +
            '<div class="row" style="margin-top:8px"><button class="act primary" onclick="draftPolicyForm()">生成规则草稿</button>' +
            '<span class="muted">促销等复杂字段仍用下方高级模式。</span></div><div id="polformresult"></div></div>' +
            '<div class="card"><h2>高级：JSON patch 模式</h2>' +
            '<p class="muted">仅用于促销等无法用上表表达的完整 patch。文件商品店按本店商品表核对库存，修改来源文字不会接通外部仓库。</p>' +
            '<textarea id="patch" rows="8" aria-label="高级规则 JSON patch"></textarea>' +
            '<div class="row" style="margin-top:8px"><button class="act" onclick="draftPolicy()">保存草稿</button>' +
            '<span class="muted">保存后生成草稿摘要，再点提交才生效。</span></div><div id="polresult"></div></div>'
          : '<div class="card"><p class="muted">规则调整需要 operator/owner 角色。</p></div>');
    });
  },
  operating: function () {
    return call("GET", "/operating-plans").then(function (p) {
      var plans = p.plans || [];
      var rows = plans.map(function (plan) {
        return "<tr><td>" + esc(plan.sku) + "</td><td>" + esc(plan.source) + " / " + esc(plan.source_account_id) + "</td><td>" +
          '<span class="pill ' + (plan.status === "ACTIVE" ? "ok" : "warn") + '">' + esc(plan.status) + "</span></td><td>" +
          esc(plan.effective_from) + " ~ " + esc(plan.effective_to || "长期") + "</td><td>" +
          esc(plan.authorization && plan.authorization.owner || "-") + "</td><td>" + esc(plan.revision) + "</td></tr>";
      }).join("");
      return '<div class="card"><h2>商品经营（' + plans.length + '）</h2>' +
        '<p class="muted">经营计划绑定商品、适用条件、授权与生效区间；暂停只撤销执行资格，不释放区间。</p>' +
        (rows ? "<table><tr><th>SKU</th><th>来源 / 账户</th><th>状态</th><th>生效区间</th><th>负责人</th><th>版本</th></tr>" + rows + "</table>"
          : '<p class="muted">暂无经营计划。先在 API 创建计划，再开始接收该商品的需求。</p>') + "</div>" +
        (ROLE === "owner" ? '<div class="card"><h2>新建经营计划</h2>' +
          '<p class="muted">首版表单只覆盖计划身份与生效区间；条件/动作/授权以 JSON 提交，字段在 M0 冻结。</p>' +
          '<textarea id="plan-json" rows="6" aria-label="经营计划 JSON"></textarea>' +
          '<div class="row" style="margin-top:8px"><button class="act primary" onclick="createPlan()">创建计划</button></div><div id="plan-result"></div></div>' : "");
    });
  },
  sales: function () {
    return Promise.all([call("GET", "/opportunities"), call("GET", "/followups")]).then(function (r) {
      var opportunities = r[0].opportunities || [];
      var followups = r[1].followups || [];
      var oppRows = opportunities.map(function (o) {
        return "<tr><td>" + esc(o.opportunity_id) + "</td><td>" + esc(o.status) + "</td><td>" +
          esc(o.owner) + "</td><td>" + esc(o.next_action || "—") + "</td><td>" +
          esc(o.next_action_due_at || "—") + "</td><td>" + esc(o.waiting_reason || "—") + "</td></tr>";
      }).join("");
      var fuRows = followups.map(function (f) {
        return "<tr><td>" + esc(f.task_id) + "</td><td>" + esc(f.action_type) + "</td><td>" +
          esc(f.status) + "</td><td>" + esc(f.due_at || "—") + "</td><td>" +
          esc(f.attempts + " / " + f.max_attempts) + "</td></tr>";
      }).join("");
      return '<div class="card"><h2>待处理机会（' + opportunities.length + '）</h2>' +
        (oppRows ? "<table><tr><th>机会</th><th>状态</th><th>负责人</th><th>下一动作</th><th>到期</th><th>等待原因</th></tr>" + oppRows + "</table>"
          : '<p class="muted">暂无机会。人工录入或真实入口进入后会出现在这里。</p>') + "</div>" +
        '<div class="card"><h2>跟进任务（' + followups.length + '）</h2>' +
        '<p class="muted">P0 产物是商家待办与草稿；没有可靠客户通道时不会自动外发。</p>' +
        (fuRows ? "<table><tr><th>任务</th><th>动作</th><th>状态</th><th>到期</th><th>尝试</th></tr>" + fuRows + "</table>"
          : '<p class="muted">暂无跟进任务。</p>') + "</div>";
    });
  },
  outcomes: function () {
    return call("GET", "/orders").then(function (p) {
      var orders = p.orders || [];
      var rows = orders.map(function (o) {
        return "<tr><td>" + esc(o.record_id) + "</td><td>" + esc(o.source_namespace) + " / " + esc(o.external_order_id) + "</td><td>" +
          '<span class="pill ' + (o.evidence_source === "external_verified" ? "ok" : "warn") + '">' + esc(o.evidence_source) + "</span></td><td>" +
          esc(o.payment_status || "—") + "</td><td>" + esc(o.fulfillment_status || "—") + "</td><td>" +
          esc(o.observed_at || "—") + "</td></tr>";
      }).join("");
      return '<div class="card"><h2>经营结果（' + orders.length + '）</h2>' +
        '<p class="muted">订单存在、证据来源、归因与贡献分开呈现；人工申报不会自动升级为外部已核实。</p>' +
        (rows ? "<table><tr><th>订单</th><th>来源 / 外部ID</th><th>证据</th><th>支付</th><th>履约</th><th>观察时间</th></tr>" + rows + "</table>"
          : '<div class="empty-state"><p>尚未记录订单。</p><p class="muted">人工/CSV 申报可用；真实外部订单源需 M0 冻结 SourceContract 后接入。</p></div>') +
        "</div>" +
        (ROLE === "owner" || ROLE === "operator"
          ? '<div class="card"><h2>记录人工订单申报</h2>' +
            '<p class="muted">申报只写人工证据；外部核验需受信来源返回有效事实。</p>' +
            '<textarea id="order-json" rows="6" aria-label="订单申报 JSON"></textarea>' +
            '<div class="row" style="margin-top:8px"><button class="act primary" onclick="submitOrderReport()">记录申报</button></div><div id="order-result"></div></div>'
          : "");
    });
  },
};

</script>
<script>
/* 暂停/恢复与规则/导入/审批的命令实现。 */
function currentRevision(cb) {
  call("GET", "/runtime/status").then(cb).catch(function (e) { bar(e.message, true); });
}
/* 商品经营：首版只接受完整 JSON；字段枚举在 M0 冻结，页面不替商家猜。 */
function submitOrderReport() {
  var raw = $("order-json").value;
  var body;
  try { body = JSON.parse(raw); } catch (e) { bar("订单申报 JSON 无效", true); return; }
  if (!body || typeof body !== "object" || Array.isArray(body)) { bar("订单申报必须是 JSON 对象", true); return; }
  call("POST", "/orders/reports", body).then(function (order) {
    $("order-result").innerHTML = '<pre class="digest">' + esc(order.record_id) + " · " + esc(order.evidence_source) + "</pre>";
    bar("订单申报已记录（人工证据）");
    refresh();
  }).catch(function (e) { bar(e.message, true); });
}
function createPlan() {
  var raw = $("plan-json").value;
  var body;
  try { body = JSON.parse(raw); } catch (e) { bar("经营计划 JSON 无效", true); return; }
  if (!body || typeof body !== "object" || Array.isArray(body)) { bar("经营计划必须是 JSON 对象", true); return; }
  body.idempotency_key = key("plan");
  call("POST", "/operating-plans", body).then(function (plan) {
    $("plan-result").innerHTML = '<pre class="digest">' + esc(plan.plan_id) + "</pre>";
    bar("经营计划已创建");
    refresh();
  }).catch(function (e) { bar(e.message, true); });
}
/* 会话旁观 / 运营报告的视图状态（只读；不能从这里发消息）。 */
var NEG_STATUS = "all";
var NEG_CURSOR = "";
var NEG_OPEN = null;
var REP_PERIOD = "day";
var UNAVAILABLE_LABEL = "不可得";
function unavailableReason(reason) {
  return {
    merchant_stats_unavailable: "没有买家触达统计数据（stats.sqlite 不存在）",
    negotiation_ledger_unavailable: "磋商账本不可读",
  }[reason] || "数据源未配置";
}
function phasePill(phase, agreement) {
  if (agreement) return '<span class="pill ok">已达成</span>';
  var map = {
    OPEN: ["", "开放"], AWAITING_CLARIFICATION: ["warn", "澄清等待"],
    OFFER_OPEN: ["", "报价中"], DECLINED: ["bad", "已婉拒"],
    WITHDRAWN: ["bad", "已撤回"], CANCELLED: ["bad", "已取消"], EXPIRED: ["warn", "已过期"],
  };
  var it = map[phase] || ["warn", phase];
  return it[0] ? '<span class="pill ' + it[0] + '">' + esc(it[1]) + "</span>" : '<span class="pill">' + esc(it[1]) + "</span>";
}
function setNegStatus(status) { NEG_STATUS = status; NEG_CURSOR = ""; NEG_OPEN = null; refresh(); }
function negPage(cursor) { NEG_CURSOR = cursor; refresh(); }
function openNegotiation(id) { NEG_OPEN = id; refresh(); }
function closeNegotiation() { NEG_OPEN = null; refresh(); }
function negotiationDetail(id) {
  return call("GET", "/negotiations/" + encodeURIComponent(id)).then(function (d) {
    var entries = (d.timeline || []).map(function (e) {
      var who = e.direction === "buyer" ? '<span class="pill">买家</span>'
        : e.direction === "merchant" ? '<span class="pill">商家</span>'
        : '<span class="muted">系统</span>';
      var rule = e.rule_summary ? esc(e.rule_summary) : '<span class="muted">' + UNAVAILABLE_LABEL + "</span>";
      return "<tr><td>" + esc(e.at) + "</td><td>" + who + "</td><td>" + esc(e.action) + "</td>" +
        "<td>" + esc(e.summary) + "</td><td>" + rule + "</td>" +
        "<td>" + (e.manual_review ? '<span class="pill warn">转人工</span>' : "—") + "</td></tr>";
    }).join("");
    return '<div class="card"><h2>磋商 ' + esc(d.negotiation_id) + "（时间线）</h2>" +
      '<button class="act" onclick="closeNegotiation()">← 返回列表</button>' +
      "<table><tr><th>相位</th><td>" + phasePill(d.phase, d.agreement) + "</td></tr>" +
      "<tr><th>SKU</th><td>" + esc(d.sku || "-") + "</td></tr>" +
      "<tr><th>数量</th><td>" + esc(d.quantity == null ? "-" : d.quantity) + "</td></tr>" +
      "<tr><th>最新单价（最小币单位）</th><td>" + esc(d.price_minor == null ? "-" : d.price_minor) + "</td></tr>" +
      "<tr><th>买家（协议身份）</th><td>" + esc(d.buyer_ref) + "</td></tr>" +
      "<tr><th>最近活动</th><td>" + esc(d.recorded_at) + "</td></tr></table>" +
      (entries
        ? "<table style=\\"margin-top:10px\\"><tr><th>时间</th><th>方向</th><th>动作</th><th>内容</th><th>规则依据</th><th>人工</th></tr>" + entries + "</table>"
        : '<p class="muted">账本中没有消息事件。</p>') +
      '<p class="muted">「规则依据」不可得 = 账本未记录该步的规则事实；规则数值属私有数据，不在旁观视图展示。本页只读。</p></div>';
  });
}
function setRepPeriod(period) { REP_PERIOD = period; refresh(); }
function numberOrUndefined(raw) {
  var trimmed = String(raw == null ? "" : raw).trim();
  if (trimmed === "") return undefined;
  var value = Number(trimmed);
  return Number.isFinite(value) ? value : NaN;
}
function addSkuRuleRow() {
  var body = document.querySelector("#pf-sku-rules tbody");
  if (!body) return;
  var tr = document.createElement("tr");
  function addInput(cls, placeholder) {
    var input = document.createElement("input");
    input.type = "text";
    input.className = cls;
    input.placeholder = placeholder;
    var td = document.createElement("td");
    td.appendChild(input);
    tr.appendChild(td);
  }
  addInput("sku-rule-sku", "SKU");
  addInput("sku-rule-discount", "0–100");
  addInput("sku-rule-floor", "元");
  var td = document.createElement("td");
  var remove = document.createElement("button");
  remove.className = "act";
  remove.type = "button";
  remove.textContent = "删除";
  remove.addEventListener("click", function () { tr.remove(); });
  td.appendChild(remove);
  tr.appendChild(td);
  body.appendChild(tr);
}
function readSkuRules() {
  var rows = document.querySelectorAll("#pf-sku-rules tbody tr");
  var rules = [];
  var seen = {};
  for (var i = 0; i < rows.length; i += 1) {
    var skuEl = rows[i].querySelector(".sku-rule-sku");
    var discountEl = rows[i].querySelector(".sku-rule-discount");
    var floorEl = rows[i].querySelector(".sku-rule-floor");
    var clearDiscount = rows[i].querySelector(".sku-rule-clear-discount");
    var clearFloor = rows[i].querySelector(".sku-rule-clear-floor");
    var sku = skuEl ? String(skuEl.value || "").trim() : "";
    var discountRaw = discountEl ? String(discountEl.value || "").trim() : "";
    var floorRaw = floorEl ? String(floorEl.value || "").trim() : "";
    var clearingDiscount = !!(clearDiscount && clearDiscount.checked);
    var clearingFloor = !!(clearFloor && clearFloor.checked);
    var hasChange = discountRaw !== "" || floorRaw !== "" || clearingDiscount || clearingFloor;
    if (!hasChange) continue;
    if (sku === "") continue;
    if (seen[sku]) { bar("SKU 规则：SKU 重复：" + sku, true); return null; }
    seen[sku] = true;
    var rule = { sku: sku };
    if (discountRaw !== "" && clearingDiscount) {
      bar("SKU 规则：" + sku + " 不能同时填写并清除折扣", true);
      return null;
    }
    if (floorRaw !== "" && clearingFloor) {
      bar("SKU 规则：" + sku + " 不能同时填写并清除底价", true);
      return null;
    }
    if (clearingDiscount) rule.discount = null;
    if (clearingFloor) rule.floor = null;
    if (discountRaw !== "") {
      var discount = Number(discountRaw);
      if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
        bar("SKU 规则：" + sku + " 的常态折扣须在 0–100 之间", true);
        return null;
      }
      rule.discount = discount;
    }
    if (floorRaw !== "") {
      var floor = Number(floorRaw);
      if (!Number.isFinite(floor) || floor < 0) {
        bar("SKU 规则：" + sku + " 的底价须为非负数字（元）", true);
        return null;
      }
      rule.floor = floor;
    }
    if (rule.discount === undefined && rule.floor === undefined) {
      bar("SKU 规则：" + sku + " 至少填写折扣或底价", true);
      return null;
    }
    rules.push(rule);
  }
  return rules;
}
function draftPolicyForm() {
  var form = {};
  // 自动应价没有“不修改”：默认开启，提交时始终带上当前选择。
  var auto = $("pf-auto") ? $("pf-auto").value : "on";
  if (auto === "on" || auto === "off") form.auto = auto;
  var floor = numberOrUndefined($("pf-floor") && $("pf-floor").value);
  if (floor !== undefined) {
    if (Number.isNaN(floor) || floor < 0) { bar("最低单价须为非负数字（元）", true); return; }
    form.floor = floor;
  }
  var discount = numberOrUndefined($("pf-discount") && $("pf-discount").value);
  if (discount !== undefined) {
    if (Number.isNaN(discount) || discount < 0 || discount > 100) { bar("最大折扣须在 0–100 之间", true); return; }
    form.discount = discount;
  }
  var lead = numberOrUndefined($("pf-lead") && $("pf-lead").value);
  if (lead !== undefined) {
    if (Number.isNaN(lead) || lead <= 0) { bar("交期承诺须为正数（天）", true); return; }
    form.lead_days = lead;
  }
  var ttl = numberOrUndefined($("pf-ttl") && $("pf-ttl").value);
  if (ttl !== undefined) {
    if (Number.isNaN(ttl) || ttl <= 0 || !Number.isInteger(ttl)) { bar("报价有效期须为正整数（秒）", true); return; }
    form.ttl_seconds = ttl;
  }
  var hrMode = $("pf-hr") ? $("pf-hr").value : "";
  if (hrMode === "set") {
    var triggers = [];
    if ($("pf-hr-below") && $("pf-hr-below").checked) triggers.push("below_floor");
    if ($("pf-hr-warranty") && $("pf-hr-warranty").checked) triggers.push("exceptional_warranty");
    if ($("pf-hr-suspicious") && $("pf-hr-suspicious").checked) triggers.push("suspicious_content");
    form.human_review = triggers;
  }
  var skuRules = readSkuRules();
  if (skuRules === null) return;
  if (skuRules.length > 0) form.sku_rules = skuRules;
  if (Object.keys(form).length === 0) { bar("所有字段都留空：没有可提交的修改", true); return; }
  call("POST", "/policy/form-drafts", form)
    .then(function (draft) {
      $("polformresult").innerHTML = '<div class="card" style="margin-top:10px;background:#fbfcfd">' +
        "本次涉及字段：<b>" + esc((draft.applied_keys || []).join("、")) + "</b>；草稿 <b>" + esc(draft.draft_id) + "</b>" +
        '<pre class="digest">' + esc(draft.digest) + "</pre>" +
        '<button class="act primary" id="pfd-commit" data-draft-id="' + esc(draft.draft_id) + '" data-digest="' + esc(draft.digest) + '">确认提交生效</button>' +
        '<p class="muted">提交后由服务端按策略 schema 校验并原子生效（与高级模式同一确认流程）。</p></div>';
      bindPolicyCommit("pfd-commit");
    })
    .catch(function (e) { bar("表单草稿未保存：" + e.message, true); });
}
function pauseService() {
  currentRevision(function (s) {
    call("POST", "/runtime/safety-stops", {
      expected_revision: s.service_revision,
      reason: "商家在工作台暂停",
      idempotency_key: key("pause"),
    }).then(function () { bar("已暂停接待"); refresh(); })
      .catch(function (e) { bar("暂停失败：" + e.message, true); });
  });
}
function resumeService() {
  currentRevision(function (s) {
    call("POST", "/runtime/mode-drafts", {
      target_state: "OPERATING",
      expected_revision: s.service_revision,
      reason: "商家在工作台申请恢复接待",
    }).then(function (draft) {
      return trustedDecision(draft.candidate.candidate_id, "approve");
    }).then(function () { bar("已准备可信确认，请在确认页完成恢复接待"); })
      .catch(function (e) { bar("恢复失败：" + e.message, true); });
  });
}
function trustedDecision(candidateId, decision) {
  return call("POST", "/confirmations", { candidate_id: candidateId, decision: decision })
    .then(function (confirmation) {
      window.location.assign("/merchant/trusted/confirm?ref=" + encodeURIComponent(confirmation.request_ref));
    });
}
function decide(candidateId, approve) {
  trustedDecision(candidateId, approve ? "approve" : "reject")
    .catch(function (e) { bar("操作失败：" + e.message, true); });
}
var pendingImport = null;
function renderPublicationPreview(plan) {
  var missing = plan.missing_categories || [];
  var skipped = missing.length ? '<details><summary>跳过 ' + missing.length + ' 件缺少类目的商品</summary><p>' +
    missing.map(esc).join('、') + '。补齐类目后可另行发布。</p></details>' : '';
  // 已撤回/被平台暂停的 SKU 批量更新不会重新激活——显式列出，否则这些 SKU
  // 从此不可见且无任何提示。
  var inactive = plan.skipped_inactive || [];
  if (inactive.length) {
    var stateLabel = { WITHDRAWN: '已撤回', PAUSED: '平台暂停', SUSPENDED: '已暂停' };
    skipped += '<details><summary>跳过 ' + inactive.length + ' 件已撤回或平台暂停的商品（不会重新上架）</summary><p>' +
      inactive.map(function (item) { return esc(item.sku) + '（' + esc(stateLabel[item.publication_state] || item.publication_state) + '）'; }).join('、') +
      '。需修正的商品请修改后单件预览，其他情况请在 Kiwi 网关核对。</p></details>';
  }
  var unready = plan.skipped_unready || [];
  if (unready.length) skipped += '<p>未加入本次发布：' + unready.map(function(p) {
    return esc(p.sku) + '（' + esc(({PRODUCT_TEST_ONLY:"测试品",PRODUCT_PAUSED:"已暂停",PRODUCT_EXPIRED:"报价过期"})[p.reason] || "待核对") + '）';
  }).join("、") + '</p>';
  if (!plan.draft) return (missing.length ? '<p>请补充商品类目后再发布。</p>' : '<p>没有可发布的商品变更。</p>') + skipped;
  var rows = plan.draft.items.map(function (item) {
    var listing = item.listing;
    var fields = listing.attributes || {};
    return reviewCard(item.sku,listing.title,[['类目',listing.category],['交易平台',fields.trade_platform],
      ['状态',fields.status === 'active' ? '在售' : fields.status === 'paused' ? '暂停' : '未填写']]);
  }).join('');
  return '<h3>核对将发布到Kiwi网关的 ' + plan.draft.items.length + ' 件商品</h3>' + reviewShop() + skipped +
    rows + '<p>价格和库存留在店内，询价时按规则回复。首次上架每件占 1 个名额，更新不重复占用。' + listingSlots(productPublication.slots) + '</p>' +
    (publicationExpired(plan.draft) ? '<p>预览已过期，请重新预览。</p>' :
      !repairAllowed(plan.draft) ? '<p>商品暂停状态已变化，请重新核对。</p>' :
      '<button type="button" class="act primary" onclick="commitPublication()">' +
        (publicationRepair ? "确认修正并重新发布这 1 件" : plan.single ? "确认发布这 1 件" : "确认发布这批商品") + '</button> ') +
    '<button type="button" class="act" onclick="resetPublication()">取消</button>';
}
function publishSelectedProducts(indices) {
  if (!indices.length || indices.length > 100 || !productPublication.canPublish || !productPublication.known) return;
  var selections = [];
  for (var i of indices) {
    var p = productRows[i];
    if (!p || productSkipReason(p)) { bar("选择的商品已变化，请重新核对。",true); return; }
    selections.push({sku:p.sku, category:p.category || productPublication.categories[p.sku]});
  }
  return publishProducts(selections);
}
function publishProducts(selection) {
  if (publicationBusy || resumeDraft || productPublication.known === false) return;
  var scope = guideScope;
  if (publicationDraft !== null) { bar("请先处理上次发布的回执", true); return; }
  if (productEdit) {
    bar("请先保存或取消商品修改，再发布", true);
    return;
  }
  publicationBusy = true;
  lockPublicationSelection(true);
  showPublicationResult("<p>正在检查商品变更…</p>");
  var selected = selection ? (Array.isArray(selection) ? selection : [selection]) : [];
  var body = { changes_only:!selected.length, selections:selected };
  return call("POST", "/products/publication-drafts", body).then(function (data) {
    if (scope !== guideScope) return;
    var plan = selection ? {draft:data, single:selected.length === 1} : data;
    if (selection && (!Array.isArray(data.items) || data.items.length !== selected.length ||
        data.items.some(function(item,i) { return item.sku !== selected[i].sku || item.category !== selected[i].category; }))) {
      throw new Error("预览与选中的商品不一致，请刷新后核对");
    }
    if (plan.draft && (plan.draft.scope_id && plan.draft.scope_id !== productPublication.scopeId ||
        plan.draft.items.some(function(item) { return item.repair_quarantine && !(selection && selection.repair_quarantine); }))) {
      throw new Error("预览与本次选择不一致，请刷新后核对");
    }
    publicationRepair = !!(selection && selection.repair_quarantine);
    var html = renderPublicationPreview(plan);
    publicationDraft = plan.draft || null;
    publicationReceipts = [];
    if (publicationDraft) rememberStep("publication", publicationDraft.draft_id);
    showPublicationResult(html);
    var result = $("publication-result");
    if (current === "products" && result && result.scrollIntoView) result.scrollIntoView({block:"nearest"});
    lockPublicationSelection(!!publicationDraft);
  }).catch(function (err) {
    if (scope !== guideScope) return;
    showPublicationResult("<p>未能准备发布：" + esc(err.message) + "</p>");
    lockPublicationSelection(false);
  }).finally(function () { publicationBusy = false; });
}
function fetchPublicationStatus() {
  return call("GET", "/products/publication-status").then(function (result) {
    if (!result || !Array.isArray(result.results)) throw new Error("未取得发布状态");
    var published = Object.create(null), categories = Object.create(null), repairs = Object.create(null);
    var changes = Object.create(null), blocked = Object.create(null);
    result.results.forEach(function(row) {
      var sku = String(row.sku || ""), state = String(row.publication_state || "");
      if (!sku) return;
      if (!published[sku] || state.toLowerCase() === "active") {
        published[sku] = state;
        categories[sku] = row.category || "";
        changes[sku] = row.change_kind || "unknown";
        blocked[sku] = !!row.republish_required || !!row.governance_hold;
      }
      // Conflicting rows for one SKU must not enable a repair.
      repairs[sku] = repairs[sku] === undefined && state === "SUSPENDED" &&
        row.governance_hold === 2 && row.republish_required === true;
    });
    return {known:true, scopeId:result.scope_id, published:published, categories:categories, repairs:repairs,
      changes:changes, blocked:blocked, slots:result.slots, recentDraft:result.recent_draft_id, pendingPreview:result.pending_preview_id};
  }).catch(function() { return {known:false, published:Object.create(null)}; });
}
/** 只刷新目录状态和操作，不覆盖发布回执或正在填写的表单。 */
async function refreshPublicationStatus() {
  if (!(FILE_PRODUCTS && CATALOG_CONNECT && ROLE === "owner")) return;
  var sequence = viewSequence;
  var pub = await fetchPublicationStatus();
  if (sequence !== viewSequence) return;
  var scope = guideScope;
  if (pub.known) selectPublicationScope(pub.scopeId, false);
  pub.canPublish = true;
  pub.truncated = productPublication.truncated;
  productPublication = pub;
  if (scope !== guideScope) {
    showPublicationResult("");
    bar("店铺绑定已变化，请刷新页面后再操作。",true);
  }
  document.querySelectorAll("#pub-rows tr").forEach(function(row,index) {
    var sku = row.getAttribute("data-sku"), cell = row.querySelector(".pub-state"), action = row.querySelector(".pub-action");
    if (cell) cell.textContent = publicationStateLabel(pub.published[sku],pub.known,(pub.changes || {})[sku],sku);
    if (action) action.innerHTML = publicationAction(sku,index);
  });
  if ($("pub-summary")) $("pub-summary").innerHTML = publicationSummary(productRows,pub);
  if ($("pub-first")) $("pub-first").innerHTML = singleStep(productRows,pub);
  applyProductFilter();
  lockPublicationSelection(!pub.known || !!publicationDraft || !!resumeDraft);
  if (!pub.known) bar("Kiwi网关发布状态暂不可读取，请稍后刷新。",true);
}
function repairAllowed(draft) {
  return !publicationRepair || (draft.items.length === 1 && productPublication.repairs && productPublication.repairs[draft.items[0].sku] === true);
}
function publicationExpired(draft) {
  return !(Date.parse(draft.expires_at) > Date.now());
}
function needsReconciliation(receipts) {
  return receipts.some(function(r) { return r.status === "pending" && r.code === "PUBLISH_UNCERTAIN"; });
}
function publicationRecoveryControls() {
  var uncertain = needsReconciliation(publicationReceipts), expired = publicationExpired(publicationDraft);
  return (expired ? "<p>预览已过期，不能再提交。</p>" : "") +
    '<button type="button" class="act" onclick="checkPublication()">查看本地发布回执</button> ' +
    (uncertain ? '<button type="button" class="act primary" onclick="reconcilePublication()">仅核对发布结果（不重发）</button> ' :
      expired || !repairAllowed(publicationDraft) ? '' : '<button type="button" class="act primary" onclick="commitPublication()">' +
      (publicationRepair ? '确认修正并重新发布这 1 件' : '继续本次发布') + '</button> ') +
    '<button type="button" class="act" onclick="resetPublication()">返回商品列表</button>';
}
function presentPublication(draft, receipts, heading, counts) {
  var done = receipts.length === draft.items.length && receipts.every(function(r) {
    return r.status === "succeeded" || (r.status === "failed" && r.code === "LISTING_INACTIVE");
  });
  var uncertain = needsReconciliation(receipts), expired = publicationExpired(draft);
  var attempted = !!counts || receipts.some(function(r) { return r.status !== "pending" || r.code; });
  var html = renderPublicationReceipts(receipts,heading,counts,draft);
  publicationDraft = draft;
  publicationReceipts = receipts;
  publicationRepair = draft.items.length === 1 && (draft.items[0].repair_quarantine === true || publicationRepair);
  rememberCheck(draft,receipts);
  if (done || (expired && !uncertain)) {
    publicationDraft = null;
    publicationRepair = false;
    rememberStep("publication", "");
    rememberStep("sku", "");
    if (!done) html += "<p>预览已过期，请核实回执后再预览。</p>";
    if (receipts.some(function(r) { return r.code === "LISTING_INACTIVE"; })) {
      html += '<button type="button" class="act" onclick="resetPublication()">返回商品列表</button>';
    }
  } else if (attempted) {
    html += publicationRecoveryControls();
  } else {
    html = "<p>已找回未提交的预览，请核对后再确认。</p>" +
      renderPublicationPreview({draft:draft,single:draft.items.length === 1});
  }
  showPublicationResult(html, true);
  lockPublicationSelection(!!publicationDraft);
}
async function commitPublication() {
  var draft = publicationDraft;
  if (publicationBusy || !draft || awaitingPublicationRead || needsReconciliation(publicationReceipts)) return;
  if (publicationExpired(draft)) {
    presentPublication(draft,publicationReceipts,"发布回执");
    return;
  }
  if (productPublication.known === false || !repairAllowed(draft)) {
    bar("请先刷新并核对商品发布状态。",true); return;
  }
  publicationBusy = true;
  try {
    var receipt = await call("POST", "/products/publication-drafts/" + encodeURIComponent(draft.draft_id) + "/commit", {
      expected_digest: draft.digest, confirm_publication: true,
    });
    if (draft !== publicationDraft) return;
    var total = receipt.succeeded + receipt.failed + receipt.pending;
    var counts = "共 " + total + " 件：成功 " + receipt.succeeded + "，失败 " + receipt.failed + "，待确认 " + receipt.pending;
    presentPublication(draft,receipt.results,"发布结果",counts);
    receipt.results.forEach(function(r) { if (r.status === "succeeded") productPicks.delete(r.sku); });
    await refreshPublicationStatus();
    if (receipt.status === "succeeded" && draft.items.length === 1 && productPublication.known && lastCheck && lastCheck.id === draft.draft_id) checkBuyer(false);
  } catch (err) {
    if (draft !== publicationDraft) return;
    awaitingPublicationRead = true;
    showPublicationResult('<p>没有取得完整发布结果，请先查询原记录，不要重复提交。</p>' +
      (err.status ? '<p>' + esc(err.message) + '</p>' : '') +
      (publicationReceipts.length ? renderPublicationReceipts(publicationReceipts,"上次发布回执",null,draft) : "") +
      '<button class="act primary" onclick="checkPublication()">查询原发布记录</button>', publicationReceipts.length > 0);
  } finally { publicationBusy = false; }
}
function checkPublication() { return readPublication(viewSequence, false); }
function reconcilePublication() { return readPublication(viewSequence, true); }
async function readPublication(sequence, reconcile) {
  var draft = publicationDraft, saved = resumeDraft;
  if (publicationBusy || !saved || (reconcile && (!draft || !needsReconciliation(publicationReceipts)))) return;
  publicationBusy = true;
  lockPublicationSelection(true);
  try {
    var path = "/products/publication-drafts/" + encodeURIComponent(saved);
    var info = reconcile ? await call("POST",path + "/reconcile",{expected_digest:draft.digest}) : await call("GET",path);
    if (sequence !== viewSequence || saved !== resumeDraft) return;
    if (!info.found || !info.draft || info.draft.draft_id !== saved || !Array.isArray(info.receipts) ||
        (draft && info.draft.digest !== draft.digest) || (info.draft.scope_id && info.draft.scope_id !== productPublication.scopeId)) {
      throw new Error("无法核对此次发布。");
    }
    awaitingPublicationRead = false;
    presentPublication(info.draft,info.receipts,reconcile ? "核对后发布回执" : "上次发布回执");
    if (reconcile || info.receipts.some(function(r){ return r.status === "succeeded"; })) await refreshPublicationStatus();
  } catch (err) {
    if (sequence !== viewSequence || saved !== resumeDraft) return;
    if (draft && err.status !== 404) { bar("发布结果待核验，原回执已保留。" + err.message,true); return; }
    if (err.status === 404) { publicationDraft = null; awaitingPublicationRead = false; }
    if (err.status === 404) rememberStep("publication", "");
    showPublicationResult('<p>上次发布结果待核验，请先核对商品状态。</p><button class="act" onclick="refresh()">重新核对</button> <button class="act" onclick="resetPublication()">放弃续办</button>');
  } finally {
    publicationBusy = false;
    lockPublicationSelection(!productPublication.known || !!publicationDraft || !!resumeDraft);
    if (sequence !== viewSequence && current === "products" && saved === resumeDraft && !publicationDraft && $("publication-result")) {
      showPublicationResult('<button class="act" onclick="refresh()">重新核对上次发布回执</button>');
    }
  }
}
var importPreviewSequence = 0;
function invalidateImportPreview() {
  importPreviewSequence += 1;
  pendingTable = null;
  pendingImport = null;
  var result = $("presult");
  if (result) result.innerHTML = "";
}
function importPreviewActive(attempt) {
  return attempt.sequence === importPreviewSequence && attempt.view === viewSequence;
}
function previewImport() {
  invalidateImportPreview();
  var f = $("pfile").files[0];
  if (!f) { bar("请先选择 CSV / Excel / JSON 商品表文件", true); return; }
  var attempt = { sequence: importPreviewSequence, view: viewSequence, filename: String(f.name || "") };
  var name = attempt.filename.toLowerCase();
  if (name.endsWith(".csv") || f.type === "text/csv") { parseTabularFile(f, "csv", attempt); return; }
  if (name.endsWith(".xlsx")) { parseTabularFile(f, "xlsx", attempt); return; }
  readImportFile(f, false, attempt, function (content) {
    var table;
    try { table = JSON.parse(content); }
    catch (e) { bar("文件不是合法 JSON", true); return; }
    submitImportTable(table, undefined, attempt);
  });
}
function readImportFile(file, binary, attempt, done) {
  var reader = new FileReader();
  reader.onload = function () { if (importPreviewActive(attempt)) done(reader.result); };
  reader.onerror = function () { if (importPreviewActive(attempt)) bar("无法读取商品文件，请重新选择", true); };
  if (binary) reader.readAsArrayBuffer(file);
  else reader.readAsText(file);
}
function sendUpload(format, content, again) {
  return fetch(API + "/products/import-parse?format=" + format, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": format === "csv" ? "text/csv" : "application/octet-stream",
      "x-kiwi-import-mode": "guided",
      "x-csrf-token": CSRF,
    },
    body: content,
  }).then(function (res) {
    if (!res.ok) {
      if (res.status === 401) { showLogin(); throw new Error("需要登录"); }
      return apiError(res).then(function (error) {
        return csrfRetry(error, function () { return sendUpload(format, content, false); }, again);
      });
    }
    return res.json();
  });
}
function parseTabularFile(f, format, attempt) {
  readImportFile(f, format === "xlsx", attempt, function (content) {
    sendUpload(format, content, true).then(function (r) {
      if (!importPreviewActive(attempt)) return;
      return guidedImport(r, attempt);
    }).catch(function (e) {
      if (importPreviewActive(attempt)) bar("表格解析未通过：" + e.message, true);
    });
  });
}
function renderParseErrors(r) {
  var errors = r.errors || [];
  var rows = errors.slice(0, 50).map(function (e) {
    return "<tr><td>" + esc(e.row == null ? "-" : e.row) + "</td><td>" +
      esc(e.column || e.field || "-") + "</td><td>" + esc(e.message) + "</td></tr>";
  }).join("");
  var more = errors.length > 50 ? '<p class="muted">仅显示前 50 条，共 ' + errors.length + " 条。</p>" : "";
  $("presult").innerHTML = '<div class="card" style="margin-top:10px;background:#fbfcfd">' +
    '<h2 style="color:#b3261e">表格未通过检查，未导入任何数据</h2>' +
    (rows ? "<table><tr><th>行</th><th>列/字段</th><th>问题</th></tr>" + rows + "</table>" : "") + more +
    '<p class="muted">请修正后重新导入。模板和字段说明见「使用说明」。</p></div>';
}
function importDifferences(rows) {
  if (!rows || !rows.length) return "";
  var fields = {title:"商品名",category:"类目",currency:"币种",unit:"计价单位",price:"单价",moq:"起订量",
    stock:"库存",supply_note:"供货说明",valid_until:"有效期",status:"上架状态",test:"测试标记",
    trade_platform:"交易平台",platform_product_id:"平台商品编号",public_details:"问答资料",updated_at:"更新时间"};
  return '<details open><summary>按商品编号更新，以下字段将被覆盖</summary><ul>' +
    rows.map(function(row) {
      var changes = row.fields.map(function(k) {
        var prior = k === "stock" ? row.prior_stock : k === "price" ? row.prior_price : undefined;
        return esc(fields[k] || k) + (prior === undefined ? "" : "（原值 " + esc(prior) + "）");
      });
      return "<li>" + esc(row.sku) + " · " + changes.join("、") + "</li>";
    }).join("") + "</ul></details>";
}
function submitImportTable(table, report, attempt) {
  if (!attempt) {
    invalidateImportPreview();
    attempt = { sequence: importPreviewSequence, view: viewSequence, filename: "" };
  }
  var body = { table:table };
  if (typeof attempt.sourceDigest === "string") body.source_digest = attempt.sourceDigest;
  return call("POST", "/products/import-drafts", body)
    .then(function (draft) {
      if (!importPreviewActive(attempt)) return;
      pendingImport = { draft: draft, attempt: attempt, zero: attempt.trial && table.products.some(function(p) { return p.price === 0; }), key: "import-" + draft.draft_id, committing: false, sku: table.products && table.products.length === 1 ? table.products[0].sku : "" };
      var pv = draft.preview;
      var mapping = report || {};
      var skipped = (mapping.unrecognized_columns || []).map(esc).join("、");
      var defaulted = (mapping.defaulted_fields || []).map(esc).join("、");
      $("presult").innerHTML = (attempt.filename ? '<p>待导入文件：' + esc(attempt.filename) + '</p>' : '') +
        '<p>新增 ' + esc(pv.added) + ' 件，更新 ' + esc(pv.updated) + ' 件，不变 ' + esc(pv.unchanged) + ' 件。</p>' +
        (skipped ? '<p>未导入的列：' + skipped + '</p>' : '') +
        (defaulted ? '<details><summary>查看导入时采用的默认字段</summary><p>' + defaulted + '</p></details>' : '') +
        importDetails(table) + importDifferences(pv.changes) +
        (pv.stock_cleared && pv.stock_cleared.length ? '<p role="alert">以下商品的原库存将改为未知：' + pv.stock_cleared.map(esc).join("、") + '</p>' : '') +
        '<p class="muted">库存留空表示未知，0 表示无库存。确认后将保存到店铺并可能影响现有报价，不会自动公开新商品。</p>' +
        (pendingImport.zero ? '<p role="alert">本次含零元商品，请确认价格无误。</p>' : '') +
        '<button type="button" class="act primary" id="pcommit" onclick="commitImport()">' + (attempt.trial ? '确认保存，不公开' : '确认导入') + '</button>';
    })
    .catch(function (e) { if (importPreviewActive(attempt)) bar("校验未通过：" + e.message, true); });
}
function commitImport() {
  var pending = pendingImport;
  if (!pending || !importPreviewActive(pending.attempt)) { bar("请先校验预览", true); return; }
  if (pending.committing) return;
  if (pending.zero && !window.confirm("本次有商品单价为 0 元。确认按零元保存到本店？")) return;
  pending.committing = true;
  var button = $("pcommit");
  if (button) button.disabled = true;
  return call("POST", "/products/import-drafts/" + encodeURIComponent(pending.draft.draft_id) + "/commit", {
    expected_draft_digest: pending.draft.digest,
    idempotency_key: pending.key,
  }).then(function (receipt) {
    if (pendingImport !== pending || !importPreviewActive(pending.attempt)) return;
    if (receipt.status !== "succeeded") throw new Error("导入结果待核对，请先查看商品列表");
    savedStep = null;
    rememberStep("sku", pending.sku || "");
    if (!publicationBusy && !publicationDraft) publicationResult = "";
    invalidateImportPreview();
    bar("商品已保存到本店。未自动更新公开目录。");
    if (pending.sku && CATALOG_CONNECT && !productPublication.known) openStore();
    else refresh();
  }).catch(function (e) {
    if (pendingImport === pending && importPreviewActive(pending.attempt)) bar("导入未确认：" + e.message, true);
  }).finally(function () {
    pending.committing = false;
    if (button && pendingImport === pending && importPreviewActive(pending.attempt)) button.disabled = false;
  });
}
function draftPolicy() {
  var patch;
  try { patch = JSON.parse($("patch").value); }
  catch (e) { bar("补丁不是合法 JSON", true); return; }
  call("POST", "/policy/drafts", { patch: patch })
    .then(function (draft) {
      $("polresult").innerHTML = '<div class="card" style="margin-top:10px;background:#fbfcfd">' +
        "草稿 <b>" + esc(draft.draft_id) + "</b>（摘要 <pre class=\\"digest\\">" + esc(draft.digest) + "</pre>）" +
        '<button class="act primary" id="pd-commit" data-draft-id="' + esc(draft.draft_id) + '" data-digest="' + esc(draft.digest) + '">提交生效</button></div>';
      bindPolicyCommit("pd-commit");
    })
    .catch(function (e) { bar("草稿未保存：" + e.message, true); });
}
function bindPolicyCommit(btnId) {
  var btn = $(btnId);
  if (!btn) return;
  btn.addEventListener("click", function () {
    commitPolicy(btn.getAttribute("data-draft-id"), btn.getAttribute("data-digest"));
  });
}
function commitPolicy(draftId, digest) {
  call("POST", "/policy/drafts/" + encodeURIComponent(draftId) + "/commit", {
    expected_draft_digest: digest,
    idempotency_key: key("policy"),
  }).then(function (receipt) {
    bar("规则已生效（版本 " + receipt.result_revision + "）");
    refresh();
  }).catch(function (e) { bar("提交失败：" + e.message, true); });
}
${weixinControls}
var current = WEIXIN_ONLY ? "weixin" : "status";
var VIEW_COPY = {
  status: ["服务状态", "掌握接待状态，管理店铺与名片发布。"],
  products: ["我的商品", "管理店内报价、目录展示与买家体验。"],
  approvals: ["待审批", "核对每一项变更，重要决定由你确认。"],
  buyerFollowups: ["买家待确认", "处理商品问题，买家凭原身份查询答复。"],
  negotiations: ["会话旁观", "查看询价与磋商进展，掌握需要关注的会话。"],
  reports: ["运营报告", "了解买家触达与接待表现。"],
  policy: ["报价规则", "管理自动报价边界，规则确认后生效。"],
  collection: ["收款方式", "管理只向符合条件的买家提供的收款指引。"],
  operating: ["商品经营", "选择商品、设定条件与授权，控制生效区间。"],
  sales: ["销售工作台", "处理待办、下一动作与持久跟进。"],
  outcomes: ["经营结果", "分开查看订单证据、归因与贡献。"],
  weixin: ["微信通道", "连接店主的个人微信，查看连接状态。"],
  support: ["售后工单", "领取本地售后工单并保存人工回访。"]
};
function decorateView() {
  var view = $("view");
  Array.prototype.forEach.call(view.querySelectorAll("table"), function (table) {
    if (table.parentElement.classList.contains("table-scroll")) return;
    if (table.rows.length && table.rows[0].cells.length <= 2) table.classList.add("detail-table");
    var wrap = document.createElement("div");
    wrap.className = "table-scroll";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    var card = table.closest(".card");
    var heading = card && card.querySelector("h2");
    wrap.setAttribute("aria-label", (heading ? heading.textContent : "工作台") + "表格，可横向滚动");
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
  Array.prototype.forEach.call(view.querySelectorAll("input[type=text], select"), function (control) {
    if (control.getAttribute("aria-label")) return;
    var row = control.closest("tr");
    var heading = row && row.querySelector("th");
    if (heading) control.setAttribute("aria-label", heading.textContent);
  });
  Array.prototype.forEach.call(view.querySelectorAll(".card > p.muted"), function (p) {
    if (/^(暂无|当前过滤条件下没有)/.test(p.textContent)) p.classList.add("empty-state");
  });
}
// 导入预览与可信确认内容动态插入后同样获得局部表格滚动。
if (typeof MutationObserver !== "undefined") {
  new MutationObserver(decorateView).observe($("view"), { childList: true, subtree: true });
}
var previousView = "";
function refresh(task) {
  if (cancelWatch) { cancelWatch(); cancelWatch = null; }
  if (cancelHandoff) { cancelHandoff(); cancelHandoff = null; }
  if (previousView && previousView !== current) dismissBar();
  var sequence = ++viewSequence;
  var copy = VIEW_COPY[current];
  var view = $("view");
  if (previousView === "collection" || current === "collection" || previousView === "weixin" || current === "weixin" ||
      previousView === "support" || current === "support") {
    view.innerHTML = '<div class="card">加载中…</div>';
  }
  previousView = current;
  $("page-title").textContent = copy[0];
  $("page-description").textContent = copy[1];
  view.setAttribute("data-view", current);
  views[current](current === "products" ? task : undefined).then(function (html) {
    if (sequence !== viewSequence) return;
    view.innerHTML = html; decorateView();
    if (current === "products" && showProductCandidate(sequence)) return;
    if (current === "products" && ownerDesk() && task && !resumeDraft && !publicationDraft && !publicationBusy) {
      if (task === "preview" && productPublication.pendingPreview) return viewRecentPublication(true);
      if (task === "manual") { addProduct(); manualTrial(); return; }
      if (task === "add") { addProduct(); return; }
      if (typeof task.text === "string" && task.owner === guideOwner) {
        addProduct(); $("try-input").value = task.text; return trialImport();
      }
      if (task !== "resume") return;
    }
    if (current === "products" && (publicationBusy || publicationDraft !== null)) lockPublicationSelection(true);
    if (current === "products" && resumeDraft) restorePublication(sequence);
    if (current === "products" && !resumeDraft && nextProduct && !publicationDraft && !publicationBusy && !publicationResult &&
        productPublication.canPublish && productPublication.known && !productPublication.pendingPreview) {
      var chosen = productRows.findIndex(function(p) { return p.sku === nextProduct && p.category && !p.test && !productPublication.published[p.sku]; });
      if (chosen >= 0) publishOne(chosen);
    }
    if (current === "weixin") mountWeixin(sequence);
    if (current === "collection") { bindAlipayCollection(); bindAlipayApprovals(); }
    if (current === "support") mountSupport(sequence);
    if (current === "buyerFollowups") mountBuyerFollowups(sequence);
    if (current === "status") {
      bindMerchantDisplayName(sequence);
      if (ownerDesk()) mountManager(sequence,managerRuntime);
      if (html.indexOf('id="runtime-upgrade"') >= 0) mountRuntimeUpgrade(sequence);
    }
    if (current === "status" && CATALOG_CONNECT && ROLE === "owner") {
      if (catalogConnectionState && waitingForCatalogConfirmation(catalogConnectionState)) showCatalogPairing(sequence);
      watchStore(sequence, catalogConnectionState);
      if (catalogConnectionState && catalogConnectionState.bindingId) {
        call("GET", "/catalog/bound-account").then(function (result) {
          var target = $("bound-account"); if (sequence === viewSequence && target) target.textContent = result.email || "请到 Kiwi 商家门户核对";
        }).catch(function () { var target = $("bound-account"); if (sequence === viewSequence && target) target.textContent = "暂时无法读取，请稍后刷新"; });
        if (catalogConnectionState.published) refreshPublicInquiry(sequence);
      }
    }
  })
  .catch(function (e) { if (e.message !== "需要登录") bar(e.message, true); }); }
Array.prototype.forEach.call(document.querySelectorAll("#tabs button"), function (btn) {
  btn.addEventListener("click", function () {
    Array.prototype.forEach.call(document.querySelectorAll("#tabs button"), function (b) { b.className = ""; b.removeAttribute("aria-current"); });
    btn.className = "on";
    btn.setAttribute("aria-current", "page");
    current = btn.getAttribute("data-v");
    refresh();
  });
});
fetch("/merchant/api/session", { credentials: "same-origin" }).then(function (res) {
  if (res.status === 401) { showLogin(); return null; }
  if (!res.ok) throw new Error("暂时无法读取登录状态，请刷新页面重试。");
  return res.json();
}).then(function (session) {
  if (!session) return;
  CSRF = session.csrf_token || "";
  ROLE = session.role || "";
  loadSteps(session);
  receiveTrial();
  $("who").textContent = "商家 " + session.merchant_id + " · " + (ROLE === "owner" ? "店主" : ROLE);
  if (ownerDesk()) {
    var homeTab = document.querySelectorAll('#tabs [data-v="status"]')[0];
    if (homeTab) homeTab.textContent = '经营首页';
    VIEW_COPY.status = ['AI 店长经营首页','查看经营待办、开店进度和店员体检。'];
  }
  if (WEIXIN_ONLY) {
    if (ROLE !== "owner") {
      $("view").innerHTML = '<div class="card" role="status">只有本实例的店主才能管理微信连接。请使用店主账号登录。</div>';
      return;
    }
    refresh();
    return;
  }
  $("collection-tab").hidden = session.can_manage_alipay_collection !== true;
  if (MANUAL_SUPPORT && ROLE === "owner") $("support-tab").hidden = false;
  if ($("buyer-followups-tab")) $("buyer-followups-tab").hidden = ROLE !== "owner";
  if (WEIXIN_CHANNEL && ROLE === "owner") {
    $("weixin-tab").hidden = false;
    if (new URLSearchParams(window.location.search).has("weixin_draft")) {
      $("weixin-tab").click();
      return;
    }
  }
  refresh();
}).catch(function () {
  $("view").innerHTML = '<div class="card" role="status">暂时无法读取登录状态，请刷新页面重试。</div>';
});
</script>
</body>
</html>`;
}

/** Shared, first-party browser controls. Only the requested panel is served on trusted pages. */
export function collectionControls(alipayQrLimits: string) {
  return `var ALIPAY_COLLECTION = "/collection/alipay";
var ALIPAY_QR_LIMITS = ${alipayQrLimits};
function renderAlipayCollection(config) {
  var qrLimitLabel = ALIPAY_QR_LIMITS
    ? "，最多 " + (ALIPAY_QR_LIMITS.maxBytes / 1024) + " KiB，宽高各不超过 " + ALIPAY_QR_LIMITS.maxSide + " 像素" : "";
  return '<section class="card"><h2>支付宝收款</h2>' +
    '<p>状态：<strong>' + (config.enabled ? "已启用" : "已关闭") + '</strong> · 收款主体：' + esc(config.recipient_masked || "未设置") +
    ' · 账号：' + esc(config.account_masked || "未设置") + ' · 收款码：' + (config.has_qr ? "已设置" : "未设置") + '</p>' +
    '<p class="muted">启用收款码后，已达成协议的买家索取时会优先收到收款码查看链接。买家在支付宝自行付款，你在支付宝核对到账。</p>' +
    (config.enabled ? '<p><button type="button" class="act" id="alipay-disable">停用收款方式</button></p>' : '') +
    '<form class="collection-form" id="alipay-form" autocomplete="off" data-version="' + esc(config.version || "") + '">' +
    '<label>收款主体名称<input id="alipay-recipient" type="text" required maxlength="80" autocomplete="off"></label>' +
    '<label>支付宝账号（手机号或邮箱）<input id="alipay-account" type="text" maxlength="128" autocomplete="off"></label>' +
    '<label>支付宝官方静态收款码（PNG' + qrLimitLabel + '）<input id="alipay-qr" type="file" accept="image/png,.png"></label>' +
    '<p class="muted">账号和收款码至少填一项。保存会替换现有收款资料，未填写的项目不会保留。Kiwi 不验证账号归属或二维码内容，请自行核对。</p>' +
    '<label><input id="alipay-enabled" type="checkbox"' + (config.enabled ? " checked" : "") + '> 启用收款方式</label>' +
    '<div><button type="submit" class="act" id="alipay-preview">预览收款设置</button></div>' +
    '<div id="alipay-review" class="card" hidden><h3>确认收款设置</h3><p id="alipay-review-text"></p>' +
    '<img id="alipay-review-qr" alt="待保存的支付宝收款码" hidden>' +
    '<p><label><input id="alipay-rights" type="checkbox"> 我已核对预览，并确认有权使用该收款主体、账号或收款码。</label></p>' +
    '<button type="button" class="act primary" id="alipay-save" disabled>确认保存</button></div></form></section>';
}
function readAlipayPng(file) {
  if (!file) return Promise.resolve(undefined);
  if (file.type !== "image/png") return Promise.reject(new Error("请选择静态 PNG 文件"));
  if (ALIPAY_QR_LIMITS && file.size > ALIPAY_QR_LIMITS.maxBytes) {
    return Promise.reject(new Error("收款码文件不能超过 " + (ALIPAY_QR_LIMITS.maxBytes / 1024) + " KiB"));
  }
  return new Promise(function (resolve, reject) {
    var reader = new FileReader();
    reader.onerror = function () { reject(new Error("PNG 文件无法读取")); };
    reader.onload = function () { resolve(String(reader.result).split(",", 2)[1]); };
    reader.readAsDataURL(file);
  });
}
function bindAlipayCollection() {
  var form = $("alipay-form");
  if (!form) return;
  var version = form.getAttribute("data-version") || null;
  var review = $("alipay-review"), text = $("alipay-review-text"), qr = $("alipay-review-qr");
  var rights = $("alipay-rights"), save = $("alipay-save"), preview = $("alipay-preview"), disable = $("alipay-disable");
  var pending = null, imageReady = false, busy = false, edits = 0;
  function syncButtons() {
    save.disabled = busy || !pending || !imageReady || !rights.checked;
    preview.disabled = busy;
    if (disable) disable.disabled = busy;
  }
  function clearPreview() {
    pending = null;
    imageReady = false;
    qr.onload = qr.onerror = null;
    qr.removeAttribute("src");
    qr.hidden = review.hidden = true;
    text.textContent = "";
    rights.checked = false;
    syncButtons();
  }
  form.oninput = function (event) { if (event.target !== rights) { edits += 1; clearPreview(); } };
  rights.onchange = syncButtons;
  form.onsubmit = async function (event) {
    event.preventDefault();
    if (busy) return;
    var edit = edits;
    var draft = { expected_version: version, enabled: $("alipay-enabled").checked, recipient: $("alipay-recipient").value.trim() };
    var account = $("alipay-account").value.trim(), file = $("alipay-qr").files[0];
    if (account) draft.account = account;
    busy = true;
    clearPreview();
    try {
      var png = await readAlipayPng(file);
      if (!form.isConnected || edits !== edit) return;
      if (png) draft.qr_png_base64 = png;
      var result = await call("POST", ALIPAY_COLLECTION + "/preview", draft);
      if (!form.isConnected || edits !== edit) return;
      pending = { draft: draft, confirmation: result.confirmation_ref };
      text.textContent = (draft.enabled ? "启用 · " : "保存但保持关闭 · ") + draft.recipient + (account ? " · " + account : "");
      review.hidden = false;
      imageReady = !png;
      if (png) {
        qr.onload = function () { imageReady = true; syncButtons(); };
        qr.onerror = function () { clearPreview(); bar("收款码无法显示，请更换有效的 PNG 文件。", true); };
        qr.hidden = false;
        qr.src = "data:image/png;base64," + png;
      }
    } catch (error) {
      if (form.isConnected) bar(error.message, true);
    } finally { busy = false; syncButtons(); }
  };
  async function apply(path, body, message) {
    busy = true;
    syncButtons();
    try {
      await call("POST", path, body);
      if (form.isConnected) { form.reset(); clearPreview(); bar(message); refresh(); }
    } catch (error) {
      if (form.isConnected) { clearPreview(); bar(error.message, true); }
    } finally { busy = false; syncButtons(); }
  }
  save.onclick = function () {
    if (busy || !pending || !imageReady || !rights.checked) return;
    apply(ALIPAY_COLLECTION, Object.assign({}, pending.draft, { confirmation_ref: pending.confirmation, confirm_owner_rights: true }), "收款设置已保存");
  };
  if (disable) disable.onclick = function () {
    if (busy || !window.confirm("停用后，旧的 Kiwi 收款入口将无法打开；买家已保存的账号或静态码无法撤回。确认停用？")) return;
    apply(ALIPAY_COLLECTION + "/disable", { expected_version: version, confirm_disable: true }, "支付宝收款方式已停用");
  };
}

function renderAlipayApprovals(items, version) {
  var rows = items.map(function (item) {
    var heading = item.sku + " · " + item.quantity + (item.unit ? " " + item.unit : "");
    return '<form class="collection-form card" data-alipay-approval="' + esc(item.approval_id) + '" data-version="' + esc(version) + '" data-buyer-offer="' + esc(item.buyer_offer_minor) + '">' +
      '<h3>' + esc(heading) + '</h3><p>磋商：' + esc(item.negotiation_id) + ' · 买家还价单价：' + esc(item.buyer_offer_minor) + ' 分</p>' +
      (item.expires_at ? '<p>待批截止：' + esc(item.expires_at) + '</p>' : '') +
      '<label>批准单价（人民币分）<input name="approved_minor" type="number" inputmode="numeric" required min="1" step="1"></label>' +
      '<label>最终应付总额（人民币分，包括适用的运费、税费及其他费用）<input name="alipay_total_minor" type="number" inputmode="numeric" required min="1" step="1"></label>' +
      '<label><input name="confirm_final_total" type="checkbox" required> 我已核对该商品、数量及费用，并确认这是买家应付的完整人民币总额。</label>' +
      '<div><button type="submit" class="act primary">批准该报价金额</button></div></form>';
  }).join("");
  return '<section class="card"><h2>待确认支付宝报价</h2>' +
    '<p class="muted">仅列出等待人工审批的人民币报价。批准后，符合条件的报价可在买家确认交接时提供支付宝收款指引；这里不会执行支付。</p>' +
    (rows || '<p class="muted">暂无待确认的人民币报价。</p>') + '</section>';
}
function bindAlipayApprovals() {
  Array.prototype.forEach.call($("view").querySelectorAll("[data-alipay-approval]"), function (form) {
    var button = form.querySelector("button");
    form.onsubmit = async function (event) {
      event.preventDefault();
      if (button.disabled || !form.elements.confirm_final_total.checked) return;
      var single = form.elements.approved_minor.valueAsNumber, total = form.elements.alipay_total_minor.valueAsNumber;
      if (!Number.isSafeInteger(single) || !Number.isSafeInteger(total) || single < 1 || total < 1) {
        bar("单价和最终应付总额都必须是正整数分。", true);
        return;
      }
      var aboveBuyerOffer = single > Number(form.getAttribute("data-buyer-offer"));
      var warning = aboveBuyerOffer ? "注意：批准单价高于买家原还价，这是给买家的新报价，并不代表买家已同意。 " : "";
      if (!window.confirm(warning + "确认 " + form.querySelector("h3").textContent + "：单价 " + single + " 分，最终应付总额 " + total + " 分？")) return;
      button.disabled = true;
      try {
        await call("POST", ALIPAY_COLLECTION + "/approvals", {
          approval_id: form.getAttribute("data-alipay-approval"), expected_version: form.getAttribute("data-version"),
          approved_minor: single, alipay_total_minor: total, confirm_final_total: true,
        });
        if (form.isConnected) { bar("报价金额已批准"); refresh(); }
      } catch (error) {
        if (form.isConnected) { form.elements.confirm_final_total.checked = false; bar(error.message, true); }
      } finally { button.disabled = false; }
    };
  });
}

`;
}
export const weixinControls = `function mountWeixin(sequence) {
  var panel = $("weixin-panel");
  var endpoint = "/channels/weixin";
  var pairingNotice = '<p class="muted">在手机微信确认绑定，即授权 Kiwi 仅回复这个店主账号的私聊。不会调用模型或向买家发送消息。</p>';
  var qr = null;
  var expiryTimer;
  var statusTimer;
  var previousState = "";
  var busy = false;
  var selectedDraft = WEIXIN_ONLY ? "" : new URLSearchParams(window.location.search).get("weixin_draft") || "";
  var draftsLoaded = false;
  var latestPreview;
  var latestProposal;
  var rulesLoaded = false;
  function active() { return current === "weixin" && sequence === viewSequence; }
  function problem(e) { if (active()) bar(e.message, true); }
  function renderModelSettings(settings) {
    if (!active()) return;
    var area = $("weixin-model-form-area");
    if (!area) return;
    area.innerHTML = '<p>通过 Pi 调用所选服务商。测试使用两条合成消息，可能消耗模型额度。</p>' +
      (settings.provider ? '<p>当前模型：' + esc(settings.provider) + ' / ' + esc(settings.model) +
        (settings.active ? '（已装配）' : '（未启用或缺少密钥）') + '</p>' : '<p>当前未配置模型。</p>') +
      (!settings.editable ? '<p>部署设置已停用此功能。</p>' : '<form id="weixin-model-form">' +
        '<p><label>服务商 <select id="weixin-model-provider" required>' + settings.providers.map(function (p) {
          return '<option value="' + esc(p.id) + '"' + (p.id === settings.provider ? ' selected' : '') +
            '>' + esc(p.label) + '</option>';
        }).join("") + '</select></label></p>' +
        '<p>访问地址（Base URL）：<code id="weixin-model-endpoint"></code></p>' +
        '<p><label>模型 ID <input id="weixin-model-id" type="text" required maxlength="128" value="' +
        esc(settings.model || "") + '"></label></p>' +
        '<p><label id="weixin-model-credential-label">API Key </label></p>' +
        '<p id="weixin-model-key" class="muted"></p>' +
        '<button id="weixin-model-save" class="act primary" type="submit">测试并保存</button>' +
        '<p id="weixin-model-result" role="status"></p></form>');
    if (!settings.editable) return;
    var form = $("weixin-model-form");
    var provider = $("weixin-model-provider");
    var model = $("weixin-model-id");
    var key = document.createElement("input");
    key.id = "weixin-model-credential";
    key.type = "password";
    key.maxLength = 2048;
    key.autocomplete = "new-password";
    $("weixin-model-credential-label").appendChild(key);
    var save = $("weixin-model-save");
    var result = $("weixin-model-result");
    if (settings.config_problem) { result.textContent = settings.config_problem; save.disabled = true; }
    function updateProviderFields() {
      var service = settings.providers.find(function (p) { return p.id === provider.value; });
      $("weixin-model-endpoint").textContent = service ? service.endpoint : "—";
      var alreadySaved = settings.credential_saved && provider.value === settings.provider;
      key.required = !alreadySaved;
      key.placeholder = alreadySaved ? "*****" : "";
      $("weixin-model-key").textContent = alreadySaved ? "已保存本商家的密钥，留空可继续使用。" :
        "请填写本商家在所选服务商申请的密钥。密钥将加密保存在当前实例。";
    }
    provider.onchange = function () {
      model.value = provider.value === settings.provider ? settings.model || "" : "";
      key.value = "";
      updateProviderFields();
    };
    updateProviderFields();
    form.onsubmit = function (event) {
      event.preventDefault();
      if (save.disabled) return;
      var input = { provider: provider.value, model: model.value.trim() };
      if (!input.model || (key.required && !key.value.trim())) return;
      if (key.value.trim()) input.credential = key.value.trim();
      key.value = "";
      save.disabled = true;
      provider.disabled = true;
      model.disabled = true;
      key.disabled = true;
      result.textContent = "正在通过 Pi 测试模型…";
      call("POST", endpoint + "/model", input).then(function (next) {
        if (!active()) return;
        renderModelSettings(next);
        $("weixin-model-result").textContent = "测试通过，配置已保存。可在上方核对微信模型授权。";
        if (!qr && !busy) reset();
      }).catch(function (error) {
        if (!active()) return;
        result.textContent = error.message;
        provider.disabled = false;
        model.disabled = false;
        key.disabled = false;
        save.disabled = false;
        updateProviderFields();
      });
    };
  }
  function ownerAction(action, prompt, fields) {
    if (prompt && !window.confirm(prompt)) return;
    call("POST", endpoint + "/" + action, fields || {}).then(function () {
      if (!active()) return;
      draftsLoaded = false;
      reset();
    }).catch(problem);
  }
  function renderModelConsent(controls, modelService, consent) {
    var notice = document.createElement("p");
    notice.id = "weixin-model-consent-notice";
    notice.className = "muted";
    notice.textContent = "授权后，Kiwi 可向当前店主回信，并将你发送的微信私聊正文及最近最多 4 轮对话文本提交给 " + modelService +
      " 处理。Kiwi 不会自动附上买家原文、身份或商家查询明细。请勿发送密码、密钥或客户隐私。";
    controls.appendChild(notice);
    var button = document.createElement("button");
    button.id = "weixin-model-consent-submit";
    button.type = "button";
    button.className = "act";
    button.textContent = "同意并开启 Kiwi 模型对话";
    button.setAttribute("aria-describedby", notice.id);
    controls.appendChild(button);
    // 误触防护：开启向外部模型服务发送微信聊天内容需要两次点击（arm→confirm），
    // 5 秒内未二次点击自动复位。服务端校验未变。
    var consentArmed = false;
    var consentArmTimer = null;
    button.onclick = function () {
      if (!active() || busy) return;
      if (!consentArmed) {
        consentArmed = true;
        button.textContent = "再次点击确认：开启后微信聊天内容将发送给外部模型服务";
        consentArmTimer = setTimeout(function () {
          consentArmed = false;
          button.textContent = "同意并开启 Kiwi 模型对话";
        }, 5000);
        return;
      }
      clearTimeout(consentArmTimer);
      consentArmed = false;
      busy = true;
      clearTimeout(statusTimer);
      button.disabled = true;
      button.textContent = "正在提交模型授权…";
      call("POST", endpoint + "/confirm-conversation", { model_consent: consent }).catch(problem).finally(function () {
        busy = false;
        reset();
      });
    };
  }
  function renderMobileCapabilities(connection) {
    var target = $("weixin-mobile-capabilities");
    if (!WEIXIN_ONLY || !target) return;
    var conversation = connection.conversation;
    var direct = conversation && conversation.enabled && conversation.delivery === "paired_owner";
    var replies = Boolean(connection.configured && direct && conversation.authorized === true && !conversation.unavailable);
    var agent = conversation && conversation.agent;
    var model = !direct ? "未启用" : conversation.unavailable ? "状态不可用" :
      !agent ? "未启用或未配置" : agent.state === "unavailable" ? "配置不可用" :
      agent.state !== "configured" ? "状态未知" : !replies || conversation.model_authorized !== true ? "已配置，未授权" :
      "已配置并授权；未在此页验证推理连通性";
    var owner = !connection.configured ? "未绑定" : conversation && conversation.unavailable ? "回信授权状态不可用" :
      !direct ? "已绑定，未启用店主回信" : replies ? "已绑定，已授权店主回信" : "已绑定，待授权店主回信";
    target.innerHTML = '<dt>店主绑定</dt><dd>' + owner + '</dd><dt>对话模型</dt><dd>' + model +
      '</dd><dt>业务工具</dt><dd>' + (replies ? '支持待跟进询价、清单追问和起草；结果以业务数据源为准。' : '微信内未启用。') +
      ' 不会向买家发送。</dd>';
  }
  function renderConversation(conversation, configured, operationsAvailable) {
    var area = $("weixin-owner-preview");
    if (!area || !conversation || !conversation.enabled) return;
    var direct = conversation.delivery === "paired_owner";
    var agent = conversation.agent;
    var modelReady = agent && agent.state === "configured";
    var modelUnavailable = agent && agent.state === "unavailable";
    var modelAuthorized = modelReady && conversation.model_authorized === true;
    var modelService = modelReady ? agent.provider + " / " + agent.model + "（" + agent.endpoint + "）" : "";
    var title = $("weixin-conversation-title");
    if (title) title.textContent = modelAuthorized ? "店主微信对话 · Kiwi 智能体" : direct ? "店主微信对话" : "店主对话 · 本页预览";
    var preview = $("weixin-preview-text");
    if (preview) preview.textContent = conversation.unavailable ? "店主对话暂不可用。" :
      modelAuthorized ? "打开微信与 Kiwi 自然对话。模型服务：" + modelService +
        (conversation.unknown_count > 0 ? " 有回信结果无法确认，系统不会自动重发。" : "") :
      direct ? (conversation.authorized
        ? "可在微信查询待跟进询价或起草回复；当前不调用模型。" + (modelUnavailable ? " 对话模型配置不可用。" : "") +
          (conversation.unknown_count > 0 ? " 有回信结果无法确认，系统不会自动重发。" : "")
        : (configured ? "当前绑定未启用微信回信，可在这里重新开启。" : "请扫码绑定店主微信。") + (modelUnavailable ? " 对话模型配置不可用。" : "")) :
      conversation.preview || (conversation.authorized
        ? "可发送：今天哪三笔询价最该跟？或查库存 SKU-001。结果仅在本页显示。"
        : "当前绑定未授权业务预览。");
    if (WEIXIN_ONLY && preview && !direct && !conversation.unavailable) {
      preview.textContent = "当前实例仅支持本页预览，未启用微信回信。";
    }
    var controls = $("weixin-conversation-controls");
    if (controls) {
      controls.innerHTML = "";
      function action(label, name, confirmation, fields) {
        var b = document.createElement("button");
        b.type = "button"; b.className = "act"; b.textContent = label;
        b.onclick = function () { ownerAction(name, confirmation, fields); };
        controls.appendChild(b);
      }
      if (WEIXIN_ONLY && !direct) return;
      if (conversation.authorized) {
        action("清空对话", "clear-conversation", "清空对话和未出站结果？已落库草稿保留。");
        action(direct ? "停止微信对话" : "停止预览", "revoke-conversation", "停止店主对话？微信 /ping 继续可用。");
      } else if (configured && !conversation.unavailable) {
        action(direct ? "授权微信回信（不使用模型）" : "确认店主归属", direct ? "confirm-replies" : "confirm-conversation", direct
          ? "仅允许向当前扫码绑定的店主账号回复本人的私聊，不会将消息提交给模型。确认开启？" : undefined);
      }
      if (configured && !conversation.unavailable && modelReady) {
        if (modelAuthorized) action("停止模型对话", "stop-model", "停止向模型提交私聊消息？本地查询仍可在微信使用。");
        else renderModelConsent(controls, modelService, agent.consent);
      }
    }
    if (WEIXIN_ONLY) return;
    if ((!draftsLoaded || latestPreview !== conversation.preview) && (configured || selectedDraft)) {
      var first = !draftsLoaded;
      latestPreview = conversation.preview;
      loadDrafts();
      if (first && selectedDraft) loadDraft(selectedDraft);
    }
    renderDigest(conversation.rule_proposal, operationsAvailable);
  }
  function renderDigest(proposal, available) {
    var target = $("weixin-digest-proposal");
    if (!target) return;
    var key = proposal ? JSON.stringify(proposal) : "";
    if (latestProposal !== key) {
      latestProposal = key;
      target.textContent = "";
      if (proposal) {
        var stamp = proposal.prepare.trigger_spec;
        var detail = document.createElement("p");
        detail.textContent = "待回复询价日报 · 周一至周五 " + stamp.local_time + "（" + stamp.timezone +
          "） · 经营投影 · 仅在本页展示 · 起草时预计下次 " + proposal.next_due_at;
        target.appendChild(detail);
        if (available) {
          var button = document.createElement("button");
          button.type = "button"; button.className = "act"; button.textContent = "确认启用日报";
          button.onclick = function () {
            if (!window.confirm("启用这个规则？日报只在本页展示。")) return;
            button.disabled = true;
            call("POST", "/automation/rules/prepare", proposal.prepare).then(function (candidate) {
              return call("POST", "/automation/rules/activate", { candidate_ref: candidate.candidate_ref });
            }).then(function () { if (active()) { bar("日报规则已启用。", false); loadRules(); } }).catch(problem);
          };
          target.appendChild(button);
        } else {
          var hint = document.createElement("p"); hint.textContent = "此实例未装配经营调度，规则不能启用。";
          target.appendChild(hint);
        }
      }
    }
    if (!rulesLoaded && available) loadRules();
  }
  function loadRules() {
    rulesLoaded = true;
    call("GET", "/automation/rules").then(function (data) {
      var list = $("weixin-digest-rules");
      if (!active() || !list) return;
      list.textContent = "";
      var rules = data.rules.filter(function (rule) {
        return rule.template === "unfinished_inquiry_digest" && rule.action_type === "internal_summary" && rule.trigger_spec.day_filter === "weekdays";
      });
      rules.slice(0, 20).forEach(function (rule) {
        var paused = rule.state === "PAUSED";
        var row = document.createElement("p");
        row.textContent = rule.trigger_spec.local_time + "（" + rule.timezone + "） · " +
          (paused ? "已暂停" : "下次：" + (rule.next_due_at || "无")) + " ";
        var action = document.createElement("button");
        action.type = "button"; action.className = "act"; action.textContent = paused ? "恢复" : "暂停";
        action.onclick = function () {
          if (!window.confirm(paused ? "按新的有效时间恢复日报？" : "暂停日报规则？")) return;
          action.disabled = true;
          call("POST", "/automation/rules/" + encodeURIComponent(rule.rule_id) + "/" + (paused ? "resume" : "pause"), paused
            ? { expected_version: rule.version, expected_enable_epoch: rule.enable_epoch }
            : { expected_version: rule.version, reason: "owner_workbench" }).then(loadRules).catch(problem);
        };
        row.appendChild(action); list.appendChild(row);
      });
      var digestIds = new Set(rules.map(function (rule) { return rule.rule_id; }));
      return call("GET", "/automation/artifacts").then(function (result) {
        var results = $("weixin-digest-results");
        if (!active() || !results) return;
        results.textContent = "";
        result.artifacts.filter(function (artifact) { return digestIds.has(artifact.rule_id); }).slice(0, 5)
          .forEach(function (artifact) {
            var advice = artifact.payload.advice || {};
            var row = document.createElement("p");
            row.textContent = artifact.created_at + " · " + (advice.summary || artifact.payload.summary || "已记录经营任务结果") + " · " + artifact.receipt_ref;
            results.appendChild(row);
          });
      });
    }).catch(problem);
  }
  function loadPreference() {
    var target = $("weixin-followup-preference");
    if (!target) return;
    call("GET", endpoint + "/followup-preference").then(function (preference) {
      if (!active() || target !== $("weixin-followup-preference")) return;
      target.innerHTML = '<label>普通跟进语气 <select id="weixin-style"><option value="">默认（撤回偏好）</option>' +
        '<option value="concise">简洁</option><option value="warm">友好</option></select></label> ' +
        '<button type="button" class="act" id="weixin-style-save">确认偏好</button>';
      var style = $("weixin-style");
      var save = $("weixin-style-save");
      style.value = preference.style || "";
      save.onclick = function () {
        save.disabled = true;
        call("POST", endpoint + "/followup-preference", { version: preference.version, style: style.value || null })
          .then(function () { if (active()) { bar("偏好已更新。正式报价规则未更改。", false); loadPreference(); } })
          .catch(problem).finally(function () { save.disabled = false; });
      };
    }).catch(problem);
  }
  function loadDrafts() {
    draftsLoaded = true;
    return call("GET", endpoint + "/reply-drafts").then(function (data) {
      if (!active() || !$("weixin-draft-list")) return;
      var list = $("weixin-draft-list");
      list.textContent = data.items.length ? "" : "没有已保存的回复草稿。";
      data.items.forEach(function (draft) {
        var b = document.createElement("button");
        b.type = "button"; b.className = "act"; b.textContent = draft.inquiry + " · v" + draft.version;
        b.onclick = function () { loadDraft(draft.id); };
        list.appendChild(b);
      });
    }).catch(problem);
  }
  function loadDraft(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return;
    selectedDraft = id;
    call("GET", endpoint + "/reply-drafts/" + id).then(function (draft) {
      var target = $("weixin-draft-editor");
      if (!active() || !target || selectedDraft !== id) return;
      target.innerHTML = '<p>询价：' + esc(draft.inquiry) + ' · 草稿 v' + esc(draft.version) + '</p>' +
        '<p>仅保存在本实例。正式发布未接通，不会发送给买家。' +
        (draft.current ? '' : ' 询价已变化或无法核实，此稿不可编辑。') + '</p>' +
        '<form id="weixin-draft-form"><label>回复正文 <textarea id="weixin-draft-body" maxlength="600" required></textarea></label> ' +
        '<button class="act" type="submit">保存草稿</button> ' +
        '<button class="act" type="button" id="weixin-draft-discard">放弃草稿</button></form>';
      var body = $("weixin-draft-body");
      body.value = draft.body;
      var form = $("weixin-draft-form");
      var save = form.querySelector('button[type="submit"]');
      var discard = $("weixin-draft-discard");
      var draftPath = endpoint + "/reply-drafts/" + id;
      function saving(value) {
        save.disabled = value || !draft.current;
        discard.disabled = value;
      }
      body.readOnly = !draft.current;
      saving(false);
      form.onsubmit = function (event) {
        event.preventDefault();
        if (save.disabled) return;
        saving(true);
        call("POST", draftPath, { version: draft.version, body: body.value }).then(function () {
          if (!active()) return;
          bar("草稿已保存，未发送。", false);
          loadDrafts();
          if (selectedDraft === id) loadDraft(id);
        }).catch(problem).finally(function () { saving(false); });
      };
      discard.onclick = function () {
        if (discard.disabled || !window.confirm("放弃这份草稿？它将从列表移除，不会发送给买家。")) return;
        saving(true);
        call("POST", draftPath + "/discard", { version: draft.version }).then(function () {
          if (!active()) return;
          if (selectedDraft === id) { selectedDraft = ""; target.textContent = ""; }
          bar("已放弃草稿，未发送。", false);
          loadDrafts();
        }).catch(problem).finally(function () { saving(false); });
      };
    }).catch(problem);
  }
  function reset() {
    clearTimeout(expiryTimer);
    clearTimeout(statusTimer);
    qr = null;
    previousState = "";
    if (!active()) return;
    panel.innerHTML = '<p role="status">正在读取连接状态…</p>';
    updateStatus();
  }
  function updateStatus() {
    if (!active() || qr || busy) return;
    call("GET", endpoint).then(function (connection) {
      if (!active() || qr || busy) return;
      var state = connection.status;
      var conversation = connection.conversation;
      var displayState = state + ":" + Boolean(conversation && conversation.enabled) + ":" + Boolean(connection.can_reconnect);
      if (displayState !== previousState) {
        previousState = displayState;
        var labels = {
          disconnected: "未连接", checking: "扫码已确认，正在检查微信连接…",
          connected: "已连接。可以在微信里向机器人发送 /ping 验证收发。",
          retrying: "微信暂不可用，正在重试…", reconnect_required: "微信会话已失效。请保留原连接，核对后用原微信扫码。",
          unavailable: "微信通道暂不可用，请稍后刷新。"
        };
        var replyOnPairing = conversation && conversation.enabled && conversation.delivery === "paired_owner";
        panel.innerHTML = '<p role="status">微信连接：' + esc(labels[state] || "状态未知") + '</p>' +
          (!connection.configured && replyOnPairing ? pairingNotice : '') +
          (WEIXIN_ONLY ? '<dl id="weixin-mobile-capabilities"></dl>' : '') +
          (WEIXIN_ONLY && (!conversation || !conversation.enabled)
            ? '<p class="muted">此实例未启用店主对话，连接后仅支持 /ping，不会调用模型。</p>' : '') +
          (connection.can_reconnect && state === "reconnect_required"
            ? '<p>重连只接受原微信账号和原机器人，保留同步位置、跟进草稿和原有本地回信权限。中断前待发的回信不会补发。模型服务需另行确认。</p>' +
              '<button type="button" class="act primary" id="weixin-reconnect">用原微信重连</button>'
            : '') +
          (connection.configured
            ? '<button type="button" class="act" id="weixin-disconnect">断开连接</button>'
            : '<button type="button" class="act primary" id="weixin-begin">生成微信二维码</button>') +
          (connection.conversation && connection.conversation.enabled
            ? '<section id="weixin-owner-preview"><h3 id="weixin-conversation-title">店主对话</h3>' +
              '<pre id="weixin-preview-text"></pre><div id="weixin-conversation-controls"></div>' +
              (WEIXIN_ONLY ? '' : '<h3>普通跟进草稿</h3><div id="weixin-draft-list"></div><div id="weixin-draft-editor"></div>' +
                '<div id="weixin-followup-preference"></div>' +
                '<div id="weixin-digest-proposal"></div><div id="weixin-digest-rules"></div><div id="weixin-digest-results"></div>') + '</section>'
            : '');
        if ($("weixin-reconnect")) $("weixin-reconnect").onclick = function () { begin(false, true); };
        if (connection.configured) $("weixin-disconnect").onclick = disconnect;
        else $("weixin-begin").onclick = function () { begin(replyOnPairing); };
        draftsLoaded = false;
        rulesLoaded = false;
        latestProposal = undefined;
        if (connection.configured && connection.conversation && connection.conversation.enabled) loadPreference();
      }
      var mobileDrafts = $("weixin-mobile-drafts");
      if (mobileDrafts) {
        mobileDrafts.hidden = !conversation || !conversation.enabled || conversation.unavailable === true;
        if (!mobileDrafts.hidden && !draftsLoaded) {
          $("weixin-draft-refresh").onclick = loadDrafts;
          loadDrafts();
        }
      }
      renderMobileCapabilities(connection);
      renderConversation(connection.conversation, connection.configured, connection.operations_available);
      if (state === "checking" || state === "retrying" || state === "connected") statusTimer = setTimeout(updateStatus, 4000);
    }).catch(function (e) {
      if (!active()) return;
      panel.innerHTML = '<p role="status">无法读取连接状态。</p><button type="button" class="act" id="weixin-refresh">刷新</button>';
      $("weixin-refresh").onclick = reset;
      problem(e);
    });
  }
  function disconnect() {
        if (busy || !window.confirm("断开会移除原连接、同步位置和本轮对话授权。若只是会话失效，请取消并使用原微信重连。确定断开？")) return;
    busy = true;
    $("weixin-disconnect").disabled = true;
    call("POST", endpoint + "/disconnect", {}).catch(problem).finally(function () { busy = false; reset(); });
  }
  function drawQr(rows) {
    var canvas = $("weixin-qr");
    var module = Math.floor(280 / (rows.length + 8));
    canvas.width = canvas.height = module * (rows.length + 8);
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    rows.forEach(function (row, y) {
      for (var x = 0; x < row.length; x++) if (row[x] === "1") ctx.fillRect((x + 4) * module, (y + 4) * module, module, module);
    });
  }
  function begin(replyOnPairing, reconnect) {
    if (busy) return;
    busy = true;
    clearTimeout(statusTimer);
    $(reconnect ? "weixin-reconnect" : "weixin-begin").disabled = true;
    call("POST", endpoint + (reconnect ? "/reconnect" : "/begin"), {}).then(function (attempt) {
      if (!active()) return;
      qr = attempt.attempt_id;
      panel.innerHTML = '<p id="weixin-scan-state" role="status"></p>' +
        (reconnect ? '<p>请用原微信账号扫码，只恢复原机器人。扫码后需核对连接，未成功时请保留原配置。</p>' : replyOnPairing ? pairingNotice : '') +
        '<canvas id="weixin-qr" role="img" aria-label="微信绑定二维码"></canvas>' +
        '<form id="weixin-verify" hidden><label>手机微信配对码 <input id="weixin-code" type="text" inputmode="numeric" pattern="[0-9]{1,12}" maxlength="12" autocomplete="off" required></label> ' +
        '<button class="act" id="weixin-submit-code">提交配对码</button></form>' +
        '<p><button type="button" class="act" id="weixin-cancel">取消扫码</button></p>';
      drawQr(attempt.qr_rows);
      $("weixin-verify").onsubmit = function (e) {
        e.preventDefault();
        var code = $("weixin-code").value;
        $("weixin-code").value = "";
        poll(code);
      };
      $("weixin-cancel").onclick = function () {
        this.disabled = true;
        var id = qr;
        qr = null;
        clearTimeout(expiryTimer);
        panel.innerHTML = '<p role="status">正在取消扫码…</p>';
        call("POST", endpoint + "/cancel", { attempt_id: id }).catch(problem).finally(reset);
      };
      expiryTimer = setTimeout(function () {
        if (active() && qr === attempt.attempt_id) { bar("微信二维码已过期，请重新生成。", true); reset(); }
      }, Math.max(0, Date.parse(attempt.expires_at) - Date.now()));
      showScanState(attempt.status);
    }).catch(function (e) { problem(e); reset(); }).finally(function () {
      busy = false;
      if (!qr) updateStatus();
    });
  }
  function showScanState(state) {
    var needsCode = state === "verification_required";
    $("weixin-scan-state").textContent = needsCode ? "请输入手机微信显示的数字配对码。" :
      state === "scanned" ? "已扫码，请在手机微信上确认。" : "请使用手机微信扫一扫。";
    $("weixin-verify").hidden = !needsCode;
    var id = qr;
    if (!needsCode) setTimeout(function () { if (qr === id) poll(); }, 1600);
  }
  function poll(code) {
    if (!active() || !qr) return;
    var id = qr;
    var body = { attempt_id: id };
    if (typeof code === "string") {
      body.verify_code = code;
      $("weixin-submit-code").disabled = true;
    }
    call("POST", endpoint + "/poll", body).then(function (result) {
      if (!active() || qr !== id) return;
      $("weixin-submit-code").disabled = false;
      if (result.status === "confirmed") {
        reset();
      } else if (result.status === "expired" || result.status === "verify_code_blocked" || result.status === "binded_redirect") {
        var messages = {
          expired: "微信二维码已过期，请重新生成。",
          verify_code_blocked: "配对码错误次数过多，请重新生成二维码。",
          binded_redirect: "微信报告已有绑定。请保留现状，在原设备核对账号与机器人。"
        };
        bar(messages[result.status], true);
        reset();
      } else {
        if (body.verify_code && result.status === "verification_required") bar("配对码尚未通过，请核对手机上的数字后再试。", true);
        showScanState(result.status);
      }
    }).catch(function (e) {
      if (!active() || qr !== id) return;
      problem(e);
      if (body.verify_code) $("weixin-submit-code").disabled = false;
      else reset();
    });
  }
  if (!WEIXIN_ONLY) {
    var settingsPanel = $("weixin-model-settings");
    function loadModelSettings() {
      if (!active()) return;
      call("GET", endpoint + "/model").then(renderModelSettings).catch(function (error) {
        if (active()) $("weixin-model-form-area").textContent = error.message;
      });
    }
    if (settingsPanel && settingsPanel.tagName === "DETAILS") {
      settingsPanel.addEventListener("toggle", loadModelSettings, { once: true });
    } else loadModelSettings();
  }
  updateStatus();
}
`;
export const collectionView = `  collection: async function () {
    var config = await call("GET", ALIPAY_COLLECTION);
    var html = renderAlipayCollection(config);
    if (!config.enabled) return html;
    try {
      var approvals = await call("GET", ALIPAY_COLLECTION + "/approvals");
      return html + renderAlipayApprovals(approvals.items, config.version);
    } catch (error) {
      if (error.message === "需要登录") throw error;
      return html + '<section class="card"><h2>待确认支付宝报价</h2><p>暂时无法读取待审批列表。</p></section>';
    }
  },
`;
export const weixinView = (trusted = false) => `  weixin: function () {
    return Promise.resolve('<div class="card"><h2>个人微信连接</h2>' +
      '<p class="muted">仅用于店主与 Kiwi 私聊。不会给买家发消息，也不能在微信里批准交易。</p>' +
      ${trusted ? "" : `(WEIXIN_ONLY ? '' : '<p><a href="/merchant/weixin">打开手机配对与授权页</a></p>') +`}
      '<div id="weixin-panel"><p role="status">正在读取连接状态…</p></div></div>' +
      (WEIXIN_ONLY ? '' : '${trusted
        ? '<details class="card" id="weixin-model-settings"><summary>对话模型设置（可选）</summary>'
        : '<section class="card" id="weixin-model-settings"><h2>店主微信对话模型</h2>'}' +
        '<div id="weixin-model-form-area"><p role="status">正在读取模型配置…</p></div></${trusted ? "details" : "section"}>') +
      (WEIXIN_ONLY ? '<section class="card" id="weixin-mobile-drafts" hidden><h2>草稿</h2>' +
        '<p>只有登录后的店主能在本页查看草稿。保存或放弃都不会向买家发送消息。</p>' +
        '<button type="button" class="act" id="weixin-draft-refresh">刷新草稿</button>' +
        '<div id="weixin-draft-list"></div><div id="weixin-draft-editor"></div></section>' : ''));
  },
`;
