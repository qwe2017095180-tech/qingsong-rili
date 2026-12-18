// 公共 UI 组件与弹窗队列（供 app.js / setup.js / update.js 共用，消除重复渲染逻辑）

const Theme = (() => {
  const DEFAULT = '#3b87d6';
  const KEY = 'themeColor';
  const PALETTE = [
    ['轻松蓝', DEFAULT], ['晴空青', '#1f9aa8'], ['森野绿', '#2f9e6f'], ['暖阳橙', '#d97b29'],
    ['珊瑚粉', '#dc5d78'], ['暮光紫', '#6e6be8'], ['绛莓红', '#c94a4a'], ['浅柠黄', '#f5e663'],
  ];
  const isValid = (value) => typeof value === 'string' && value.length === 7 && /^#[0-9a-f]{6}$/i.test(value);
  const normalize = (value) => isValid(value) ? value.toLowerCase() : DEFAULT;
  const rgb = (hex) => hex.slice(1).match(/../g).map((x) => parseInt(x, 16));
  const mix = (color, target, amount) => color.map((c, i) => Math.round(c + (target[i] - c) * amount));
  const css = (color) => `rgb(${color.join(', ')})`;
  const white = [255, 255, 255];
  const black = [0, 0, 0];
  const darkInk = rgb('#1b1f24');
  const textWeights = [0.2126, 0.7152, 0.0722];
  let appliedColor;
  const luminance = (channels) => channels.reduce((total, channel, i) => {
    const c = channel / 255;
    return total + textWeights[i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const inkOn = (color) => {
    const l = luminance(color);
    if (1.05 / (l + 0.05) >= 4.5) return '#fff';
    return (l + 0.05) / (luminance(darkInk) + 0.05) >= 4.5 ? '#1b1f24' : '#000';
  };

  function apply(value, { persist = false } = {}) {
    const hex = normalize(value);
    if (persist) {
      try { if (localStorage.getItem(KEY) !== hex) localStorage.setItem(KEY, hex); } catch {}
    }
    if (hex === appliedColor) return;
    const color = rgb(hex);
    const deep = mix(color, black, 0.18);
    const onLight = mix(color, white, 0.81);
    const backdrop = Math.min(luminance(rgb('#f4f1f1')), luminance(onLight));
    let text = color;
    for (let amount = 0.1; (backdrop + 0.05) / (luminance(text) + 0.05) < 4.5; amount += 0.1) {
      text = mix(color, black, amount);
    }
    const tint = (amount) => css(mix(color, white, 1 - amount));
    const vars = {
      'primary': hex,
      'primary-rgb': color.join(', '),
      'primary-deep': css(deep),
      'primary-soft': tint(0.11),
      'primary-soft-strong': tint(0.16),
      'primary-panel': tint(0.09),
      'primary-feedback': tint(0.10),
      'primary-badge': tint(0.19),
      'primary-faint': tint(0.06),
      'primary-edge': tint(0.24),
      'primary-ann-edge': tint(0.28),
      'primary-outline': tint(0.20),
      'primary-text': css(text),
      'todo-text': css(text),
      'primary-text-deep': css(mix(text, black, 0.16)),
      'primary-link': css(text),
      'primary-focus': css(text),
      'primary-focus-edge': tint(0.30),
      'primary-control-accent': hex,
      'primary-progress': `linear-gradient(90deg, ${css(mix(color, white, 0.48))}, ${hex})`,
      'primary-link-rule': `rgba(${text.join(', ')}, 0.3)`,
      'primary-ink': inkOn(color),
      'primary-ink-hover': inkOn(deep),
    };
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(vars)) {
      if (hex === DEFAULT) style.removeProperty(`--${name}`);
      else style.setProperty(`--${name}`, value);
    }
    appliedColor = hex;
  }

  addEventListener('storage', (event) => {
    if (document.getElementById('settingsView')?.hidden === false) return;
    if (event.key === KEY) apply(event.newValue);
    if (event.key === 'cardStyle') document.documentElement.dataset.cardStyle = event.newValue === 'category' ? 'category' : 'white';
  });

  return { DEFAULT, PALETTE, isValid, normalize, apply };
})();

const ModalQueue = (() => {
  const pending = new Map();
  let timer = null;

  function hasOpenDialog() {
    return Boolean(document.querySelector('dialog[open]'));
  }

  function drain() {
    clearTimeout(timer);
    timer = null;
    if (hasOpenDialog() || pending.size === 0) return;
    const sorted = [...pending.values()].sort((a, b) => a.priority - b.priority);
    const next = sorted[0];
    if (!next) return;
    pending.delete(next.id);
    try {
      next.openFn();
    } catch {}
    // 若回调本身决定不弹出，则继续检查队列下一项
    if (!hasOpenDialog() && pending.size > 0) {
      timer = setTimeout(drain, 60);
    }
  }

  return {
    /**
     * 按优先级调度自动弹窗：1 = 更新提示，2 = 配置向导，3 = 新公告
     */
    enqueue(priority, id, openFn) {
      pending.set(id, { priority, id, openFn });
      if (hasOpenDialog()) return;
      clearTimeout(timer);
      timer = setTimeout(drain, 160);
    },

    cancel(id) {
      pending.delete(id);
    },

    notifyClosed() {
      if (pending.size === 0) return;
      clearTimeout(timer);
      timer = setTimeout(drain, 180);
    },

    /** 统一绑定原生 <dialog> 的遮罩点击关闭与队列联动 */
    bindBackdropClose(dialog, { canClose = () => true, onClose } = {}) {
      if (!dialog || dialog.dataset.mqBound) return;
      dialog.dataset.mqBound = '1';
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog || !canClose()) return;
        if (typeof onClose === 'function') onClose();
        else dialog.close();
      });
      dialog.addEventListener('close', () => {
        ModalQueue.notifyClosed();
      });
    },
  };
})();

function chatKindTabs(id, groupLabel = '群聊') {
  return `<div class="chat-kinds" id="${id}" role="group" aria-label="会话类型">
    <button type="button" data-kind="group" aria-pressed="true">${groupLabel} <span></span></button>
    <button type="button" data-kind="single" aria-pressed="false">联系人 <span></span></button>
  </div>`;
}

function updateChatKinds(id, kind, list, chosenList, isFun = false) {
  const tabs = $(id);
  if (!tabs) return;
  tabs.hidden = isFun;
  const groups = new Set(list.filter(g=>g.isGroup).map(g=>g.wxid));
  const groupCount = chosenList.filter(g=>groups.has(g.wxid) || g.wxid.endsWith('@chatroom') || g.wxid.startsWith('wecom:group:')).length;
  for (const b of tabs.querySelectorAll('[data-kind]')) {
    b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
    b.querySelector('span').textContent = '已选 ' + (b.dataset.kind === 'group' ? groupCount : chosenList.length - groupCount);
  }
}

function pinnedChats(list, chosen) {
  return [...list.filter(g=>chosen.has(g.wxid)), ...list.filter(g=>!chosen.has(g.wxid))];
}

function wechatChoices(chats, chosenList) {
  const all = new Map((chats || []).map(g=>[g.wxid,g]));
  for (const g of chosenList) {
    if (g.wxid.startsWith('wecom:') || all.has(g.wxid)) continue;
    all.set(g.wxid, {wxid:g.wxid,display:g.name || g.wxid,isGroup:g.wxid.endsWith('@chatroom'),missing:true});
  }
  return [...all.values()];
}

function buildGroupListHtml({
  chats,
  chosenList,
  kind = 'group',
  isFun = false,
  query = '',
  emptyHtml = '',
  checkboxAttr = 'data-wxid',
  maxItems = 160,
}) {
  const list = wechatChoices(chats, chosenList || []);
  const chosen = new Map((chosenList || []).map((g) => [g.wxid, g]));
  const visible = list.filter((g) =>
    isFun ? (g.isGroup || chosen.has(g.wxid)) : (kind === 'group' ? g.isGroup : !g.isGroup && (g.isFriend || chosen.has(g.wxid)))
  );
  if (!visible.length) {
    return !list.length && emptyHtml || '<div class="grp-empty">暂无可选' + (kind === 'single' && !isFun ? '联系人' : '群聊') + '</div>';
  }
  const q = String(query || '').trim().toLowerCase();
  const filtered = visible.filter((g) =>
    !q || String(g.display || '').toLowerCase().includes(q)
  );
  if (!filtered.length) {
    return '<div class="grp-empty">没有匹配的会话</div>';
  }
  const sorted = pinnedChats(filtered, chosen);
  const slice = q ? sorted : sorted.slice(0, Math.max(maxItems,chosen.size));
  return slice.map((g) => `
    <label class="grp-row">
      <input type="checkbox" ${checkboxAttr}="${esc(g.wxid)}" ${chosen.has(g.wxid) ? 'checked' : ''} />
      <span class="grp-name">${esc(g.display)}</span>
      <span class="grp-time">${g.missing ? '不在最近会话中' : relTime(g.ts)}</span>
      <span class="tag">${g.isGroup ? '群聊' : '联系人'}</span>
    </label>
  `).join('');
}

/** 生成统一的双标签群选择卡片 HTML */
function renderGroupPickerHtml({
  idPrefix,
  activeMode = 'notice',
  noticeCount = 0,
  funCount = 0,
  query = '',
  listHtml = '<div class="grp-empty">正在读取微信群列表…</div>',
  listClass = 'grp-list',
}) {
  const isFun = activeMode === 'fun';
  const hint = isFun
    ? '勾选游戏群、吃喝群、闲聊群，AI 会生成像真人群友复盘一样的省流群聊总结。'
    : '勾选班群、学院通知群、作业群等，AI 会自动提取截止时间和待办卡片。';
  return `
    <div class="picker-toolbar">
      <div class="seg" id="${idPrefix}Mode">
        <button type="button" class="${!isFun ? 'on' : ''}" data-gmode="notice" id="${idPrefix}NoticeTab">通知整理 (${noticeCount})</button>
        <button type="button" class="${isFun ? 'on' : ''}" data-gmode="fun" id="${idPrefix}FunTab">娱乐群 (${funCount})</button>
      </div>
      <button type="button" class="btn ghost mirror-chip picker-refresh" id="${idPrefix}Refresh" title="重新从本地微信拉取最新群聊列表">刷新群聊</button>
    </div>
    <div class="s-desc picker-hint" id="${idPrefix}Hint">${hint}</div>
    ${chatKindTabs(idPrefix+'Kind')}
    <input class="s-input grp-search" id="${idPrefix}Search" placeholder="搜索群聊" value="${esc(query)}" />
    <div class="${listClass}" id="${idPrefix}List">${listHtml}</div>
  `;
}

/** 生成带官方矢量图标的渠道商选择网格 HTML */
function buildProviderGridHtml({ providers, activeId, attrName = 'data-provider', gridClass = '' }) {
  return (providers || []).map((p) => `
    <button type="button" class="provider-pill ${p.id === activeId ? 'on' : ''}" ${attrName}="${esc(p.id)}">
      <span class="provider-pill-top">
        ${providerIconHtml(p.id, 22)}
        <span class="provider-pill-name">${esc(p.shortName)}</span>
      </span>
      ${p.badge ? `<span class="provider-pill-badge">${esc(p.badge)}</span>` : ''}
    </button>
  `).join('');
}

/** 同步 AI 渠道商的提示语、官网链接、输入框占位与模型快捷芯片 */
function syncProviderFieldsUi({
  meta,
  saved = {},
  tipEl,
  consoleLinkEl,
  keyInputEl,
  modelInputEl,
  baseInputEl,
  modelChipsEl,
  modelChipAttr = 'data-model-pick',
  deepseekGuideEl = null,
  baseDetailsEl = null,
}) {
  if (!meta) return;
  if (tipEl) tipEl.textContent = meta.help || '';
  if (deepseekGuideEl) deepseekGuideEl.hidden = meta.id !== 'deepseek';

  if (consoleLinkEl) {
    if (meta.consoleUrl) {
      consoleLinkEl.href = meta.consoleUrl;
      consoleLinkEl.textContent = `${meta.consoleLabel || '获取 API Key'} ↗`;
      consoleLinkEl.hidden = false;
    } else {
      consoleLinkEl.hidden = true;
    }
  }

  if (keyInputEl) {
    keyInputEl.value = saved.apiKey || '';
    keyInputEl.placeholder = meta.keyPlaceholder || '输入 API Key';
  }
  if (modelInputEl) {
    modelInputEl.value = saved.model || meta.defaultModel || '';
    modelInputEl.placeholder = meta.defaultModel ? `默认：${meta.defaultModel}` : '输入模型名称，例如 qwen2.5:14b';
  }
  if (baseInputEl) {
    baseInputEl.value = saved.baseUrl || meta.baseUrl || '';
    baseInputEl.placeholder = meta.baseUrl || '例如 http://127.0.0.1:11434/v1';
  }
  if (baseDetailsEl) {
    const customModified = Boolean(saved.baseUrl && meta.baseUrl && saved.baseUrl !== meta.baseUrl);
    baseDetailsEl.open = meta.id === 'custom' || customModified;
  }
  if (modelChipsEl) {
    modelChipsEl.innerHTML = (meta.models || []).map((m) =>
      `<button type="button" class="btn ghost mirror-chip" ${modelChipAttr}="${esc(m)}">${esc(m)}</button>`
    ).join('');
  }
}
