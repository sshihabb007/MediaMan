/**
 * VSC Embedded Video Speed Controller Quick Panel & Inside-UI Video Speed Settings Tab.
 * Zero-innerHTML, shares canonical VSC constants, 8-edge anchor position rules,
 * fail-closed site-pattern/numeric validation, staged Restore Defaults, dirty tracking,
 * live chrome.storage.onChanged synchronization, and WCAG-compliant keyboard handling.
 */

import {
  DEFAULT_SETTINGS,
  CUSTOM_ACTIONS_NO_VALUES,
  SPEED_LIMITS,
  BLACKLISTED_CODES,
  DEFAULT_BINDINGS,
  MESSAGE_TYPES,
  displayKeyFromCode,
} from '../../utils/constants.js';
import { validateSitePattern } from '../../utils/site-pattern.js';
import { videoSpeedConfig } from '../../core/settings.js';
import {
  POSITION_ANCHORS,
  DEFAULT_POSITION,
  MIN_POSITION_OFFSET,
  MAX_POSITION_OFFSET,
  createDefaultSitePositions,
  ensureBuiltinPlatformPresets,
  findMatchingSitePosition,
  getDefaultPositionForSite,
  normalizePosition,
  normalizeSitePatternInput,
  normalizeSitePositionEntry,
  normalizeSitePositions,
  nudgePosition,
  validateSitePositionEntries,
} from '../../core/position.js';

const ACTION_OPTIONS = [
  ['slower', 'Decrease speed'],
  ['faster', 'Increase speed'],
  ['rewind', 'Rewind'],
  ['advance', 'Advance'],
  ['reset', 'Reset speed'],
  ['fast', 'Preferred speed'],
  ['muted', 'Mute'],
  ['softer', 'Decrease volume'],
  ['louder', 'Increase volume'],
  ['pause', 'Pause'],
  ['mark', 'Set marker'],
  ['jump', 'Jump to marker'],
  ['display', 'Show/hide controller'],
];

const STRICT_NON_NEGATIVE_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

const KEY_CODE_ALIASES = {
  0: 'null', null: 'null', undefined: 'null', 32: 'Space',
  37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down',
  96: 'Num 0', 97: 'Num 1', 98: 'Num 2', 99: 'Num 3', 100: 'Num 4',
  101: 'Num 5', 102: 'Num 6', 103: 'Num 7', 104: 'Num 8', 105: 'Num 9',
  106: 'Num *', 107: 'Num +', 109: 'Num -', 110: 'Num .', 111: 'Num /',
  112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6',
  118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12',
  124: 'F13', 125: 'F14', 126: 'F15', 127: 'F16', 128: 'F17', 129: 'F18',
  130: 'F19', 131: 'F20', 132: 'F21', 133: 'F22', 134: 'F23', 135: 'F24',
  186: ';', 187: '+', 188: '<', 189: '-', 190: '>', 191: '/', 192: '~',
  219: '[', 220: '\\', 221: ']', 222: "'",
};

export function formatShortcutLabel(displayKey, modifiers) {
  if (!displayKey) return 'null';
  const parts = [];
  if (modifiers?.ctrl) parts.push('Ctrl');
  if (modifiers?.alt) parts.push('Alt');
  if (modifiers?.shift) parts.push('Shift');
  if (modifiers?.meta) parts.push('Meta');
  parts.push(displayKey.length === 1 ? displayKey.toUpperCase() : displayKey);
  return parts.join(' + ');
}

export function resolveBindingLabel(binding) {
  if (binding?.displayKey) return formatShortcutLabel(binding.displayKey, binding.modifiers);
  if (binding?.code) return formatShortcutLabel(displayKeyFromCode(binding.code), binding.modifiers);
  const kc = binding?.keyCode ?? binding?.key;
  return KEY_CODE_ALIASES[kc] || (kc >= 48 && kc <= 90 ? String.fromCharCode(kc) : kc != null ? `Key ${kc}` : 'null');
}

export function parseStrictNonNegativeNumber(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !STRICT_NON_NEGATIVE_NUM_RE.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function recordShortcutKey(e, onDirty) {
  // Never trap Tab / Shift+Tab focus traversal (WCAG 2.1.2)
  if (e.code === 'Tab' || e.key === 'Tab') {
    return;
  }
  if (e.code === 'Backspace' || e.code === 'Escape' || e.key === 'Escape') {
    e.target.value = 'null';
    e.target.title = 'null';
    e.target._code = null;
    e.target._keyCode = null;
    e.target._displayKey = null;
    e.target._modifiers = undefined;
    if (onDirty) onDirty();
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (BLACKLISTED_CODES.has(e.code)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  e.target._code = e.code;
  e.target._keyCode = e.keyCode;
  e.target._displayKey = displayKeyFromCode(e.code) || e.key;
  const hasMod = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
  e.target._modifiers = hasMod
    ? { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }
    : undefined;
  const label = formatShortcutLabel(e.target._displayKey, e.target._modifiers);
  e.target.value = label;
  e.target.title = label;
  if (onDirty) onDirty();
  e.preventDefault();
  e.stopPropagation();
}

export function createVscControlsController({
  getTargetTabId,
  showToast,
  onBeforeOpen,
  onOpenVideoSettingsTab,
  onRestoreFocus,
}) {
  const vscState = {
    open: false,
    enabled: true,
    detectedPageUrl: '',
    detectedHostname: '',
    detectedIncognito: false,
    scopeTouched: false,
    selectedScopeKey: '__default__',
    defaultPosition: normalizePosition(DEFAULT_POSITION),
    sitePositions: createDefaultSitePositions(),
    syncLoaded: false,
    settingsLoaded: false,
    settingsDirty: false,
    settingsDefaultPosition: normalizePosition(DEFAULT_POSITION),
    settingsSitePositions: createDefaultSitePositions(),
    settingsScopeKey: '__default__',
    querySeq: 0,
    lastFocused: null,
  };

  const dom = {};
  const ids = [
    'open-vsc-btn', 'vsc-header-speed',
    'vsc-modal', 'vsc-close-btn', 'vsc-live-speed',
    'vsc-speed-decrease', 'vsc-speed-reset', 'vsc-speed-increase',
    'vsc-pos-scope', 'vsc-pos-studio', 'vsc-pos-zero', 'vsc-pos-reset', 'vsc-pos-readout',
    'vsc-toggle-overlay', 'vsc-power-btn', 'vsc-open-settings-btn', 'vsc-panel-status',
    'prefs-panel-vsc',
    'vsc-pref-enabled', 'vsc-pref-remember', 'vsc-pref-exclusive', 'vsc-pref-audio', 'vsc-pref-start-hidden',
    'vsc-pref-opacity', 'vsc-pref-btn-size', 'vsc-pref-log-level',
    'vsc-pref-shortcuts-list', 'vsc-pref-add-shortcut',
    'vsc-pref-pos-scope', 'vsc-pref-pos-anchor', 'vsc-pref-pos-x', 'vsc-pref-pos-y',
    'vsc-pref-pos-reset', 'vsc-pref-open-studio',
    'vsc-pref-rules-list', 'vsc-pref-add-rule', 'vsc-pref-rules-error',
    'vsc-pref-restore-defaults', 'vsc-pref-open-full-options',
  ];
  for (const id of ids) dom[id] = document.getElementById(id);

  const presetBtns = Array.from(document.querySelectorAll('#vsc-modal .vsc-preset-btn'));
  const anchorBtns = Array.from(document.querySelectorAll('#vsc-modal .vsc-anchor-btn[data-anchor]'));
  const nudgeBtns = Array.from(document.querySelectorAll('#vsc-modal .vsc-nudge-btn[data-nudge]'));

  function markSettingsDirty() {
    vscState.settingsDirty = true;
  }

  function showSettingsError(message) {
    const errEl = dom['vsc-pref-rules-error'];
    if (!errEl) return;
    if (!message) {
      errEl.hidden = true;
      errEl.textContent = '';
      return;
    }
    errEl.hidden = false;
    errEl.textContent = message;
  }

  function sendTabCommand(msg, onReply) {
    const tabId = getTargetTabId();
    if (!Number.isInteger(tabId) || tabId < 0) {
      if (onReply) onReply(null);
      return false;
    }
    try {
      chrome.tabs.sendMessage(tabId, msg, (res) => {
        void chrome.runtime.lastError;
        if (onReply) onReply(res);
      });
      return true;
    } catch {
      if (onReply) onReply(null);
      return false;
    }
  }

  function renderLiveSpeed(speed, count = 1) {
    if (typeof speed !== 'number' || !Number.isFinite(speed)) {
      if (dom['vsc-live-speed']) {
        dom['vsc-live-speed'].textContent = '--';
        dom['vsc-live-speed'].classList.remove('active');
      }
      if (dom['vsc-header-speed']) {
        dom['vsc-header-speed'].hidden = true;
        dom['vsc-header-speed'].textContent = '';
      }
      for (const btn of presetBtns) btn.classList.remove('is-current');
      return;
    }
    const formatted = speed.toFixed(2);
    if (dom['vsc-live-speed']) {
      dom['vsc-live-speed'].textContent = count > 1 ? `${formatted}× (${count})` : `${formatted}×`;
      dom['vsc-live-speed'].classList.add('active');
    }
    if (dom['vsc-header-speed']) {
      dom['vsc-header-speed'].hidden = false;
      dom['vsc-header-speed'].textContent = `${Number(formatted)}×`;
    }
    for (const btn of presetBtns) {
      const presetVal = parseFloat(btn.dataset.speed);
      btn.classList.toggle('is-current', Math.abs(presetVal - speed) < 0.005);
    }
  }

  function extractSafeHostFromTabUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { url: '', hostname: '' };
      const cleanHost = normalizeSitePatternInput(parsed.hostname);
      if (!cleanHost || cleanHost.startsWith('/')) return { url: '', hostname: '' };
      return { url: parsed.href, hostname: cleanHost };
    } catch {
      return { url: '', hostname: '' };
    }
  }

  function applyDetectedHost(url, hostname, incognito = false) {
    const nextUrl = url || '';
    const rawHost = hostname ? normalizeSitePatternInput(hostname) : '';
    const nextHost = rawHost && !rawHost.startsWith('/') ? rawHost : '';
    const nextIncog = Boolean(incognito);
    const changed =
      nextUrl !== vscState.detectedPageUrl ||
      nextHost !== vscState.detectedHostname ||
      nextIncog !== vscState.detectedIncognito;
    vscState.detectedPageUrl = nextUrl;
    vscState.detectedHostname = nextHost;
    vscState.detectedIncognito = nextIncog;
    if (changed && !vscState.scopeTouched && vscState.syncLoaded) {
      autoSelectDetectedScope();
      renderQuickPositionUI();
    }
  }

  function queryActiveTabState() {
    const seq = ++vscState.querySeq;
    const tabId = getTargetTabId();
    if (!Number.isInteger(tabId) || tabId < 0) {
      renderLiveSpeed(null);
      applyDetectedHost('', '', false);
      return;
    }
    // Always resolve URL, hostname, and Incognito state directly from trusted chrome.tabs API
    if (chrome.tabs?.get) {
      chrome.tabs.get(tabId, (tab) => {
        void chrome.runtime.lastError;
        if (seq !== vscState.querySeq) return;
        if (tab?.url) {
          const { url, hostname } = extractSafeHostFromTabUrl(tab.url);
          applyDetectedHost(url, hostname, Boolean(tab.incognito));
        } else {
          applyDetectedHost('', '', false);
        }
      });
    }
    sendTabCommand({ type: MESSAGE_TYPES.QUERY_STATE }, (reply) => {
      if (seq !== vscState.querySeq) return;
      if (reply && typeof reply.speed === 'number' && Number.isFinite(reply.speed)) {
        const clampedSpeed = Math.max(SPEED_LIMITS.MIN, Math.min(SPEED_LIMITS.MAX, reply.speed));
        const clampedCount = Math.max(1, Math.min(999, Math.trunc(Number(reply.count) || 1)));
        renderLiveSpeed(clampedSpeed, clampedCount);
      } else {
        renderLiveSpeed(null);
      }
    });
  }

  function autoSelectDetectedScope() {
    if (!vscState.detectedPageUrl && !vscState.detectedHostname) {
      vscState.selectedScopeKey = '__default__';
      return;
    }
    const matched = findMatchingSitePosition(vscState.sitePositions, vscState.detectedPageUrl || vscState.detectedHostname);
    if (matched) vscState.selectedScopeKey = matched.id;
    else if (vscState.detectedHostname) vscState.selectedScopeKey = '__current_host__';
    else vscState.selectedScopeKey = '__default__';
  }

  function getActiveScopePosition() {
    if (vscState.selectedScopeKey === '__default__') return normalizePosition(vscState.defaultPosition);
    if (vscState.selectedScopeKey === '__current_host__') {
      const matched = findMatchingSitePosition(vscState.sitePositions, vscState.detectedPageUrl || vscState.detectedHostname);
      return normalizePosition(matched || vscState.defaultPosition);
    }
    const found = vscState.sitePositions.find((e) => e.id === vscState.selectedScopeKey);
    return normalizePosition(found || vscState.defaultPosition);
  }

  function renderQuickPositionUI() {
    const sel = dom['vsc-pos-scope'];
    if (sel) {
      sel.replaceChildren();
      const unmatchedHost =
        vscState.detectedHostname &&
        !findMatchingSitePosition(vscState.sitePositions, vscState.detectedPageUrl || vscState.detectedHostname);
      if (unmatchedHost) {
        const opt = document.createElement('option');
        opt.value = '__current_host__';
        opt.textContent = `This site (${vscState.detectedHostname})`;
        sel.appendChild(opt);
      }
      const defOpt = document.createElement('option');
      defOpt.value = '__default__';
      defOpt.textContent = 'Global Default';
      sel.appendChild(defOpt);
      for (const entry of vscState.sitePositions) {
        const opt = document.createElement('option');
        opt.value = entry.id;
        opt.textContent = entry.label;
        sel.appendChild(opt);
      }
      const hasSelected = Array.from(sel.options).some((o) => o.value === vscState.selectedScopeKey);
      sel.value = hasSelected ? vscState.selectedScopeKey : '__default__';
      vscState.selectedScopeKey = sel.value;
    }

    const pos = getActiveScopePosition();
    for (const btn of anchorBtns) {
      btn.classList.toggle('active', btn.dataset.anchor === pos.anchor);
    }
    if (dom['vsc-pos-readout']) {
      const label = POSITION_ANCHORS[pos.anchor]?.label || pos.anchor;
      dom['vsc-pos-readout'].textContent = `${label} · ${pos.offsetX},${pos.offsetY}px`;
    }
  }

  function commitQuickPositionUpdate(mutator) {
    if (!vscState.syncLoaded) return;
    if (vscState.selectedScopeKey === '__current_host__' && vscState.detectedHostname) {
      // Never persist Incognito hostnames to chrome.storage.sync
      if (vscState.detectedIncognito) {
        if (showToast) showToast('Incognito site rules are not saved to sync storage. Switch scope to Global Default.');
        return;
      }
      const pattern = normalizeSitePatternInput(vscState.detectedHostname);
      if (!pattern || pattern.startsWith('/')) return;
      const next = normalizePosition(mutator(normalizePosition(vscState.defaultPosition)));
      const created = normalizeSitePositionEntry(
        {
          id: `custom-${Date.now().toString(36)}`,
          pattern,
          anchor: next.anchor,
          offsetX: next.offsetX,
          offsetY: next.offsetY,
          builtin: false,
          enabled: true,
        },
        vscState.sitePositions.length
      );
      if (created) {
        vscState.sitePositions.push(created);
        vscState.selectedScopeKey = created.id;
      }
    } else if (vscState.selectedScopeKey === '__default__') {
      vscState.defaultPosition = normalizePosition(mutator(vscState.defaultPosition));
    } else {
      const target = vscState.sitePositions.find((e) => e.id === vscState.selectedScopeKey);
      if (target) {
        const next = normalizePosition(mutator(target));
        target.anchor = next.anchor;
        target.offsetX = next.offsetX;
        target.offsetY = next.offsetY;
      } else {
        vscState.defaultPosition = normalizePosition(mutator(vscState.defaultPosition));
      }
    }
    chrome.storage.sync.set({
      defaultPosition: vscState.defaultPosition,
      sitePositions: vscState.sitePositions,
    }).catch(() => {});
    renderQuickPositionUI();
  }

  function renderPowerUI(enabled) {
    vscState.enabled = Boolean(enabled);
    if (dom['vsc-power-btn']) {
      dom['vsc-power-btn'].classList.toggle('disabled', !vscState.enabled);
      dom['vsc-power-btn'].title = vscState.enabled ? 'Disable Video Speed Controller' : 'Enable Video Speed Controller';
    }
    if (dom['open-vsc-btn']) {
      dom['open-vsc-btn'].classList.toggle('is-vsc-disabled', !vscState.enabled);
    }
  }

  function applyStepLabelsFromBindings(bindings) {
    let slowerStep = DEFAULT_BINDINGS.slower.value;
    let fasterStep = DEFAULT_BINDINGS.faster.value;
    let resetSpeed = DEFAULT_BINDINGS.fast.value;
    if (Array.isArray(bindings)) {
      for (const kb of bindings) {
        if (kb.action === 'slower' && typeof kb.value === 'number') slowerStep = kb.value;
        else if (kb.action === 'faster' && typeof kb.value === 'number') fasterStep = kb.value;
        else if (kb.action === 'fast' && typeof kb.value === 'number') resetSpeed = kb.value;
      }
    }
    if (dom['vsc-speed-decrease']) {
      dom['vsc-speed-decrease'].dataset.delta = String(-slowerStep);
      dom['vsc-speed-decrease'].textContent = `-${slowerStep}`;
    }
    if (dom['vsc-speed-increase']) {
      dom['vsc-speed-increase'].dataset.delta = String(fasterStep);
      dom['vsc-speed-increase'].textContent = `+${fasterStep}`;
    }
    if (dom['vsc-speed-reset']) {
      dom['vsc-speed-reset'].textContent = String(resetSpeed);
    }
  }

  async function loadQuickPanelStorage() {
    try {
      const storage = await chrome.storage.sync.get({
        enabled: true,
        keyBindings: null,
        defaultPosition: DEFAULT_POSITION,
        sitePositions: null,
      });
      renderPowerUI(storage.enabled !== false);
      applyStepLabelsFromBindings(storage.keyBindings);
      vscState.defaultPosition = normalizePosition(storage.defaultPosition);
      vscState.sitePositions = Array.isArray(storage.sitePositions)
        ? ensureBuiltinPlatformPresets(normalizeSitePositions(storage.sitePositions))
        : createDefaultSitePositions();
      vscState.syncLoaded = true;
      if (!vscState.scopeTouched) autoSelectDetectedScope();
      renderQuickPositionUI();
    } catch { /* ignore */ }
  }

  function handleSyncStorageChanged(changes, area) {
    if (area !== 'sync' || !changes) return;
    if (changes.enabled) {
      const nextEnabled = changes.enabled.newValue !== false;
      renderPowerUI(nextEnabled);
      if (!nextEnabled) renderLiveSpeed(null);
    }
    if (changes.keyBindings) {
      applyStepLabelsFromBindings(changes.keyBindings.newValue);
    }
    let posChanged = false;
    if (changes.defaultPosition) {
      vscState.defaultPosition = normalizePosition(changes.defaultPosition.newValue);
      posChanged = true;
    }
    if (changes.sitePositions) {
      const raw = changes.sitePositions.newValue;
      vscState.sitePositions = Array.isArray(raw)
        ? ensureBuiltinPlatformPresets(normalizeSitePositions(raw))
        : createDefaultSitePositions();
      posChanged = true;
    }
    if (posChanged) {
      vscState.syncLoaded = true;
      if (!vscState.scopeTouched) autoSelectDetectedScope();
      renderQuickPositionUI();
    }
  }

  function openQuickPanel(triggerEl) {
    if (onBeforeOpen) onBeforeOpen();
    vscState.lastFocused = triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    vscState.open = true;
    vscState.scopeTouched = false;
    if (dom['vsc-panel-status']) {
      dom['vsc-panel-status'].textContent = '';
      dom['vsc-panel-status'].hidden = true;
    }
    dom['vsc-modal'].hidden = false;
    if (!vscState.syncLoaded) loadQuickPanelStorage();
    queryActiveTabState();
    dom['vsc-close-btn']?.focus();
  }

  function closeQuickPanel() {
    vscState.open = false;
    dom['vsc-modal'].hidden = true;
    if (vscState.lastFocused && vscState.lastFocused.isConnected) {
      try { vscState.lastFocused.focus(); } catch { /* ignore */ }
    } else if (onRestoreFocus) {
      onRestoreFocus();
    }
    vscState.lastFocused = null;
  }

  // ==================== INSIDE PREFERENCES -> VIDEO SPEED SETTINGS TAB ====================
  function createShortcutRowEl(binding = {}, isPredefined = false) {
    const row = document.createElement('div');
    row.className = 'vsc-pref-row vsc-shortcut-row';
    row.dataset.predefined = isPredefined ? '1' : '0';

    const actionSel = document.createElement('select');
    actionSel.className = 'pref-select vsc-sc-action';
    actionSel.disabled = isPredefined;
    for (const [val, label] of ACTION_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      actionSel.appendChild(opt);
    }
    actionSel.value = binding.action || 'slower';

    const keyInp = document.createElement('input');
    keyInp.type = 'text';
    keyInp.readOnly = true;
    keyInp.className = 'pref-input vsc-sc-key';
    keyInp.placeholder = 'press key';
    keyInp._code = binding.code ?? null;
    keyInp._keyCode = binding.keyCode ?? binding.key ?? null;
    keyInp._displayKey = binding.displayKey ?? null;
    keyInp._modifiers = binding.modifiers;
    const label = resolveBindingLabel(binding);
    keyInp.value = label;
    keyInp.title = label;
    keyInp.addEventListener('keydown', (e) => recordShortcutKey(e, markSettingsDirty));

    const valInp = document.createElement('input');
    valInp.type = 'text';
    valInp.className = 'pref-input vsc-sc-val';
    valInp.value = binding.value !== undefined ? String(binding.value) : '0';
    valInp.addEventListener('input', markSettingsDirty);
    const syncValVis = (clearOnDisable = false) => {
      const hideVal = CUSTOM_ACTIONS_NO_VALUES.includes(actionSel.value);
      valInp.disabled = hideVal;
      valInp.style.opacity = hideVal ? '0.35' : '1';
      if (hideVal && clearOnDisable) valInp.value = '0';
    };
    syncValVis(false);
    actionSel.addEventListener('change', () => {
      syncValVis(true);
      markSettingsDirty();
    });

    row.append(actionSel, keyInp, valInp);

    if (!isPredefined) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'vsc-row-rm';
      rmBtn.textContent = '×';
      rmBtn.setAttribute('aria-label', 'Remove shortcut');
      rmBtn.addEventListener('click', () => {
        row.remove();
        markSettingsDirty();
      });
      row.appendChild(rmBtn);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'vsc-row-spacer';
      row.appendChild(spacer);
    }
    return row;
  }

  function createSiteRuleRowEl(rule = {}) {
    const row = document.createElement('div');
    row.className = 'vsc-pref-row vsc-rule-row';

    const patInp = document.createElement('input');
    patInp.type = 'text';
    patInp.className = 'pref-input vsc-rule-pattern';
    patInp.placeholder = 'youtube.com or /regex/';
    patInp.value = rule.pattern || '';
    patInp.addEventListener('input', markSettingsDirty);

    const disLabel = document.createElement('label');
    disLabel.className = 'vsc-rule-dis-lbl';
    disLabel.title = 'Disable Video Speed Controller on this site';
    const disChk = document.createElement('input');
    disChk.type = 'checkbox';
    disChk.className = 'pref-checkbox-sm vsc-rule-disabled';
    disChk.checked = rule.enabled === false;
    disLabel.append(disChk, document.createTextNode('Off'));

    const spdInp = document.createElement('input');
    spdInp.type = 'text';
    spdInp.className = 'pref-input vsc-rule-speed';
    spdInp.placeholder = 'speed';
    spdInp.value = rule.speed != null ? String(rule.speed) : '';
    spdInp.disabled = disChk.checked;
    spdInp.addEventListener('input', markSettingsDirty);
    disChk.addEventListener('change', () => {
      spdInp.disabled = disChk.checked;
      if (disChk.checked) spdInp.value = '';
      markSettingsDirty();
    });

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'vsc-row-rm';
    rmBtn.textContent = '×';
    rmBtn.setAttribute('aria-label', 'Remove site rule');
    rmBtn.addEventListener('click', () => {
      row.remove();
      markSettingsDirty();
    });

    row.append(patInp, disLabel, spdInp, rmBtn);
    return row;
  }

  function renderSettingsPositionControls() {
    const sel = dom['vsc-pref-pos-scope'];
    if (!sel) return;
    sel.replaceChildren();
    const defOpt = document.createElement('option');
    defOpt.value = '__default__';
    defOpt.textContent = 'Global Default';
    sel.appendChild(defOpt);
    for (const entry of vscState.settingsSitePositions) {
      const opt = document.createElement('option');
      opt.value = entry.id;
      opt.textContent = entry.label;
      sel.appendChild(opt);
    }
    const exists = Array.from(sel.options).some((o) => o.value === vscState.settingsScopeKey);
    sel.value = exists ? vscState.settingsScopeKey : '__default__';
    vscState.settingsScopeKey = sel.value;

    const pos =
      vscState.settingsScopeKey === '__default__'
        ? normalizePosition(vscState.settingsDefaultPosition)
        : normalizePosition(
            vscState.settingsSitePositions.find((e) => e.id === vscState.settingsScopeKey) || vscState.settingsDefaultPosition
          );
    if (dom['vsc-pref-pos-anchor']) dom['vsc-pref-pos-anchor'].value = pos.anchor;
    if (dom['vsc-pref-pos-x']) dom['vsc-pref-pos-x'].value = String(pos.offsetX);
    if (dom['vsc-pref-pos-y']) dom['vsc-pref-pos-y'].value = String(pos.offsetY);
  }

  function commitSettingsPositionField({ markDirty = false } = {}) {
    const rawX = String(dom['vsc-pref-pos-x']?.value ?? '').trim();
    const rawY = String(dom['vsc-pref-pos-y']?.value ?? '').trim();
    const parsedX = rawX === '' ? 0 : Number(rawX);
    const parsedY = rawY === '' ? 0 : Number(rawY);
    const nextPos = normalizePosition({
      anchor: dom['vsc-pref-pos-anchor']?.value || DEFAULT_POSITION.anchor,
      offsetX: Number.isFinite(parsedX) ? parsedX : 0,
      offsetY: Number.isFinite(parsedY) ? parsedY : 0,
    });
    if (vscState.settingsScopeKey === '__default__') {
      vscState.settingsDefaultPosition = nextPos;
    } else {
      const target = vscState.settingsSitePositions.find((e) => e.id === vscState.settingsScopeKey);
      if (target) {
        target.anchor = nextPos.anchor;
        target.offsetX = nextPos.offsetX;
        target.offsetY = nextPos.offsetY;
      }
    }
    if (markDirty) markSettingsDirty();
  }

  function populateSettingsForm(settingsObj) {
    dom['vsc-pref-enabled'].checked = settingsObj.enabled !== false;
    dom['vsc-pref-remember'].checked = Boolean(settingsObj.rememberSpeed);
    dom['vsc-pref-exclusive'].checked = Boolean(settingsObj.exclusiveKeys);
    dom['vsc-pref-audio'].checked = settingsObj.audioBoolean !== false;
    dom['vsc-pref-start-hidden'].checked = Boolean(settingsObj.startHidden);
    dom['vsc-pref-opacity'].value = String(settingsObj.controllerOpacity ?? DEFAULT_SETTINGS.controllerOpacity);
    dom['vsc-pref-btn-size'].value = String(settingsObj.controllerButtonSize ?? DEFAULT_SETTINGS.controllerButtonSize);
    dom['vsc-pref-log-level'].value = String(settingsObj.logLevel ?? DEFAULT_SETTINGS.logLevel);

    const scList = dom['vsc-pref-shortcuts-list'];
    scList.replaceChildren();
    for (const item of settingsObj.keyBindings || DEFAULT_SETTINGS.keyBindings) {
      scList.appendChild(createShortcutRowEl(item, Boolean(item.predefined)));
    }

    vscState.settingsDefaultPosition = normalizePosition(settingsObj.defaultPosition || DEFAULT_POSITION);
    vscState.settingsSitePositions = Array.isArray(settingsObj.sitePositions)
      ? ensureBuiltinPlatformPresets(normalizeSitePositions(settingsObj.sitePositions))
      : createDefaultSitePositions();
    renderSettingsPositionControls();

    const ruleList = dom['vsc-pref-rules-list'];
    ruleList.replaceChildren();
    for (const rule of settingsObj.siteRules || DEFAULT_SETTINGS.siteRules) {
      ruleList.appendChild(createSiteRuleRowEl(rule));
    }
  }

  async function loadVideoSettingsIntoPrefsModal() {
    vscState.settingsLoaded = false;
    vscState.settingsDirty = false;
    showSettingsError('');
    await videoSpeedConfig.load();
    if (videoSpeedConfig.settings._abort) {
      showSettingsError('Unable to read Video Speed settings from browser storage.');
      return;
    }
    populateSettingsForm(videoSpeedConfig.settings);
    vscState.settingsLoaded = true;
  }

  function validateVideoSettingsFromPrefsModal() {
    if (!vscState.settingsLoaded || !vscState.settingsDirty) {
      return { ok: true, payload: null };
    }
    showSettingsError('');

    const fail = (msg) => {
      showSettingsError(msg);
      return { ok: false, error: msg };
    };

    const opacity = parseStrictNonNegativeNumber(dom['vsc-pref-opacity'].value);
    if (opacity === null || opacity < 0 || opacity > 1) {
      return fail('Controller opacity must be a number between 0 and 1.');
    }

    const buttonSize = parseStrictNonNegativeNumber(dom['vsc-pref-btn-size'].value);
    if (buttonSize === null || buttonSize < 6 || buttonSize > 48) {
      return fail('Button size must be a number between 6 and 48 px.');
    }

    const rawX = String(dom['vsc-pref-pos-x']?.value ?? '').trim();
    const rawY = String(dom['vsc-pref-pos-y']?.value ?? '').trim();
    const xNum = Number(rawX);
    const yNum = Number(rawY);
    if (
      rawX === '' ||
      rawY === '' ||
      !Number.isFinite(xNum) ||
      !Number.isFinite(yNum) ||
      xNum < MIN_POSITION_OFFSET ||
      xNum > MAX_POSITION_OFFSET ||
      yNum < MIN_POSITION_OFFSET ||
      yNum > MAX_POSITION_OFFSET
    ) {
      return fail(`Position offsets must be between ${MIN_POSITION_OFFSET} and ${MAX_POSITION_OFFSET} px.`);
    }

    const anchorVal = dom['vsc-pref-pos-anchor']?.value;
    if (!anchorVal || !Object.prototype.hasOwnProperty.call(POSITION_ANCHORS, anchorVal)) {
      return fail('Invalid controller anchor selected.');
    }

    const siteRules = [];
    for (const row of dom['vsc-pref-rules-list'].querySelectorAll('.vsc-rule-row')) {
      const pattern = row.querySelector('.vsc-rule-pattern').value.trim();
      if (!pattern) continue;
      const check = validateSitePattern(pattern);
      if (!check.valid) return fail(check.error);
      const disabled = row.querySelector('.vsc-rule-disabled').checked;
      const rawSpeed = row.querySelector('.vsc-rule-speed').value.trim();
      let speed = null;
      if (!disabled && rawSpeed) {
        const parsed = parseStrictNonNegativeNumber(rawSpeed);
        if (parsed === null || parsed < SPEED_LIMITS.MIN || parsed > SPEED_LIMITS.MAX) {
          return fail(`Speed for "${pattern}" must be between ${SPEED_LIMITS.MIN} and ${SPEED_LIMITS.MAX}.`);
        }
        speed = parsed;
      }
      siteRules.push({ pattern, enabled: !disabled, speed });
    }

    commitSettingsPositionField({ markDirty: false });
    const posCheck = validateSitePositionEntries(vscState.settingsSitePositions);
    if (!posCheck.valid) return fail(posCheck.error);

    const keyBindings = [];
    for (const row of dom['vsc-pref-shortcuts-list'].querySelectorAll('.vsc-shortcut-row')) {
      const action = row.querySelector('.vsc-sc-action').value;
      const keyInp = row.querySelector('.vsc-sc-key');
      const noVal = CUSTOM_ACTIONS_NO_VALUES.includes(action);
      let value = 0;
      if (!noVal) {
        const parsedVal = parseStrictNonNegativeNumber(row.querySelector('.vsc-sc-val').value);
        if (parsedVal === null || parsedVal > 10000) {
          return fail(`Shortcut value for "${action}" must be a non-negative number.`);
        }
        value = parsedVal;
      }
      const binding = {
        action,
        code: keyInp._code,
        key: keyInp._keyCode,
        keyCode: keyInp._keyCode,
        displayKey: keyInp._displayKey,
        value,
        predefined: row.dataset.predefined === '1',
      };
      if (keyInp._modifiers) binding.modifiers = keyInp._modifiers;
      keyBindings.push(binding);
    }

    const enabled = dom['vsc-pref-enabled'].checked;
    return {
      ok: true,
      payload: {
        schemaVersion: 2,
        enabled,
        rememberSpeed: dom['vsc-pref-remember'].checked,
        exclusiveKeys: dom['vsc-pref-exclusive'].checked,
        audioBoolean: dom['vsc-pref-audio'].checked,
        startHidden: dom['vsc-pref-start-hidden'].checked,
        controllerOpacity: opacity,
        controllerButtonSize: buttonSize,
        logLevel: parseInt(dom['vsc-pref-log-level'].value, 10) || DEFAULT_SETTINGS.logLevel,
        defaultPosition: { ...vscState.settingsDefaultPosition },
        sitePositions: vscState.settingsSitePositions.map((e) => ({ ...e })),
        keyBindings,
        siteRules,
      },
    };
  }

  async function commitVideoSettingsPayload(payload) {
    if (!payload) return { ok: true };
    const saved = await videoSpeedConfig.save(payload);
    if (!saved) return { ok: false, error: 'Failed to save video speed settings.' };
    vscState.settingsDirty = false;
    renderPowerUI(payload.enabled);
    if (!payload.enabled) renderLiveSpeed(null);
    await loadQuickPanelStorage();
    return { ok: true };
  }

  async function saveVideoSettingsFromPrefsModal() {
    const check = validateVideoSettingsFromPrefsModal();
    if (!check.ok) return check;
    return commitVideoSettingsPayload(check.payload);
  }

  function bindEvents() {
    dom['open-vsc-btn']?.addEventListener('click', () => openQuickPanel(dom['open-vsc-btn']));
    dom['vsc-close-btn']?.addEventListener('click', closeQuickPanel);
    dom['vsc-modal']?.addEventListener('click', (ev) => {
      if (ev.target === dom['vsc-modal']) closeQuickPanel();
    });

    dom['vsc-speed-decrease']?.addEventListener('click', () => {
      const delta = parseFloat(dom['vsc-speed-decrease'].dataset.delta) || -0.1;
      if (sendTabCommand({ type: MESSAGE_TYPES.ADJUST_SPEED, payload: { delta } })) {
        setTimeout(queryActiveTabState, 40);
      }
    });
    dom['vsc-speed-increase']?.addEventListener('click', () => {
      const delta = parseFloat(dom['vsc-speed-increase'].dataset.delta) || 0.1;
      if (sendTabCommand({ type: MESSAGE_TYPES.ADJUST_SPEED, payload: { delta } })) {
        setTimeout(queryActiveTabState, 40);
      }
    });
    dom['vsc-speed-reset']?.addEventListener('click', () => {
      const speed = parseFloat(dom['vsc-speed-reset'].textContent) || 1.6;
      if (sendTabCommand({ type: MESSAGE_TYPES.SET_SPEED, payload: { speed } })) {
        setTimeout(queryActiveTabState, 40);
      }
    });
    for (const btn of presetBtns) {
      btn.addEventListener('click', () => {
        const speed = parseFloat(btn.dataset.speed);
        if (sendTabCommand({ type: MESSAGE_TYPES.SET_SPEED, payload: { speed } })) {
          setTimeout(queryActiveTabState, 40);
        }
      });
    }

    dom['vsc-pos-scope']?.addEventListener('change', () => {
      vscState.scopeTouched = true;
      vscState.selectedScopeKey = dom['vsc-pos-scope'].value;
      renderQuickPositionUI();
    });
    for (const btn of anchorBtns) {
      btn.addEventListener('click', () => {
        commitQuickPositionUpdate((prev) => ({ ...prev, anchor: btn.dataset.anchor }));
      });
    }
    dom['vsc-pos-zero']?.addEventListener('click', () => {
      commitQuickPositionUpdate((prev) => ({ ...prev, offsetX: 0, offsetY: 0 }));
    });
    for (const btn of nudgeBtns) {
      btn.addEventListener('click', () => {
        commitQuickPositionUpdate((prev) => nudgePosition(prev, btn.dataset.nudge, 10));
      });
    }
    dom['vsc-pos-reset']?.addEventListener('click', () => {
      const scopeId = vscState.selectedScopeKey === '__current_host__' ? vscState.detectedHostname : vscState.selectedScopeKey;
      commitQuickPositionUpdate(() => getDefaultPositionForSite(scopeId));
    });
    dom['vsc-pos-studio']?.addEventListener('click', () => {
      const q = new URLSearchParams({ tab: 'advanced' });
      if (vscState.selectedScopeKey !== '__default__' && vscState.selectedScopeKey !== '__current_host__') {
        q.set('site', vscState.selectedScopeKey);
      }
      chrome.tabs.create({ url: chrome.runtime.getURL(`ui/options/options.html?${q.toString()}`) });
    });

    dom['vsc-toggle-overlay']?.addEventListener('click', () => {
      sendTabCommand({ type: MESSAGE_TYPES.TOGGLE_DISPLAY });
    });
    dom['vsc-power-btn']?.addEventListener('click', () => {
      const nextEnabled = !vscState.enabled;
      chrome.storage.sync.set({ enabled: nextEnabled }, () => {
        void chrome.runtime.lastError;
        renderPowerUI(nextEnabled);
        if (!nextEnabled) renderLiveSpeed(null);
        if (dom['vsc-panel-status']) {
          dom['vsc-panel-status'].hidden = false;
          dom['vsc-panel-status'].textContent = `${nextEnabled ? 'Enabled' : 'Disabled'}. Reload page.`;
        }
      });
    });
    dom['vsc-open-settings-btn']?.addEventListener('click', () => {
      closeQuickPanel();
      if (onOpenVideoSettingsTab) onOpenVideoSettingsTab();
    });

    // Mark Video Speed tab dirty on any general / appearance field edit
    for (const id of [
      'vsc-pref-enabled', 'vsc-pref-remember', 'vsc-pref-exclusive', 'vsc-pref-audio', 'vsc-pref-start-hidden',
      'vsc-pref-log-level',
    ]) {
      dom[id]?.addEventListener('change', markSettingsDirty);
    }
    for (const id of ['vsc-pref-opacity', 'vsc-pref-btn-size']) {
      dom[id]?.addEventListener('input', markSettingsDirty);
    }

    // Video Speed Settings Tab handlers inside Preferences
    dom['vsc-pref-add-shortcut']?.addEventListener('click', () => {
      dom['vsc-pref-shortcuts-list'].appendChild(createShortcutRowEl({ action: 'slower', value: 0.1 }, false));
      markSettingsDirty();
    });
    dom['vsc-pref-add-rule']?.addEventListener('click', () => {
      dom['vsc-pref-rules-list'].appendChild(createSiteRuleRowEl({ pattern: '', enabled: true, speed: null }));
      markSettingsDirty();
    });
    dom['vsc-pref-pos-scope']?.addEventListener('change', () => {
      commitSettingsPositionField({ markDirty: false });
      vscState.settingsScopeKey = dom['vsc-pref-pos-scope'].value;
      renderSettingsPositionControls();
    });
    dom['vsc-pref-pos-anchor']?.addEventListener('change', () => commitSettingsPositionField({ markDirty: true }));
    dom['vsc-pref-pos-x']?.addEventListener('input', () => commitSettingsPositionField({ markDirty: true }));
    dom['vsc-pref-pos-y']?.addEventListener('input', () => commitSettingsPositionField({ markDirty: true }));
    dom['vsc-pref-pos-reset']?.addEventListener('click', () => {
      const def = getDefaultPositionForSite(vscState.settingsScopeKey);
      if (vscState.settingsScopeKey === '__default__') {
        vscState.settingsDefaultPosition = normalizePosition(def);
      } else {
        const target = vscState.settingsSitePositions.find((e) => e.id === vscState.settingsScopeKey);
        if (target) {
          target.anchor = def.anchor;
          target.offsetX = def.offsetX;
          target.offsetY = def.offsetY;
        }
      }
      renderSettingsPositionControls();
      markSettingsDirty();
    });
    dom['vsc-pref-open-studio']?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('ui/options/options.html?tab=advanced') });
    });
    dom['vsc-pref-open-full-options']?.addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
    });
    // Staged Restore Video Defaults (respects Cancel; only persists when user clicks Save!)
    dom['vsc-pref-restore-defaults']?.addEventListener('click', () => {
      showSettingsError('');
      populateSettingsForm({
        ...DEFAULT_SETTINGS,
        enabled: true,
        defaultPosition: { ...DEFAULT_POSITION },
        sitePositions: createDefaultSitePositions(),
        keyBindings: DEFAULT_SETTINGS.keyBindings.map((k) => ({ ...k })),
        siteRules: DEFAULT_SETTINGS.siteRules.map((r) => ({ ...r })),
      });
      markSettingsDirty();
      showToast('Video Speed defaults staged — click Save to apply');
    });

    chrome.storage?.onChanged?.addListener(handleSyncStorageChanged);
  }

  function destroy() {
    try {
      chrome.storage?.onChanged?.removeListener(handleSyncStorageChanged);
    } catch { /* ignore */ }
    try {
      videoSpeedConfig.teardownStorageListener();
    } catch { /* ignore */ }
  }

  bindEvents();
  loadQuickPanelStorage();

  return {
    isQuickPanelOpen: () => vscState.open,
    isSettingsDirty: () => vscState.settingsDirty,
    openQuickPanel,
    closeQuickPanel,
    refreshActiveTabSpeed: queryActiveTabState,
    loadVideoSettingsIntoPrefsModal,
    validateVideoSettingsFromPrefsModal,
    commitVideoSettingsPayload,
    saveVideoSettingsFromPrefsModal,
    destroy,
  };
}
