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

// Shared by the protected owner pages and the legacy shell. Keep these
// browser fragments independent of both the legacy navigation and Node.
/** Mounted only for the direct owner of a configured managed instance. */
export const managedUpgradePanel = '<section class="card" id="runtime-upgrade"><h2>运行时升级</h2>' +
  '<p id="runtime-upgrade-status" role="status">正在读取升级状态…</p><div id="runtime-upgrade-actions" class="row"></div></section>';

/** 部署配置导出：所有已配置实例可用（含未启用受管升级的实例），仅直接管理员可见。 */
export const deploymentConfigExportPanel = '<section class="card" id="deployment-config-export"><h2>部署配置导出</h2>' +
  '<p class="muted">导出 cloud.config.json 与 pilot/merchant.yaml 及独立摘要，用于在平台重新绑定的工作区升级原应用，无需原发布目录。导出不含凭据，操作记入审计。</p>' +
  '<div class="row"><button type="button" class="act" id="deployment-config-export-button">导出部署配置</button></div>' +
  '<p id="deployment-config-export-status" role="status"></p></section>';

export const deploymentConfigExportClientScript = String.raw`
function mountDeploymentConfigExport(sequence) {
  var panel = $("deployment-config-export");
  if (!panel) return;
  var button = $("deployment-config-export-button"), status = $("deployment-config-export-status");
  button.onclick = function () {
    if (sequence !== viewSequence) return;
    button.disabled = true;
    status.textContent = "正在导出…";
    refreshCsrf().then(function () {
      return call("POST", "/deployment-config/export", {});
    }).then(function (result) {
      if (sequence !== viewSequence) return;
      var blob = new Blob([JSON.stringify(result, null, 2) + "\n"], { type: "application/json" });
      var url = URL.createObjectURL(blob);
      var link = document.createElement("a");
      link.href = url;
      link.download = "kiwi-deployment-config-" + String(result.digest).replace(/^sha256:/, "").slice(0, 12) + ".json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
      status.textContent = "已导出。独立摘要：" + result.digest + "。请将此文件保存在只有你自己可访问的位置。";
    }).catch(function (error) {
      if (sequence !== viewSequence) return;
      status.textContent = "导出未完成：" + (error && error.message ? error.message : "请稍后重试或查询审计记录。");
    }).finally(function () { button.disabled = false; });
  };
}
`;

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
    return ["UPGRADE_DIALOG_PENDING", "UPGRADE_DIALOG_STATE_UNVERIFIED",
      "UPGRADE_PUBLICATION_PENDING", "UPGRADE_PUBLICATION_STATE_UNVERIFIED",
      "UPGRADE_APPROVAL_PENDING", "UPGRADE_APPROVAL_STATE_UNVERIFIED",
      "UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED", "UPGRADE_DEVICE_AUTHORITY_UNVERIFIED"].includes(code);
  }
  function errorText(error) {
    var messages = {
      workbuddy_verification_required: "请重新验证绑定的 WorkBuddy 账号。",
      bootstrap_required: "首次授权码无效，请向部署者核对。",
      account_mismatch: "当前 WorkBuddy 账号与本店绑定的账号不符。",
      binding_mismatch: "当前商家身份与已登记的升级授权不符。",
      UPGRADE_DIALOG_PENDING: "买家消息仍在处理或回复结果未知，请核对原会话，勿重复发送。",
      UPGRADE_DIALOG_STATE_UNVERIFIED: "无法核对买家会话记录，请保留原程序和回执，暂缓换版。",
      UPGRADE_PUBLICATION_PENDING: "商品预览尚有效，或有未办结的发布、上下架操作。请核对原批次结果，勿重复提交。仅预览可等到过期后再升级。",
      UPGRADE_PUBLICATION_STATE_UNVERIFIED: "无法核对原店商品发布记录，请保留原程序和原始回执，暂缓换版。",
      UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED: "目标程序不支持本店已启用的设备签名核验，请保留原程序。",
      UPGRADE_DEVICE_AUTHORITY_UNVERIFIED: "本店设备核验配置与原记录不一致，请先恢复原核验配置，勿重新登记。",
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
  var checkingScan = false;
  var codeTimer;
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
    clearTimeout(codeTimer);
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
      // A missing poll reply is not a request to repeat a pairing. Only
      // report the current channel state, not which scan made it active.
      if (checkingScan) {
        if (state === "connected") {
          checkingScan = false;
          bar("已核对当前微信连接，无需重复扫码。", false);
        } else if (state === "checking" || state === "retrying") {
          bar("正在核对微信连接，请勿重复扫码。", false);
        } else {
          checkingScan = false;
          bar("本次扫码结果未确认，请先核对当前连接状态。", true);
        }
      }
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
      if (checkingScan) bar("暂时无法核实微信连接，请刷新状态，勿重复扫码。", true);
      else problem(e);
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
    checkingScan = false;
    bar("正在准备微信扫码…", false);
    $(reconnect ? "weixin-reconnect" : "weixin-begin").disabled = true;
    call("POST", endpoint + (reconnect ? "/reconnect" : "/begin"), {}).then(function (attempt) {
      if (!active()) return;
      qr = attempt.attempt_id;
      bar("请只在本页完成微信配对。", false);
      panel.innerHTML = '<p id="weixin-scan-state" role="status"></p>' +
        (reconnect ? '<p>请用原微信账号扫码，只恢复原机器人。扫码后需核对连接，未成功时请保留原配置。</p>' : replyOnPairing ? pairingNotice : '') +
        '<canvas id="weixin-qr" role="img" aria-label="微信绑定二维码"></canvas>' +
        '<form id="weixin-verify" hidden><label>手机微信配对码 <input id="weixin-code" type="text" inputmode="numeric" pattern="[0-9]{1,12}" maxlength="12" autocomplete="off" required></label> ' +
        '<button class="act" id="weixin-submit-code">提交配对码</button></form>' +
        '<p><button type="button" class="act" id="weixin-cancel">取消扫码</button></p>';
      drawQr(attempt.qr_rows);
      $("weixin-verify").onsubmit = function (e) {
        e.preventDefault();
        if (!active() || qr !== attempt.attempt_id || $("weixin-submit-code").disabled) return;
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
        call("POST", endpoint + "/cancel", { attempt_id: id }).then(function (result) {
          if (!active()) return;
          if (result.status !== "cancelled") throw Error();
          bar("已取消本次扫码。", false);
        }).catch(function () {
          if (!active()) return;
          checkingScan = true;
          bar("取消结果未确认，正在核对微信连接。", false);
        }).finally(reset);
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
    // Respect the same server poll interval for an immediately entered code.
    // Never queue the code itself, including on cancellation or page changes.
    if (needsCode) {
      $("weixin-submit-code").disabled = true;
      clearTimeout(codeTimer);
      codeTimer = setTimeout(function () {
        if (active() && id === qr) $("weixin-submit-code").disabled = false;
      }, 1600);
    } else setTimeout(function () { if (active() && qr === id) poll(); }, 1600);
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
        checkingScan = true;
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
      // Wrong account, expired attempt or unknown outcome: close the stale
      // QR and re-read over GET. Never repost a code on a lost response.
      checkingScan = !e.status || e.status >= 500;
      if (checkingScan) bar("正在核对微信连接，请勿重复扫码。", false);
      else problem(e);
      reset();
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
