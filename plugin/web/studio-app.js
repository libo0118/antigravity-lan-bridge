(() => {
  'use strict';

  const SR = () => window.StudioRender || {};
  const $ = id => document.getElementById(id);

  function detectBasePath() {
    const meta = document.querySelector('meta[name="agy-base"]');
    if (meta && meta.content) return String(meta.content).replace(/\/+$/, '');
    const raw = String(location.pathname || '/');
    const cleaned = raw.replace(/\/(?:index|studio)\.html$/i, '').replace(/\/+$/, '');
    if (/^\/agy(?:\/|$)/i.test(raw) || cleaned === '/agy') return '/agy';
    if (/^\/ai\/embed\//i.test(cleaned)) return cleaned;
    return '';
  }

  let BASE = detectBasePath();

  function isAiHubEmbed() {
    return /^\/ai\/embed\//i.test(BASE) || Boolean(document.querySelector('meta[name="agy-embed-sso"]'));
  }

  function getEmbedHostId() {
    const src = String(BASE || (typeof location !== 'undefined' ? location.pathname : '') || '');
    const m = /^(.*?)\/embed\/hosts\/([^/?#]+)\/antigravity(?:\/|$)/i.exec(src);
    if (!m) return '';
    try { return decodeURIComponent(m[2]); } catch { return m[2]; }
  }

  function getAiHubApiPrefix() {
    const src = String(BASE || (typeof location !== 'undefined' ? location.pathname : '') || '');
    const m = /^(.*?)\/embed\/hosts\/([^/?#]+)\/antigravity(?:\/|$)/i.exec(src);
    if (m) return m[1] || '';
    return /^\/ai(?:\/|$)/i.test(src) ? '/ai' : '';
  }

  function getNativeUploadBridge() {
    try {
      if (typeof window === 'undefined') return null;
      const candidates = [window.__aiHubNativeUpload];
      if (window.top && window.top !== window) candidates.push(window.top.__aiHubNativeUpload);
      for (const b of candidates) {
        if (!b || typeof b.startLanUpload !== 'function') continue;
        try {
          if (typeof b.isAvailable === 'function' && !b.isAvailable()) continue;
        } catch {
          continue;
        }
        return b;
      }
    } catch {}
    return null;
  }

  function withBase(path) {
    if (!path) return BASE || '/';
    const p = String(path);
    if (/^(?:https?:|wss?:|data:|blob:)/i.test(p)) return p;
    if (!BASE) return p;
    if (!p.startsWith('/')) return p;
    if (p === BASE || p.startsWith(`${BASE}/`) || p.startsWith(`${BASE}?`)) return p;
    return `${BASE}${p}`;
  }

  function apiUrl(u) {
    if (!u) return '';
    const s = String(u);
    if (/^(?:https?:|wss?:|data:|blob:)/i.test(s)) return s;
    if (s.startsWith('/')) return withBase(s);
    return s;
  }

  const PERM_MODES = [
    { id: 'read-only', label: '请求审查', desc: '执行命令与敏感修改前请求确认' },
    { id: 'auto', label: '自动', desc: '沙箱内自动执行，高风险操作提示' },
    { id: 'auto-decide', label: '自动决策', desc: '由代理智能评估风险后自动放行' },
    { id: 'full-access', label: '极速模式', desc: '全权限直接执行（推荐熟手与局域网受控环境）' },
  ];
  const PERM_MAP = Object.fromEntries(PERM_MODES.map(m => [m.id, m]));
  const EFFORT_LABELS = {
    none: '关闭', minimal: '极简', low: '低', medium: '中',
    high: '高', xhigh: '极高', max: '最大', ultra: '极致',
  };

  const MAX_IMAGES = 4;
  const MAX_ATTACHMENTS = 8;
  const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;
  const CHUNK_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;
  const DEFAULT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
  const FILE_BATCH_SIZE = 40;
  const THREAD_POLL_MS = 15000;
  const SUBAGENT_POLL_MS = 2500;
  const HEALTH_POLL_MS = 60000;
  const SLASH_CMD_TTL_MS = 60000;
  const WX_QR_POLL_MS = 2000;
  const BG_SUSPEND_GRACE_MS = 8000;
  const MAX_THREAD_CACHE = 3;
  const MAX_SUBAGENT_CACHE = 6;
  const DEFAULT_SUBAGENT_TAIL_STEPS = 200;
  const SUBAGENT_LOAD_EARLIER_STEP = 200;
  const MAX_STEP_DETAIL_CACHE = 64;
  const MAX_MAIN_TURNS = 60;
  const DEFAULT_API_TIMEOUT_MS = 15000;
  const SCROLL_STICK_PX = 110;
  const WS_BASE_DELAY_MS = 1500;
  const WS_MAX_DELAY_MS = 20000;
  const VOICE_MAX_SECONDS = 120;
  const VOICE_TARGET_SAMPLE_RATE = 16000;
  const VOICE_ASR_TIMEOUT_MS = 95000;
  const VOICE_HOLD_TAIL_MS = 180;
  const VOICE_STREAM_INTERVAL_MS = 1100;
  const VOICE_STREAM_MIN_SEC = 0.6;
  const VOICE_ENGINE_STORAGE_KEY = 'agy_voice_engine';
  const DOUBAO_ASR_PRESETS = [
    { id: 'volc.seedasr.sauc.duration', label: '豆包流式 2.0（推荐）' },
    { id: 'volc.bigasr.auc_turbo', label: '录音极速版' },
    { id: 'volc.bigasr.sauc.duration', label: '流式 1.0' },
    { id: 'volc.seedasr.auc', label: '文件 2.0' },
  ];

  const S = {
    authed: false,
    username: '',
    role: 'full',
    loginMode: 'password',
    authInfoLoaded: false,
    authInfo: {
      totpEnabled: false,
      allowKeyLogin: true,
      allowPasswordLogin: true,
      allowWxQrLogin: false,
      isProxied: false,
    },
    wxQr: {
      gen: 0,
      qrId: '',
      pollSecret: '',
      expiresAt: 0,
      status: 'idle',
      pollTimer: null,
      countdownTimer: null,
      polling: false,
      completing: false,
    },
    pendingDeepThread: '',
    restoringThreadId: '',
    token: '',
    csrfToken: '',
    theme: 'light',
    models: null,
    defaults: null,
    projects: [],
    threads: [],
    searchQuery: '',
    collapsedProjects: new Set(),
    expandedProjectGroups: new Set(),
    threadId: null,
    thread: null,
    tailSteps: 600,
    expandedIds: new Set(),
    expandAll: false,
    resolvedFiles: new Map(),
    resolvingPaths: new Set(),
    resolvingNodes: new Map(),
    resolveQueueBusy: false,
    renderedTurnSigs: new Map(),
    mainTurnWindowStart: null,
    mainWindowClippedTail: 0,
    threadCache: new Map(),
    drafts: new Map(),
    attachments: [],
    btwRefs: [],
    interactionDrafts: new Map(),
    collapsedInteractions: new Set(),
    dismissedInteractions: new Set(),
    settings: { model: 'gemini-helium', effort: 'high', permissionMode: 'full-access' },
    ws: null,
    wsGen: 0,
    wsRetryMs: WS_BASE_DELAY_MS,
    wsRetryTimer: null,
    pollTimer: null,
    healthTimer: null,
    agyUpdateTimer: null,
    agyUpgradePollTimer: null,
    agyUpdates: null,
    agyLastUpgradeFinishAt: 0,
    verModalRefresh: null,
    queuedCollapsed: false,
    queuedEditingId: '',
    queuedBusyIds: new Set(),
    subagentTimer: null,
    sideQuestionTimer: null,
    bgSuspended: false,
    bgSuspendTimer: null,
    hostVisible: true,
    threadPollTick: 0,
    autoStick: true,
    isAutoScrolling: false,
    lastMainScrollTop: 0,
    lastUserScrollInputAt: 0,
    lastUserScrollUpAt: 0,
    loadingEarlier: false,
    earlierFallbackTimer: null,
    pendingScrollAnchor: null,
    sending: false,
    inspectorOpen: false,
    inspectorTab: 'timeline',
    inspectorTabSig: '',
    swarmOpen: false,
    swarmConvId: '',
    activeSubagentId: null,
    subagentAutoStick: true,
    subagentAutoScrolling: false,
    subagentScrollProtectTimer: null,
    scrollProtectTimer: null,
    subagentPendingScrollBottom: false,
    subagentPendingScrollAnchor: null,
    subagentRenderedSubId: null,
    subagentThreads: new Map(),
    subagentErrors: new Map(),
    subagentInFlight: new Map(),
    subagentAbortCtrls: new Map(),
    subagentExpandedIds: new Map(),
    subagentTailSteps: new Map(),
    subagentPinnedFrom: new Map(),
    subagentLoadingEarlier: new Set(),
    subagentReqGen: 0,
    subagentRenderedTurnSigs: new Map(),
    stepDetailCache: new Map(),
    stepDetailInFlight: new Map(),
    activeSideQuestionId: null,
    sideQuestionPendingScrollBottom: false,
    sideQuestionRenderedId: null,
    sideQuestionThreads: new Map(),
    sideQuestionErrors: new Map(),
    sideQuestionFallbackTitles: new Map(),
    sideQuestionSending: false,
    ptProgressOpen: (() => { try { return localStorage.getItem('agy_pt_progress_open') !== '0'; } catch { return true; } })(),
    ptTrailOpen: false,
    ptPopoverKind: '',
    ptPopoverTab: 'main',
    ptMoreStatsOpen: false,
    ptSettingsOpen: false,
    ptRefreshingRates: false,
    ptTickTimer: null,
    modalCloseFn: null,
    toastTimer: null,
    slashCommands: [],
    slashCommandsLoadedAt: 0,
    slashCommandsScopeKey: '',
    slashCommandsWantedScope: '',
    slashCommandsLoading: null,
    slashCommandsLoadingScope: '',
    slashMenu: {
      open: false,
      query: '',
      replaceStart: 0,
      replaceEnd: 0,
      items: [],
      activeIndex: 0,
      listSig: '',
    },
    modalSlashRefresh: null,
    modalSlashCloseIfOpen: null,
    bgTasksExpanded: false,
    bgTaskTickTimer: null,
    bgTaskExpiryRefreshAt: 0,
    mobileInputMode: (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 860px)').matches) ? 'voice' : 'text',
    mobileMoreOpen: false,
    voice: {
      state: 'idle',
      starting: false,
      holdActive: false,
      holdPointerId: null,
      holdStartY: 0,
      holdStartAt: 0,
      holdCancel: false,
      holdFinishing: false,
      liveMode: false,
      streamSessionId: '',
      streamSeq: 0,
      streamPendingChunks: [],
      streamInFlight: false,
      streamInFlightPromise: null,
      streamFallback: false,
      streamTimer: null,
      stopPromise: null,
      anchorPrefix: '',
      anchorSuffix: '',
      lastAppliedValue: '',
      lastAppliedText: '',
      textBase: '',
      applyingLiveText: false,
      stream: null,
      audioCtx: null,
      source: null,
      processor: null,
      sinkGain: null,
      chunks: [],
      sampleRate: 48000,
      startedAt: 0,
      tickTimer: null,
      maxTimer: null,
      tailTimer: null,
      abortCtrl: null,
      reqGen: 0,
      nativeActive: false,
      nativeSessionId: '',
      nativeText: '',
      nativeSwitchToText: false,
      nativeFinishTimer: null,
      nativeStopResolve: null,
      speechRec: null,
      speechBuffer: '',
      doubaoQuota: null,
      doubaoQuotaLoading: false,
      doubaoQuotaFetchedAt: 0,
      doubaoQuotaPromise: null,
    },
    logHistory: new Map(),
    logCountWindow: [],
  };

  function lsGet(key, fallback = '') {
    try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch { return fallback; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, val); } catch {}
  }
  function lsDel(key) {
    try { localStorage.removeItem(key); } catch {}
  }

  const VALID_THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

  function normalizeThreadId(id) {
    const s = String(id == null ? '' : id).trim();
    return VALID_THREAD_ID_RE.test(s) ? s : '';
  }

  function lastThreadStorageKey() {
    return `agy_last_thread_id:${BASE || '/'}`;
  }

  function readSavedThreadId() {
    return normalizeThreadId(lsGet(lastThreadStorageKey(), ''));
  }

  function syncThreadUrl(id) {
    if (isAiHubEmbed() || typeof location === 'undefined' || typeof history === 'undefined') return;
    try {
      const url = new URL(location.href);
      const next = normalizeThreadId(id);
      const prev = url.searchParams.get('thread') || '';
      const hadLegacyId = url.searchParams.has('id');
      if (next) url.searchParams.set('thread', next);
      else url.searchParams.delete('thread');
      url.searchParams.delete('id');
      if (prev === next && !hadLegacyId) return;
      const nextUrl = url.pathname + url.search + url.hash;
      history.replaceState(null, '', nextUrl);
    } catch {}
  }

  function persistActiveThreadId(id) {
    const clean = normalizeThreadId(id);
    if (!clean) return;
    lsSet(lastThreadStorageKey(), clean);
    syncThreadUrl(clean);
  }

  function clearPersistedThreadId(targetId = '') {
    const cleanTarget = normalizeThreadId(targetId);
    const key = lastThreadStorageKey();
    const curSaved = readSavedThreadId();
    if (!cleanTarget || curSaved === cleanTarget) {
      lsDel(key);
    }
    if (!isAiHubEmbed() && typeof location !== 'undefined') {
      try {
        const q = new URLSearchParams(location.search);
        const urlId = normalizeThreadId(q.get('thread') || q.get('id') || '');
        if (!cleanTarget || urlId === cleanTarget) {
          syncThreadUrl('');
        }
      } catch {}
    }
  }

  function pickMostRecentThreadId(excludeId = '') {
    const cleanExclude = normalizeThreadId(excludeId);
    const list = Array.isArray(S.threads) ? S.threads : [];
    const sorted = [...list]
      .filter(t => t && normalizeThreadId(t.id) && normalizeThreadId(t.id) !== cleanExclude)
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return sorted[0] ? sorted[0].id : '';
  }

  function recoverFromUnavailableThread(id) {
    clearPersistedThreadId(id);
    if (S.restoringThreadId === id && !S.thread) {
      S.restoringThreadId = '';
      const fallbackId = pickMostRecentThreadId(id);
      if (fallbackId) {
        openThread(fallbackId);
        return true;
      }
    }
    return false;
  }
  function esc(s) {
    if (SR().escapeHtml) return SR().escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1048576).toFixed(1)} MB`;
  }

  function setVisible(el, vis) {
    if (!el) return;
    el.hidden = !vis;
    el.style.display = vis ? '' : 'none';
  }

  function mountContent(container, content) {
    if (!container) return;
    container.innerHTML = '';
    if (content instanceof Node) container.appendChild(content);
    else if (typeof content === 'string') container.innerHTML = content;
  }

  function showToast(msg, tone = 'info', duration = 2600) {
    if (!msg) return;
    let root = $('toast-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'toast-root';
      root.className = 'toast-root';
      document.body.appendChild(root);
    }
    root.innerHTML = `<div class="toast-pill toast-${esc(tone)}" role="status">${esc(msg)}</div>`;
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { root.innerHTML = ''; }, duration);
  }

  function reportClientError(kind, detail) {
    try {
      const msg = String(detail == null ? '' : detail).slice(0, 1800);
      const key = `${kind}:${msg.slice(0, 120)}`;
      const now = Date.now();
      const prev = S.logHistory.get(key) || 0;
      if (now - prev < 15000) return;
      S.logCountWindow = S.logCountWindow.filter(t => now - t < 60000);
      if (S.logCountWindow.length >= 10) return;
      S.logHistory.set(key, now);
      S.logCountWindow.push(now);
      const headers = { 'content-type': 'application/json' };
      if (S.csrfToken) headers['X-CSRF-Token'] = S.csrfToken;
      fetch(withBase('/remote/client-log'), {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ kind, detail: msg, url: location.href, ua: navigator.userAgent }),
      }).catch(() => {});
    } catch {}
  }

  window.addEventListener('error', e => {
    const loc = `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}`;
    const stack = (e.error && e.error.stack) || '';
    reportClientError('error', `${e.message || 'Script error'} @ ${loc}\n${stack}`);
  });
  window.addEventListener('unhandledrejection', e => {
    const r = e.reason;
    reportClientError('rejection', (r && (r.stack || r.message)) || String(r || 'Unhandled rejection'));
  });
  function currentTheme() {
    return S.theme === 'dark' ? 'dark' : 'light';
  }

  function postSwarmTheme() {
    if (!S.swarmOpen) return;
    const frame = $('swarm-frame');
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: 'swarm:set-theme', theme: currentTheme() }, location.origin);
    } catch {}
  }

  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    S.theme = t;
    document.body.dataset.theme = t;
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0F1117' : '#FAF9F7');
    const btn = $('btn-theme');
    if (btn) {
      const label = btn.querySelector('.theme-label');
      if (label) label.textContent = t === 'dark' ? '浅色' : '深色';
      btn.setAttribute('aria-pressed', String(t === 'dark'));
      btn.title = t === 'dark' ? '切换到 Atelier Daylight 浅色主题' : '切换到 Obsidian Studio 深色主题';
    }
    lsSet('agy_theme', t);
    if (S.swarmOpen) postSwarmTheme();
  }

  function toggleTheme() {
    applyTheme(S.theme === 'dark' ? 'light' : 'dark');
  }

  function isPageVisible() {
    return S.hostVisible !== false && document.visibilityState === 'visible' && !document.hidden;
  }

  let lastViewportMobile = isMobileLayout();
  let lastViewportSidebarDrawer = isSidebarDrawerLayout();
  let lastVvh = '';
  let lastVvt = '';
  let viewportRaf = 0;
  let viewportNeedsPlaceholder = false;

  function syncDrawerBackdropClass() {
    const bd = $('sidebar-backdrop');
    if (!bd) return;
    const mobileSidebar = isSidebarDrawerLayout() && document.body.classList.contains('sidebar-open');
    const overlayInspector = window.innerWidth <= 1100 && S.inspectorOpen;
    bd.classList.toggle('is-open', mobileSidebar || overlayInspector);
  }

  function syncViewport() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    const t = vv ? vv.offsetTop : 0;
    const nextVvh = `${Math.max(240, Math.round(h))}px`;
    const nextVvt = `${Math.max(0, Math.round(t))}px`;
    if (nextVvh !== lastVvh || nextVvt !== lastVvt) {
      const root = document.documentElement.style;
      if (nextVvh !== lastVvh) {
        lastVvh = nextVvh;
        root.setProperty('--vvh', nextVvh);
      }
      if (nextVvt !== lastVvt) {
        lastVvt = nextVvt;
        root.setProperty('--vvt', nextVvt);
      }
    }
    const nowMobile = isMobileLayout();
    const nowDrawer = isSidebarDrawerLayout();
    if (nowMobile && !lastViewportMobile && S.inspectorOpen) {
      setInspectorOpen(false);
    }
    if (!nowMobile && lastViewportMobile) {
      setMobileMoreOpen(false);
    }
    if (nowMobile !== lastViewportMobile) {
      lastViewportMobile = nowMobile;
      syncMobileComposerUi();
    } else {
      lastViewportMobile = nowMobile;
    }
    if (!nowDrawer && lastViewportSidebarDrawer) {
      if (document.body.classList.contains('sidebar-open')) {
        setSidebarOpen(false);
      }
      setSidebarCollapsed(document.body.classList.contains('sidebar-collapsed'), { persist: false });
    } else if (nowDrawer && !lastViewportSidebarDrawer) {
      const btn = $('btn-menu');
      if (btn) {
        btn.setAttribute('aria-expanded', String(document.body.classList.contains('sidebar-open')));
        btn.title = '会话列表';
      }
    }
    lastViewportSidebarDrawer = nowDrawer;
    syncDrawerBackdropClass();
  }

  function scheduleSyncViewport(withPlaceholder = false) {
    if (withPlaceholder) viewportNeedsPlaceholder = true;
    if (viewportRaf) return;
    viewportRaf = requestAnimationFrame(() => {
      viewportRaf = 0;
      const runPlaceholder = viewportNeedsPlaceholder;
      viewportNeedsPlaceholder = false;
      syncViewport();
      if (runPlaceholder) syncComposerPlaceholder();
    });
  }

  function isMobileLayout() {
    return window.innerWidth <= 860;
  }

  function isSidebarDrawerLayout() {
    return window.innerWidth <= 640;
  }

  function setSidebarCollapsed(collapsed, opts = {}) {
    const want = Boolean(collapsed);
    document.body.classList.toggle('sidebar-collapsed', want);
    if (opts.persist !== false) {
      lsSet('agy_sidebar_collapsed', want ? '1' : '0');
    }
    const btn = $('btn-menu');
    if (btn && !isSidebarDrawerLayout()) {
      btn.setAttribute('aria-expanded', String(!want));
      const label = want ? '展开会话列表' : '收起会话列表';
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
  }

  function setSidebarOpen(open) {
    const want = Boolean(open);
    if (want) interruptLiveVoiceRecording();
    document.body.classList.toggle('sidebar-open', want);
    const sb = $('sidebar');
    if (sb) sb.classList.toggle('is-open', want);
    syncDrawerBackdropClass();
    const btn = $('btn-menu');
    if (btn && isSidebarDrawerLayout()) {
      btn.setAttribute('aria-expanded', String(want));
      btn.title = want ? '关闭会话列表' : '会话列表';
    }
    if (want && isSidebarDrawerLayout()) setInspectorOpen(false);
  }

  function setInspectorOpen(open) {
    const want = Boolean(open);
    if (want) interruptLiveVoiceRecording();
    S.inspectorOpen = want;
    document.body.classList.toggle('inspector-open', want);
    const insp = $('inspector-drawer');
    if (insp) insp.classList.toggle('is-open', want);
    syncDrawerBackdropClass();
    const btn = $('btn-inspector');
    if (btn) btn.setAttribute('aria-pressed', String(want));
    if (want && isSidebarDrawerLayout()) setSidebarOpen(false);
    if (want) renderInspector();
    else {
      stopSubagentPoll();
      stopSideQuestionPoll();
    }
    if (S.thread) updateLiveStatusBar(S.thread);
  }

  function getToken() {
    return S.token || lsGet('agy_token', '');
  }

  function setToken(tok) {
    S.token = String(tok || '');
    if (S.token) lsSet('agy_token', S.token);
    else lsDel('agy_token');
  }

  async function apiFetch(url, body, opts = {}) {
    const method = opts.method || (body === undefined ? 'GET' : 'POST');
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const tk = getToken();
    if (tk) headers.Authorization = `Bearer ${tk}`;
    if (method !== 'GET' && method !== 'HEAD' && S.csrfToken) {
      headers['X-CSRF-Token'] = S.csrfToken;
    }
    const timeoutMs = opts.timeoutMs === false || opts.timeoutMs === 0
      ? 0
      : (Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
        ? Number(opts.timeoutMs)
        : DEFAULT_API_TIMEOUT_MS);
    const extSignal = opts.signal || null;
    const needCtrl = timeoutMs > 0 || Boolean(extSignal);
    const ctrl = needCtrl && typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    let abortedByExternal = false;
    let timerId = null;
    const onExtAbort = () => {
      abortedByExternal = true;
      if (ctrl) { try { ctrl.abort(); } catch {} }
    };
    if (ctrl) {
      if (extSignal) {
        if (extSignal.aborted) {
          abortedByExternal = true;
          try { ctrl.abort(); } catch {}
        } else {
          extSignal.addEventListener('abort', onExtAbort, { once: true });
        }
      }
      if (timeoutMs > 0 && !abortedByExternal) {
        timerId = setTimeout(() => {
          timedOut = true;
          try { ctrl.abort(); } catch {}
        }, timeoutMs);
      }
    }
    let res;
    let raw = '';
    try {
      res = await fetch(withBase(url), {
        method,
        credentials: 'same-origin',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl ? ctrl.signal : (extSignal || undefined),
      });
      raw = await res.text();
    } catch (err) {
      if (timedOut) {
        const secs = Math.max(1, Math.round(timeoutMs / 1000));
        const te = new Error(`请求超时（超过 ${secs} 秒），请检查网络或重试`);
        te.code = 'TIMEOUT';
        te.isTimeout = true;
        throw te;
      }
      if (abortedByExternal || (extSignal && extSignal.aborted) || (err && err.name === 'AbortError')) {
        const ae = new Error('请求已取消');
        ae.name = 'AbortError';
        ae.code = 'ABORTED';
        ae.isAbort = true;
        throw ae;
      }
      throw err;
    } finally {
      if (timerId !== null) clearTimeout(timerId);
      if (extSignal) { try { extSignal.removeEventListener('abort', onExtAbort); } catch {} }
    }
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = { message: raw.slice(0, 300) }; }
    if (res.status === 401 && !opts.noAuthRedirect) {
      handleUnauthorized();
    }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error)) || res.statusText || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data && data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  function loadStepDetail(cascadeId, stepIndex) {
    const cid = String(cascadeId || S.threadId || '').trim();
    const idx = Number(stepIndex);
    if (!cid || !Number.isInteger(idx) || idx < 0 || !S.authed) {
      return Promise.resolve(null);
    }
    const key = `${cid}:${idx}`;
    if (S.stepDetailCache.has(key)) {
      const cached = S.stepDetailCache.get(key);
      S.stepDetailCache.delete(key);
      S.stepDetailCache.set(key, cached);
      return Promise.resolve(cached);
    }
    if (S.stepDetailInFlight.has(key)) {
      return S.stepDetailInFlight.get(key);
    }
    const p = apiFetch(withBase(`/api/v2/steps/${encodeURIComponent(cid)}/${idx}`), undefined, { timeoutMs: DEFAULT_API_TIMEOUT_MS })
      .then(res => {
        const detail = (res && res.step) ? res.step : (res && res.status === 'ok' ? null : (res || null));
        if (detail) {
          S.stepDetailCache.delete(key);
          S.stepDetailCache.set(key, detail);
          while (S.stepDetailCache.size > MAX_STEP_DETAIL_CACHE) {
            const oldest = S.stepDetailCache.keys().next().value;
            if (oldest === undefined) break;
            S.stepDetailCache.delete(oldest);
          }
        }
        return detail;
      })
      .finally(() => {
        if (S.stepDetailInFlight.get(key) === p) S.stepDetailInFlight.delete(key);
      });
    S.stepDetailInFlight.set(key, p);
    return p;
  }
  const DEFAULT_COMPOSER_PLACEHOLDER = '向反重力发送指令…（Enter 发送，Shift+Enter 换行，支持粘贴图片）';
  const MOBILE_COMPOSER_PLACEHOLDER = '向反重力发送指令…';
  const READONLY_COMPOSER_PLACEHOLDER = '当前为只读 Access Key，仅可查看对话与下载附件';
  const MOBILE_READONLY_PLACEHOLDER = '只读密钥，仅可查看对话';

  function isReadonly() {
    return S.role === 'readonly';
  }

  function syncComposerPlaceholder() {
    const inp = $('composer-input');
    if (!inp) return;
    const mob = window.innerWidth <= 860;
    const ro = isReadonly();
    inp.placeholder = ro
      ? (mob ? MOBILE_READONLY_PLACEHOLDER : READONLY_COMPOSER_PLACEHOLDER)
      : (mob ? MOBILE_COMPOSER_PLACEHOLDER : DEFAULT_COMPOSER_PLACEHOLDER);
    if (!inp.value) inp.style.height = '';
  }

  function applyRoleUi() {
    const ro = isReadonly();
    document.body.classList.toggle('is-readonly', ro);
    setVisible($('readonly-badge'), ro);

    const newBtn = $('btn-new-chat');
    if (newBtn) {
      newBtn.disabled = ro;
      setVisible(newBtn, !ro);
    }

    const wrap = $('composer-wrap');
    if (wrap) wrap.classList.toggle('is-readonly', ro);

    const inp = $('composer-input');
    if (inp) {
      inp.disabled = ro;
      inp.readOnly = ro;
      syncComposerPlaceholder();
    }

    if ($('btn-attach')) $('btn-attach').disabled = ro;
    if ($('btn-slash')) $('btn-slash').disabled = ro;
    if ($('btn-composer-settings')) $('btn-composer-settings').disabled = ro;
    if ($('btn-voice')) $('btn-voice').disabled = ro || S.voice.state === 'transcribing';
    if ($('btn-hold-talk')) $('btn-hold-talk').disabled = ro || S.voice.state === 'transcribing' || S.voice.holdFinishing;
    if ($('btn-mobile-input-toggle')) $('btn-mobile-input-toggle').disabled = ro;
    if ($('btn-mobile-more')) $('btn-mobile-more').disabled = ro;
    if (ro) {
      closeSlashMenu();
      setMobileMoreOpen(false);
      cancelVoiceRecording({ silent: true });
    } else {
      syncVoiceUi();
    }
    syncMobileComposerUi();

    renderBtwReferences();
    syncComposerState();
    if (S.threads.length) renderProjectTree();
    if (S.thread) {
      const dock = $('interaction-dock');
      if (dock) delete dock.dataset.sig;
      renderInteractionDock(S.thread);
    }
  }

  function setRole(role) {
    S.role = role === 'readonly' ? 'readonly' : 'full';
    applyRoleUi();
  }

  // ===== 离线 QR Code 生成器（ISO/IEC 18004 Byte 模式 V1-V8, EC=L，零外部依赖）=====
  const QR_V_L = [
    { ver: 1, size: 21, dataBytes: 19, ecPerBlock: 7, blocks: 1, align: [] },
    { ver: 2, size: 25, dataBytes: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { ver: 3, size: 29, dataBytes: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { ver: 4, size: 33, dataBytes: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { ver: 5, size: 37, dataBytes: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { ver: 6, size: 41, dataBytes: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
    { ver: 7, size: 45, dataBytes: 156, ecPerBlock: 20, blocks: 2, align: [6, 22, 38] },
    { ver: 8, size: 49, dataBytes: 194, ecPerBlock: 24, blocks: 2, align: [6, 24, 42] },
  ];
  const QR_GF_EXP = new Uint8Array(512);
  const QR_GF_LOG = new Uint8Array(256);
  for (let x = 1, i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_EXP[i + 255] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11D;
  }
  function qrGfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
  }
  function qrRsCompute(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(gen.length + 1).fill(0);
      const root = QR_GF_EXP[i];
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= qrGfMul(gen[j], root);
      }
      gen = next;
    }
    const buf = new Uint8Array(data.length + ecLen);
    buf.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = buf[i];
      if (coef !== 0) {
        for (let j = 1; j < gen.length; j++) buf[i + j] ^= qrGfMul(gen[j], coef);
      }
    }
    return buf.slice(data.length);
  }
  function qrEncodeBytes(str) {
    const bytes = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(str)
      : Uint8Array.from(unescape(encodeURIComponent(str)), c => c.charCodeAt(0));
    const spec = QR_V_L.find(v => bytes.length <= v.dataBytes - 2);
    if (!spec) return null;
    const bits = [];
    const push = (val, len) => { for (let b = len - 1; b >= 0; b--) bits.push((val >>> b) & 1); };
    push(0b0100, 4);
    push(bytes.length, 8);
    for (let i = 0; i < bytes.length; i++) push(bytes[i], 8);
    const maxBits = spec.dataBytes * 8;
    for (let t = 0; t < 4 && bits.length < maxBits; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const dataCW = new Uint8Array(spec.dataBytes);
    let cwIdx = 0;
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      dataCW[cwIdx++] = b;
    }
    const pads = [0xEC, 0x11];
    for (let p = 0; cwIdx < spec.dataBytes; p++) dataCW[cwIdx++] = pads[p & 1];
    const blocksCount = spec.blocks || 1;
    const blockLen = spec.dataBytes / blocksCount;
    const dBlocks = [], eBlocks = [];
    for (let b = 0; b < blocksCount; b++) {
      const slice = dataCW.subarray(b * blockLen, (b + 1) * blockLen);
      dBlocks.push(slice);
      eBlocks.push(qrRsCompute(slice, spec.ecPerBlock));
    }
    const allCW = new Uint8Array(spec.dataBytes + blocksCount * spec.ecPerBlock);
    let idx = 0;
    for (let i = 0; i < blockLen; i++) for (let b = 0; b < blocksCount; b++) allCW[idx++] = dBlocks[b][i];
    for (let i = 0; i < spec.ecPerBlock; i++) for (let b = 0; b < blocksCount; b++) allCW[idx++] = eBlocks[b][i];
    return { spec, allCW };
  }
  function qrBuildBaseMatrix(spec) {
    const n = spec.size;
    const mod = new Uint8Array(n * n);
    const func = new Uint8Array(n * n);
    const setF = (r, c, dark) => {
      if (r >= 0 && r < n && c >= 0 && c < n) {
        mod[r * n + c] = dark ? 1 : 0;
        func[r * n + c] = 1;
      }
    };
    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const dark = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setF(r0 + dr, c0 + dc, dark);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, n - 7);
    drawFinder(n - 7, 0);
    for (const ar of spec.align) {
      for (const ac of spec.align) {
        if (func[ar * n + ac]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) setF(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
    for (let i = 8; i <= n - 9; i++) {
      if (!func[6 * n + i]) setF(6, i, (i & 1) === 0);
      if (!func[i * n + 6]) setF(i, 6, (i & 1) === 0);
    }
    setF(n - 8, 8, 1);
    for (let i = 0; i <= 8; i++) if (i !== 6) { func[8 * n + i] = 1; func[i * n + 8] = 1; }
    for (let i = 1; i <= 7; i++) func[(n - i) * n + 8] = 1;
    for (let i = 1; i <= 8; i++) func[8 * n + (n - i)] = 1;
    if (spec.ver >= 7) {
      let rem = spec.ver << 12;
      for (let b = 17; b >= 12; b--) if ((rem >>> b) & 1) rem ^= (0x1F25 << (b - 12));
      const vInfo = (spec.ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = (vInfo >>> i) & 1;
        const a = Math.floor(i / 3), b = n - 11 + (i % 3);
        setF(a, b, bit);
        setF(b, a, bit);
      }
    }
    return { n, mod, func };
  }
  function qrPlaceData(mod, func, n, allCW) {
    let bitIdx = 0;
    const totalBits = allCW.length * 8;
    let dir = -1;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < n; step++) {
        const r = dir === -1 ? (n - 1 - step) : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (!func[r * n + c]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (allCW[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            mod[r * n + c] = bit;
          }
        }
      }
      dir = -dir;
    }
  }
  function qrWriteFormat(mat, n, maskId) {
    const data = (0b01 << 3) | (maskId & 7);
    let rem = data << 10;
    for (let b = 14; b >= 10; b--) if ((rem >>> b) & 1) rem ^= (0x537 << (b - 10));
    const fmt = ((data << 10) | rem) ^ 0x5412;
    const bit = idx => (fmt >>> idx) & 1;
    for (let i = 0; i <= 5; i++) { mat[8 * n + i] = bit(14 - i); mat[i * n + 8] = bit(i); }
    mat[8 * n + 7] = bit(8);
    mat[8 * n + 8] = bit(7);
    mat[7 * n + 8] = bit(6);
    for (let i = 0; i <= 6; i++) mat[(n - 1 - i) * n + 8] = bit(14 - i);
    for (let i = 0; i <= 7; i++) mat[8 * n + (n - 8 + i)] = bit(7 - i);
  }
  const QR_MASKS = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_, c) => (c % 3) === 0,
    (r, c) => ((r + c) % 3) === 0,
    (r, c) => (((r >> 1) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => (((r * c) & 1) + ((r * c) % 3)) === 0,
    (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
    (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
  ];
  function qrPenalty(mat, n) {
    let score = 0;
    for (let r = 0; r < n; r++) {
      let runH = 1, runV = 1;
      for (let i = 1; i < n; i++) {
        if (mat[r * n + i] === mat[r * n + i - 1]) runH++;
        else { if (runH >= 5) score += 3 + (runH - 5); runH = 1; }
        if (mat[i * n + r] === mat[(i - 1) * n + r]) runV++;
        else { if (runV >= 5) score += 3 + (runV - 5); runV = 1; }
      }
      if (runH >= 5) score += 3 + (runH - 5);
      if (runV >= 5) score += 3 + (runV - 5);
    }
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = mat[r * n + c];
        if (v === mat[r * n + c + 1] && v === mat[(r + 1) * n + c] && v === mat[(r + 1) * n + c + 1]) score += 3;
      }
    }
    const patA = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    const patB = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    for (let r = 0; r < n; r++) {
      for (let i = 0; i <= n - 11; i++) {
        let mhA = true, mhB = true, mvA = true, mvB = true;
        for (let k = 0; k < 11; k++) {
          const h = mat[r * n + i + k], v = mat[(i + k) * n + r];
          if (h !== patA[k]) mhA = false;
          if (h !== patB[k]) mhB = false;
          if (v !== patA[k]) mvA = false;
          if (v !== patB[k]) mvB = false;
          if (!mhA && !mhB && !mvA && !mvB) break;
        }
        if (mhA) score += 40;
        if (mhB) score += 40;
        if (mvA) score += 40;
        if (mvB) score += 40;
      }
    }
    let dark = 0;
    for (let i = 0; i < mat.length; i++) dark += mat[i];
    score += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
    return score;
  }
  function renderQrSvg(text, ariaLabel) {
    const encoded = qrEncodeBytes(String(text || ''));
    if (!encoded) return null;
    const { spec, allCW } = encoded;
    const { n, mod, func } = qrBuildBaseMatrix(spec);
    qrPlaceData(mod, func, n, allCW);
    let bestMat = null, bestMask = 0, bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const cand = new Uint8Array(mod);
      const fn = QR_MASKS[m];
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) if (!func[r * n + c] && fn(r, c)) cand[r * n + c] ^= 1;
      }
      qrWriteFormat(cand, n, m);
      const p = qrPenalty(cand, n);
      if (p < bestScore) { bestScore = p; bestMask = m; bestMat = cand; }
    }
    const q = 4, total = n + q * 2, parts = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; ) {
        if (bestMat[r * n + c]) {
          let run = 1;
          while (c + run < n && bestMat[r * n + c + run]) run++;
          parts.push(`M${c + q},${r + q}h${run}v1h-${run}z`);
          c += run;
        } else c++;
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="${esc(ariaLabel || '微信扫码登录二维码')}">` +
      `<rect width="${total}" height="${total}" fill="#FFFFFF"/>` +
      `<path d="${parts.join('')}" fill="#0F172A"/>` +
      `</svg>`;
    return { svg, ver: spec.ver, size: n, mask: bestMask };
  }

  function clearWxQrTimers() {
    clearInterval(S.wxQr.pollTimer);
    clearInterval(S.wxQr.countdownTimer);
    S.wxQr.pollTimer = null;
    S.wxQr.countdownTimer = null;
  }

  function stopWxQrFlow() {
    S.wxQr.gen += 1;
    clearWxQrTimers();
    S.wxQr.polling = false;
    S.wxQr.completing = false;
    S.wxQr.qrId = '';
    S.wxQr.pollSecret = '';
    S.wxQr.expiresAt = 0;
    S.wxQr.status = 'idle';
  }

  function setWxQrStatus(text, tone = '') {
    const el = $('wxqr-status');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-ok', tone === 'ok');
    el.classList.toggle('is-err', tone === 'err');
  }

  function setWxQrOverlay(visible, text = '') {
    const ov = $('wxqr-overlay');
    const txt = $('wxqr-overlay-text');
    if (txt && text) txt.textContent = text;
    setVisible(ov, visible);
  }

  function updateWxQrCountdown(gen) {
    if (gen !== S.wxQr.gen || S.wxQr.status !== 'pending') return;
    const cd = $('wxqr-countdown');
    const remain = Math.max(0, Math.ceil((S.wxQr.expiresAt - Date.now()) / 1000));
    if (cd) {
      cd.textContent = `有效期剩余 ${remain}s`;
      setVisible(cd, true);
    }
    if (remain <= 0) {
      clearWxQrTimers();
      S.wxQr.status = 'expired';
      setWxQrOverlay(true, '二维码已过期');
      setWxQrStatus('二维码已过期，请刷新后重新扫码', 'err');
      if (cd) setVisible(cd, false);
    }
  }

  async function completeWxQrLogin(gen, approvedRes) {
    S.wxQr.completing = true;
    S.wxQr.status = 'approved';
    clearWxQrTimers();
    setWxQrOverlay(false);
    setVisible($('wxqr-countdown'), false);
    setVisible($('btn-wxqr-retry'), false);
    setWxQrStatus('已在手机端确认，正在进入工作台…', 'ok');
    if (approvedRes && approvedRes.csrfToken) S.csrfToken = approvedRes.csrfToken;
    if (approvedRes && approvedRes.username) S.username = approvedRes.username;
    setRole((approvedRes && approvedRes.role) || 'full');
    try {
      const sess = await apiFetch(withBase('/remote/session'), undefined, { noAuthRedirect: true });
      if (gen !== S.wxQr.gen) return;
      if (sess && sess.token) setToken(sess.token);
      if (sess && sess.csrfToken) S.csrfToken = sess.csrfToken;
      if (sess && sess.username) S.username = sess.username;
      setRole((sess && sess.role) || 'full');
    } catch {}
    if (gen !== S.wxQr.gen) return;
    stopWxQrFlow();
    const deepThread = S.pendingDeepThread || '';
    S.pendingDeepThread = '';
    await enterApp(deepThread);
  }

  async function pollWxQrStatus(gen) {
    if (gen !== S.wxQr.gen || S.authed || S.loginMode !== 'wxqr') return;
    if (!S.wxQr.qrId || !S.wxQr.pollSecret || S.wxQr.polling || S.wxQr.completing) return;
    S.wxQr.polling = true;
    try {
      const q = encodeURIComponent(S.wxQr.pollSecret);
      const url = withBase(`/remote/wx-qr/status/${encodeURIComponent(S.wxQr.qrId)}?poll=${q}`);
      const res = await apiFetch(url, undefined, { noAuthRedirect: true });
      if (gen !== S.wxQr.gen || S.authed || S.loginMode !== 'wxqr') return;
      const st = res && res.status;
      if (st === 'approved') {
        await completeWxQrLogin(gen, res);
        return;
      }
      if (st === 'rejected') {
        clearWxQrTimers();
        S.wxQr.status = 'rejected';
        setWxQrOverlay(true, '已在手机端拒绝登录');
        setWxQrStatus('手机端已拒绝本次登录，可点击刷新重试', 'err');
        setVisible($('wxqr-countdown'), false);
        return;
      }
      if (st === 'expired' || st === 'consumed') {
        clearWxQrTimers();
        S.wxQr.status = st;
        setWxQrOverlay(true, '二维码已过期');
        setWxQrStatus('二维码已失效，请刷新后重新扫码', 'err');
        setVisible($('wxqr-countdown'), false);
        return;
      }
      if (res && res.expiresAt) S.wxQr.expiresAt = Number(res.expiresAt) || S.wxQr.expiresAt;
    } catch (err) {
      if (gen !== S.wxQr.gen || S.authed || S.loginMode !== 'wxqr') return;
      if (err && (err.status === 404 || err.status === 410 || err.status === 403)) {
        clearWxQrTimers();
        S.wxQr.status = 'expired';
        setWxQrOverlay(true, err.status === 403 ? '扫码会话校验失败' : '二维码已失效');
        setWxQrStatus((err && err.message) || '二维码已失效，请刷新二维码', 'err');
        setVisible($('wxqr-countdown'), false);
      } else {
        setWxQrStatus('网络波动，正在继续检查扫码状态…');
      }
    } finally {
      if (gen === S.wxQr.gen) S.wxQr.polling = false;
    }
  }

  async function startWxQrFlow() {
    stopWxQrFlow();
    const gen = S.wxQr.gen;
    S.wxQr.status = 'loading';
    const frame = $('wxqr-frame');
    if (frame) frame.innerHTML = '<div class="wxqr-placeholder">正在生成二维码…</div>';
    setWxQrOverlay(false);
    setVisible($('wxqr-countdown'), false);
    setVisible($('btn-wxqr-retry'), false);
    setWxQrStatus('正在获取微信扫码登录码…');
    try {
      const res = await apiFetch(withBase('/remote/wx-qr/create'), {}, { noAuthRedirect: true });
      if (gen !== S.wxQr.gen || S.authed || S.loginMode !== 'wxqr') return;
      if (!res || !res.ok || !res.qrId || !res.pollSecret || !res.qrPayload) {
        throw new Error((res && res.message) || '生成登录二维码失败');
      }
      S.wxQr.qrId = res.qrId;
      S.wxQr.pollSecret = res.pollSecret;
      S.wxQr.expiresAt = Number(res.expiresAt) || (Date.now() + 120000);
      S.wxQr.status = 'pending';
      const qr = renderQrSvg(res.qrPayload, '微信扫码登录二维码');
      if (frame) {
        frame.innerHTML = qr ? qr.svg : '<div class="wxqr-placeholder">二维码内容超长，无法渲染</div>';
      }
      setWxQrOverlay(false);
      setVisible($('btn-wxqr-retry'), false);
      setWxQrStatus('等待手机端扫码并在小程序内确认…');
      updateWxQrCountdown(gen);
      S.wxQr.countdownTimer = setInterval(() => {
        if (document.visibilityState !== 'visible' || !isPageVisible()) return;
        updateWxQrCountdown(gen);
      }, 1000);
      S.wxQr.pollTimer = setInterval(() => {
        if (document.visibilityState !== 'visible' || !isPageVisible()) return;
        pollWxQrStatus(gen);
      }, WX_QR_POLL_MS);
    } catch (err) {
      if (gen !== S.wxQr.gen || S.authed || S.loginMode !== 'wxqr') return;
      S.wxQr.status = 'error';
      if (frame) frame.innerHTML = '<div class="wxqr-placeholder">二维码加载失败</div>';
      setWxQrOverlay(false);
      setVisible($('wxqr-countdown'), false);
      setVisible($('btn-wxqr-retry'), true);
      setWxQrStatus((err && err.message) || '获取二维码失败，请重试', 'err');
    }
  }

  function setTotpPromptState(isError, customMsg = '') {
    const row = $('login-totp-row');
    const hint = $('login-totp-hint');
    const inp = $('login-totp');
    const enabled = Boolean(S.authInfo && S.authInfo.totpEnabled);
    if (isError) {
      setVisible(row, true);
      if (row) {
        row.classList.remove('is-enabled');
        row.classList.add('is-error');
      }
      if (hint) hint.textContent = customMsg || '动态验证码（必填）';
      if (inp) {
        try { inp.focus(); inp.select(); } catch {}
      }
      return;
    }
    if (row) {
      row.classList.remove('is-error');
      row.classList.toggle('is-enabled', enabled);
    }
    if (hint) hint.textContent = enabled ? '动态验证码（必填）' : '未开启可留空';
    if (inp) {
      inp.placeholder = enabled ? '请输入 6 位动态验证码' : '若已开启两步验证，输入 6 位动态码';
    }
  }

  function setLoginMode(mode, opts = {}) {
    const info = S.authInfo || {};
    const allowPw = info.allowPasswordLogin !== false;
    const allowKey = info.allowKeyLogin !== false;
    const allowWxQr = info.allowWxQrLogin === true;
    let nextMode = mode === 'key' ? 'key' : (mode === 'wxqr' ? 'wxqr' : 'password');
    if (nextMode === 'wxqr' && !allowWxQr) nextMode = allowPw ? 'password' : 'key';
    if (nextMode === 'password' && !allowPw && allowKey) nextMode = 'key';
    else if (nextMode === 'key' && !allowKey && allowPw) nextMode = 'password';
    const prevMode = S.loginMode;
    S.loginMode = nextMode;

    const tabs = $('login-tabs');
    if (tabs) {
      tabs.querySelectorAll('[data-login-mode]').forEach(btn => {
        const m = btn.dataset.loginMode;
        const allowed = m === 'key' ? allowKey : (m === 'wxqr' ? allowWxQr : allowPw);
        const active = m === nextMode;
        btn.classList.toggle('is-active', active);
        btn.classList.toggle('is-disabled', !allowed);
        btn.disabled = !allowed;
        btn.setAttribute('aria-selected', String(active));
        setVisible(btn, allowed);
      });
    }
    const isWxQr = nextMode === 'wxqr';
    setVisible($('login-pane-password'), nextMode === 'password');
    setVisible($('login-pane-key'), nextMode === 'key');
    setVisible($('login-pane-wxqr'), isWxQr);
    setVisible($('login-totp-row'), !isWxQr);
    setVisible($('login-remember-row'), !isWxQr);
    setVisible($('login-submit'), !isWxQr);

    if (isWxQr) {
      const loginVisible = !S.authed && $('login-view') && !$('login-view').hidden;
      const busyOrActive = S.wxQr.status === 'pending' || S.wxQr.status === 'loading' || S.wxQr.status === 'approved';
      if (loginVisible && (prevMode !== 'wxqr' || !busyOrActive)) startWxQrFlow();
      return;
    }
    stopWxQrFlow();

    if (!opts.noFocus) {
      if (nextMode === 'key') {
        const kEl = $('login-key');
        if (kEl) { try { kEl.focus(); } catch {} }
      } else {
        const uEl = $('login-user');
        const pEl = $('login-pass');
        if (uEl && pEl) {
          try { (uEl.value ? pEl : uEl).focus(); } catch {}
        }
      }
    }
  }

  function applyAuthInfoUi(opts = {}) {
    const info = S.authInfo || {};
    const allowPw = info.allowPasswordLogin !== false;
    const allowKey = info.allowKeyLogin !== false;
    const hintEl = $('login-mode-hint');
    if (hintEl) {
      if (!allowPw) {
        hintEl.textContent = '公网仅允许 Access Key 登录';
        setVisible(hintEl, true);
      } else if (!allowKey) {
        hintEl.textContent = '当前仅允许账号密码登录';
        setVisible(hintEl, true);
      } else {
        hintEl.textContent = '';
        setVisible(hintEl, false);
      }
    }

    if (opts.pickDefault) {
      const defaultMode = allowPw ? 'password' : 'key';
      setLoginMode(defaultMode, { noFocus: opts.noFocus });
    } else {
      setLoginMode(S.loginMode, { noFocus: opts.noFocus });
    }
    if (!opts.preserveTotpError) setTotpPromptState(false);
  }

  async function loadAuthInfo() {
    try {
      const raw = await apiFetch(withBase('/remote/auth-info'), undefined, { noAuthRedirect: true });
      if (raw && typeof raw === 'object') {
        S.authInfo = {
          totpEnabled: Boolean(raw.totpEnabled),
          allowKeyLogin: raw.allowKeyLogin !== undefined ? Boolean(raw.allowKeyLogin) : true,
          allowPasswordLogin: raw.allowPasswordLogin !== undefined ? Boolean(raw.allowPasswordLogin) : true,
          allowWxQrLogin: raw.allowWxQrLogin === true,
          isProxied: Boolean(raw.isProxied),
        };
        S.authInfoLoaded = true;
      }
    } catch {}
    return S.authInfo;
  }

  function showEmbedReconnectState(reason = '') {
    S.authed = false;
    clearBgSuspendTimer();
    S.bgSuspended = false;
    stopWxQrFlow();
    closeWs();
    stopTimers();
    clearTimeout(S.earlierFallbackTimer);
    S.earlierFallbackTimer = null;
    S.threadCache.clear();
    resetSlashCommandsState();
    closeSwarmPanel();
    updateSwarmTopbar(null);
    const lv = $('login-view');
    if (lv) lv.hidden = true;
    setVisible($('app-shell'), true);
    updateStatusBadge('disconnected', reason || '工作台连接未就绪');
    const stream = $('timeline-stream');
    if (stream) {
      stream.innerHTML =
        `<div class="timeline-empty">` +
        `<h3>AGY 工作台连接未就绪</h3>` +
        `<p>${esc(reason || '已由主站统一鉴权，请点击重试或刷新页面')}</p>` +
        `<div style="margin-top:14px"><button id="btn-embed-retry" class="btn-primary" type="button" style="height:34px;padding:0 16px;font-size:13px">重新连接</button></div>` +
        `</div>`;
      const btn = $('btn-embed-retry');
      if (btn) {
        btn.addEventListener('click', () => {
          btn.disabled = true;
          btn.textContent = '正在连接…';
          initAuth().then(res => {
            if (res && res.ok) return enterApp(res.deepThread || '');
            showEmbedReconnectState((res && res.error) || '连接仍未就绪，请检查本机服务或刷新主站');
          }).catch(() => {
            showEmbedReconnectState('连接失败，请刷新主站重试');
          });
        });
      }
    }
  }

  function showLoginView(errMsg = '', opts = {}) {
    if (isAiHubEmbed()) {
      showEmbedReconnectState(errMsg);
      return;
    }
    S.authed = false;
    clearBgSuspendTimer();
    S.bgSuspended = false;
    stopWxQrFlow();
    setRole('full');
    closeWs();
    stopTimers();
    clearTimeout(S.earlierFallbackTimer);
    S.earlierFallbackTimer = null;
    S.threadCache.clear();
    resetSlashCommandsState();
    closeSwarmPanel();
    updateSwarmTopbar(null);
    setVisible($('app-shell'), false);
    setVisible($('login-view'), true);
    const errEl = $('login-err');
    if (errEl) errEl.textContent = errMsg || '';
    const uEl = $('login-user');
    const saved = lsGet('agy_user', '');
    if (uEl && !uEl.value && saved) uEl.value = saved;
    applyAuthInfoUi({ pickDefault: opts.pickDefault !== false, noFocus: Boolean(opts.needTotp) });
    if (opts.needTotp) {
      setTotpPromptState(true, opts.totpMsg || '动态验证码（必填）');
    }
  }

  function showAppShell() {
    S.authed = true;
    stopWxQrFlow();
    setVisible($('login-view'), false);
    setVisible($('app-shell'), true);
  }

  function handleUnauthorized() {
    if (!S.authed && $('login-view') && !$('login-view').hidden) return;
    setToken('');
    S.csrfToken = '';
    showLoginView('登录状态已失效，请重新登录');
  }

  async function performLogin(payload) {
    const mode = payload && payload.mode === 'key' ? 'key' : 'password';
    const body = mode === 'key'
      ? {
          mode: 'key',
          key: String(payload.key || ''),
          totp: String(payload.totp || ''),
          remember: Boolean(payload.remember),
        }
      : {
          mode: 'password',
          username: String(payload.username || ''),
          password: String(payload.password || ''),
          totp: String(payload.totp || ''),
          remember: Boolean(payload.remember),
        };
    const res = await apiFetch(withBase('/remote/login'), body, { noAuthRedirect: true });
    if (res && (res.needTotp || res.code === 'totp_required' || res.code === 'totp_invalid' || res.ok === false)) {
      const err = new Error(res.message || '请输入 6 位两步验证码');
      err.code = res.code || (res.needTotp ? 'totp_required' : 'login_failed');
      err.data = res;
      throw err;
    }
    if (res && res.token) setToken(res.token);
    S.csrfToken = (res && res.csrfToken) || '';
    S.username = (res && res.username) || (mode === 'password' ? body.username : '');
    setRole((res && res.role) || 'full');
    if (mode === 'password') {
      if (body.remember) lsSet('agy_user', body.username);
      else lsDel('agy_user');
    }
    return res;
  }

  async function initAuth() {
    const q = new URLSearchParams(location.search);
    const deepThread = q.get('thread') || q.get('id') || '';
    S.pendingDeepThread = deepThread;

    if (isAiHubEmbed()) {
      try {
        const sess = await apiFetch(withBase('/remote/session'), undefined, { noAuthRedirect: true });
        if (sess && sess.token) setToken(sess.token);
        S.csrfToken = (sess && sess.csrfToken) || '';
        S.username = (sess && sess.username) || '';
        setRole((sess && sess.role) || 'full');
        return { ok: true, deepThread };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '主站鉴权同步失败', deepThread };
      }
    }

    await loadAuthInfo();
    const u = q.get('username') || q.get('user') || q.get('u');
    const p = q.get('password') || q.get('pass') || q.get('p');
    const qt = q.get('t') || q.get('token');

    if (u || p || qt) {
      for (const k of ['username', 'user', 'u', 'password', 'pass', 'p', 't', 'token']) {
        q.delete(k);
      }
      const nextSearch = q.toString();
      const nextUrl = location.pathname + (nextSearch ? `?${nextSearch}` : '') + location.hash;
      try { history.replaceState(null, '', nextUrl); } catch {}
    }

    const unsafeUrlCreds = Boolean(S.authInfo.isProxied || location.protocol === 'https:');
    if (!unsafeUrlCreds) {
      if (qt) setToken(qt);
      if (u && p && S.authInfo.allowPasswordLogin !== false) {
        try {
          await performLogin({ mode: 'password', username: u, password: p, totp: '', remember: true });
          return { ok: true, deepThread };
        } catch (err) {
          const isTotpErr = Boolean((err.data && err.data.needTotp) || err.code === 'totp_required' || err.code === 'totp_invalid');
          return { ok: false, error: err.message || '自动登录失败', needTotp: isTotpErr, deepThread };
        }
      }
    }

    try {
      const sess = await apiFetch(withBase('/remote/session'), undefined, { noAuthRedirect: true });
      if (sess && sess.token) setToken(sess.token);
      S.csrfToken = (sess && sess.csrfToken) || '';
      S.username = (sess && sess.username) || '';
      setRole((sess && sess.role) || 'full');
      return { ok: true, deepThread };
    } catch {
      return { ok: false, error: '', deepThread };
    }
  }

  async function handleLogout() {
    try { await apiFetch(withBase('/remote/logout'), {}, { noAuthRedirect: true }); } catch {}
    setToken('');
    S.csrfToken = '';
    S.pendingDeepThread = '';
    S.restoringThreadId = '';
    clearPersistedThreadId('');
    S.threadId = null;
    S.thread = null;
    S.renderedTurnSigs.clear();
    S.mainTurnWindowStart = null;
    S.mainWindowClippedTail = 0;
    S.threadCache.clear();
    S.resolvingPaths.clear();
    S.resolvingNodes.clear();
    S.stepDetailCache.clear();
    S.stepDetailInFlight.clear();
    clearAllSubagentState();
    S.activeSideQuestionId = null;
    S.sideQuestionThreads.clear();
    S.sideQuestionErrors.clear();
    S.sideQuestionFallbackTitles.clear();
    S.attachments = [];
    S.btwRefs = [];
    S.drafts.clear();
    S.inspectorTabSig = '';
    stopSideQuestionPoll();
    renderBtwBar(null);
    renderQueuedBar(null);
    renderBtwReferences();
    renderAttachments();
    S.bgTasksExpanded = false;
    updateBgTasksBar(null);
    closeSwarmPanel();
    updateSwarmTopbar(null);
    resetSlashCommandsState();
    if ($('timeline-stream')) $('timeline-stream').innerHTML = '';
    showLoginView('');
    loadAuthInfo().then(() => {
      if (!S.authed) applyAuthInfoUi({ pickDefault: false, noFocus: true });
    });
  }

  async function checkHealthz() {
    try {
      const h = await apiFetch(withBase('/healthz'), undefined, { noAuthRedirect: true });
      const warn = $('proxy-warn');
      if (!warn) return;
      const px = h && h.proxy;
      const bad = Boolean(px && px.enable && px.reachable === false);
      setVisible(warn, bad);
      if (bad) {
        warn.title = `代理不可达${px.server ? ` (${px.server})` : ''}，可能影响模型或外部网络请求`;
      }
    } catch {}
  }

  function renderAgyVersionBadges() {
    const snap = S.agyUpdates;
    const sideBtn = $('btn-sidebar-version');
    const sideCur = $('sidebar-ver-cur');
    const sideDot = $('sidebar-ver-dot');
    const sideLbl = $('sidebar-ver-label');
    const menuBtn = $('btn-menu');
    if (!snap) return;

    const upgrading = snap.upgrade && snap.upgrade.state === 'upgrading';
    const hasUpdate = Boolean(snap.hasUpdate);
    const appCur = (snap.app && snap.app.current) || '';
    const cliCur = (snap.cli && snap.cli.current) || '';
    const ver = appCur || cliCur;

    if (sideCur) sideCur.textContent = ver ? `v${ver}` : 'v—';
    if (sideBtn) {
      sideBtn.classList.toggle('has-update', hasUpdate && !upgrading);
      sideBtn.classList.toggle('is-upgrading', upgrading);
      if (upgrading) {
        sideBtn.title = (snap.upgrade && snap.upgrade.message) || '正在升级 Antigravity…';
      } else if (hasUpdate) {
        const parts = [];
        if (snap.app && snap.app.hasUpdate) parts.push(`服务 ${snap.app.current}→${snap.app.latest}`);
        if (snap.cli && snap.cli.hasUpdate) parts.push(`CLI ${snap.cli.current}→${snap.cli.latest}`);
        sideBtn.title = `检测到新版本：${parts.join('，')}（点击查看并手动升级）`;
      } else {
        sideBtn.title = `服务 v${appCur || '未知'} · CLI v${cliCur || '未知'}（点击检查更新）`;
      }
    }
    if (sideDot) sideDot.hidden = !hasUpdate && !upgrading;
    if (sideLbl) {
      sideLbl.textContent = upgrading
        ? '升级中…'
        : (hasUpdate ? `有新版本 (${snap.updateCount})` : (snap.checkedAt ? '已是最新' : '检查更新'));
    }
    if (menuBtn) menuBtn.classList.toggle('has-update-dot', hasUpdate || upgrading);
  }

  function stopAgyUpgradePolling() {
    if (S.agyUpgradePollTimer) {
      clearInterval(S.agyUpgradePollTimer);
      S.agyUpgradePollTimer = null;
    }
  }

  function ensureAgyUpgradePolling() {
    if (S.agyUpgradePollTimer) return;
    S.agyUpgradePollTimer = setInterval(() => {
      loadAgyUpdates({ silent: true }).catch(() => {});
    }, 1500);
  }

  async function loadAgyUpdates(opts = {}) {
    if (!S.authed) return null;
    try {
      const qs = opts.force ? '?force=1' : '';
      const snap = await apiFetch(withBase(`/api/v2/system/updates${qs}`), undefined, { noAuthRedirect: true });
      if (!snap) return null;
      const prevState = S.agyUpdates && S.agyUpdates.upgrade && S.agyUpdates.upgrade.state;
      S.agyUpdates = snap;
      renderAgyVersionBadges();
      if (typeof S.verModalRefresh === 'function') S.verModalRefresh();

      const curUp = snap.upgrade || {};
      if (curUp.state === 'upgrading') {
        ensureAgyUpgradePolling();
      } else {
        stopAgyUpgradePolling();
        if (prevState === 'upgrading' && curUp.finishedAt && curUp.finishedAt !== S.agyLastUpgradeFinishAt) {
          S.agyLastUpgradeFinishAt = curUp.finishedAt;
          showToast(curUp.message || (curUp.state === 'done' ? '升级完成' : '升级失败'), curUp.state === 'done' ? 'ok' : 'error');
        }
      }
      return snap;
    } catch (err) {
      if (!opts.silent) showToast(err.message || '版本检查失败', 'error');
      return null;
    }
  }

  function formatCheckTime(ts) {
    if (!ts) return '尚未检查';
    try {
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}:${ss}`;
    } catch { return '刚刚'; }
  }

  function openAgyVersionModal() {
    if (isSidebarDrawerLayout()) setSidebarOpen(false);
    const wrap = document.createElement('div');
    let busyCheck = false;
    let busyClean = false;

    const renderCard = (key, item, upgrading, activeTarget, readonly) => {
      if (!item) return '';
      const cur = item.current ? `v${item.current}` : '未检测到';
      const lat = item.latest ? `v${item.latest}` : '—';
      const badgeCls = item.hasUpdate ? 'is-new' : (item.current && item.latest ? 'is-latest' : 'is-muted');
      const badgeText = item.hasUpdate ? '有新版本' : (item.current && item.latest ? '已是最新' : (item.error ? '检查失败' : '待检查'));
      const isThisUpgrading = upgrading && activeTarget === key;
      const canClick = !readonly && !upgrading && item.canUpgrade && item.hasUpdate;
      const btnText = isThisUpgrading
        ? '正在升级…'
        : (item.hasUpdate ? (key === 'cli' ? '立即升级 CLI' : '立即升级服务') : '已是最新版本');

      return `<section class="ver-card${item.hasUpdate ? ' has-update' : ''}">` +
        `<div class="ver-card-head"><span class="ver-card-title">${esc(item.label || key)}</span><span class="ver-badge ${badgeCls}">${esc(badgeText)}</span></div>` +
        `<div class="ver-nums"><span>当前 <code>${esc(cur)}</code></span><span class="ver-arrow">${item.hasUpdate ? '→' : '·'}</span><span>最新 <code>${esc(lat)}</code></span></div>` +
        (item.note ? `<div class="ver-note">${esc(item.note)}</div>` : '') +
        (item.error ? `<div class="ver-err">检查失败：${esc(item.error)}</div>` : '') +
        `<div class="ver-card-actions">` +
          (readonly
            ? `<span class="ver-note">只读密钥不可执行升级</span>`
            : `<button class="ver-btn${canClick ? ' ver-btn-primary' : ''}" type="button" data-upgrade-target="${esc(key)}"${canClick ? '' : ' disabled'}>${esc(btnText)}</button>`) +
        `</div>` +
      `</section>`;
    };

    const renderBody = () => {
      const snap = S.agyUpdates || {};
      const up = snap.upgrade || {};
      const upgrading = up.state === 'upgrading';
      const readonly = isReadonly();
      const cleanup = snap.cleanup || { count: 0, items: [], totalLabel: '0 B' };
      const intervalHours = Math.max(1, Math.round((snap.intervalMs || 7200000) / 3600000));

      const cleanupHtml = cleanup.count > 0
        ? `<section class="ver-card">` +
            `<div class="ver-card-head"><span class="ver-card-title">旧版本残留清理</span><span class="ver-badge is-muted">可释放 ${esc(cleanup.totalLabel || '')}</span></div>` +
            `<div class="ver-note">${cleanup.items.map(i => `${esc(i.label)} (${esc(i.sizeLabel)})`).join(' · ')}</div>` +
            `<div class="ver-card-actions">` +
              (readonly
                ? `<span class="ver-note">只读密钥不可清理</span>`
                : `<button class="ver-btn" type="button" data-ver-action="cleanup"${(busyClean || upgrading) ? ' disabled' : ''}>${busyClean ? '清理中…' : '立即清理旧版本'}</button>`) +
            `</div>` +
          `</section>`
        : '';

      const upgradeBoxHtml = up.state && up.state !== 'idle'
        ? `<section class="ver-upgrade-box is-${esc(up.state)}">` +
            `<div class="ver-upgrade-msg">${esc(up.message || (upgrading ? '升级进行中…' : '完成'))}</div>` +
            (up.logs ? `<pre class="ver-log">${esc(up.logs)}</pre>` : '') +
          `</section>`
        : '';

      wrap.innerHTML =
        `<div class="modal-head"><h3 class="modal-title">Antigravity 版本与升级</h3>` +
        `<button class="icon-btn" type="button" data-close-modal aria-label="关闭">✕</button></div>` +
        `<div class="ver-modal-body">` +
          renderCard('app', snap.app, upgrading, up.target, readonly) +
          renderCard('cli', snap.cli, upgrading, up.target, readonly) +
          cleanupHtml +
          upgradeBoxHtml +
          `<div class="ver-modal-foot">` +
            `<span>上次检查：${esc(formatCheckTime(snap.checkedAt))} · 每 ${intervalHours} 小时自动检查</span>` +
            `<button class="ver-btn" type="button" data-ver-action="recheck"${(busyCheck || snap.checking || upgrading) ? ' disabled' : ''}>${(busyCheck || snap.checking) ? '检查中…' : '立即检查更新'}</button>` +
          `</div>` +
        `</div>`;

      const logEl = wrap.querySelector('.ver-log');
      if (logEl) logEl.scrollTop = logEl.scrollHeight;
    };

    wrap.addEventListener('click', async ev => {
      const upBtn = ev.target.closest('[data-upgrade-target]');
      if (upBtn && !upBtn.disabled) {
        const target = upBtn.dataset.upgradeTarget;
        try {
          const snap = await apiFetch(withBase('/api/v2/system/updates/upgrade'), { target });
          if (snap) {
            S.agyUpdates = snap;
            renderAgyVersionBadges();
            renderBody();
            ensureAgyUpgradePolling();
          }
        } catch (err) {
          showToast(err.message || '启动升级失败', 'error');
        }
        return;
      }
      const actBtn = ev.target.closest('[data-ver-action]');
      if (!actBtn || actBtn.disabled) return;
      const act = actBtn.dataset.verAction;
      if (act === 'recheck') {
        busyCheck = true;
        renderBody();
        try {
          const snap = await apiFetch(withBase('/api/v2/system/updates/check'), {});
          if (snap) {
            S.agyUpdates = snap;
            renderAgyVersionBadges();
          }
          showToast(snap && snap.hasUpdate ? '检测到新版本，可手动点击升级' : '当前已是最新版本', 'ok');
        } catch (err) {
          showToast(err.message || '检查更新失败', 'error');
        } finally {
          busyCheck = false;
          renderBody();
        }
      } else if (act === 'cleanup') {
        busyClean = true;
        renderBody();
        try {
          const res = await apiFetch(withBase('/api/v2/system/updates/cleanup'), {});
          if (res) {
            S.agyUpdates = res;
            renderAgyVersionBadges();
            showToast(res.removedCount ? `已清理 ${res.removedCount} 项旧版本，释放 ${res.freedLabel}` : '没有可清理的旧版本', 'ok');
          }
        } catch (err) {
          showToast(err.message || '清理旧版本失败', 'error');
        } finally {
          busyClean = false;
          renderBody();
        }
      }
    });

    S.verModalRefresh = renderBody;
    renderBody();
    const backdrop = openModal(wrap, { maxWidth: '520px' });
    const origClose = S.modalCloseFn;
    S.modalCloseFn = () => {
      if (S.verModalRefresh === renderBody) S.verModalRefresh = null;
      if (typeof origClose === 'function') origClose();
    };
    loadAgyUpdates({ silent: true }).catch(() => {});
    return backdrop;
  }
  async function loadModelsAndDefaults() {
    const [models, defaults] = await Promise.all([
      apiFetch(withBase('/remote/models')).catch(() => null),
      apiFetch(withBase('/remote/defaults')).catch(() => null),
    ]);
    if (models) S.models = models;
    if (defaults) S.defaults = defaults;
    const defModel = (defaults && (defaults.model || defaults.default_model))
      || (models && models.default_model)
      || S.settings.model;
    const meta = findModelMeta(defModel);
    const defEffort = (defaults && defaults.effort)
      || (meta && meta.default_reasoning_effort)
      || S.settings.effort;
    const defPerm = (defaults && defaults.permissionMode) || S.settings.permissionMode;
    S.settings = { model: defModel, effort: defEffort, permissionMode: defPerm };
    syncSettingsUi();
  }

  function getModelList() {
    return (S.models && Array.isArray(S.models.model_metadata)) ? S.models.model_metadata : [];
  }

  function findModelMeta(modelId) {
    if (!modelId) return null;
    const list = getModelList();
    return list.find(m => m.model === modelId)
      || list.find(m => modelId.startsWith(`${m.model}-`))
      || null;
  }

  function cleanModelDisplay(raw) {
    return String(raw || '').replace(/\s*·\s*(New|Notice)$/i, '').trim();
  }

  function modelDisplayLabel(modelId, effort) {
    const meta = findModelMeta(modelId);
    const baseName = cleanModelDisplay((meta && meta.model_display_name) || '')
      || (S.thread && S.thread.model === modelId && S.thread.modelDisplay)
      || modelId
      || '模型';
    const eff = effort ? (EFFORT_LABELS[effort] || effort) : '';
    return eff ? `${baseName} · ${eff}` : baseName;
  }

  function shortPermissionLabel(modeId) {
    const raw = (PERM_MAP[modeId] && PERM_MAP[modeId].label) || modeId || '模式';
    return String(raw).replace(/模式$/, '').trim() || raw;
  }

  function shortModelName(modelId) {
    const meta = findModelMeta(modelId);
    const baseName = cleanModelDisplay((meta && meta.model_display_name) || '')
      || (S.thread && S.thread.model === modelId && S.thread.modelDisplay)
      || modelId
      || '模型';
    return String(baseName)
      .replace(/^Orchestrator\b/i, 'Orch')
      .replace(/\s*\((?:Preview|Thinking)\)\s*$/i, '')
      .trim() || baseName;
  }

  function syncSettingsUi() {
    const settingsBtn = $('btn-composer-settings');
    if (!settingsBtn) return;
    const fullModel = modelDisplayLabel(S.settings.model, S.settings.effort);
    const perm = PERM_MAP[S.settings.permissionMode] || { label: S.settings.permissionMode || '模式' };
    const compactText = `${shortModelName(S.settings.model)} · ${shortPermissionLabel(S.settings.permissionMode)}`;
    const lbl = settingsBtn.querySelector('.pill-label');
    if (lbl) lbl.textContent = compactText;
    else settingsBtn.textContent = compactText;
    settingsBtn.title = `模型：${fullModel} · 权限：${perm.label}（点击切换）`;
    settingsBtn.setAttribute('aria-label', `模型 ${fullModel}，权限 ${perm.label}`);
    const mobSub = $('mobile-more-settings-sub');
    if (mobSub) mobSub.textContent = compactText;
  }

  async function saveSettings(patch, targetThreadId) {
    if (isReadonly()) return;
    const tid = targetThreadId !== undefined ? targetThreadId : (S.threadId || '_default');
    const next = Object.assign({}, S.settings, patch);
    const meta = findModelMeta(next.model);
    if (meta && Array.isArray(meta.supported_reasoning_efforts) && meta.supported_reasoning_efforts.length) {
      if (!meta.supported_reasoning_efforts.includes(next.effort)) {
        next.effort = meta.default_reasoning_effort || meta.supported_reasoning_efforts[0];
      }
    }
    S.settings = next;
    syncSettingsUi();
    if (S.thread && (!targetThreadId || targetThreadId === S.threadId)) {
      S.thread.model = next.model;
      S.thread.effort = next.effort;
      S.thread.permissionMode = next.permissionMode;
    }
    try {
      await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/settings`), {
        model: next.model,
        effort: next.effort,
        permissionMode: next.permissionMode,
      });
    } catch (err) {
      showToast(err.message || '保存设置失败', 'error');
    }
  }

  function updateStatusBadge(state, detail = '') {
    const badge = $('status-badge');
    if (!badge) return;
    const labels = {
      idle: '就绪',
      connecting: '连接中',
      connected: '已连接',
      running: '工作中',
      background: '后台运行',
      waiting: '待确认',
      disconnected: '已断开',
    };
    const cssState = state === 'connecting' ? 'waiting' : (state === 'disconnected' ? 'offline' : state);
    badge.dataset.state = cssState;
    const txt = badge.querySelector('.status-text');
    if (txt) txt.textContent = labels[state] || state;
    else badge.textContent = labels[state] || state;
    badge.title = detail || labels[state] || '';
  }
  function updateHeaderCrumbs(thread) {
    const projEl = $('crumb-project');
    const titleEl = $('crumb-title');
    if (!thread) {
      if (projEl) projEl.textContent = '工作区';
      if (titleEl) titleEl.textContent = '未选择会话';
      return;
    }
    if (projEl) projEl.textContent = thread.projectName || '独立对话';
    if (titleEl) {
      titleEl.textContent = thread.title || '新对话';
      titleEl.title = thread.cwd ? `${thread.title || ''}\n${thread.cwd}` : (thread.title || '');
    }
  }

  function buildSwarmUiUrl(convId, tab) {
    const cid = String(convId || '').trim();
    const base = withBase('/api/v2/swarm-ui/');
    const qs = [
      'conversationId=' + encodeURIComponent(cid),
      'theme=' + encodeURIComponent(currentTheme()),
    ];
    if (tab) qs.push('tab=' + encodeURIComponent(String(tab).trim()));
    return base + '?' + qs.join('&');
  }

  function updateSwarmTopbar(thread, opts = {}) {
    const btn = $('btn-swarm');
    const badge = $('btn-swarm-badge');
    const sw = (thread && thread.swarm && thread.swarm.exists) ? thread.swarm : null;
    if (btn) {
      if (sw) {
        const actCnt = Number.isFinite(Number(thread && thread.runningSubagentCount))
          ? Number(thread.runningSubagentCount)
          : (Array.isArray(thread && thread.subagents)
            ? thread.subagents.filter(s => s && s.status === 'running').length
            : (Number(sw.activeCount) || 0));
        setVisible(btn, true);
        btn.classList.toggle('is-active-swarm', actCnt > 0);
        btn.setAttribute('aria-pressed', String(S.swarmOpen));
        btn.title = sw.title ? `打开 Swarm：${sw.title}` : '打开 Swarm 协同面板';
        if (badge) {
          if (actCnt > 0) {
            badge.textContent = String(actCnt);
            setVisible(badge, true);
          } else {
            badge.textContent = '';
            setVisible(badge, false);
          }
        }
      } else {
        setVisible(btn, false);
        btn.classList.remove('is-active-swarm');
        btn.setAttribute('aria-pressed', 'false');
        if (badge) {
          badge.textContent = '';
          setVisible(badge, false);
        }
      }
    }
    if (!S.swarmOpen) return;
    if (!sw) {
      if (!opts.keepOpenPending) closeSwarmPanel();
      return;
    }
    const titleEl = $('swarm-drawer-title');
    if (titleEl) titleEl.textContent = sw.title || 'Swarm 协同面板';
    const nextCid = String((thread && thread.id) || S.threadId || '').trim();
    if (nextCid && S.swarmConvId && nextCid !== S.swarmConvId) {
      openSwarmPanel({ convId: nextCid });
    }
  }

  function openSwarmPanel(opts = {}) {
    const convId = String(opts.convId || S.threadId || (S.thread && S.thread.id) || '').trim();
    if (!convId) {
      showToast('当前未选择会话，无法打开 Swarm 看板', 'warn');
      return;
    }
    const drawer = $('swarm-drawer');
    const frame = $('swarm-frame');
    if (!drawer || !frame) return;
    closeSlashMenu();
    if (isSidebarDrawerLayout()) setSidebarOpen(false);
    if (isMobileLayout()) setInspectorOpen(false);
    const tab = opts.tab ? String(opts.tab).trim() : '';
    const url = buildSwarmUiUrl(convId, tab);
    const sw = S.thread && S.thread.swarm;
    const titleEl = $('swarm-drawer-title');
    if (titleEl) titleEl.textContent = (sw && sw.title) || 'Swarm 协同面板';
    const extLink = $('btn-swarm-ext');
    if (extLink) extLink.href = url;

    S.swarmOpen = true;
    S.swarmConvId = convId;
    setVisible(drawer, true);
    document.body.classList.add('swarm-drawer-open');
    const btn = $('btn-swarm');
    if (btn) btn.setAttribute('aria-pressed', 'true');
    if (opts.forceReload || frame.getAttribute('src') !== url) {
      frame.src = url;
    }
  }

  function closeSwarmPanel() {
    const drawer = $('swarm-drawer');
    const frame = $('swarm-frame');
    S.swarmOpen = false;
    S.swarmConvId = '';
    document.body.classList.remove('swarm-drawer-open');
    const btn = $('btn-swarm');
    if (btn) btn.setAttribute('aria-pressed', 'false');
    if (frame) {
      try { frame.src = 'about:blank'; } catch {}
      frame.setAttribute('src', 'about:blank');
    }
    if (drawer) setVisible(drawer, false);
  }

  function reloadSwarmPanel() {
    if (!S.swarmOpen) return;
    const frame = $('swarm-frame');
    const convId = S.swarmConvId || S.threadId || (S.thread && S.thread.id) || '';
    if (!frame || !convId) return;
    const curSrc = frame.getAttribute('src') || '';
    const target = (curSrc && curSrc !== 'about:blank') ? curSrc : buildSwarmUiUrl(convId, '');
    try {
      if (frame.contentWindow && frame.contentWindow.location && frame.contentWindow.location.href !== 'about:blank') {
        frame.contentWindow.location.reload();
        return;
      }
    } catch {}
    frame.src = target;
  }

  function stripLocalFileUri(raw) {
    if (!raw) return '';
    let s = String(raw).trim();
    const hashIdx = s.indexOf('#');
    if (hashIdx >= 0) s = s.slice(0, hashIdx);
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, '');
      try { s = decodeURIComponent(s); } catch {}
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    }
    return s;
  }

  async function openSwarmFileUri(rawUri) {
    const uri = String(rawUri || '').trim();
    if (!uri) return;
    if (/^https?:\/\//i.test(uri)) {
      window.open(uri, '_blank', 'noopener,noreferrer');
      return;
    }
    const cleanPath = stripLocalFileUri(uri);
    if (!cleanPath) return;
    const tid = S.swarmConvId || S.threadId || '';
    if (!tid || !S.authed) {
      showToast('无法解析该文件路径', 'warn');
      return;
    }
    let entry = S.resolvedFiles.get(cleanPath) || null;
    if (!entry) {
      try {
        const res = await apiFetch(withBase('/api/v2/files/resolve'), { threadId: tid, paths: [cleanPath] });
        const map = (res && res.results) || {};
        entry = map[cleanPath] || Object.values(map)[0] || null;
        if (entry) S.resolvedFiles.set(cleanPath, entry);
      } catch (err) {
        showToast((err && err.message) || '解析文件失败', 'error');
        return;
      }
    }
    if (!entry || !entry.ok || !entry.file || !entry.file.downloadUrl) {
      showToast((entry && entry.unavailableReason) || '文件不可访问或已清理', 'warn');
      return;
    }
    const f = entry.file;
    const dlUrl = apiUrl(f.downloadUrl);
    const name = f.name || cleanPath.split(/[\\/]/).pop() || '文件';
    const isImg = Boolean(f.isImage || /^image\//i.test(f.mime || '') || /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(cleanPath));
    if (isImg) {
      handleOpenLightbox([{ url: dlUrl, fullUrl: dlUrl, name }], 0);
      return;
    }
    const previewKind = SR().getPreviewableKind ? SR().getPreviewableKind(name || cleanPath, f.mime) : '';
    if (previewKind) {
      openDocumentPreviewModal({
        path: cleanPath,
        url: dlUrl,
        previewUrl: f.previewUrl ? apiUrl(f.previewUrl) : '',
        name,
        size: f.size,
        kind: previewKind,
      });
      return;
    }
    const a = document.createElement('a');
    a.href = dlUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function updateLiveStatusBar(thread) {
    const bar = $('live-status-bar');
    if (!bar) return;
    const isActive = Boolean(thread && (thread.running || thread.activeTaskCount > 0));
    const pt = thread && thread.powertools && thread.powertools.available && thread.powertools.hasData ? thread.powertools : null;
    const prog = pt && pt.settings && pt.settings.progress !== false ? pt.progress : null;
    const bgCnt = Array.isArray(thread && thread.backgroundTasks) ? thread.backgroundTasks.length : 0;
    const ptChip = (prog && prog.total > 0 && !prog.stale)
      ? `${prog.completed}/${prog.total}${prog.percent != null ? ' · ' + prog.percent + '%' : ''}`
      : (bgCnt > 0 ? `后台 ${bgCnt}` : '');
    if (!isActive && !(ptChip && !S.inspectorOpen)) {
      if (bar.dataset.renderSig === '' && bar.hidden) return;
      bar.dataset.renderSig = '';
      bar.innerHTML = '';
      setVisible(bar, false);
      return;
    }
    const focus = isActive
      ? (thread.currentFocus || (thread.activeTaskCount > 0 ? '正在执行后台任务…' : '正在思考与执行任务…'))
      : '任务进度';
    const cnt = isActive && thread.activeTaskCount > 0 ? `${thread.activeTaskCount} 个活动任务` : '';
    const sig = `${isActive ? 1 : 0}|${focus}|${cnt}|${ptChip}|${S.inspectorOpen ? 1 : 0}`;
    if (bar.dataset.renderSig === sig && !bar.hidden) return;
    bar.dataset.renderSig = sig;
    bar.innerHTML =
      (isActive ? `<span class="live-spinner" aria-hidden="true"></span>` : '') +
      `<span class="live-status-focus">${esc(focus)}</span>` +
      (cnt ? `<span class="live-status-meta">${esc(cnt)}</span>` : '') +
      (ptChip ? `<button type="button" class="live-pt-chip" data-pt-open-insp="1" title="打开右侧任务进度">${esc(ptChip)}</button>` : '');
    setVisible(bar, true);
  }

  function stopPtTicker() {
    if (S.ptTickTimer) {
      clearInterval(S.ptTickTimer);
      S.ptTickTimer = null;
    }
  }

  function tickPtElapsedInPlace() {
    const dock = $('inspector-progress-dock');
    const pt = S.thread && S.thread.powertools;
    if (!dock || dock.hidden || !pt || !pt.available || !pt.hasData) return;
    const p = pt.progress || {};
    const nowMs = Date.now();
    const isLive = p.status === 'running' || p.status === 'canceling';
    if (!isLive) { stopPtTicker(); return; }
    const el = dock.querySelector('[data-pt-elapsed]');
    if (el && Number.isFinite(p.startedAtMs) && SR().formatMmSs) {
      const ms = Math.max(p.elapsedMs || 0, nowMs - p.startedAtMs);
      const txt = '用时 ' + SR().formatMmSs(ms);
      if (el.textContent !== txt) el.textContent = txt;
    }
    const head = dock.querySelector('[data-pt-phase-head]');
    if (head && SR().resolveProgressHeadline) {
      const nextHead = SR().resolveProgressHeadline(p, nowMs).headline;
      if (head.textContent !== nextHead) head.textContent = nextHead;
    }
  }

  function closePtPopover() {
    if (!S.ptPopoverKind) return;
    S.ptPopoverKind = '';
    S.ptPopoverTab = 'main';
    S.ptMoreStatsOpen = false;
    S.ptSettingsOpen = false;
    const pop = $('telemetry-popover');
    const bd = $('telemetry-backdrop');
    if (pop) {
      pop.innerHTML = '';
      setVisible(pop, false);
    }
    if (bd) setVisible(bd, false);
    updatePowertoolsUi(S.thread);
  }

  function syncInspectorBtnBadge(pt) {
    const btn = $('btn-inspector');
    if (!btn) return;
    let badge = btn.querySelector('.insp-pt-badge');
    const p = pt && pt.available && pt.hasData && pt.settings && pt.settings.progress !== false ? pt.progress : null;
    const label = (p && p.total > 0 && !p.stale) ? `${p.completed}/${p.total}` : '';
    if (!label) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'insp-pt-badge';
      btn.appendChild(badge);
    }
    if (badge.textContent !== label) badge.textContent = label;
  }

  function updatePowertoolsUi(thread) {
    const pt = thread && thread.powertools && thread.powertools.available && thread.powertools.hasData ? thread.powertools : null;
    const compEl = $('composer-telemetry');
    const popEl = $('telemetry-popover');
    const bdEl = $('telemetry-backdrop');
    const dockEl = $('inspector-progress-dock');

    syncInspectorBtnBadge(pt);

    if (!pt) {
      stopPtTicker();
      if (compEl) { compEl.dataset.renderSig = ''; compEl.innerHTML = ''; setVisible(compEl, false); }
      if (popEl) { popEl.innerHTML = ''; setVisible(popEl, false); }
      if (bdEl) setVisible(bdEl, false);
      if (dockEl) { dockEl.dataset.renderSig = ''; dockEl.innerHTML = ''; setVisible(dockEl, false); }
      return;
    }

    if (compEl && SR().renderComposerTelemetry) {
      const cw = pt.contextWindow || {};
      const tel = pt.telemetry || {};
      const st = pt.settings || {};
      const compSig = `${st.contextRing ? 1 : 0}|${st.speedStats ? 1 : 0}|${st.tone}|${st.compact ? 1 : 0}|${cw.usedPercent}|${cw.usedTokens}|${cw.compactedPending ? 1 : 0}|${tel.latestTps}|${tel.tps}|${S.ptPopoverKind}`;
      if (compEl.dataset.renderSig !== compSig) {
        compEl.dataset.renderSig = compSig;
        const html = SR().renderComposerTelemetry(pt, S.ptPopoverKind);
        compEl.innerHTML = html;
        setVisible(compEl, Boolean(html));
      }
    }

    if (popEl && SR().renderTelemetryPopover) {
      if (S.ptPopoverKind) {
        const pHtml = SR().renderTelemetryPopover(pt, S.ptPopoverKind, {
          tab: S.ptPopoverTab,
          moreOpen: S.ptMoreStatsOpen,
          settingsOpen: S.ptSettingsOpen,
          refreshingRates: S.ptRefreshingRates,
          thread,
        });
        if (pHtml) {
          popEl.innerHTML = pHtml;
          setVisible(popEl, true);
          if (bdEl) setVisible(bdEl, true);
        } else {
          S.ptPopoverKind = '';
          popEl.innerHTML = '';
          setVisible(popEl, false);
          if (bdEl) setVisible(bdEl, false);
        }
      } else if (!popEl.hidden || (bdEl && !bdEl.hidden)) {
        popEl.innerHTML = '';
        setVisible(popEl, false);
        if (bdEl) setVisible(bdEl, false);
      }
    }

    if (dockEl && SR().renderProgressDock) {
      const p = pt.progress || {};
      const dockSig = JSON.stringify([
        pt.settings && pt.settings.progress,
        S.ptProgressOpen ? 1 : 0,
        S.ptTrailOpen ? 1 : 0,
        p.status, p.completed, p.total, p.percent, p.phase, p.phaseDetail,
        p.toolCount, p.startedAtMs, p.stale, p.tasks, p.recentActivity, p.retryCount,
      ]);
      if (dockEl.dataset.renderSig !== dockSig) {
        dockEl.dataset.renderSig = dockSig;
        const dHtml = SR().renderProgressDock(pt, { open: S.ptProgressOpen, trailOpen: S.ptTrailOpen, nowMs: Date.now() });
        dockEl.innerHTML = dHtml;
        setVisible(dockEl, Boolean(dHtml));
      }
      const isLive = p.status === 'running' || p.status === 'canceling';
      if (isLive && !dockEl.hidden && S.ptProgressOpen) {
        if (!S.ptTickTimer && !S.bgSuspended) {
          S.ptTickTimer = setInterval(tickPtElapsedInPlace, 1000);
        }
      } else {
        stopPtTicker();
      }
    }
  }

  function findTurnPowertoolsMeta(thread, turn) {
    const list = thread && thread.powertools && thread.powertools.available && Array.isArray(thread.powertools.turnsMeta)
      ? thread.powertools.turnsMeta
      : null;
    if (!list || !list.length || !turn) return null;
    const fIdx = Number(turn.firstStepIndex);
    const lIdx = Number(turn.lastStepIndex);
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].stepIndexStart === fIdx) return list[i];
    }
    if (Number.isFinite(fIdx) && Number.isFinite(lIdx)) {
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (m && m.stepIndexEnd >= fIdx && m.stepIndexStart <= lIdx) return m;
      }
    }
    return null;
  }

  function formatCountdownCn(expiresAt, nowMs = Date.now()) {
    const exp = Number(expiresAt);
    if (!Number.isFinite(exp) || exp <= 0) return '';
    const remSec = Math.ceil((exp - nowMs) / 1000);
    if (remSec <= 0) return '即将到期';
    const h = Math.floor(remSec / 3600);
    const m = Math.floor((remSec % 3600) / 60);
    const s = remSec % 60;
    if (h > 0) return m ? `剩余 ${h} 小时 ${m} 分` : `剩余 ${h} 小时`;
    if (m > 0) return s ? `剩余 ${m} 分 ${s} 秒` : `剩余 ${m} 分`;
    return `剩余 ${s} 秒`;
  }

  function formatElapsedCn(startedAt, nowMs = Date.now()) {
    const st = Number(startedAt);
    if (!Number.isFinite(st) || st <= 0) return '运行中';
    const sec = Math.max(0, Math.floor((nowMs - st) / 1000));
    if (sec < 60) return `已运行 ${sec} 秒`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h > 0) return m ? `已运行 ${h} 小时 ${m} 分` : `已运行 ${h} 小时`;
    return `已运行 ${m} 分`;
  }

  function bgTaskIconSvg(kind, cls = 'bg-tasks-ico') {
    if (kind === 'command') {
      return `<svg class="${cls}" viewBox="0 0 18 18" fill="none" aria-hidden="true"><rect x="2.2" y="3.2" width="13.6" height="11.6" rx="2.4" stroke="currentColor" stroke-width="1.4"/><path d="M5.4 7L8 9L5.4 11M9.2 11H12.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    if (kind === 'cron') {
      return `<svg class="${cls}" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M14.5 9A5.5 5.5 0 1 1 13 5.2M14.5 3.3V6H11.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 6.2V9.1L11 10.3" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    return `<svg class="${cls}" viewBox="0 0 18 18" fill="none" aria-hidden="true"><circle cx="9" cy="9.6" r="5.6" stroke="currentColor" stroke-width="1.45"/><path d="M9 6.8V9.7L11 10.9M7.2 2.4H10.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  function stopBgTaskTicker() {
    if (S.bgTaskTickTimer) {
      clearInterval(S.bgTaskTickTimer);
      S.bgTaskTickTimer = null;
    }
  }

  function tickBgTaskCountdowns() {
    const dock = $('inspector-bg-tasks-dock');
    if (!dock || dock.hidden) return;
    const now = Date.now();
    let anyExpiredNow = false;
    for (const el of dock.querySelectorAll('[data-bg-countdown]')) {
      const exp = Number(el.dataset.bgCountdown);
      const next = formatCountdownCn(exp, now);
      if (el.textContent !== next) el.textContent = next;
      if (Number.isFinite(exp) && exp > 0 && now >= exp + 1000) anyExpiredNow = true;
    }
    for (const el of dock.querySelectorAll('[data-bg-elapsed]')) {
      const st = Number(el.dataset.bgElapsed);
      const next = formatElapsedCn(st, now);
      if (el.textContent !== next) el.textContent = next;
    }
    if (anyExpiredNow && S.threadId && S.authed && !S.bgSuspended && isPageVisible() && now - S.bgTaskExpiryRefreshAt > 5000) {
      S.bgTaskExpiryRefreshAt = now;
      fetchThreadHttp(S.threadId, { silent: true });
    }
  }

  function ensureBgTaskTicker(tasks) {
    if (!Array.isArray(tasks) || !tasks.length || S.bgSuspended || !isPageVisible()) {
      stopBgTaskTicker();
      return;
    }
    if (!S.bgTaskTickTimer) {
      S.bgTaskTickTimer = setInterval(tickBgTaskCountdowns, 1000);
    }
  }

  function updateBgTasksBar(thread) {
    const legacyBar = $('bg-tasks-bar');
    if (legacyBar && (!legacyBar.hidden || legacyBar.innerHTML !== '')) {
      legacyBar.dataset.renderSig = '';
      legacyBar.innerHTML = '';
      setVisible(legacyBar, false);
    }
    const dock = $('inspector-bg-tasks-dock');
    if (!dock) return;
    const tasks = Array.isArray(thread && thread.backgroundTasks) ? thread.backgroundTasks : [];
    if (!tasks.length) {
      stopBgTaskTicker();
      S.bgTasksExpanded = false;
      dock.classList.remove('is-expanded');
      if (dock.dataset.renderSig === '' && dock.hidden) return;
      dock.dataset.renderSig = '';
      dock.innerHTML = '';
      setVisible(dock, false);
      return;
    }
    const sig = `${S.bgTasksExpanded ? 1 : 0}|` + tasks.map(t =>
      `${t.id}:${t.kind}:${t.title}:${t.expiresAt || t.startedAt || ''}:${(t.description || '').length}`
    ).join(',');
    if (dock.dataset.renderSig === sig && !dock.hidden) {
      ensureBgTaskTicker(tasks);
      return;
    }
    dock.dataset.renderSig = sig;
    dock.classList.toggle('is-expanded', S.bgTasksExpanded);
    const now = Date.now();
    const primary = tasks[0];
    const timeAttr = primary.expiresAt
      ? `data-bg-countdown="${esc(String(primary.expiresAt))}"`
      : `data-bg-elapsed="${esc(String(primary.startedAt || ''))}"`;
    const timeText = primary.expiresAt ? formatCountdownCn(primary.expiresAt, now) : formatElapsedCn(primary.startedAt, now);
    const listHtml = S.bgTasksExpanded
      ? `<div class="bg-dock-list" role="region" aria-label="后台任务列表">` +
          tasks.map(t => {
            const tAttr = t.expiresAt
              ? `data-bg-countdown="${esc(String(t.expiresAt))}"`
              : `data-bg-elapsed="${esc(String(t.startedAt || ''))}"`;
            const tTxt = t.expiresAt ? formatCountdownCn(t.expiresAt, now) : formatElapsedCn(t.startedAt, now);
            return `<div class="bg-task-item">` +
              bgTaskIconSvg(t.kind, 'bg-task-item-ico') +
              `<div class="bg-task-item-body">` +
                `<div class="bg-task-item-row"><span class="bg-task-item-name">${esc(t.title || '后台任务')}</span><span class="bg-task-item-time" ${tAttr}>${esc(tTxt)}</span></div>` +
                (t.description ? `<div class="bg-task-item-desc">${esc(t.description)}</div>` : '') +
              `</div></div>`;
          }).join('') +
        `</div>`
      : '';
    dock.innerHTML =
      `<button type="button" class="pt-ov-toggle bg-dock-toggle" data-action="toggle-bg-tasks" aria-expanded="${String(S.bgTasksExpanded)}">` +
        bgTaskIconSvg(primary.kind, 'bg-dock-ico') +
        `<span class="pt-ov-title">后台任务</span>` +
        `<span class="pt-ov-badge" data-tone="active">${tasks.length}</span>` +
        (!S.bgTasksExpanded
          ? `<span class="bg-dock-inline-meta"><span class="bg-dock-inline-name">${esc(primary.title || '运行中')}</span><span aria-hidden="true">·</span><span class="bg-dock-inline-time" ${timeAttr}>${esc(timeText)}</span></span>`
          : '') +
        `<span class="pt-ov-chev" aria-hidden="true">›</span>` +
      `</button>` +
      listHtml;
    setVisible(dock, true);
    ensureBgTaskTicker(tasks);
  }

  function renderBtwBar(thread) {
    const bar = $('btw-bar');
    if (!bar) return;
    const allList = (thread && Array.isArray(thread.sideQuestions)) ? thread.sideQuestions : [];
    const list = allList.filter(x => x && x.running);
    if (!list.length) {
      if (bar.dataset.renderSig === '' && bar.hidden) return;
      bar.dataset.renderSig = '';
      bar.innerHTML = '';
      setVisible(bar, false);
      return;
    }
    const latest = list[0];
    const rel = latest.updatedAt ? relTime(latest.updatedAt) : '';
    const sig = `${thread.id}|${list.length}|${latest.id}|${latest.status}|${latest.title || ''}|${rel}`;
    if (bar.dataset.renderSig === sig && !bar.hidden) return;
    bar.dataset.renderSig = sig;
    bar.innerHTML =
      `<button type="button" class="btw-main-btn" data-open-btw="${esc(latest.id)}" title="${esc(latest.title || '查看进行中的 /btw 侧问')}">` +
        `<span class="btw-pill">/btw</span>` +
        `<span class="btw-dot" aria-hidden="true"></span>` +
        `<span class="btw-title">${esc(latest.title || '侧问回答中')}</span>` +
        (rel ? `<span class="btw-time">${esc(rel)}</span>` : '') +
      `</button>` +
      (list.length > 1
        ? `<button type="button" class="btw-more-btn" data-open-btw="" title="查看全部侧问">${list.length} 进行中</button>`
        : '');
    setVisible(bar, true);
  }

  async function fetchUrlAsDataUrl(url, fallbackMime = 'image/jpeg') {
    const resp = await fetch(withBase(url), { credentials: 'same-origin' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ dataUrl: String(reader.result || ''), mime: blob.type || fallbackMime });
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(blob);
    });
  }

  function renderQueuedBar(thread) {
    const bar = $('queued-bar');
    if (!bar) return;
    const list = (thread && Array.isArray(thread.queuedMessages)) ? thread.queuedMessages : [];
    if (!list.length) {
      S.queuedEditingId = '';
      setVisible(bar, false);
      bar.innerHTML = '';
      return;
    }
    if (S.queuedEditingId && !list.some(x => x.id === S.queuedEditingId)) {
      S.queuedEditingId = '';
    }
    setVisible(bar, true);
    bar.classList.toggle('is-collapsed', Boolean(S.queuedCollapsed));
    const readonly = isReadonly();

    const rowsHtml = list.map(item => {
      const qid = String(item.id || '');
      const busy = S.queuedBusyIds.has(qid);
      const imgs = Array.isArray(item.images) ? item.images : [];
      const qFiles = Array.isArray(item.files) ? item.files : [];
      const refs = Array.isArray(item.textBlocks) ? item.textBlocks : [];
      const isEditing = S.queuedEditingId === qid;

      if (isEditing) {
        return `<div class="queued-item is-editing" data-qid="${esc(qid)}">` +
          `<textarea class="queued-edit-ta" data-q-edit-input="${esc(qid)}" rows="2">${esc(item.text || '')}</textarea>` +
          `<div class="queued-edit-btns">` +
            `<button class="ver-btn" type="button" data-q-action="cancel-edit" data-qid="${esc(qid)}">取消</button>` +
            `<button class="ver-btn ver-btn-primary" type="button" data-q-action="save-edit" data-qid="${esc(qid)}"${busy ? ' disabled' : ''}>${busy ? '保存中…' : '保存'}</button>` +
          `</div>` +
        `</div>`;
      }

      const thumbHtml = imgs.length
        ? `<button class="queued-thumb-wrap" type="button" data-q-action="preview-img" data-qid="${esc(qid)}" title="查看附带图片">` +
            `<img src="${esc(withBase(imgs[0].url))}" alt="${esc(imgs[0].name || '图片')}">` +
            (imgs.length > 1 ? `<span class="queued-thumb-more">+${imgs.length - 1}</span>` : '') +
          `</button>`
        : '';

      const metaParts = [];
      for (const qf of qFiles) {
        metaParts.push(`<span class="queued-ref-tag">📎 ${esc(qf.name || '附件')}</span>`);
      }
      if (refs.length) metaParts.push(`<span class="queued-ref-tag">引用 ${refs.length} 条</span>`);
      if (item.error) metaParts.push(`<span class="queued-err-tag">发送失败：${esc(item.error)}</span>`);
      const metaHtml = metaParts.length ? `<div class="queued-meta-row">${metaParts.join('')}</div>` : '';
      const displayText = item.text || (qFiles.length ? `[文件 ×${qFiles.length}]` : (imgs.length ? `[图片 ×${imgs.length}]` : (refs.length ? `[引用 ×${refs.length}]` : '')));

      const actionsHtml = readonly ? '' : (
        `<div class="queued-actions">` +
          `<button class="queued-act-btn is-send" type="button" data-q-action="send" data-qid="${esc(qid)}" title="立即发送" aria-label="立即发送"${busy ? ' disabled' : ''}>` +
            `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 10H15.5M15.5 10L11 5.5M15.5 10L11 14.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
          `</button>` +
          `<button class="queued-act-btn is-edit" type="button" data-q-action="edit" data-qid="${esc(qid)}" title="编辑" aria-label="编辑"${busy ? ' disabled' : ''}>` +
            `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M13.6 3.9L16.1 6.4L7.2 15.3L4 16L4.7 12.8L13.6 3.9Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/></svg>` +
          `</button>` +
          `<button class="queued-act-btn is-del" type="button" data-q-action="delete" data-qid="${esc(qid)}" title="删除" aria-label="删除"${busy ? ' disabled' : ''}>` +
            `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 6H15.5M7.5 6V4.5A1 1 0 0 1 8.5 3.5H11.5A1 1 0 0 1 12.5 4.5V6M6.2 6L6.8 15.2A1.3 1.3 0 0 0 8.1 16.4H11.9A1.3 1.3 0 0 0 13.2 15.2L13.8 6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
          `</button>` +
        `</div>`
      );

      return `<div class="queued-item" data-qid="${esc(qid)}">` +
        thumbHtml +
        `<div class="queued-content"><div class="queued-text">${esc(displayText)}</div>${metaHtml}</div>` +
        actionsHtml +
      `</div>`;
    }).join('');

    bar.innerHTML =
      `<button class="queued-head" type="button" data-q-action="toggle" aria-expanded="${S.queuedCollapsed ? 'false' : 'true'}">` +
        `<span class="queued-head-left">` +
          `<span class="queued-head-title">后续消息</span>` +
          `<span class="queued-count-badge">${list.length}</span>` +
          `<span class="queued-head-sub">Agent 完成后自动发送</span>` +
        `</span>` +
        `<svg class="queued-chev" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5.5 7.5L10 12L14.5 7.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</button>` +
      `<div class="queued-list">${rowsHtml}</div>`;
  }

  async function handleQueuedBarAction(act, qid) {
    const tid = S.threadId;
    if (!tid || !S.thread) return;
    if (act === 'toggle') {
      S.queuedCollapsed = !S.queuedCollapsed;
      renderQueuedBar(S.thread);
      return;
    }
    const list = Array.isArray(S.thread.queuedMessages) ? S.thread.queuedMessages : [];
    const item = list.find(x => x.id === qid);
    if (!item) return;

    if (act === 'preview-img') {
      const imgs = Array.isArray(item.images) ? item.images : [];
      if (imgs.length) {
        handleOpenLightbox(imgs.map(im => ({ url: withBase(im.url), fullUrl: withBase(im.url), name: im.name, mime: im.mime })), 0);
      }
      return;
    }
    if (act === 'cancel-edit') {
      S.queuedEditingId = '';
      renderQueuedBar(S.thread);
      return;
    }
    if (isReadonly() || S.queuedBusyIds.has(qid)) return;

    if (act === 'send') {
      S.queuedBusyIds.add(qid);
      renderQueuedBar(S.thread);
      try {
        const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/send`), {});
        if (S.thread && S.threadId === tid && res && Array.isArray(res.items)) {
          S.thread.queuedMessages = res.items;
        }
        S.autoStick = true;
        setTimeout(() => { if (S.threadId === tid) fetchThreadHttp(tid, { silent: true }); }, 350);
      } catch (err) {
        showToast(err.message || '立即发送失败', 'error');
      } finally {
        S.queuedBusyIds.delete(qid);
        if (S.threadId === tid) renderQueuedBar(S.thread);
      }
      return;
    }

    if (act === 'delete') {
      S.queuedBusyIds.add(qid);
      renderQueuedBar(S.thread);
      try {
        const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/delete`), {});
        if (S.thread && S.threadId === tid && res && Array.isArray(res.items)) {
          S.thread.queuedMessages = res.items;
        }
      } catch (err) {
        showToast(err.message || '删除后续消息失败', 'error');
      } finally {
        S.queuedBusyIds.delete(qid);
        if (S.threadId === tid) renderQueuedBar(S.thread);
      }
      return;
    }

    if (act === 'edit') {
      const inp = $('composer-input');
      const composerHasDraft = Boolean((inp && inp.value.trim()) || S.attachments.length || S.btwRefs.length);
      if (composerHasDraft) {
        S.queuedEditingId = qid;
        renderQueuedBar(S.thread);
        const ta = document.querySelector(`[data-q-edit-input="${CSS.escape(qid)}"]`);
        if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
        return;
      }
      S.queuedBusyIds.add(qid);
      renderQueuedBar(S.thread);
      try {
        const restoredImgs = [];
        for (const im of (item.images || [])) {
          try {
            const loaded = await fetchUrlAsDataUrl(im.url, im.mime);
            if (loaded.dataUrl) restoredImgs.push({ name: im.name || 'image', mime: loaded.mime, dataUrl: loaded.dataUrl });
          } catch { /* ignore */ }
        }
        const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/delete`), {});
        if (S.thread && S.threadId === tid && res && Array.isArray(res.items)) {
          S.thread.queuedMessages = res.items;
        }
        if (inp) inp.value = item.text || '';
        const restoredFiles = Array.isArray(item.files)
          ? item.files.map(f => ({
            id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            kind: 'file',
            name: f.name || 'file',
            mime: f.mime || 'application/octet-stream',
            size: Number(f.size) || 0,
            path: f.path || '',
          }))
          : [];
        S.attachments = [...restoredImgs, ...restoredFiles];
        S.btwRefs = Array.isArray(item.textBlocks) ? item.textBlocks.map(r => ({ ...r })) : [];
        if (isMobileLayout() && S.mobileInputMode !== 'text') setMobileInputMode('text', { focus: false });
        autoGrowInput();
        renderAttachments();
        renderBtwReferences();
        syncComposerState();
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      } catch (err) {
        showToast(err.message || '加载编辑内容失败', 'error');
      } finally {
        S.queuedBusyIds.delete(qid);
        if (S.threadId === tid) renderQueuedBar(S.thread);
      }
      return;
    }

    if (act === 'save-edit') {
      const ta = document.querySelector(`[data-q-edit-input="${CSS.escape(qid)}"]`);
      const nextText = ta ? ta.value.trim() : '';
      if (!nextText && !(item.images && item.images.length) && !(item.textBlocks && item.textBlocks.length)) {
        showToast('消息内容不能为空', 'warn');
        return;
      }
      S.queuedBusyIds.add(qid);
      renderQueuedBar(S.thread);
      try {
        const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/edit`), {
          text: nextText,
          slashCommand: nextText ? matchLeadingSlashCommand(nextText) : null,
        });
        S.queuedEditingId = '';
        if (S.thread && S.threadId === tid && res && Array.isArray(res.items)) {
          S.thread.queuedMessages = res.items;
        }
      } catch (err) {
        showToast(err.message || '保存修改失败', 'error');
      } finally {
        S.queuedBusyIds.delete(qid);
        if (S.threadId === tid) renderQueuedBar(S.thread);
      }
    }
  }

  function autoGrowInput() {
    const inp = $('composer-input');
    const wrap = $('composer-wrap');
    if (!inp) return;
    if (!inp.value) {
      inp.style.height = '';
      if (wrap) {
        wrap.dataset.mobileHasText = '0';
        wrap.dataset.mobileMultiline = '0';
      }
      return;
    }
    const maxH = isMobileLayout() ? 172 : 180;
    inp.style.height = 'auto';
    const prevMulti = wrap ? wrap.dataset.mobileMultiline : '0';
    const isVoiceBusy = S.voice.state === 'recording' || S.voice.state === 'transcribing' || S.voice.holdFinishing;
    const rawSh = inp.scrollHeight;
    const baseSh = (isMobileLayout() && isVoiceBusy && prevMulti === '1') ? (rawSh - 24) : rawSh;
    const nextMulti = baseSh > 48 ? '1' : '0';
    if (wrap) {
      wrap.dataset.mobileHasText = inp.value.trim() ? '1' : '0';
      wrap.dataset.mobileMultiline = nextMulti;
    }
    if (nextMulti !== prevMulti && isMobileLayout() && isVoiceBusy) {
      inp.style.height = 'auto';
    }
    inp.style.height = `${Math.min(maxH, Math.max(24, inp.scrollHeight))}px`;
  }

  function syncComposerState() {
    const inp = $('composer-input');
    const btn = $('btn-send');
    const wrap = $('composer-wrap');
    if (!btn) return;
    const hasText = Boolean(inp && inp.value.trim());
    if (wrap) {
      wrap.dataset.mobileHasText = hasText ? '1' : '0';
      if (!hasText) wrap.dataset.mobileMultiline = '0';
      else if (inp && inp.scrollHeight > 48) wrap.dataset.mobileMultiline = '1';
    }
    if (isReadonly()) {
      btn.classList.remove('is-stop');
      btn.dataset.mode = 'send';
      btn.disabled = true;
      btn.title = READONLY_COMPOSER_PLACEHOLDER;
      btn.setAttribute('aria-label', '只读模式不可发送');
      if (wrap) wrap.dataset.mobileRight = 'more';
      return;
    }
    const hasImages = S.attachments.length > 0;
    const hasBtwRefs = S.btwRefs.length > 0;
    const hasDraft = hasText || hasImages || hasBtwRefs;
    const isRunning = Boolean(S.thread && S.thread.running);
    const stopMode = isRunning && !hasDraft && !S.sending;
    const mobileUseSend = stopMode || hasDraft;
    if (wrap) wrap.dataset.mobileRight = mobileUseSend ? 'send' : 'more';

    btn.classList.toggle('is-stop', stopMode);
    btn.dataset.mode = stopMode ? 'stop' : 'send';
    if (stopMode) {
      btn.disabled = false;
      btn.title = '停止当前执行';
      btn.setAttribute('aria-label', '停止当前执行');
    } else {
      btn.disabled = S.sending || !hasDraft;
      btn.title = isRunning ? '加入后续消息（Agent 完成后自动发送）' : '发送（Enter）';
      btn.setAttribute('aria-label', isRunning ? '加入后续消息' : '发送消息');
    }
  }

  function normPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function resolveThreadProject(t) {
    if (t.projectId && t.projectId !== 'outside-of-project') {
      const hit = S.projects.find(p => p.id === t.projectId);
      if (hit) return { id: hit.id, name: hit.name || t.projectName || hit.id };
      if (t.projectName) return { id: t.projectId, name: t.projectName };
    }
    const cwd = normPath(t.cwd);
    if (cwd) {
      let best = null;
      let bestLen = 0;
      for (const p of S.projects) {
        const roots = (Array.isArray(p.rootPaths) && p.rootPaths.length ? p.rootPaths : [p.cwd])
          .map(normPath).filter(Boolean);
        for (const r of roots) {
          if ((cwd === r || cwd.startsWith(`${r}/`)) && r.length > bestLen) {
            best = p;
            bestLen = r.length;
          }
        }
      }
      if (best) return { id: best.id, name: best.name || best.id };
    }
    return { id: '__standalone__', name: '独立对话' };
  }
  function relTime(isoOrMs) {
    if (SR().formatRelative) return SR().formatRelative(isoOrMs);
    const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(ms)) return '';
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 1) return '刚刚';
    if (m < 60) return `${m} 分`;
    if (m < 1440) return `${Math.round(m / 60)} 时`;
    return `${Math.round(m / 1440)} 天`;
  }

  async function fetchThreads(opts = {}) {
    if (!S.authed) return;
    const q = S.searchQuery.trim();
    const url = withBase(`/api/v2/threads?q=${encodeURIComponent(q)}&limit=80`);
    try {
      const data = await apiFetch(url);
      if (Array.isArray(data.projects) && (!q || !S.projects.length)) {
        S.projects = data.projects;
      }
      if (Array.isArray(data.threads)) {
        S.threads = data.threads;
      }
      renderProjectTree();
      if (opts.autoSelectFirst && !S.threadId && S.threads.length) {
        const sorted = [...S.threads].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
        if (sorted[0]) openThread(sorted[0].id);
      }
    } catch (err) {
      if (!opts.silent && err.status !== 401) showToast(err.message || '加载会话列表失败', 'error');
    }
  }

  function renderProjectTree() {
    const tree = $('project-tree');
    if (!tree) return;
    const q = S.searchQuery.trim().toLowerCase();
    const ro = isReadonly();
    const projSig = S.projects.map(p => `${p.id}:${p.name || ''}`).join(',');
    const threadSig = S.threads.map(t =>
      `${t.id}:${t.title || ''}:${t.pinned ? 1 : 0}:${t.running ? 1 : 0}:${t.updatedAt || ''}:${t.runningSubagentCount || 0}:${t.subagentCount || 0}:${t.backgroundTaskCount || 0}:${t.backgroundTaskKind || ''}:${t.projectId || ''}:${t.projectName || ''}`
    ).join('|');
    const uiSig = `${S.threadId || ''}|${q}|${ro ? 1 : 0}|c:${Array.from(S.collapsedProjects).sort().join(',')}|e:${Array.from(S.expandedProjectGroups).sort().join(',')}`;
    const treeSig = `${uiSig}||${projSig}||${threadSig}`;
    if (tree.dataset.renderSig === treeSig && tree.childElementCount > 0) return;
    tree.dataset.renderSig = treeSig;

    const filtered = S.threads.filter(t => {
      if (!q) return true;
      const hay = `${t.title || ''} ${t.cwd || ''} ${t.projectName || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const pinnedItems = filtered.filter(t => Boolean(t.pinned));
    const unpinnedFiltered = filtered.filter(t => !t.pinned);

    const groups = new Map();
    for (const t of unpinnedFiltered) {
      const info = resolveThreadProject(t);
      if (!groups.has(info.id)) groups.set(info.id, { id: info.id, name: info.name, items: [] });
      groups.get(info.id).items.push(t);
    }

    const ordered = [];
    if (pinnedItems.length) {
      ordered.push({ id: '__pinned__', name: '已置顶', isPinnedGroup: true, items: pinnedItems });
    }
    const projectGroups = [];
    for (const p of S.projects) {
      if (groups.has(p.id)) projectGroups.push(groups.get(p.id));
    }
    for (const [gid, g] of groups.entries()) {
      if (gid !== '__standalone__' && !S.projects.some(p => p.id === gid)) projectGroups.push(g);
    }
    projectGroups.sort((a, b) => {
      const ta = Math.max(...a.items.map(x => Date.parse(x.updatedAt) || 0));
      const tb = Math.max(...b.items.map(x => Date.parse(x.updatedAt) || 0));
      return tb - ta;
    });
    ordered.push(...projectGroups);
    if (groups.has('__standalone__')) ordered.push(groups.get('__standalone__'));

    if (!ordered.length) {
      tree.innerHTML = `<div class="sidebar-empty">${q ? '没有匹配的会话' : '暂无会话，点击上方「新建」开始'}</div>`;
      return;
    }

    tree.innerHTML = ordered.map(g => {
      const items = [...g.items].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      const isCollapsed = !q && S.collapsedProjects.has(g.id);
      const showAll = Boolean(q) || g.isPinnedGroup || S.expandedProjectGroups.has(g.id);
      const visibleItems = showAll ? items : items.slice(0, 6);
      const moreCount = g.isPinnedGroup ? 0 : (items.length - 6);
      const rowsHtml = isCollapsed ? '' : visibleItems.map(t => {
        const active = t.id === S.threadId;
        const isPinned = Boolean(t.pinned);
        const runSubs = Number(t.runningSubagentCount) || 0;
        const totalSubs = Number(t.subagentCount) || 0;
        const bgCnt = Number(t.backgroundTaskCount) || 0;
        const bgKind = String(t.backgroundTaskKind || (bgCnt > 0 ? 'command' : ''));
        const bgTitle = String(t.backgroundTaskTitle || '');
        const subTitle = totalSubs > runSubs
          ? `${runSubs} 个子代理运行中（历史共 ${totalSubs} 个）`
          : `${runSubs} 个子代理运行中`;
        const subBadge = runSubs > 0
          ? `<span class="thread-sub-badge is-running" title="${esc(subTitle)}">${runSubs} 子代理</span>`
          : '';
        let bgHtml = '';
        if (bgCnt > 0) {
          const isTimer = bgKind === 'timer' || bgKind === 'cron';
          const bgTip = `${isTimer ? '定时等待中' : '后台命令运行中'}${bgTitle ? '：' + bgTitle : ''}${bgCnt > 1 ? `（共 ${bgCnt} 项）` : ''} · ${relTime(t.updatedAt)}`;
          const bgSvg = isTimer
            ? `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8.5" r="5.2" stroke="currentColor" stroke-width="1.4"/><path d="M8 5.6V8.6L10 9.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`
            : `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5L6.5 8L3 11.5M8 11.5H13" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
          bgHtml = `<span class="thread-bg-indicator${isTimer ? ' is-timer' : ''}" title="${esc(bgTip)}" aria-label="${esc(bgTip)}">${bgSvg}${bgCnt > 1 ? `<span>${bgCnt}</span>` : ''}</span>`;
        }
        const tailHtml = (!t.running && bgCnt > 0)
          ? bgHtml
          : `${bgHtml}<span class="thread-item-meta">${esc(relTime(t.updatedAt))}</span>`;
        const pinBtnHtml = ro ? '' : (
          `<button class="thread-pin-btn${isPinned ? ' is-pinned' : ''}" type="button" data-pin-thread="${esc(t.id)}" data-pin-next="${isPinned ? '0' : '1'}" title="${isPinned ? '取消置顶' : '置顶会话'}" aria-label="${isPinned ? '取消置顶' : '置顶会话'}">` +
            `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.8 2.4L13.6 6.2L12.3 7.5L11.2 6.8L8.8 9.2L9.4 11L8.2 12.2L5.8 9.8L2.8 12.8L2.2 13.4L2.8 12.8L5.2 9.2L2.8 6.8L4 5.6L5.8 6.2L8.2 3.8L7.5 2.7L8.8 1.4L9.8 2.4Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"${isPinned ? ' fill="currentColor"' : ''}/></svg>` +
          `</button>`
        );
        return `<div class="thread-item-wrap${active ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}">` +
          `<button class="thread-item${active ? ' is-active' : ''}${t.running ? ' is-running' : ''}${bgCnt > 0 ? ' has-bg-task' : ''}" type="button" data-thread-id="${esc(t.id)}" title="${esc(t.title || '新对话')}">` +
          (t.running ? `<span class="thread-item-dot" aria-hidden="true"></span>` : '') +
          `<span class="thread-item-title">${esc(t.title || '新对话')}</span>` +
          subBadge +
          tailHtml +
          `</button>` +
          pinBtnHtml +
          `</div>`;
      }).join('') + (moreCount > 0 && !q ? `<button class="proj-more-btn" type="button" data-more-group="${esc(g.id)}">${showAll ? '收起' : `展开全部 (${items.length})`}</button>` : '');

      const addBtnHtml = (isReadonly() || g.isPinnedGroup)
        ? ''
        : `<button class="proj-add-btn" type="button" data-new-project="${esc(g.id)}" title="在此项目新建会话" aria-label="在 ${esc(g.name)} 新建会话">` +
          `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>` +
          `</button>`;

      return `<section class="proj-group${g.isPinnedGroup ? ' is-pinned-group' : ''}${isCollapsed ? ' is-collapsed' : ''}" data-project-group="${esc(g.id)}">` +
        `<div class="proj-group-row">` +
        `<button class="proj-group-header" type="button" data-toggle-group="${esc(g.id)}" aria-expanded="${String(!isCollapsed)}">` +
        `<svg class="proj-group-caret" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4.5L10 8L6 11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
        `<span class="proj-group-name">${esc(g.name)}</span>` +
        `<span class="proj-group-count">${items.length}</span>` +
        `</button>` +
        addBtnHtml +
        `</div>` +
        `<div class="proj-group-list">${rowsHtml}</div>` +
        `</section>`;
    }).join('');
  }

  async function toggleThreadPin(tid, wantPinned) {
    if (!tid || isReadonly()) return;
    const item = S.threads.find(t => t.id === tid);
    const prevPinned = item ? Boolean(item.pinned) : false;
    if (item) {
      item.pinned = Boolean(wantPinned);
      renderProjectTree();
    }
    try {
      const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/pin`), { pinned: Boolean(wantPinned) });
      const actual = res && typeof res.pinned === 'boolean' ? res.pinned : Boolean(wantPinned);
      if (item) item.pinned = actual;
      if (S.thread && S.thread.id === tid) S.thread.pinned = actual;
      renderProjectTree();
      showToast(actual ? '已置顶会话（与桌面端同步）' : '已取消置顶', 'ok');
    } catch (err) {
      if (item) {
        item.pinned = prevPinned;
        renderProjectTree();
      }
      showToast(err.message || '置顶操作失败', 'error');
    }
  }
  function saveCurrentDraft() {
    if (!S.threadId) return;
    const inp = $('composer-input');
    const text = inp ? inp.value : '';
    if (!text && !S.attachments.length && !S.btwRefs.length) {
      S.drafts.delete(S.threadId);
    } else {
      S.drafts.set(S.threadId, {
        text,
        images: [...S.attachments],
        btwRefs: S.btwRefs.map(r => Object.assign({}, r)),
      });
    }
  }

  function restoreDraft(id) {
    const d = id ? S.drafts.get(id) : null;
    const inp = $('composer-input');
    if (inp) inp.value = (d && d.text) || '';
    S.attachments = (d && Array.isArray(d.images)) ? [...d.images] : [];
    S.btwRefs = (d && Array.isArray(d.btwRefs)) ? d.btwRefs.map(r => Object.assign({}, r)) : [];
    autoGrowInput();
    renderBtwReferences();
    renderAttachments();
    syncComposerState();
  }

  function closeWs() {
    S.wsGen += 1;
    clearTimeout(S.wsRetryTimer);
    S.wsRetryTimer = null;
    clearTimeout(S.earlierFallbackTimer);
    S.earlierFallbackTimer = null;
    if (S.ws) {
      try { S.ws.onopen = S.ws.onmessage = S.ws.onerror = S.ws.onclose = null; S.ws.close(); } catch {}
      S.ws = null;
    }
  }

  async function fetchThreadHttp(id, opts = {}) {
    if (!id || !S.authed) return null;
    const params = new URLSearchParams();
    params.set('tailSteps', String(opts.tailSteps || S.tailSteps));
    params.set('compact', '1');
    if (opts.beforeStep !== undefined && opts.beforeStep !== null) {
      params.set('beforeStep', String(opts.beforeStep));
    }
    try {
      const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(id)}?${params.toString()}`));
      if (S.threadId !== id) return null;
      if (res && res.thread) applyThreadSnapshot(res.thread);
      return res && res.thread;
    } catch (err) {
      if (err.status === 410) {
        S.threadCache.delete(id);
        closeWs();
        if (recoverFromUnavailableThread(id)) return null;
        updateSwarmTopbar(null);
        updateStatusBadge('disconnected', err.message || '会话已不存在');
        const stream = $('timeline-stream');
        if (stream && !S.thread) {
          stream.innerHTML = `<div class="timeline-empty"><h3>会话不可用</h3><p>${esc(err.message || '该会话已不存在或已被清理')}</p></div>`;
        }
        return null;
      }
      if (!opts.silent && err.status !== 401) showToast(err.message || '读取会话失败', 'error');
      return null;
    }
  }

  function connectWs(id) {
    closeWs();
    if (!id || !S.authed || S.bgSuspended) return;
    const gen = S.wsGen;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const tk = getToken();
    const qs = `tailSteps=${encodeURIComponent(S.tailSteps)}${tk ? `&t=${encodeURIComponent(tk)}` : ''}`;
    const url = `${proto}://${location.host}${withBase(`/api/v2/events/${encodeURIComponent(id)}?${qs}`)}`;

    let gotSnapshot = false;
    let intentional = false;
    updateStatusBadge('connecting');

    let ws;
    try { ws = new WebSocket(url); } catch {
      fetchThreadHttp(id);
      return;
    }
    S.ws = ws;

    ws.onopen = () => {
      if (gen !== S.wsGen || S.threadId !== id) { try { ws.close(); } catch {} return; }
      S.wsRetryMs = WS_BASE_DELAY_MS;
      updateStatusBadge(S.thread && S.thread.running ? 'running' : 'connected');
    };

    ws.onmessage = ev => {
      if (gen !== S.wsGen || S.threadId !== id) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'snapshot' && msg.thread) {
        gotSnapshot = true;
        S.wsRetryMs = WS_BASE_DELAY_MS;
        applyThreadSnapshot(msg.thread);
      } else if (msg.type === 'patch' && msg.patch) {
        S.wsRetryMs = WS_BASE_DELAY_MS;
        applyThreadPatch(msg.patch);
      } else if (msg.type === 'delta') {
        gotSnapshot = true;
        S.wsRetryMs = WS_BASE_DELAY_MS;
        applyThreadDelta(msg);
      } else if (msg.type === 'disconnected') {
        intentional = true;
        closeWs();
        if (recoverFromUnavailableThread(id)) return;
        updateStatusBadge('disconnected', msg.message || '会话已断开');
        showToast(msg.message || '会话连接已断开', 'warn');
      }
    };

    ws.onerror = () => {
      if (S.bgSuspended || gen !== S.wsGen || S.threadId !== id) return;
      if (!gotSnapshot) fetchThreadHttp(id, { silent: true });
    };

    ws.onclose = () => {
      if (intentional || S.bgSuspended || gen !== S.wsGen || S.threadId !== id || !S.authed) return;
      updateStatusBadge('disconnected', '连接中断，正在重连');
      const delay = S.wsRetryMs;
      S.wsRetryMs = Math.min(WS_MAX_DELAY_MS, Math.round(S.wsRetryMs * 1.7));
      S.wsRetryTimer = setTimeout(() => {
        if (!S.bgSuspended && gen === S.wsGen && S.threadId === id && S.authed) connectWs(id);
      }, delay);
    };
  }
  function stashCurrentThreadToCache() {
    if (!S.threadId || !S.thread || S.thread.id !== S.threadId) return;
    const stream = $('timeline-stream');
    if (!stream || !stream.firstChild || stream.querySelector(':scope > .timeline-empty')) return;
    const scroller = $('main-scroll');
    const scrollTop = scroller ? scroller.scrollTop : 0;
    S.threadCache.delete(S.threadId);
    S.threadCache.set(S.threadId, {
      id: S.threadId,
      thread: S.thread,
      expandedIds: new Set(S.expandedIds),
      resolvedFiles: new Map(S.resolvedFiles),
      tailSteps: S.tailSteps,
      scrollTop,
      autoStick: S.autoStick,
      lastServerSettingsSig: S.lastServerSettingsSig,
    });
    while (S.threadCache.size > MAX_THREAD_CACHE) {
      const oldest = S.threadCache.keys().next().value;
      if (oldest === undefined) break;
      S.threadCache.delete(oldest);
    }
  }

  function takeThreadFromCache(id) {
    const entry = S.threadCache.get(id) || null;
    if (entry) S.threadCache.delete(id);
    return entry;
  }

  function restoreCachedThread(cached) {
    S.thread = cached.thread;
    S.renderedTurnSigs = new Map();
    S.mainTurnWindowStart = null;
    S.mainWindowClippedTail = 0;
    S.inspectorTabSig = '';
    S.expandedIds = new Set(cached.expandedIds || []);
    S.resolvedFiles = new Map(cached.resolvedFiles || []);
    S.tailSteps = cached.tailSteps;
    // 重新进入会话默认展示最新底部消息，避免沿用历史位置造成“进入不是最新”
    S.autoStick = true;
    S.lastUserScrollInputAt = 0;
    S.lastUserScrollUpAt = 0;
    S.lastServerSettingsSig = cached.lastServerSettingsSig;
    if (S.thread.model) S.settings.model = S.thread.model;
    if (S.thread.effort !== undefined && S.thread.effort !== null) S.settings.effort = S.thread.effort;
    if (S.thread.permissionMode) S.settings.permissionMode = S.thread.permissionMode;
    syncSettingsUi();

    const stream = $('timeline-stream');
    if (stream) stream.textContent = '';
    updateHeaderCrumbs(S.thread);
    updateSwarmTopbar(S.thread);
    renderBtwBar(S.thread);
    renderQueuedBar(S.thread);
    updateBgTasksBar(S.thread);
    updateLiveStatusBar(S.thread);
    syncComposerState();
    renderHistoryBar(S.thread);
    renderInteractionDock(S.thread);
    renderTimeline(S.thread);
    if (S.inspectorOpen) renderInspector();
    scrollToBottom(false);
  }

  function openThread(id, opts = {}) {
    if (!id) return;
    const isNew = S.threadId !== id;
    if (isNew) {
      closeSlashMenu();
      setMobileMoreOpen(false);
      cancelVoiceRecording({ silent: true });
      saveCurrentDraft();
      if (!opts.keepContent) stashCurrentThreadToCache();
      clearTimeout(S.earlierFallbackTimer);
      S.earlierFallbackTimer = null;
      S.resolvingPaths.clear();
      S.resolvingNodes.clear();
      S.loadingEarlier = false;
      S.pendingScrollAnchor = null;
      S.mainTurnWindowStart = null;
      S.mainWindowClippedTail = 0;
      S.inspectorTabSig = '';
      clearAllSubagentState();
      S.activeSideQuestionId = null;
      S.sideQuestionThreads.clear();
      S.sideQuestionErrors.clear();
      S.sideQuestionFallbackTitles.clear();
      stopSideQuestionPoll();
      S.ptPopoverKind = '';
      S.ptPopoverTab = 'main';
      S.ptMoreStatsOpen = false;
      S.ptSettingsOpen = false;
      S.ptTrailOpen = false;
      stopPtTicker();
    }
    S.threadId = id;
    S.restoringThreadId = opts.isRestore ? id : '';
    persistActiveThreadId(id);
    if (isNew) restoreDraft(id);
    if (isSidebarDrawerLayout()) setSidebarOpen(false);
    renderProjectTree();

    if (isNew && !opts.keepContent) {
      const cached = !opts.forceReload ? takeThreadFromCache(id) : null;
      if (cached) {
        restoreCachedThread(cached);
      } else {
        S.expandedIds.clear();
        S.resolvedFiles.clear();
        S.renderedTurnSigs.clear();
        S.mainTurnWindowStart = null;
        S.mainWindowClippedTail = 0;
        S.tailSteps = 600;
        S.autoStick = true;
        S.lastUserScrollInputAt = 0;
        S.lastUserScrollUpAt = 0;
        S.lastMainScrollTop = 0;
        S.thread = null;
        S.lastServerSettingsSig = undefined;
        const stream = $('timeline-stream');
        if (stream) stream.innerHTML = '<div class="timeline-empty"><h3>正在加载会话轨迹</h3><p>同步步进记录与时间轴…</p></div>';
        renderHistoryBar(null);
        setVisible($('interaction-dock'), false);
        renderBtwBar(null);
        renderQueuedBar(null);
        S.bgTasksExpanded = false;
        updateBgTasksBar(null);
        updateLiveStatusBar(null);
        updatePowertoolsUi(null);
        const preview = S.threads.find(t => t.id === id) || null;
        updateHeaderCrumbs(preview);
        updateSwarmTopbar(null, { keepOpenPending: true });
      }
    }
    if (isNew || opts.forceReload || !S.ws || S.ws.readyState !== WebSocket.OPEN) {
      connectWs(id);
    }
    if (isNew && !isReadonly()) {
      loadSlashCommands({ silent: true, threadId: id });
    }
  }

  function normalizeRange(range) {
    if (!range || typeof range !== 'object') return range || null;
    const loadedFrom = Number(range.loadedFrom || 0);
    const loadedTo = Number(range.loadedTo || 0);
    const totalSteps = Number(range.totalSteps != null ? range.totalSteps : loadedTo);
    const more = (typeof range.hasMore === 'boolean' || typeof range.hasEarlier === 'boolean')
      ? Boolean(range.hasMore || range.hasEarlier)
      : loadedFrom > 0;
    return Object.assign({}, range, {
      loadedFrom,
      loadedTo,
      totalSteps,
      hasEarlier: more,
      hasMore: more,
    });
  }

  function syncThreadHeaderAndControls(thread, isFirstForThread) {
    const srvSig = `${thread.model || ''}|${thread.effort || ''}|${thread.permissionMode || ''}`;
    if (isFirstForThread || (S.lastServerSettingsSig !== undefined && S.lastServerSettingsSig !== srvSig)) {
      if (thread.model) S.settings.model = thread.model;
      if (thread.effort !== undefined && thread.effort !== null) S.settings.effort = thread.effort;
      if (thread.permissionMode) S.settings.permissionMode = thread.permissionMode;
      syncSettingsUi();
      syncVoiceEngineUi();
      if (getVoiceEnginePref() === 'doubao' && isAiHubEmbed()) loadDoubaoQuota();
    }
    S.lastServerSettingsSig = srvSig;

    const visiblePending = getVisiblePendingInteractions(thread);
    const pendingCnt = visiblePending.length;
    const activeBgs = Array.isArray(thread.backgroundTasks) ? thread.backgroundTasks.filter(b => b && !b.isDaemon) : [];
    if (pendingCnt > 0) {
      const hasNative = visiblePending.some(it => it && it.mode !== 'reply');
      updateStatusBadge('waiting', hasNative ? `等待操作确认 (${pendingCnt})` : `待选择选项 (${pendingCnt})`);
    } else if (thread.running) {
      updateStatusBadge('running');
    } else if (activeBgs.length > 0) {
      const cmdTask = activeBgs.find(b => b.kind === 'command');
      const lead = cmdTask || activeBgs[0];
      const bgDetail = lead && lead.title
        ? `${cmdTask ? '后台命令' : '后台任务'}：${lead.title}${activeBgs.length > 1 ? `（共 ${activeBgs.length} 项）` : ''}`
        : `后台任务运行中 (${activeBgs.length})`;
      updateStatusBadge('background', bgDetail);
    } else {
      updateStatusBadge('connected');
    }
    updateHeaderCrumbs(thread);
    updateSwarmTopbar(thread);
    renderBtwBar(thread);
    renderQueuedBar(thread);
    updateBgTasksBar(thread);
    updateLiveStatusBar(thread);
    updatePowertoolsUi(thread);
    syncComposerState();
    renderInteractionDock(thread);
  }

  function syncThreadInspectorAndSidebar(thread) {
    syncInspectorTabs();
    updatePowertoolsUi(thread);
    if (S.inspectorOpen) {
      if (S.inspectorTab === 'subagents' && S.activeSubagentId) {
        const subId = S.activeSubagentId;
        const subMeta = (thread.subagents || []).find(s => s.id === subId);
        const curSub = S.subagentThreads.get(subId) || null;
        const body = $('inspector-body');
        const wrap = body && body.querySelector('.insp-subagents.is-detail');
        if (wrap && wrap.dataset.subagentId === subId && SR().syncSubagentDetailHeader) {
          SR().syncSubagentDetailHeader(wrap, thread, subId, curSub, S.subagentErrors.get(subId) || '');
        }
        const metaRunning = Boolean(subMeta && subMeta.status === 'running');
        if (metaRunning) {
          if (!S.subagentErrors.has(subId)) {
            if (!S.subagentTimer && !S.bgSuspended) startSubagentPoll(subId);
            if (!S.subagentInFlight.has(subId) && !curSub) {
              fetchSubagentThread(subId, { silent: true });
            }
          }
        } else if (curSub && curSub.running && !S.subagentInFlight.has(subId) && !S.subagentErrors.has(subId)) {
          fetchSubagentThread(subId, { silent: true });
        }
      } else if (S.inspectorTab === 'btw' && S.activeSideQuestionId) {
        const sqMeta = (thread.sideQuestions || []).find(x => x.id === S.activeSideQuestionId);
        if (sqMeta && sqMeta.running && !S.sideQuestionErrors.has(S.activeSideQuestionId)) {
          fetchSideQuestionThread(S.activeSideQuestionId, { silent: true });
          if (!S.sideQuestionTimer && !S.bgSuspended) startSideQuestionPoll(S.activeSideQuestionId);
        }
      } else {
        renderInspector();
      }
    }

    const row = S.threads.find(t => t.id === thread.id);
    if (row) {
      const nextRunning = Boolean(thread.running);
      const nextRunSubs = Number.isFinite(Number(thread.runningSubagentCount))
        ? Number(thread.runningSubagentCount)
        : (Array.isArray(thread.subagents) ? thread.subagents.filter(s => s.status === 'running').length : (row.runningSubagentCount || 0));
      const nextTotalSubs = Array.isArray(thread.subagents) ? thread.subagents.length : (row.subagentCount || 0);
      const activeBgs = Array.isArray(thread.backgroundTasks) ? thread.backgroundTasks.filter(b => b && !b.isDaemon) : null;
      const nextBgCount = activeBgs ? activeBgs.length : (Number(row.backgroundTaskCount) || 0);
      const leadBg = activeBgs && activeBgs.length ? (activeBgs.find(b => b.kind === 'command') || activeBgs[0]) : null;
      const nextBgKind = activeBgs ? (leadBg ? (leadBg.kind || 'command') : '') : (row.backgroundTaskKind || '');
      const nextBgTitle = activeBgs ? (leadBg ? (leadBg.title || '') : '') : (row.backgroundTaskTitle || '');
      if (
        row.running !== nextRunning
        || row.title !== thread.title
        || (row.runningSubagentCount || 0) !== nextRunSubs
        || (row.subagentCount || 0) !== nextTotalSubs
        || (row.backgroundTaskCount || 0) !== nextBgCount
        || (row.backgroundTaskKind || '') !== nextBgKind
      ) {
        row.running = nextRunning;
        row.runningSubagentCount = nextRunSubs;
        row.subagentCount = nextTotalSubs;
        row.backgroundTaskCount = nextBgCount;
        row.backgroundTaskKind = nextBgKind;
        row.backgroundTaskTitle = nextBgTitle;
        if (thread.title) row.title = thread.title;
        renderProjectTree();
      }
    }
  }

  function applyThreadPatch(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (!S.thread) {
      if (S.threadId) fetchThreadHttp(S.threadId, { silent: true });
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'id' || k === 'turns' || k === 'range') continue;
      if (v !== undefined) S.thread[k] = v;
    }
    syncThreadHeaderAndControls(S.thread, false);
    syncThreadInspectorAndSidebar(S.thread);
  }

  function applyThreadDelta(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (!S.thread) {
      if (S.threadId) fetchThreadHttp(S.threadId, { silent: true });
      return;
    }
    if (msg.meta && typeof msg.meta === 'object') {
      for (const [k, v] of Object.entries(msg.meta)) {
        if (k === 'id' || k === 'turns' || k === 'range') continue;
        if (v !== undefined) S.thread[k] = v;
      }
    }
    if (msg.range && typeof msg.range === 'object') {
      S.thread.range = normalizeRange(msg.range);
    }
    const prevTurns = Array.isArray(S.thread.turns) ? S.thread.turns : [];
    const turnMap = new Map();
    for (const t of prevTurns) {
      if (t && t.id) turnMap.set(t.id, t);
    }
    const changed = Array.isArray(msg.changedTurns) ? msg.changedTurns : [];
    for (const ct of changed) {
      if (ct && ct.id) turnMap.set(ct.id, ct);
    }
    if (Array.isArray(msg.turnOrder)) {
      const nextTurns = [];
      let missing = false;
      for (const tid of msg.turnOrder) {
        const hit = turnMap.get(tid);
        if (hit) nextTurns.push(hit);
        else missing = true;
      }
      if (missing) {
        if (S.threadId) fetchThreadHttp(S.threadId, { silent: true });
        return;
      }
      let outOfOrder = false;
      for (let i = 1; i < nextTurns.length; i++) {
        const prevT = nextTurns[i - 1];
        const curT = nextTurns[i];
        const pf = Number(prevT.firstStepIndex);
        const pl = Number(prevT.lastStepIndex);
        const cf = Number(curT.firstStepIndex);
        if ((Number.isFinite(pf) && Number.isFinite(cf) && cf <= pf)
          || (Number.isFinite(pl) && Number.isFinite(cf) && cf <= pl)) {
          outOfOrder = true;
          break;
        }
      }
      if (outOfOrder) {
        if (S.threadId) fetchThreadHttp(S.threadId, { silent: true });
        return;
      }
      S.thread.turns = nextTurns;
    } else if (changed.length) {
      S.thread.turns = Array.from(turnMap.values()).sort((a, b) => Number(a.firstStepIndex || 0) - Number(b.firstStepIndex || 0));
    }
    applyThreadSnapshot(S.thread);
  }

  function applyThreadSnapshot(thread) {
    if (!thread || (S.threadId && thread.id && thread.id !== S.threadId)) return;
    if (thread.id && thread.id === S.restoringThreadId) {
      S.restoringThreadId = '';
    }
    const prevId = S.thread && S.thread.id;
    const isFirstForThread = !prevId || prevId !== thread.id;
    if (thread.range) thread.range = normalizeRange(thread.range);
    S.thread = thread;
    if (thread.range && Number.isFinite(thread.range.loadedTo) && Number.isFinite(thread.range.loadedFrom)) {
      S.tailSteps = Math.max(S.tailSteps, thread.range.loadedTo - thread.range.loadedFrom);
    }

    const wasLoadingEarlier = S.loadingEarlier;
    if (wasLoadingEarlier) {
      S.mainTurnWindowStart = 0;
    }
    syncThreadHeaderAndControls(thread, isFirstForThread);
    renderHistoryBar(thread);
    renderTimeline(thread);
    syncThreadInspectorAndSidebar(thread);

    if (wasLoadingEarlier) {
      S.loadingEarlier = false;
      clearTimeout(S.earlierFallbackTimer);
      S.earlierFallbackTimer = null;
      renderHistoryBar(thread);
    }
  }

  function turnRenderSig(turn, opts = {}) {
    const u = turn.user;
    const sqQuotesSig = (u && Array.isArray(u.sideQuestionQuotes))
      ? u.sideQuestionQuotes.map(q => `${(q && q.conversationId) || ''}:${((q && q.title) || '').length}`).join(',')
      : '';
    const uSig = u ? `${(u.text || '').length}:${(u.attachments || []).length}:${(u.fileComments || []).length}:${sqQuotesSig}` : '0';
    const blocks = (turn.blocks || []).map(b => {
      if (b.type === 'workGroup') {
        const stepsSig = (b.steps || []).map(st =>
          `${st.id}:${st.status}:${(st.title || '').length}:${(st.output || '').length}:${(st.diff || '').length}:${st.outputTruncated ? 1 : 0}:${st.diffTruncated ? 1 : 0}:${st.detailTruncated ? 1 : 0}`
        ).join(',');
        return `wg:${b.id}:${b.running ? 1 : 0}:[${stepsSig}]`;
      }
      if (b.type === 'plan') {
        return `pl:${b.id}:${b.done}/${b.total}:${(b.steps || []).map(x => x.status).join(',')}`;
      }
      if (b.type === 'assistant') {
        return `as:${b.id}:${(b.markdown || '').length}:${b.completedAt || ''}`;
      }
      return `${b.type}:${b.id}:${b.stepIndex}:${b.message || b.filePath || ''}`;
    }).join('|');
    const fc = turn.fileChanges ? `${turn.fileChanges.fileCount}:${turn.fileChanges.additions}:${turn.fileChanges.deletions}` : '0';
    const expAll = opts.expandAll !== undefined ? (opts.expandAll ? 1 : 0) : (S.expandAll ? 1 : 0);
    const tm = opts.turnMeta;
    const ptSet = opts.powertoolsSettings;
    const tmSig = (tm && (!ptSet || ptSet.turnMeta !== false))
      ? `|pt:${tm.shortModel || ''}:${tm.cacheHitPercent ?? ''}:${tm.totalInputTokens || 0}:${tm.outputTokens || 0}:${tm.costUsd ?? ''}:${ptSet ? ptSet.currency + ':' + ptSet.tokenUnit : ''}`
      : '';
    return `${uSig}:${turn.status}:${turn.lastStepIndex}:${turn.completedAt || ''}:${fc}:${expAll}:${blocks}${tmSig}`;
  }

  function updateTurnDurationSafe(turnEl, turn) {
    if (!turnEl || !turn) return;
    if (typeof SR().updateTurnDurationInPlace === 'function') {
      SR().updateTurnDurationInPlace(turnEl, turn);
      return;
    }
    const fmt = SR().formatDuration;
    if (!fmt) return;
    const turnDurEl = turnEl.querySelector('[data-dur-target="turn"]');
    if (turnDurEl && turn.durationMs > 0) {
      const txt = `· 回合耗时 ${fmt(turn.durationMs)}`;
      if (turnDurEl.textContent !== txt) turnDurEl.textContent = txt;
    }
    const wgNodes = turnEl.querySelectorAll('.wg-block[data-block-id]');
    if (!wgNodes.length) return;
    const wgById = new Map();
    for (const b of (turn.blocks || [])) {
      if (b && b.type === 'workGroup' && b.id) wgById.set(b.id, b);
    }
    wgNodes.forEach(wgEl => {
      const b = wgById.get(wgEl.dataset.blockId);
      if (!b) return;
      const durEl = wgEl.querySelector('[data-dur-target="wg"]');
      if (durEl) {
        const ms = b.durationMs || b.thinkingMs || 0;
        const txt = ms > 0 ? fmt(ms) : '';
        if (durEl.textContent !== txt) durEl.textContent = txt;
      }
    });
  }
  function handleOpenLightbox(images, startIndex = 0) {
    if (!SR().openLightbox) return;
    const rawList = Array.isArray(images)
      ? images
      : (typeof images === 'string' ? [{ url: images, fullUrl: images }] : (images ? [images] : []));
    const list = rawList.map(item => {
      if (!item) return null;
      if (typeof item === 'string') return apiUrl(item);
      const copy = Object.assign({}, item);
      if (copy.url) copy.url = apiUrl(copy.url);
      if (copy.src) copy.src = apiUrl(copy.src);
      if (copy.fullUrl) copy.fullUrl = apiUrl(copy.fullUrl);
      if (copy.thumbUrl) copy.thumbUrl = apiUrl(copy.thumbUrl);
      return copy;
    }).filter(Boolean);
    if (!list.length) return;
    SR().openLightbox(list, startIndex || 0);
  }

  function handleOpenDiff(arg1, arg2, arg3) {
    let files = [];
    let initialPath = '';
    if (Array.isArray(arg1)) {
      files = arg1;
      initialPath = typeof arg2 === 'string' ? arg2 : '';
    } else if (arg1 && Array.isArray(arg1.files)) {
      files = arg1.files;
      initialPath = typeof arg2 === 'string' ? arg2 : '';
    } else if (arg1 && typeof arg1 === 'object' && arg1.path) {
      files = [arg1];
      initialPath = arg1.path;
    } else if (typeof arg1 === 'string') {
      initialPath = arg1;
      files = (S.thread && Array.isArray(S.thread.allFileChanges)) ? S.thread.allFileChanges : [];
    } else {
      files = (S.thread && Array.isArray(S.thread.allFileChanges)) ? S.thread.allFileChanges : [];
    }
    if (!files.length && S.thread && Array.isArray(S.thread.turns)) {
      for (const t of S.thread.turns) {
        if (t.fileChanges && Array.isArray(t.fileChanges.files)) files.push(...t.fileChanges.files);
      }
    }
    let diffOpts = {};
    if (arg3 && typeof arg3 === 'object') {
      diffOpts = Object.assign({}, arg3);
    } else if (typeof arg3 === 'string' && arg3) {
      diffOpts = { onLoadStepDetail: stepIndex => loadStepDetail(arg3, stepIndex) };
    }
    if (typeof diffOpts.onLoadStepDetail !== 'function') {
      const cid = (S.thread && S.thread.id) || S.threadId;
      diffOpts.onLoadStepDetail = stepIndex => loadStepDetail(cid, stepIndex);
    }
    openDiffModal(files, initialPath, diffOpts);
  }

  function buildRenderCtx(overrides) {
    const cid = (S.thread && S.thread.id) || S.threadId;
    const base = {
      basePath: BASE,
      expandedIds: S.expandedIds,
      expandAll: S.expandAll,
      resolvedFiles: S.resolvedFiles,
      onOpenLightbox: handleOpenLightbox,
      onOpenDiff: handleOpenDiff,
      onOpenSubagent: subId => openSubagentInInspector(subId),
      onOpenSideQuestion: (sideId, quote) => openSideQuestionFromQuote(sideId, quote),
      onLoadStepDetail: stepIndex => loadStepDetail(cid, stepIndex),
      onDomHydrated: rootEl => collectAndResolveFiles(rootEl),
    };
    return overrides ? Object.assign(base, overrides) : base;
  }

  function renderTurnNode(turn, ctxOverride) {
    const ctx = ctxOverride || buildRenderCtx();
    let res = SR().renderTurn ? SR().renderTurn(turn, ctx) : null;
    let el = null;
    if (res instanceof Element) {
      el = res;
    } else if (res instanceof DocumentFragment) {
      el = document.createElement('div');
      el.className = 'turn-wrap';
      el.appendChild(res);
    } else if (typeof res === 'string') {
      const tpl = document.createElement('template');
      tpl.innerHTML = res.trim();
      if (tpl.content.childElementCount === 1) {
        el = tpl.content.firstElementChild;
      } else {
        el = document.createElement('div');
        el.className = 'turn-wrap';
        el.appendChild(tpl.content);
      }
    } else {
      el = document.createElement('div');
      el.className = 'turn-wrap';
    }
    el.dataset.turnId = turn.id;
    if (turn.firstStepIndex !== undefined) el.dataset.firstStep = String(turn.firstStepIndex);
    return el;
  }

  function renderTimeline(thread) {
    const stream = $('timeline-stream');
    const scroller = $('main-scroll');
    if (!stream) return;
    const allTurns = Array.isArray(thread && thread.turns) ? thread.turns : [];

    if (!allTurns.length) {
      S.renderedTurnSigs.clear();
      S.mainTurnWindowStart = null;
      S.mainWindowClippedTail = 0;
      stream.innerHTML = '<div class="timeline-empty"><h3>暂无消息</h3><p>在下方输入指令以开始对话</p></div>';
      syncScrollUi();
      return;
    }

    const empty = stream.querySelector(':scope > .timeline-empty');
    if (empty) empty.remove();

    let windowStart = 0;
    if (allTurns.length > MAX_MAIN_TURNS) {
      if (S.autoStick || S.mainTurnWindowStart === null) {
        windowStart = allTurns.length - MAX_MAIN_TURNS;
      } else {
        windowStart = Math.max(0, Math.min(S.mainTurnWindowStart, allTurns.length - MAX_MAIN_TURNS));
      }
    }
    S.mainTurnWindowStart = windowStart;
    const turns = allTurns.length > MAX_MAIN_TURNS
      ? allTurns.slice(windowStart, windowStart + MAX_MAIN_TURNS)
      : allTurns;
    S.mainWindowClippedTail = Math.max(0, allTurns.length - (windowStart + turns.length));

    const existingMap = new Map();
    for (const child of Array.from(stream.children)) {
      if (child.dataset && child.dataset.turnId) existingMap.set(child.dataset.turnId, child);
    }

    const wantedIds = new Set(turns.map(t => t.id));
    for (const [tid, node] of existingMap.entries()) {
      if (!wantedIds.has(tid)) {
        node.remove();
        existingMap.delete(tid);
        S.renderedTurnSigs.delete(tid);
      }
    }

    const newlyMounted = [];
    const ptSettings = thread && thread.powertools && thread.powertools.available ? thread.powertools.settings : null;
    const baseCtx = buildRenderCtx({ powertoolsSettings: ptSettings });
    turns.forEach((turn, idx) => {
      const turnMeta = findTurnPowertoolsMeta(thread, turn);
      const sig = turnRenderSig(turn, { turnMeta, powertoolsSettings: ptSettings });
      const oldNode = existingMap.get(turn.id);
      const oldSig = S.renderedTurnSigs.get(turn.id);
      let node = oldNode;
      if (!oldNode || oldSig !== sig) {
        node = renderTurnNode(turn, turnMeta ? Object.assign({}, baseCtx, { turnMeta }) : baseCtx);
        S.renderedTurnSigs.set(turn.id, sig);
        if (oldNode) oldNode.replaceWith(node);
        newlyMounted.push(node);
      } else {
        updateTurnDurationSafe(oldNode, turn);
      }
      const curAtIdx = stream.children[idx];
      if (curAtIdx !== node) {
        stream.insertBefore(node, curAtIdx || null);
      }
    });

    let tailBar = stream.querySelector(':scope > .timeline-tail-bar');
    if (S.mainWindowClippedTail > 0) {
      if (!tailBar) {
        tailBar = document.createElement('div');
        tailBar.className = 'history-bar timeline-tail-bar';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'history-load-btn';
        btn.addEventListener('click', () => {
          S.autoStick = true;
          S.mainTurnWindowStart = null;
          if (S.thread) {
            renderTimeline(S.thread);
            renderHistoryBar(S.thread);
          }
        });
        tailBar.appendChild(btn);
        stream.appendChild(tailBar);
      } else if (stream.lastElementChild !== tailBar) {
        stream.appendChild(tailBar);
      }
      const btn = tailBar.querySelector('.history-load-btn');
      if (btn) btn.textContent = `返回最新对话（下方还有 ${S.mainWindowClippedTail} 个回合）`;
    } else if (tailBar) {
      tailBar.remove();
    }

    if (S.pendingScrollAnchor && scroller) {
      const anc = S.pendingScrollAnchor;
      S.pendingScrollAnchor = null;
      const target = anc.id ? stream.querySelector(`[data-turn-id="${CSS.escape(anc.id)}"]`) : null;
      S.isAutoScrolling = true;
      if (target) {
        const scRect = scroller.getBoundingClientRect();
        const tgRect = target.getBoundingClientRect();
        const curOffset = tgRect.top - scRect.top;
        scroller.scrollTop += (curOffset - anc.offsetTop);
      } else {
        scroller.scrollTop = anc.prevScrollTop + (scroller.scrollHeight - anc.prevScrollHeight);
      }
      requestAnimationFrame(() => { S.isAutoScrolling = false; syncScrollUi(); });
    } else if (S.autoStick && scroller) {
      scrollToBottom(false);
    } else {
      syncScrollUi();
    }

    for (const node of newlyMounted) {
      collectAndResolveFiles(node);
    }
  }
  function cancelMainAutoScrollProtect() {
    if (S.scrollProtectTimer) {
      clearTimeout(S.scrollProtectTimer);
      S.scrollProtectTimer = null;
    }
    S.isAutoScrolling = false;
  }

  function scrollToBottom(smooth = false) {
    const scroller = $('main-scroll');
    if (!scroller) return;
    if (S.scrollProtectTimer) {
      clearTimeout(S.scrollProtectTimer);
      S.scrollProtectTimer = null;
    }
    S.isAutoScrolling = true;
    if (smooth && scroller.scrollTo) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      S.scrollProtectTimer = setTimeout(() => {
        S.scrollProtectTimer = null;
        if (S.isAutoScrolling && S.autoStick && scroller.isConnected) {
          scroller.scrollTop = scroller.scrollHeight;
        }
        S.lastMainScrollTop = scroller.scrollTop;
        S.isAutoScrolling = false;
        syncScrollUi();
      }, 360);
    } else {
      scroller.scrollTop = scroller.scrollHeight;
      S.lastMainScrollTop = scroller.scrollTop;
      requestAnimationFrame(() => {
        if (S.isAutoScrolling && S.autoStick && scroller.isConnected) {
          scroller.scrollTop = scroller.scrollHeight;
        }
        S.lastMainScrollTop = scroller.scrollTop;
        S.isAutoScrolling = false;
        syncScrollUi();
      });
    }
  }

  let lastJumpBtnShow = null;
  function syncScrollUi(metrics) {
    const scroller = $('main-scroll');
    const jumpBtn = $('jump-bottom');
    if (!scroller || !jumpBtn) return;
    const sh = metrics ? metrics.sh : scroller.scrollHeight;
    const ch = metrics ? metrics.ch : scroller.clientHeight;
    const dist = metrics ? metrics.dist : (sh - scroller.scrollTop - ch);
    const show = S.mainWindowClippedTail > 0 || (!S.autoStick && dist >= SCROLL_STICK_PX && sh > ch + 80);
    if (lastJumpBtnShow === show) return;
    lastJumpBtnShow = show;
    setVisible(jumpBtn, show);
    jumpBtn.classList.toggle('is-visible', show);
  }

  function renderHistoryBar(thread) {
    const bar = $('history-bar');
    if (!bar) return;
    const range = thread && thread.range;
    const clippedHead = Number(S.mainTurnWindowStart || 0);
    const hasServerEarlier = Boolean(range && (range.hasEarlier || range.hasMore));
    if (!hasServerEarlier && clippedHead <= 0) {
      if (bar.dataset.renderSig === '' && bar.hidden) return;
      bar.dataset.renderSig = '';
      bar.innerHTML = '';
      setVisible(bar, false);
      return;
    }
    const loadedFrom = Number((range && range.loadedFrom) || 0);
    const loadedTo = Number((range && range.loadedTo) || 0);
    const total = Number((range && range.totalSteps) || loadedTo);
    const sig = `${loadedFrom}:${loadedTo}:${total}:${clippedHead}:${S.loadingEarlier ? 1 : 0}`;
    if (bar.dataset.renderSig === sig && !bar.hidden) return;
    bar.dataset.renderSig = sig;
    const label = S.loadingEarlier
      ? '正在加载更早对话…'
      : (clippedHead > 0
        ? `显示更早 ${Math.min(30, clippedHead)} 个已缓存回合（窗口上方隐藏 ${clippedHead} 个）`
        : `加载更早对话（当前第 ${loadedFrom + 1}–${loadedTo} / 共 ${total} 步）`);
    bar.innerHTML = `<button class="history-load-btn" type="button"${S.loadingEarlier ? ' disabled' : ''}>${esc(label)}</button>`;
    setVisible(bar, true);
    const btn = bar.querySelector('.history-load-btn');
    if (btn) btn.onclick = () => loadEarlier();
  }

  function captureFirstVisibleAnchor() {
    const scroller = $('main-scroll');
    const stream = $('timeline-stream');
    if (!scroller || !stream) return null;
    const scRect = scroller.getBoundingClientRect();
    let anchor = null;
    for (const child of Array.from(stream.children)) {
      if (!child.dataset || !child.dataset.turnId) continue;
      const r = child.getBoundingClientRect();
      if (r.bottom > scRect.top + 4) {
        anchor = {
          id: child.dataset.turnId,
          offsetTop: r.top - scRect.top,
          prevScrollHeight: scroller.scrollHeight,
          prevScrollTop: scroller.scrollTop,
        };
        break;
      }
    }
    return anchor || {
      id: '',
      offsetTop: 0,
      prevScrollHeight: scroller.scrollHeight,
      prevScrollTop: scroller.scrollTop,
    };
  }

  async function loadEarlier() {
    if (!S.threadId || !S.thread || S.loadingEarlier) return;
    if (Number(S.mainTurnWindowStart || 0) > 0) {
      S.autoStick = false;
      S.pendingScrollAnchor = captureFirstVisibleAnchor();
      S.mainTurnWindowStart = Math.max(0, Number(S.mainTurnWindowStart) - 30);
      renderTimeline(S.thread);
      renderHistoryBar(S.thread);
      return;
    }
    const range = S.thread.range || {};
    if (!range.hasEarlier && !range.hasMore) return;
    const beforeStep = Number(range.loadedFrom || 0);
    S.autoStick = false;
    S.loadingEarlier = true;
    S.pendingScrollAnchor = captureFirstVisibleAnchor();
    renderHistoryBar(S.thread);

    const id = S.threadId;
    const wsOpen = S.ws && S.ws.readyState === WebSocket.OPEN;
    if (wsOpen) {
      try {
        S.ws.send(JSON.stringify({ type: 'loadEarlier', beforeStep }));
        clearTimeout(S.earlierFallbackTimer);
        S.earlierFallbackTimer = setTimeout(() => {
          if (S.loadingEarlier && S.threadId === id) {
            fetchThreadHttp(id, { beforeStep, tailSteps: S.tailSteps + 600 });
          }
        }, 5000);
        return;
      } catch {}
    }
    await fetchThreadHttp(id, { beforeStep, tailSteps: S.tailSteps + 600 });
  }

  function toggleExpandAll() {
    S.expandAll = !S.expandAll;
    const btn = $('btn-expand-all');
    if (btn) {
      btn.setAttribute('aria-pressed', String(S.expandAll));
      btn.classList.toggle('is-active', S.expandAll);
      btn.title = S.expandAll ? '收起全部思考与过程' : '展开全部思考与过程';
    }
    if (S.thread) {
      const anchor = captureFirstVisibleAnchor();
      if (!S.autoStick && anchor) S.pendingScrollAnchor = anchor;
      renderTimeline(S.thread);
    }
  }
  function syncExpandedIdFromDom(target, expandedSet) {
    if (!target || !(target instanceof Element)) return;
    const holder = target.closest('[data-expand-id], [data-block-id], [data-step-id], details[data-id]');
    if (!holder) return;
    const id = holder.dataset.expandId || holder.dataset.blockId || holder.dataset.stepId || holder.dataset.id;
    if (!id) return;
    const targetSet = expandedSet || S.expandedIds;
    queueMicrotask(() => {
      const open = holder.tagName === 'DETAILS'
        ? holder.open
        : (holder.classList.contains('is-open') || holder.classList.contains('open')
          || holder.classList.contains('is-expanded') || holder.getAttribute('aria-expanded') === 'true');
      if (open) targetSet.add(id);
      else targetSet.delete(id);
    });
  }

  function applyResolvedToElement(el, entry, rawPath) {
    if (!el || !entry) return;
    const downloadUrl = entry.ok && entry.file && entry.file.downloadUrl ? apiUrl(entry.file.downloadUrl) : '';
    const sig = entry.ok && entry.file ? `ok:${downloadUrl}` : `miss:${entry.unavailableReason || ''}`;
    if (el.dataset.resolvedSig === sig) return;
    el.dataset.resolvedSig = sig;
    el.classList.remove('is-pending', 'is-missing', 'is-resolved', 'is-image');

    const fallbackName = String(rawPath || '').split(/[\\/]/).pop() || '文件';
    const wantsImg = el.dataset.resolveKind === 'image';
    if (entry.ok && entry.file) {
      const f = entry.file;
      const isImg = Boolean(f.isImage || /^image\//i.test(f.mime || '') || wantsImg);
      if (isImg && downloadUrl) {
        const rawLabel = String(el.dataset.label || '').trim();
        const fileName = String(f.name || fallbackName).trim();
        const displayTitle = rawLabel || fileName;
        const wrap = document.createElement('span');
        wrap.className = 'md-inline-img-wrap';
        wrap.dataset.resolvePath = rawPath;
        wrap.dataset.resolveKind = 'image';
        wrap.dataset.resolvedSig = sig;
        if (rawLabel) wrap.dataset.label = rawLabel;
        const img = document.createElement('img');
        img.className = 'md-inline-img';
        img.src = downloadUrl;
        img.alt = displayTitle;
        img.loading = 'lazy';
        img.dataset.lightboxSrc = downloadUrl;
        img.dataset.lightboxTitle = displayTitle;
        img.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          const scope = wrap.closest('.doc-preview-md, [data-turn-id]') || $('timeline-stream');
          const all = scope ? Array.from(scope.querySelectorAll('.md-inline-img')) : [img];
          const imgs = all.map(n => ({
            url: n.dataset.lightboxSrc || n.src,
            fullUrl: n.dataset.lightboxSrc || n.src,
            name: n.dataset.lightboxTitle || n.alt || '图片',
          }));
          handleOpenLightbox(imgs, Math.max(0, all.indexOf(img)));
        });
        wrap.appendChild(img);
        if (rawLabel && rawLabel !== fileName) {
          const cap = document.createElement('span');
          cap.className = 'md-img-caption';
          cap.textContent = rawLabel;
          wrap.appendChild(cap);
        }
        el.replaceWith(wrap);
        return;
      }

      const sizeTxt = f.size ? ` (${formatBytes(f.size)})` : '';
      const previewKind = SR().getPreviewableKind ? SR().getPreviewableKind(f.name || rawPath, f.mime) : '';
      const lineAnchor = el.dataset.lineAnchor || '';
      if (previewKind && downloadUrl) {
        const previewUrl = f.previewUrl ? apiUrl(f.previewUrl) : '';
        const applyPreviewAttrs = (node) => {
          node.href = previewUrl || downloadUrl;
          node.removeAttribute('target');
          node.removeAttribute('download');
          node.removeAttribute('rel');
          node.dataset.resolvePath = rawPath;
          node.dataset.resolvedSig = sig;
          node.dataset.previewKind = previewKind;
          node.dataset.fileUrl = downloadUrl;
          if (previewUrl) node.dataset.previewUrl = previewUrl;
          node.dataset.fileName = f.name || fallbackName;
          if (f.size != null) node.dataset.fileSize = String(f.size);
          if (lineAnchor) node.dataset.lineAnchor = lineAnchor;
          node.title = `点击在线预览：${f.name || fallbackName}${sizeTxt}`;
          node.classList.add('is-resolved', 'is-previewable');
        };
        if (el.tagName === 'A') {
          applyPreviewAttrs(el);
        } else {
          const a = document.createElement('a');
          a.className = 'file-chip is-resolved is-previewable';
          a.innerHTML = el.innerHTML || esc(f.name || fallbackName);
          applyPreviewAttrs(a);
          el.replaceWith(a);
        }
        return;
      }
      if (el.tagName === 'A') {
        el.href = downloadUrl || '#';
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        el.download = f.name || fallbackName;
        el.title = `下载 ${f.name || fallbackName}${sizeTxt}`;
        el.classList.add('is-resolved');
      } else {
        const a = document.createElement('a');
        a.className = 'file-chip is-resolved';
        a.href = downloadUrl || '#';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.download = f.name || fallbackName;
        a.dataset.resolvePath = rawPath;
        a.dataset.resolvedSig = sig;
        a.title = `下载 ${f.name || fallbackName}${sizeTxt}`;
        a.innerHTML = el.innerHTML || esc(f.name || fallbackName);
        el.replaceWith(a);
      }
      return;
    }

    const reason = entry.unavailableReason || '文件已不存在或随临时工作树清理';
    el.title = reason;
    if (wantsImg) {
      const note = document.createElement('span');
      note.className = 'file-missing-note';
      note.dataset.resolvePath = rawPath;
      note.dataset.resolveKind = 'image';
      note.dataset.resolvedSig = sig;
      note.title = reason;
      note.textContent = `${el.dataset.label || fallbackName} · ${reason}`;
      el.replaceWith(note);
      return;
    }
    el.classList.add('is-missing');
    if (el.tagName === 'A') {
      el.removeAttribute('href');
      el.removeAttribute('target');
    }
    if (el.textContent.trim() === '打开文件') {
      el.textContent = '文件已清理';
    }
  }

  async function collectAndResolveFiles(rootEl) {
    if (!rootEl || !S.threadId || !S.authed) return;
    const tid = S.threadId;
    const nodes = [];
    if (rootEl instanceof Element && rootEl.hasAttribute('data-resolve-path')) {
      nodes.push(rootEl);
    }
    if (typeof rootEl.querySelectorAll === 'function') {
      rootEl.querySelectorAll('[data-resolve-path]').forEach(el => nodes.push(el));
    }
    if (!nodes.length) return;

    const toFetch = [];
    const seenNew = new Set();

    for (const el of nodes) {
      const p = el.getAttribute('data-resolve-path');
      if (!p) continue;
      if (S.resolvedFiles.has(p)) {
        applyResolvedToElement(el, S.resolvedFiles.get(p), p);
      } else {
        let bucket = S.resolvingNodes.get(p);
        if (!bucket) {
          bucket = new Set();
          S.resolvingNodes.set(p, bucket);
        }
        bucket.add(el);
        if (!S.resolvingPaths.has(p) && !seenNew.has(p)) {
          seenNew.add(p);
          toFetch.push(p);
        }
      }
    }

    if (!toFetch.length) return;
    for (let i = 0; i < toFetch.length; i += FILE_BATCH_SIZE) {
      const batch = toFetch.slice(i, i + FILE_BATCH_SIZE);
      batch.forEach(p => S.resolvingPaths.add(p));
      try {
        const res = await apiFetch(withBase('/api/v2/files/resolve'), { threadId: tid, paths: batch });
        if (S.threadId !== tid) return;
        const map = (res && res.results) || {};
        let touchedTimeline = false;
        const streamEl = $('timeline-stream');
        for (const p of batch) {
          S.resolvingPaths.delete(p);
          const entry = map[p] || { ok: false, missing: true, unavailableReason: '文件不可用' };
          S.resolvedFiles.set(p, entry);
          const bucket = S.resolvingNodes.get(p);
          S.resolvingNodes.delete(p);
          if (bucket) {
            bucket.forEach(el => {
              if (el && el.isConnected) {
                if (streamEl && streamEl.contains(el)) touchedTimeline = true;
                applyResolvedToElement(el, entry, p);
              }
            });
          }
        }
        if (touchedTimeline && S.autoStick && !S.pendingScrollAnchor && S.mainWindowClippedTail === 0) {
          scrollToBottom(false);
        }
      } catch {
        batch.forEach(p => {
          S.resolvingPaths.delete(p);
          S.resolvingNodes.delete(p);
        });
      }
    }
  }
  function getInteractionDraft(interId) {
    if (!S.interactionDrafts.has(interId)) {
      S.interactionDrafts.set(interId, { selected: {}, custom: {}, stepIdx: 0, submitting: false, error: '' });
    }
    const d = S.interactionDrafts.get(interId);
    if (!Number.isInteger(d.stepIdx) || d.stepIdx < 0) d.stepIdx = 0;
    return d;
  }

  function isDraftQuestionAnswered(q, qi, draft) {
    const qKey = (q && q.id) || `q${qi}`;
    const picked = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
    const custom = String(draft.custom[qKey] || '').trim();
    return picked.length > 0 || custom.length > 0;
  }

  function getVisiblePendingInteractions(thread) {
    const raw = (thread && Array.isArray(thread.pendingInteractions)) ? thread.pendingInteractions : [];
    return raw.filter(it => it && it.id && !S.dismissedInteractions.has(it.id));
  }

  function formatAskOptionLabelHtml(label) {
    const raw = String(label || '');
    const m = /^\s*(?:\(Recommended\)|（推荐）|\[推荐\])\s*(.*)$/i.exec(raw);
    if (m && m[1]) {
      return `<span class="ask-rec-tag">推荐</span>${esc(m[1])}`;
    }
    return esc(raw);
  }

  function countDraftAnswered(inter, draft) {
    const qs = Array.isArray(inter && inter.questions) ? inter.questions : [];
    let answered = 0;
    qs.forEach((q, qi) => {
      const qKey = q.id || `q${qi}`;
      const picked = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
      const custom = String(draft.custom[qKey] || '').trim();
      if (picked.length > 0 || custom.length > 0) answered += 1;
    });
    return { answered, total: qs.length };
  }

  function formatAskSubmitLabel(inter, draft, ro) {
    if (ro) return '只读模式不可提交';
    if (draft.submitting) return '提交中…';
    const { answered, total } = countDraftAnswered(inter, draft);
    const verb = inter && inter.mode === 'reply' ? '发送所选回复' : '提交回答';
    return total > 1 ? `${verb} (${answered}/${total})` : verb;
  }

  function syncInteractionCardUi(interId) {
    const dock = $('interaction-dock');
    if (!dock || !S.thread) return;
    const inter = getVisiblePendingInteractions(S.thread).find(x => x.id === interId);
    if (!inter) return;
    const draft = getInteractionDraft(interId);
    const card = dock.querySelector(`[data-inter-card="${CSS.escape(interId)}"]`);
    if (!card) return;
    const ro = isReadonly();

    card.querySelectorAll('.ask-opt-btn[data-inter-id][data-qkey][data-val]').forEach(btn => {
      const qKey = btn.dataset.qkey;
      const val = btn.dataset.val;
      const multi = btn.dataset.multi === '1';
      const cur = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
      const isOn = cur.includes(val);
      btn.classList.toggle('is-selected', isOn);
      btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
      const mark = btn.querySelector('.ask-opt-mark');
      if (mark) mark.textContent = multi ? (isOn ? '☑' : '☐') : (isOn ? '◉' : '○');
    });

    const { answered, total } = countDraftAnswered(inter, draft);
    const qs = Array.isArray(inter.questions) ? inter.questions : [];
    const maxIdx = Math.max(0, qs.length - 1);
    const curIdx = Math.min(Math.max(0, Number(draft.stepIdx) || 0), maxIdx);
    draft.stepIdx = curIdx;

    const prog = card.querySelector(`[data-inter-progress="${CSS.escape(interId)}"]`);
    if (prog) {
      prog.textContent = total > 1 ? `第 ${curIdx + 1}/${total} 题 · 已选 ${answered}/${total}` : (total > 0 ? `已选 ${answered}/${total}` : '');
    }

    if (total > 1) {
      card.querySelectorAll('.ask-q-block[data-qidx]').forEach(blk => {
        const idx = Number(blk.dataset.qidx);
        const active = idx === curIdx;
        blk.hidden = !active;
        blk.classList.toggle('is-active', active);
      });
      card.querySelectorAll('.ask-step-pill[data-step-idx]').forEach(pill => {
        const idx = Number(pill.dataset.stepIdx);
        const active = idx === curIdx;
        const done = Boolean(qs[idx] && isDraftQuestionAnswered(qs[idx], idx, draft));
        pill.classList.toggle('is-active', active);
        pill.classList.toggle('is-answered', done);
        pill.setAttribute('aria-current', active ? 'step' : 'false');
      });
      const prevBtn = card.querySelector(`[data-ask-step-prev="${CSS.escape(interId)}"]`);
      const nextBtn = card.querySelector(`[data-ask-step-next="${CSS.escape(interId)}"]`);
      const isLast = curIdx >= maxIdx;
      if (prevBtn) prevBtn.disabled = curIdx <= 0 || draft.submitting;
      if (nextBtn) {
        nextBtn.hidden = isLast;
        nextBtn.disabled = draft.submitting;
      }
      const subBtn = card.querySelector(`[data-submit-inter="${CSS.escape(interId)}"]`);
      if (subBtn) {
        subBtn.hidden = !isLast;
        if (!draft.submitting) subBtn.textContent = formatAskSubmitLabel(inter, draft, ro);
      }
    } else {
      const subBtn = card.querySelector(`[data-submit-inter="${CSS.escape(interId)}"]`);
      if (subBtn && !draft.submitting) {
        subBtn.textContent = formatAskSubmitLabel(inter, draft, ro);
      }
    }
    if (draft.error && answered > 0) {
      draft.error = '';
      const errEl = card.querySelector(`[data-inter-err="${CSS.escape(interId)}"]`);
      if (errEl) errEl.textContent = '';
    }
  }

  function setInteractionStep(interId, nextIdx) {
    if (!S.thread) return;
    const inter = getVisiblePendingInteractions(S.thread).find(x => x.id === interId);
    if (!inter) return;
    const qs = Array.isArray(inter.questions) ? inter.questions : [];
    if (qs.length <= 1) return;
    const draft = getInteractionDraft(interId);
    const clamped = Math.min(Math.max(0, Number(nextIdx) || 0), qs.length - 1);
    if (draft.stepIdx === clamped) return;
    draft.stepIdx = clamped;
    syncInteractionCardUi(interId);
    const dock = $('interaction-dock');
    const body = dock && dock.querySelector(`.ask-card-body[data-inter-body="${CSS.escape(interId)}"]`);
    if (body) body.scrollTop = 0;
  }

  function renderInteractionDock(thread) {
    const dock = $('interaction-dock');
    if (!dock) return;
    const list = getVisiblePendingInteractions(thread);
    if (!list.length) {
      if (dock.dataset.sig) {
        dock.innerHTML = '';
        delete dock.dataset.sig;
      }
      setVisible(dock, false);
      return;
    }

    const ro = isReadonly();
    const sig = list.map(it => {
      const collapsed = S.collapsedInteractions.has(it.id) ? 1 : 0;
      return `${it.id}:${(it.questions || []).length}:${it.mode || 'native'}:${it.supported ? 1 : 0}:${collapsed}:${ro ? 1 : 0}`;
    }).join('|');
    if (dock.dataset.sig === sig && dock.children.length) {
      setVisible(dock, true);
      return;
    }

    const prevScroll = new Map();
    dock.querySelectorAll('.ask-card-body[data-inter-body]').forEach(el => {
      prevScroll.set(el.dataset.interBody, el.scrollTop);
    });

    dock.dataset.sig = sig;
    setVisible(dock, true);

    dock.innerHTML = list.map(inter => {
      const draft = getInteractionDraft(inter.id);
      const qs = Array.isArray(inter.questions) ? inter.questions : [];
      const isReply = inter.mode === 'reply';
      const collapsed = S.collapsedInteractions.has(inter.id);
      const { answered, total } = countDraftAnswered(inter, draft);
      const maxIdx = Math.max(0, qs.length - 1);
      const curIdx = Math.min(Math.max(0, Number(draft.stepIdx) || 0), maxIdx);
      draft.stepIdx = curIdx;
      const isWizard = total > 1;
      const isLastStep = curIdx >= maxIdx;
      const titleText = isReply ? '待选择回复' : '等待你的决策';
      const progText = isWizard ? `第 ${curIdx + 1}/${total} 题 · 已选 ${answered}/${total}` : `已选 ${answered}/${total}`;

      const headerHtml = `<div class="ask-card-header">` +
        `<div class="ask-card-title-wrap">` +
        `<span class="ask-card-title">${esc(titleText)}</span>` +
        `<span class="ask-progress-pill" data-inter-progress="${esc(inter.id)}">${esc(progText)}</span>` +
        `</div>` +
        `<div class="ask-card-head-actions">` +
        `<button class="ask-head-btn" type="button" data-toggle-inter-collapse="${esc(inter.id)}" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? '展开选择' : '收起'}</button>` +
        (isReply ? `<button class="ask-head-btn ask-head-btn-ghost" type="button" data-dismiss-inter="${esc(inter.id)}" title="忽略此选项卡片">忽略</button>` : '') +
        `</div></div>`;

      if (collapsed) {
        return `<div class="ask-card is-collapsed" data-inter-card="${esc(inter.id)}">${headerHtml}</div>`;
      }

      const hintHtml = isReply
        ? `<div class="ask-card-hint">当前权限模式已自动跳过阻塞等待；点选下方选项后，点击提交将自动整理为消息发送。</div>`
        : '';

      const stepperHtml = isWizard
        ? `<div class="ask-stepper" role="tablist" aria-label="问题进度">` +
            qs.map((q, qi) => {
              const active = qi === curIdx;
              const done = isDraftQuestionAnswered(q, qi, draft);
              return `<button class="ask-step-pill${active ? ' is-active' : ''}${done ? ' is-answered' : ''}" type="button" data-ask-step-goto="${esc(inter.id)}" data-step-idx="${qi}" aria-current="${active ? 'step' : 'false'}" title="跳到第 ${qi + 1} 题"><span class="ask-step-dot" aria-hidden="true"></span><span>第 ${qi + 1} 题</span></button>`;
            }).join('') +
          `</div>`
        : '';

      const qHtml = qs.map((q, qi) => {
        const qKey = q.id || `q${qi}`;
        const picked = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
        const customVal = draft.custom[qKey] || '';
        const opts = Array.isArray(q.options) ? q.options : [];
        const stacked = opts.some(o => {
          const lbl = typeof o === 'string' ? o : (o && (o.label || o.text) || '');
          const desc = typeof o === 'object' && o ? String(o.description || '') : '';
          return lbl.length > 24 || desc.length > 0;
        });
        const optHtml = opts.map(o => {
          const label = typeof o === 'string' ? o : (o && (o.label || o.text) || '');
          const desc = typeof o === 'object' && o ? String(o.description || '').trim() : '';
          const isOn = picked.includes(label);
          const mark = q.multiSelect ? (isOn ? '☑' : '☐') : (isOn ? '◉' : '○');
          return `<button class="ask-opt-btn${isOn ? ' is-selected' : ''}" type="button" aria-pressed="${isOn ? 'true' : 'false'}" data-inter-id="${esc(inter.id)}" data-qkey="${esc(qKey)}" data-multi="${q.multiSelect ? '1' : '0'}" data-val="${esc(label)}"${ro ? ' disabled' : ''}>` +
            `<span class="ask-opt-mark" aria-hidden="true">${mark}</span>` +
            `<span class="ask-opt-content"><span class="ask-opt-text">${formatAskOptionLabelHtml(label)}</span>` +
            (desc ? `<span class="ask-opt-desc">${esc(desc)}</span>` : '') +
            `</span></button>`;
        }).join('');
        const isCurrent = !isWizard || qi === curIdx;
        return `<div class="ask-q-block${isCurrent ? ' is-active' : ''}" data-qkey="${esc(qKey)}" data-qidx="${qi}"${isCurrent ? '' : ' hidden'}>` +
          `<div class="ask-q-label"><span class="ask-q-num">${qi + 1}.</span><span>${esc(q.question || `问题 ${qi + 1}`)}</span>` +
          (q.multiSelect ? `<span class="ask-q-tag">多选</span>` : '') +
          `</div>` +
          (optHtml ? `<div class="ask-options${stacked ? ' is-stacked' : ''}">${optHtml}</div>` : '') +
          `<input class="ask-custom-input" type="text" data-inter-id="${esc(inter.id)}" data-qkey="${esc(qKey)}" value="${esc(customVal)}" placeholder="${ro ? '只读模式不可编辑' : '补充说明或输入自定义回答…'}"${ro ? ' disabled' : ''}>` +
          `</div>`;
      }).join('');

      const actionsHtml = isWizard
        ? `<div class="ask-actions is-wizard">` +
            `<button class="ask-nav-btn" type="button" data-ask-step-prev="${esc(inter.id)}"${(curIdx <= 0 || draft.submitting) ? ' disabled' : ''}>← 上一题</button>` +
            `<div class="ask-actions-right">` +
              `<button class="btn-primary ask-nav-next" type="button" data-ask-step-next="${esc(inter.id)}"${isLastStep ? ' hidden' : ''}${draft.submitting ? ' disabled' : ''}>下一题 →</button>` +
              `<button class="btn-primary" type="button" data-submit-inter="${esc(inter.id)}"${isLastStep ? '' : ' hidden'}${(draft.submitting || ro) ? ' disabled' : ''}${ro ? ' title="只读模式不可提交"' : ''}>${esc(formatAskSubmitLabel(inter, draft, ro))}</button>` +
            `</div>` +
          `</div>`
        : `<div class="ask-actions">` +
            `<button class="btn-primary" type="button" data-submit-inter="${esc(inter.id)}"${(draft.submitting || ro) ? ' disabled' : ''}${ro ? ' title="只读模式不可提交"' : ''}>${esc(formatAskSubmitLabel(inter, draft, ro))}</button>` +
          `</div>`;

      return `<div class="ask-card${isReply ? ' is-reply-mode' : ''}${isWizard ? ' is-wizard' : ''}" data-inter-card="${esc(inter.id)}">` +
        headerHtml +
        stepperHtml +
        `<div class="ask-card-body" data-inter-body="${esc(inter.id)}">${hintHtml}${qHtml}</div>` +
        `<div class="ask-card-footer">` +
        `<div class="ask-err" data-inter-err="${esc(inter.id)}">${draft.error ? esc(draft.error) : ''}</div>` +
        actionsHtml +
        `</div></div>`;
    }).join('');

    dock.querySelectorAll('.ask-card-body[data-inter-body]').forEach(el => {
      const saved = prevScroll.get(el.dataset.interBody);
      if (typeof saved === 'number' && saved > 0) el.scrollTop = saved;
    });
  }

  async function submitInteraction(interId) {
    if (isReadonly()) return;
    if (!S.threadId || !S.thread) return;
    const inter = getVisiblePendingInteractions(S.thread).find(x => x.id === interId);
    if (!inter) return;
    const draft = getInteractionDraft(interId);
    const answers = {};
    const qs = Array.isArray(inter.questions) ? inter.questions : [];
    let hasAnyAnswer = false;
    qs.forEach((q, qi) => {
      const qKey = q.id || `q${qi}`;
      const picked = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
      const custom = String(draft.custom[qKey] || '').trim();
      if (q.multiSelect) {
        const merged = [...picked];
        if (custom && !merged.includes(custom)) merged.push(custom);
        answers[qKey] = merged.length ? merged : '';
        if (merged.length) hasAnyAnswer = true;
      } else if (picked[0] && custom && custom !== picked[0]) {
        answers[qKey] = [picked[0], custom];
        hasAnyAnswer = true;
      } else {
        const val = picked[0] || custom || '';
        answers[qKey] = val;
        if (val) hasAnyAnswer = true;
      }
    });

    const dock = $('interaction-dock');
    const btn = dock && dock.querySelector(`[data-submit-inter="${CSS.escape(interId)}"]`);
    const errEl = dock && dock.querySelector(`[data-inter-err="${CSS.escape(interId)}"]`);
    if (!hasAnyAnswer) {
      draft.error = '请至少选择一个选项或填写回答';
      if (errEl) errEl.textContent = draft.error;
      showToast(draft.error, 'error');
      return;
    }

    draft.submitting = true;
    draft.error = '';
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    if (errEl) errEl.textContent = '';

    try {
      const res = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(S.threadId)}/respond`), {
        approvalId: interId,
        answers,
        mode: inter.mode || 'native',
        model: S.settings.model,
        effort: S.settings.effort,
        permissionMode: S.settings.permissionMode,
      });
      S.interactionDrafts.delete(interId);
      S.collapsedInteractions.delete(interId);
      S.dismissedInteractions.add(interId);
      if (dock) delete dock.dataset.sig;
      syncThreadHeaderAndControls(S.thread, false);
      showToast(res && res.mode === 'message_fallback' ? '已按所选选项发送回复' : '已提交回答', 'ok');
      fetchThreadHttp(S.threadId, { silent: true });
    } catch (err) {
      draft.submitting = false;
      draft.error = err.message || '提交失败';
      if (btn) { btn.disabled = false; btn.textContent = formatAskSubmitLabel(inter, draft, false); }
      if (errEl) errEl.textContent = draft.error;
      showToast(draft.error, 'error');
    }
  }
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('读取图片失败'));
      fr.readAsDataURL(file);
    });
  }

  async function compressImageFile(file) {
    const rawUrl = await readFileAsDataUrl(file);
    const mime = file.type || 'image/png';
    if (/gif$/i.test(mime) || (file.size <= 900 * 1024 && !/heic|heif/i.test(mime))) {
      return { name: file.name || 'image.png', mime, dataUrl: rawUrl };
    }
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 2048;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (!w || !h) return resolve({ name: file.name || 'image.png', mime, dataUrl: rawUrl });
        if (w <= maxDim && h <= maxDim && file.size <= 1400 * 1024) {
          return resolve({ name: file.name || 'image.png', mime, dataUrl: rawUrl });
        }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const outMime = /png$/i.test(mime) && file.size < 1800 * 1024 ? 'image/png' : 'image/jpeg';
        const outUrl = canvas.toDataURL(outMime, 0.86);
        resolve({
          name: file.name || (outMime === 'image/png' ? 'image.png' : 'image.jpg'),
          mime: outMime,
          dataUrl: outUrl.length < rawUrl.length ? outUrl : rawUrl,
        });
      };
      img.onerror = () => resolve({ name: file.name || 'image.png', mime, dataUrl: rawUrl });
      img.src = rawUrl;
    });
  }

  function isImageAttachmentFile(f) {
    if (!f) return false;
    const mime = String(f.type || '').toLowerCase();
    if (/^image\//.test(mime) && !/svg\+xml/.test(mime)) return true;
    if (!mime || mime === 'application/octet-stream') {
      return /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(String(f.name || ''));
    }
    return false;
  }

  function formatAttSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function fileExtBadge(name) {
    const clean = String(name || '');
    if (/\.tar\.gz$/i.test(clean)) return 'TGZ';
    const m = /\.([a-z0-9]{1,5})$/i.exec(clean);
    return m ? m[1].toUpperCase().slice(0, 4) : 'FILE';
  }

  function buildUploadAuthHeaders(contentType) {
    const headers = { Accept: 'application/json' };
    if (contentType) headers['Content-Type'] = contentType;
    const tk = getToken();
    if (tk) headers.Authorization = `Bearer ${tk}`;
    if (S.csrfToken) headers['X-CSRF-Token'] = S.csrfToken;
    return headers;
  }

  async function requestLanUploadTicket() {
    if (!isAiHubEmbed()) return null;
    const hostId = getEmbedHostId();
    if (!hostId) return null;
    const aiHubPrefix = getAiHubApiPrefix();
    const url = `${aiHubPrefix}/api/hosts/${encodeURIComponent(hostId)}/antigravity/upload-ticket`;
    const headers = { 'content-type': 'application/json' };
    try {
      const jwt = typeof localStorage !== 'undefined' ? localStorage.getItem('ai_hub_jwt') : '';
      if (jwt) headers.Authorization = `Bearer ${jwt}`;
    } catch {}
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => { try { ac.abort(); } catch {} }, 3000) : null;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: '{}',
        signal: ac ? ac.signal : undefined,
      });
      if (!resp || !resp.ok) return null;
      const data = await resp.json().catch(() => null);
      return (data && typeof data === 'object') ? data : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function tryNativeLanUpload(file, opts = {}) {
    if (!isAiHubEmbed() || !file || !(Number(file.size) > CHUNK_UPLOAD_THRESHOLD_BYTES)) return null;
    const bridge = getNativeUploadBridge();
    if (!bridge) return null;
    const signal = opts && opts.signal ? opts.signal : null;
    const makeAbortErr = () => {
      const err = new Error('上传已取消');
      err.name = 'AbortError';
      return err;
    };
    if (signal && signal.aborted) throw makeAbortErr();

    const ticketData = await requestLanUploadTicket();
    if (signal && signal.aborted) throw makeAbortErr();
    if (!ticketData || !ticketData.supported || !ticketData.ticket
      || !Array.isArray(ticketData.lanUrls) || !ticketData.lanUrls.length) {
      return null;
    }

    const taskId = 'up_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const fileName = file.name || 'attachment.bin';
    const fileSize = Number(file.size) || 0;
    const mimeType = file.type || 'application/octet-stream';
    const chunkSize = Math.max(256 * 1024, Number(ticketData.chunkSize) || DEFAULT_UPLOAD_CHUNK_BYTES);

    return new Promise((resolve, reject) => {
      let settled = false;
      let hasStarted = false;
      let watchdog = null;

      const cleanup = () => {
        if (watchdog) {
          clearTimeout(watchdog);
          watchdog = null;
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('message', onMessage);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finishResolve = val => {
        if (settled) return;
        settled = true;
        cleanup();
        if (val === null && hasStarted && typeof opts.onTransport === 'function') {
          opts.onTransport('', '');
        }
        resolve(val);
      };

      const finishReject = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const armWatchdog = ms => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          try {
            if (typeof bridge.cancelLanUpload === 'function') bridge.cancelLanUpload(taskId);
          } catch {}
          finishResolve(null);
        }, ms);
      };

      const onAbort = () => {
        try {
          if (typeof bridge.cancelLanUpload === 'function') bridge.cancelLanUpload(taskId);
        } catch {}
        finishReject(makeAbortErr());
      };

      const onMessage = ev => {
        if (!ev || ev.origin !== window.location.origin) return;
        const d = ev.data;
        if (!d || d.type !== 'aihub:native-upload' || !d.detail || typeof d.detail !== 'object') return;
        const detail = d.detail;
        if (detail.taskId !== taskId) return;

        const evType = String(detail.type || detail.event || '');
        if (evType === 'probe_failed') {
          finishResolve(null);
          return;
        }
        if (evType === 'started') {
          hasStarted = true;
          armWatchdog(120000);
          if (typeof opts.onTransport === 'function') opts.onTransport('lan', detail.lanUrl || '');
          if (typeof opts.onProgress === 'function') opts.onProgress(0, fileSize);
          return;
        }
        if (evType === 'progress') {
          armWatchdog(hasStarted ? 120000 : 15000);
          if (typeof opts.onProgress === 'function') {
            opts.onProgress(Number(detail.sentBytes) || 0, Number(detail.totalBytes) || fileSize);
          }
          return;
        }
        if (evType === 'heartbeat') {
          armWatchdog(hasStarted ? 120000 : 15000);
          return;
        }
        if (evType === 'completed') {
          if (detail.file && detail.file.path) finishResolve(detail.file);
          else finishResolve(null);
          return;
        }
        if (evType === 'cancelled') {
          finishReject(makeAbortErr());
          return;
        }
        if (evType === 'error') {
          if (detail.fallback === true) finishResolve(null);
          else finishReject(new Error(detail.message || '局域网直传失败'));
        }
      };

      window.addEventListener('message', onMessage);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      armWatchdog(15000);

      let rawStart = null;
      try {
        rawStart = bridge.startLanUpload(JSON.stringify({
          taskId,
          fileName,
          fileSize,
          mimeType,
          lanUrls: ticketData.lanUrls,
          ticket: ticketData.ticket,
          chunkSize,
          probeTimeoutMs: 500,
        }));
      } catch {
        finishResolve(null);
        return;
      }

      let startRes = null;
      if (typeof rawStart === 'string') {
        try { startRes = JSON.parse(rawStart); } catch { startRes = null; }
      } else if (rawStart && typeof rawStart === 'object') {
        startRes = rawStart;
      }
      if (!startRes || !startRes.ok) {
        finishResolve(null);
      }
    });
  }

  async function uploadBinaryAttachment(file, opts = {}) {
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const signal = opts.signal || undefined;
    const fileName = file.name || 'attachment.bin';
    const fileMime = file.type || 'application/octet-stream';
    const totalSize = Number(file.size) || 0;

    const lanFile = await tryNativeLanUpload(file, opts);
    if (lanFile && lanFile.path) return lanFile;

    // <= 4 MB 直接单次流式上传；> 4 MB 自动按 4 MB 分片流式上传，绕过 ai-hub/Nginx/FRP 单包限制且不占整包内存
    if (totalSize <= CHUNK_UPLOAD_THRESHOLD_BYTES) {
      const url = withBase(`/api/v2/uploads?name=${encodeURIComponent(fileName)}&mime=${encodeURIComponent(fileMime)}`);
      const resp = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildUploadAuthHeaders(fileMime),
        body: file,
        signal,
      });
      if (resp.status === 401) handleUnauthorized();
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data || !data.file || !data.file.path) {
        throw new Error((data && data.message) || `上传失败 (HTTP ${resp.status})`);
      }
      if (onProgress) onProgress(totalSize, totalSize);
      return data.file;
    }

    const initResp = await fetch(withBase('/api/v2/uploads/init'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildUploadAuthHeaders('application/json'),
      body: JSON.stringify({ name: fileName, mime: fileMime, size: totalSize }),
      signal,
    });
    if (initResp.status === 401) handleUnauthorized();
    const initData = await initResp.json().catch(() => ({}));
    if (!initResp.ok || !initData || !initData.uploadId) {
      throw new Error((initData && initData.message) || `初始化分片上传失败 (HTTP ${initResp.status})`);
    }
    const uploadId = initData.uploadId;
    const chunkSize = Math.max(256 * 1024, Number(initData.chunkSize) || DEFAULT_UPLOAD_CHUNK_BYTES);
    let offset = 0;

    const cleanupServerUpload = () => {
      fetch(withBase(`/api/v2/uploads/${encodeURIComponent(uploadId)}`), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: buildUploadAuthHeaders(''),
      }).catch(() => {});
    };

    try {
      while (offset < totalSize) {
        if (signal && signal.aborted) {
          const err = new Error('上传已取消');
          err.name = 'AbortError';
          throw err;
        }
        const end = Math.min(totalSize, offset + chunkSize);
        const blob = file.slice(offset, end);
        let attempt = 0;
        while (true) {
          attempt += 1;
          try {
            const cResp = await fetch(withBase(`/api/v2/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`), {
              method: 'POST',
              credentials: 'same-origin',
              headers: buildUploadAuthHeaders('application/octet-stream'),
              body: blob,
              signal,
            });
            if (cResp.status === 401) handleUnauthorized();
            const cData = await cResp.json().catch(() => ({}));
            if (cResp.status === 409 && cData && Number.isFinite(Number(cData.received))) {
              offset = Number(cData.received);
              break;
            }
            if (!cResp.ok) {
              throw new Error((cData && cData.message) || `分片上传失败 (HTTP ${cResp.status})`);
            }
            offset = Number.isFinite(Number(cData && cData.received)) ? Number(cData.received) : end;
            break;
          } catch (chunkErr) {
            if ((signal && signal.aborted) || (chunkErr && chunkErr.name === 'AbortError') || attempt >= 3) {
              throw chunkErr;
            }
            await new Promise(r => setTimeout(r, 400 * attempt));
          }
        }
        if (onProgress) onProgress(offset, totalSize);
      }

      const compResp = await fetch(withBase(`/api/v2/uploads/${encodeURIComponent(uploadId)}/complete`), {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildUploadAuthHeaders('application/json'),
        body: '{}',
        signal,
      });
      if (compResp.status === 401) handleUnauthorized();
      const compData = await compResp.json().catch(() => ({}));
      if (!compResp.ok || !compData || !compData.file || !compData.file.path) {
        throw new Error((compData && compData.message) || `合并上传文件失败 (HTTP ${compResp.status})`);
      }
      return compData.file;
    } catch (err) {
      cleanupServerUpload();
      throw err;
    }
  }

  function extractClipboardFiles(clipboardData) {
    if (!clipboardData) return [];
    const out = [];
    const items = clipboardData.items;
    if (items && items.length) {
      for (const it of items) {
        if (it && it.kind === 'file') {
          const f = it.getAsFile();
          if (f) out.push(f);
        }
      }
    }
    if (!out.length && clipboardData.files && clipboardData.files.length) {
      for (const f of clipboardData.files) {
        if (f) out.push(f);
      }
    }
    return out;
  }

  function renderAttachmentListHtml(list, removeAttr = 'data-remove-att') {
    const items = Array.isArray(list) ? list : [];
    return items.map((att, idx) => {
      if (att.kind === 'file') {
        const ext = fileExtBadge(att.name);
        const modeLabel = att.uploadTransport === 'lan' ? '局域网直传' : '上传';
        const sub = att.uploading
          ? (att.uploadPct != null ? `${modeLabel} ${att.uploadPct}% · ${formatAttSize(att.uploadedBytes || 0)} / ${formatAttSize(att.size)}` : '上传中…')
          : formatAttSize(att.size);
        return `<div class="composer-att-file${att.uploading ? ' is-uploading' : ''}" data-att-file-idx="${idx}" title="${esc(att.name)}">` +
          `<span class="composer-att-ext">${esc(ext)}</span>` +
          `<span class="composer-att-fmeta"><span class="composer-att-fname">${esc(att.name)}</span><span class="composer-att-fsize">${esc(sub)}</span></span>` +
          `<button class="composer-att-remove" type="button" ${removeAttr}="${idx}" aria-label="移除文件" title="移除">×</button>` +
          `</div>`;
      }
      return `<div class="composer-att-thumb" data-att-idx="${idx}">` +
        `<img src="${esc(att.dataUrl)}" alt="${esc(att.name)}" title="${esc(att.name)}">` +
        `<button class="composer-att-remove" type="button" ${removeAttr}="${idx}" aria-label="移除图片" title="移除">×</button>` +
        `</div>`;
    }).join('');
  }

  async function processAttachmentFiles(fileList, targetList, opts = {}) {
    if (isReadonly() || !Array.isArray(targetList)) return false;
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return false;
    const notify = () => {
      if (typeof opts.onChange === 'function') opts.onChange();
    };
    const reportErr = msg => {
      if (typeof opts.onError === 'function') opts.onError(msg);
      else showToast(msg, 'error');
    };
    const room = MAX_ATTACHMENTS - targetList.length;
    if (room <= 0) {
      showToast(`最多只能附加 ${MAX_ATTACHMENTS} 个附件`, 'warn');
      return false;
    }
    const picked = files.slice(0, room);
    if (files.length > room) showToast(`已达到上限，最多添加 ${MAX_ATTACHMENTS} 个附件`, 'warn');
    for (const f of picked) {
      const treatAsInlineImg = isImageAttachmentFile(f) && (Number(f.size) || 0) <= MAX_INLINE_IMAGE_BYTES;
      if (treatAsInlineImg) {
        const curImgCnt = targetList.filter(a => a.kind !== 'file').length;
        if (curImgCnt >= MAX_IMAGES) {
          showToast(`最多只能附加 ${MAX_IMAGES} 张图片`, 'warn');
          continue;
        }
        try {
          const item = await compressImageFile(f);
          if (targetList.length < MAX_ATTACHMENTS) {
            targetList.push(Object.assign({ id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, kind: 'image' }, item));
          }
        } catch (err) {
          reportErr(err.message || '图片处理失败');
        }
      } else {
        const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        const entry = {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'file',
          name: f.name || 'attachment.bin',
          mime: f.type || 'application/octet-stream',
          size: f.size || 0,
          path: '',
          uploading: true,
          uploadPct: (Number(f.size) || 0) > CHUNK_UPLOAD_THRESHOLD_BYTES ? 0 : null,
          uploadedBytes: 0,
          uploadTransport: '',
          _abortCtrl: abortCtrl,
        };
        targetList.push(entry);
        notify();
        try {
          const saved = await uploadBinaryAttachment(f, {
            signal: abortCtrl ? abortCtrl.signal : undefined,
            onTransport: mode => {
              entry.uploadTransport = mode || '';
              notify();
            },
            onProgress: (sent, total) => {
              entry.uploadedBytes = sent;
              entry.uploadPct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100;
              notify();
            },
          });
          entry.name = saved.name || entry.name;
          entry.mime = saved.mime || entry.mime;
          entry.size = saved.size || entry.size;
          entry.path = saved.path;
          entry.uploading = false;
          entry.uploadPct = null;
          entry.uploadTransport = '';
          entry._abortCtrl = null;
        } catch (err) {
          const idx = targetList.indexOf(entry);
          if (idx >= 0) targetList.splice(idx, 1);
          if (!(err && err.name === 'AbortError')) {
            reportErr(err.message || `上传「${f.name}」失败`);
          }
        }
      }
    }
    notify();
    return true;
  }

  async function addAttachmentFiles(fileList) {
    await processAttachmentFiles(fileList, S.attachments, {
      onChange: () => {
        saveCurrentDraft();
        renderAttachments();
        if (S.attachments.length > 0 && isMobileLayout() && S.mobileInputMode !== 'text') {
          setMobileInputMode('text', { focus: false });
        }
        syncComposerState();
      },
    });
  }

  function renderAttachments() {
    const wrap = $('composer-attachments');
    if (!wrap) return;
    if (!S.attachments.length) {
      wrap.innerHTML = '';
      setVisible(wrap, false);
      return;
    }
    setVisible(wrap, true);
    wrap.innerHTML = renderAttachmentListHtml(S.attachments, 'data-remove-att');
  }

  const MAX_BTW_REFS = 10;

  function renderBtwReferences() {
    const wrap = $('composer-references');
    if (!wrap) return;
    if (!S.btwRefs.length || isReadonly()) {
      wrap.innerHTML = '';
      setVisible(wrap, false);
      return;
    }
    setVisible(wrap, true);
    wrap.innerHTML = S.btwRefs.map((ref, idx) =>
      `<div class="composer-ref-chip" data-btw-ref-idx="${idx}" data-btw-ref-key="${esc(ref.key)}" title="${esc(ref.title)}">` +
        `<button class="composer-ref-main" type="button" data-open-btw-ref="${esc(ref.sideQuestionId)}" title="${esc(ref.title)}">` +
          `<span class="composer-ref-badge">/btw</span>` +
          `<span class="composer-ref-title">${esc(ref.title)}</span>` +
        `</button>` +
        `<button class="composer-ref-remove" type="button" data-remove-btw-ref="${idx}" aria-label="移除侧问引用" title="移除引用">×</button>` +
      `</div>`
    ).join('');
  }

  function flashBtwRefChip(key) {
    const wrap = $('composer-references');
    if (!wrap || !key) return;
    const chips = wrap.querySelectorAll('.composer-ref-chip');
    let hit = null;
    for (let i = 0; i < chips.length; i++) {
      if (chips[i].dataset.btwRefKey === key) {
        hit = chips[i];
        break;
      }
    }
    if (!hit) return;
    hit.classList.remove('is-flash');
    void hit.offsetWidth;
    hit.classList.add('is-flash');
    try { hit.scrollIntoView({ block: 'nearest' }); } catch {}
    clearTimeout(hit._flashTimer);
    hit._flashTimer = setTimeout(() => { hit.classList.remove('is-flash'); }, 780);
  }

  function focusComposerAtEnd() {
    const inp = $('composer-input');
    if (!inp || inp.disabled) return;
    try { inp.focus({ preventScroll: true }); } catch { try { inp.focus(); } catch {} }
    const end = inp.value.length;
    try { inp.setSelectionRange(end, end); } catch {}
  }

  function sanitizeBtwLabelSafe(sideQuestionId, title) {
    if (SR().sanitizeBtwLabel) return SR().sanitizeBtwLabel(sideQuestionId, title);
    const cleanId = String(sideQuestionId == null ? '' : sideQuestionId).replace(/[\[\])\r\n]/g, '').trim();
    if (!cleanId) return 'Quote';
    const cleanTitle = String(title == null ? '' : title).replace(/[\[\]\r\n]/g, '').trim();
    return `Side question (conversation ${cleanId}): ${cleanTitle}`;
  }

  function formatBtwTurnSafe(turn) {
    if (SR().formatSideQuestionTurnForMain) return SR().formatSideQuestionTurnForMain(turn);
    if (!turn || typeof turn !== 'object') return '';
    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    const parts = blocks
      .filter(b => b && b.type === 'assistant')
      .map(b => String(b.markdown != null ? b.markdown : (b.text || '')).trim())
      .filter(Boolean);
    if (parts.length) return parts.join('\n\n');
    return String((turn.user && turn.user.text) || '').trim();
  }

  function resolveBtwTurnTitle(sideThread, meta, turn, turnIndex) {
    const turnQ = String((turn && turn.user && turn.user.text) || '').replace(/\s+/g, ' ').trim();
    const baseTitle = String((sideThread && sideThread.title) || (meta && meta.title) || '').replace(/\s+/g, ' ').trim();
    if (turnIndex > 0 && turnQ) {
      return turnQ.length > 80 ? `${turnQ.slice(0, 80)}…` : turnQ;
    }
    return baseTitle || turnQ || '侧问 (/btw)';
  }

  function insertSideQuestionTurnToComposer(turn, turnIndex, sideQuestionId) {
    if (isReadonly()) return;
    const sideId = String(sideQuestionId || S.activeSideQuestionId || '').trim();
    const sqThread = sideId ? S.sideQuestionThreads.get(sideId) : null;
    const sqMeta = (S.thread && Array.isArray(S.thread.sideQuestions))
      ? S.thread.sideQuestions.find(x => x.id === sideId)
      : null;
    const tIdx = Number.isFinite(Number(turnIndex))
      ? Number(turnIndex)
      : ((turn && turn.index != null) ? Number(turn.index) : 0);
    const key = `${sideId}:${tIdx}`;

    const existing = S.btwRefs.find(r => r.key === key);
    if (existing) {
      if (window.innerWidth <= 1100 && S.inspectorOpen) setInspectorOpen(false);
      flashBtwRefChip(key);
      showToast('已在主会话输入框中', 'info');
      focusComposerAtEnd();
      return;
    }

    const content = formatBtwTurnSafe(turn);
    if (!content) {
      showToast('该轮侧问暂无可代入的内容', 'warn');
      return;
    }
    if (S.btwRefs.length >= MAX_BTW_REFS) {
      showToast(`最多可同时叠加 ${MAX_BTW_REFS} 条侧问引用`, 'warn');
      return;
    }

    const title = resolveBtwTurnTitle(sqThread, sqMeta, turn, tIdx);
    const label = sanitizeBtwLabelSafe(sideId, title);
    S.btwRefs.push({ key, sideQuestionId: sideId, turnIndex: tIdx, title, label, content });
    saveCurrentDraft();
    renderBtwReferences();
    syncComposerState();
    if (window.innerWidth <= 1100 && S.inspectorOpen) {
      setInspectorOpen(false);
    }
    if (isMobileLayout() && S.mobileInputMode !== 'text') {
      setMobileInputMode('text', { focus: false });
    }
    flashBtwRefChip(key);
    showToast('已代入主会话输入框', 'ok');
    focusComposerAtEnd();
  }

  const SLASH_ICON_PATHS = {
    timer: '<path d="M6.2 2h3.6M8 4.2a4.9 4.9 0 1 0 0 9.8 4.9 4.9 0 0 0 0-9.8Zm0 2.5v2.4l1.7 1.1M11.6 5.2l1-1"/>',
    collapse_all: '<path d="M4.8 4.4L8 7.2l3.2-2.8M4.8 11.6L8 8.8l3.2 2.8"/>',
    schedule: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/>',
    language: '<circle cx="8" cy="8" r="5.5"/><ellipse cx="8" cy="8" rx="2.4" ry="5.5"/><path d="M2.8 8h10.4"/>',
    ballot: '<rect x="2.5" y="2.5" width="11" height="11" rx="2.2"/><path d="M5.2 5.8h.6m2 0h3M5.2 8.2h.6m2 0h3M5.2 10.6h.6m2 0h2.2"/>',
    forum: '<path d="M2.5 4.1a1.5 1.5 0 0 1 1.5-1.5h5.2a1.5 1.5 0 0 1 1.5 1.5v3.1a1.5 1.5 0 0 1-1.5 1.5H5.8L3.4 10.8V8.7H4a1.5 1.5 0 0 1-1.5-1.5V4.1Z"/><path d="M10.7 6.3h1.3a1.5 1.5 0 0 1 1.5 1.5v2.8a1.5 1.5 0 0 1-1.5 1.5h-.2v1.6l-2-1.6H7.2a1.5 1.5 0 0 1-1.4-1"/>',
    graph_2: '<circle cx="4" cy="4.2" r="1.5"/><circle cx="12" cy="4.2" r="1.5"/><circle cx="8" cy="11.8" r="1.5"/><path d="M5.5 4.2h5M4.8 5.5l2.4 4.9M11.2 5.5l-2.4 4.9"/>',
    lightbulb_2: '<path d="M6.2 11.4h3.6M6.7 13.4h2.6M8 2.4a3.9 3.9 0 0 0-2.3 7c.5.4.8 1 .8 1.6v.4h3V11c0-.6.3-1.2.8-1.6a3.9 3.9 0 0 0-2.3-7Z"/>',
    bolt: '<path d="M8.9 2.2L4.2 8.6h3.6l-.7 5.2 4.7-6.4H8.2l.7-5.2Z"/>',
    hub: '<circle cx="8" cy="8" r="1.9"/><circle cx="8" cy="2.8" r="1.2"/><circle cx="3.2" cy="11.4" r="1.2"/><circle cx="12.8" cy="11.4" r="1.2"/><path d="M8 4v2.1M6.4 9.1l-2.2 1.6M9.6 9.1l2.2 1.6"/>',
    handyman: '<path d="M10.8 3.2a2.8 2.8 0 0 0-3.5 3.6L3.4 10.7a1.3 1.3 0 0 0 1.9 1.9l3.9-3.9a2.8 2.8 0 0 0 3.6-3.5l-1.5 1.5-1.5-.5-.5-1.5 1.5-1.5Z"/>',
    mcp: '<path d="M6.3 2.5v2.8M9.7 2.5v2.8M4.6 5.3h6.8v2.2a3.4 3.4 0 0 1-6.8 0V5.3ZM8 10.9v2.6"/>',
    default: '<rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.6"/><path d="M9.4 5.2L6.6 10.8"/>',
  };

  function slashIconSvg(icon, type) {
    const key = String(icon || '').trim().toLowerCase().replace(/-/g, '_');
    const path = SLASH_ICON_PATHS[key]
      || (type === 'mcp' ? SLASH_ICON_PATHS.mcp : SLASH_ICON_PATHS.default);
    return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  }

  function normalizeSlashScope(opts = {}) {
    const explicitScope = opts.projectId !== undefined || opts.cwd !== undefined || opts.threadId !== undefined;
    const tid = opts.threadId !== undefined ? String(opts.threadId || '').trim() : (S.threadId || '');
    const pid = opts.projectId !== undefined
      ? String(opts.projectId || '').trim()
      : ((!explicitScope || tid) && S.thread && S.thread.projectId && S.thread.projectId !== 'outside-of-project' ? String(S.thread.projectId).trim() : '');
    const cwd = opts.cwd !== undefined
      ? String(opts.cwd || '').trim()
      : ((!explicitScope || tid) && S.thread && S.thread.cwd ? String(S.thread.cwd).trim() : '');
    const cleanPid = pid === 'outside-of-project' ? '' : pid;
    return {
      threadId: tid,
      projectId: cleanPid,
      cwd,
      key: `${tid}|${cleanPid}|${cwd}`,
    };
  }

  function resetSlashCommandsState() {
    S.slashCommands = [];
    S.slashCommandsLoadedAt = 0;
    S.slashCommandsScopeKey = '';
    S.slashCommandsWantedScope = '';
    S.slashCommandsLoading = null;
    S.slashCommandsLoadingScope = '';
    closeSlashMenu();
  }

  async function loadSlashCommands(opts = {}) {
    if (!S.authed || isReadonly()) return S.slashCommands;
    const scope = normalizeSlashScope(opts);
    S.slashCommandsWantedScope = scope.key;
    const fresh = S.slashCommandsLoadedAt > 0
      && (Date.now() - S.slashCommandsLoadedAt) < SLASH_CMD_TTL_MS
      && scope.key === S.slashCommandsScopeKey;
    if (!opts.force && fresh) return S.slashCommands;
    if (S.slashCommandsLoading && !opts.force && S.slashCommandsLoadingScope === scope.key) {
      return S.slashCommandsLoading;
    }
    const qs = new URLSearchParams();
    if (scope.threadId) qs.set('threadId', scope.threadId);
    if (scope.projectId) qs.set('projectId', scope.projectId);
    if (scope.cwd) qs.set('cwd', scope.cwd);
    if (opts.force) qs.set('refresh', '1');
    const url = withBase(`/api/v2/slash-commands${qs.toString() ? `?${qs.toString()}` : ''}`);
    const p = (async () => {
      try {
        const res = await apiFetch(url);
        if (!S.authed || (S.slashCommandsWantedScope && S.slashCommandsWantedScope !== scope.key)) {
          return S.slashCommands;
        }
        const raw = Array.isArray(res && res.commands) ? res.commands : [];
        S.slashCommands = raw.map(c => ({
          name: String((c && c.name) || '').trim().replace(/^\/+/, ''),
          title: String((c && (c.title || c.name)) || '').trim(),
          description: String((c && c.description) || '').trim(),
          type: String((c && c.type) || 'workflow').toLowerCase(),
          rawType: (c && c.rawType) || '',
          icon: String((c && c.icon) || '').trim().toLowerCase(),
          source: String((c && c.source) || '').trim(),
          mcpServer: (c && c.mcpServer) || null,
          mcpPromptName: (c && c.mcpPromptName) || null,
          arguments: Array.isArray(c && c.arguments) ? c.arguments : [],
        })).filter(c => c.name);
        S.slashCommandsLoadedAt = Date.now();
        S.slashCommandsScopeKey = scope.key;
        const inp = $('composer-input');
        if (S.slashMenu.open || (inp && document.activeElement === inp && detectSlashToken(inp))) {
          updateSlashMenuFromInput({ keepActive: true });
        }
        if (typeof S.modalSlashRefresh === 'function') {
          try { S.modalSlashRefresh(); } catch {}
        }
      } catch {}
      return S.slashCommands;
    })();
    S.slashCommandsLoading = p;
    S.slashCommandsLoadingScope = scope.key;
    p.finally(() => {
      if (S.slashCommandsLoading === p) {
        S.slashCommandsLoading = null;
        S.slashCommandsLoadingScope = '';
      }
    });
    return p;
  }

  function detectSlashToken(inp) {
    if (!inp || isReadonly()) return null;
    const selStart = typeof inp.selectionStart === 'number' ? inp.selectionStart : inp.value.length;
    const selEnd = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : selStart;
    if (selStart !== selEnd) return null;
    const val = String(inp.value || '');
    const before = val.slice(0, selStart);
    const m = before.match(/(?:^|\s)(\/\S*)$/);
    if (!m) return null;
    const token = m[1];
    const replaceStart = selStart - token.length;
    const after = val.slice(selStart);
    const tail = (after.match(/^\S*/) || [''])[0];
    return {
      query: token.slice(1),
      replaceStart,
      replaceEnd: selStart + tail.length,
    };
  }

  function slashTypeRank(type) {
    if (type === 'system') return 0;
    if (type === 'mcp') return 1;
    if (type === 'skill') return 2;
    return 3;
  }

  function filterSlashCommands(query) {
    const q = String(query || '').trim().toLowerCase();
    const ranked = [];
    for (let i = 0; i < S.slashCommands.length; i++) {
      const cmd = S.slashCommands[i];
      let matchRank = 0;
      if (q) {
        const name = cmd.name.toLowerCase();
        const title = (cmd.title || '').toLowerCase();
        const desc = (cmd.description || '').toLowerCase();
        const mcpPrompt = (cmd.mcpPromptName || '').toLowerCase();
        if (name === q) matchRank = 0;
        else if (name.startsWith(q)) matchRank = 1;
        else if (cmd.type === 'mcp' && mcpPrompt && mcpPrompt.startsWith(q)) matchRank = 2;
        else if (name.includes(q)) matchRank = 3;
        else if (title.includes(q) || desc.includes(q)) matchRank = 4;
        else continue;
      }
      ranked.push({ cmd, matchRank, typeRank: slashTypeRank(cmd.type), origIdx: i });
    }
    ranked.sort((a, b) => (a.matchRank - b.matchRank) || (a.typeRank - b.typeRank) || (a.origIdx - b.origIdx));
    return ranked.map(r => r.cmd);
  }

  function matchLeadingSlashCommand(text) {
    const clean = String(text || '').trim();
    if (!clean.startsWith('/') || !S.slashCommands.length) return null;
    const m = clean.match(/^\/([^\s]+)(?=\s|$)/);
    if (!m) return null;
    const tok = m[1];
    const tokLower = tok.toLowerCase();
    const hit = S.slashCommands.find(c => c.name === tok)
      || S.slashCommands.find(c => c.name.toLowerCase() === tokLower)
      || null;
    if (!hit) return null;
    return {
      name: hit.name,
      type: hit.type,
      mcpServer: hit.mcpServer || null,
      mcpPromptName: hit.mcpPromptName || null,
    };
  }

  function closeSlashMenu() {
    const menu = $('slash-menu');
    const inp = $('composer-input');
    const btn = $('btn-slash');
    S.slashMenu.open = false;
    S.slashMenu.items = [];
    S.slashMenu.activeIndex = 0;
    S.slashMenu.listSig = '';
    if (menu) {
      menu.innerHTML = '';
      setVisible(menu, false);
    }
    if (inp) {
      inp.setAttribute('aria-expanded', 'false');
      inp.removeAttribute('aria-activedescendant');
    }
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('is-active');
    }
  }

  function setSlashMenuActive(index, opts = {}) {
    const items = S.slashMenu.items;
    if (!items.length) return;
    const len = items.length;
    const next = ((index % len) + len) % len;
    S.slashMenu.activeIndex = next;
    const menu = $('slash-menu');
    const inp = $('composer-input');
    if (menu) {
      const nodes = menu.querySelectorAll('.slash-item');
      nodes.forEach((node, i) => {
        const on = i === next;
        node.classList.toggle('is-active', on);
        node.setAttribute('aria-selected', String(on));
        if (on && opts.scroll) {
          try { node.scrollIntoView({ block: 'nearest' }); } catch {}
        }
      });
    }
    if (inp) inp.setAttribute('aria-activedescendant', `slash-opt-${next}`);
  }

  function moveSlashMenuActive(delta) {
    if (!S.slashMenu.open || !S.slashMenu.items.length) return;
    setSlashMenuActive(S.slashMenu.activeIndex + delta, { scroll: true });
  }

  function renderSlashMenu(opts = {}) {
    const menu = $('slash-menu');
    const inp = $('composer-input');
    const btn = $('btn-slash');
    if (!menu) return;
    const items = S.slashMenu.items;
    const sig = items.length
      ? items.map(c => `${c.type}:${c.name}`).join('|')
      : (S.slashCommandsLoading ? '__loading__' : '__empty__');

    if (S.slashMenu.listSig !== sig || menu.hidden) {
      S.slashMenu.listSig = sig;
      if (!items.length) {
        const msg = S.slashCommandsLoading ? '正在加载斜杠命令…' : '暂无可用斜杠命令';
        menu.innerHTML = `<div class="slash-menu-empty">${esc(msg)}</div>`;
      } else {
        const rows = items.map((cmd, idx) => {
          const active = idx === S.slashMenu.activeIndex;
          const tag = cmd.type === 'mcp' ? 'MCP' : (cmd.type === 'skill' ? 'Skill' : (cmd.type === 'workflow' ? 'Flow' : ''));
          const tip = `/${cmd.name}${cmd.description ? ` — ${cmd.description}` : ''}`;
          return `<button type="button" class="slash-item${active ? ' is-active' : ''}" role="option" id="slash-opt-${idx}" aria-selected="${String(active)}" data-slash-idx="${idx}" data-cmd-type="${esc(cmd.type)}" title="${esc(tip)}">` +
            `<span class="slash-item-ico" aria-hidden="true">${slashIconSvg(cmd.icon, cmd.type)}</span>` +
            `<span class="slash-item-name">${esc(cmd.name)}</span>` +
            (cmd.description ? `<span class="slash-item-desc">${esc(cmd.description)}</span>` : '') +
            (tag ? `<span class="slash-item-tag">${esc(tag)}</span>` : '') +
            `</button>`;
        }).join('');
        menu.innerHTML = `<div class="slash-menu-list">${rows}</div>`;
        if (!opts.keepScroll) menu.scrollTop = 0;
      }
    }
    setVisible(menu, true);
    if (inp) {
      inp.setAttribute('aria-expanded', 'true');
      if (items.length) inp.setAttribute('aria-activedescendant', `slash-opt-${S.slashMenu.activeIndex}`);
      else inp.removeAttribute('aria-activedescendant');
    }
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.classList.add('is-active');
    }
  }

  function updateSlashMenuFromInput(opts = {}) {
    if (isReadonly() || !S.authed) {
      if (S.slashMenu.open) closeSlashMenu();
      return;
    }
    const inp = $('composer-input');
    const hit = detectSlashToken(inp);
    if (!hit) {
      if (S.slashMenu.open) closeSlashMenu();
      return;
    }
    const mainScope = normalizeSlashScope({ threadId: S.threadId });
    if (!S.slashCommandsLoadedAt || S.slashCommandsScopeKey !== mainScope.key || (Date.now() - S.slashCommandsLoadedAt) >= SLASH_CMD_TTL_MS) {
      loadSlashCommands({ silent: true, ...mainScope });
    }
    const prevName = (opts.keepActive && S.slashMenu.items[S.slashMenu.activeIndex])
      ? S.slashMenu.items[S.slashMenu.activeIndex].name
      : '';
    const sameQuery = S.slashMenu.open && S.slashMenu.query === hit.query;
    const filtered = filterSlashCommands(hit.query);
    if (!filtered.length) {
      if (hit.query === '' && (S.slashCommandsLoading || opts.showEmpty)) {
        S.slashMenu.open = true;
        S.slashMenu.query = hit.query;
        S.slashMenu.replaceStart = hit.replaceStart;
        S.slashMenu.replaceEnd = hit.replaceEnd;
        S.slashMenu.items = [];
        S.slashMenu.activeIndex = 0;
        renderSlashMenu();
        return;
      }
      if (S.slashMenu.open) closeSlashMenu();
      return;
    }
    S.slashMenu.open = true;
    S.slashMenu.query = hit.query;
    S.slashMenu.replaceStart = hit.replaceStart;
    S.slashMenu.replaceEnd = hit.replaceEnd;
    S.slashMenu.items = filtered;
    if (sameQuery || opts.keepActive) {
      const keptIdx = prevName ? filtered.findIndex(c => c.name === prevName) : -1;
      S.slashMenu.activeIndex = keptIdx >= 0
        ? keptIdx
        : Math.min(S.slashMenu.activeIndex, filtered.length - 1);
    } else {
      S.slashMenu.activeIndex = 0;
    }
    renderSlashMenu({ keepScroll: sameQuery || Boolean(opts.keepActive) });
    if (sameQuery) setSlashMenuActive(S.slashMenu.activeIndex);
  }

  function selectSlashCommand(idx) {
    const cmd = S.slashMenu.items[idx];
    const inp = $('composer-input');
    if (!cmd || !inp || isReadonly()) {
      closeSlashMenu();
      return;
    }
    if (isMobileLayout() && S.mobileInputMode !== 'text') {
      setMobileInputMode('text', { focus: false });
    }
    const val = String(inp.value || '');
    const start = Math.max(0, Math.min(S.slashMenu.replaceStart, val.length));
    const end = Math.max(start, Math.min(S.slashMenu.replaceEnd, val.length));
    const before = val.slice(0, start);
    const after = val.slice(end);
    const needLead = before.length > 0 && !/\s$/.test(before);
    const prefix = needLead ? ' ' : '';
    const insertText = `${prefix}/${cmd.name}${after.startsWith(' ') ? '' : ' '}`;
    const nextCaret = start + insertText.length;
    inp.value = before + insertText + after;
    closeSlashMenu();
    try { inp.focus({ preventScroll: true }); } catch { try { inp.focus(); } catch {} }
    try { inp.setSelectionRange(nextCaret, nextCaret); } catch {}
    autoGrowInput();
    saveCurrentDraft();
    syncComposerState();
  }

  function triggerSlashShortcut() {
    if (isReadonly() || !S.authed) return;
    setMobileMoreOpen(false);
    const inp = $('composer-input');
    if (!inp) return;
    if (isMobileLayout() && S.mobileInputMode === 'voice') {
      setMobileInputMode('text');
    }
    if (S.slashMenu.open) {
      closeSlashMenu();
      try { inp.focus({ preventScroll: true }); } catch { try { inp.focus(); } catch {} }
      return;
    }
    const val = String(inp.value || '');
    const wasFocused = document.activeElement === inp;
    let start = typeof inp.selectionStart === 'number' ? inp.selectionStart : val.length;
    let end = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : start;
    if (!wasFocused && val.length > 0 && start === 0 && end === 0) {
      start = val.length;
      end = val.length;
    }
    try { inp.focus({ preventScroll: true }); } catch { try { inp.focus(); } catch {} }
    try { inp.setSelectionRange(start, end); } catch {}
    if (detectSlashToken(inp)) {
      updateSlashMenuFromInput({ showEmpty: true });
      return;
    }
    const before = val.slice(0, start);
    const after = val.slice(end);
    const insert = (!before || /\s$/.test(before)) ? '/' : ' /';
    const nextCaret = start + insert.length;
    inp.value = before + insert + after;
    try { inp.setSelectionRange(nextCaret, nextCaret); } catch {}
    autoGrowInput();
    saveCurrentDraft();
    syncComposerState();
    updateSlashMenuFromInput({ showEmpty: true });
  }

  async function interruptThread() {
    if (isReadonly() || !S.threadId) return;
    try {
      await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(S.threadId)}/interrupt`), {});
      showToast('已发送停止信号', 'ok');
      fetchThreadHttp(S.threadId, { silent: true });
    } catch (err) {
      showToast(err.message || '停止失败', 'error');
    }
  }

  async function sendMessage() {
    closeSlashMenu();
    if (isReadonly()) return;
    if (S.voice.stopPromise) {
      await S.voice.stopPromise;
    } else if (S.voice.state === 'recording' && S.voice.liveMode) {
      await stopAndTranscribeVoice();
    }
    const inp = $('composer-input');
    const rawText = inp ? inp.value : '';
    const trimmed = rawText.trim();
    if (S.attachments.some(a => a && a.uploading)) {
      showToast('附件正在上传中，请稍候', 'warn');
      return;
    }
    const images = S.attachments.filter(a => a && a.kind !== 'file' && a.dataUrl).map(a => ({ name: a.name, mime: a.mime, dataUrl: a.dataUrl }));
    const uploadedFiles = S.attachments.filter(a => a && a.kind === 'file' && a.path).map(a => ({ name: a.name, mime: a.mime, size: a.size, path: a.path }));
    const textBlocks = S.btwRefs.map(r => ({
      sideQuestionId: r.sideQuestionId,
      title: r.title,
      label: r.label,
      content: r.content,
    }));
    if (S.sending) return;
    if (!trimmed && !images.length && !uploadedFiles.length && !textBlocks.length) {
      if (S.thread && S.thread.running) return interruptThread();
      return;
    }
    const sendText = textBlocks.length > 0
      ? trimmed
      : (trimmed || (uploadedFiles.length ? '请查看附带的文件' : '请查看附带图片'));
    if (sendText && sendText.startsWith('/') && !S.slashCommands.length) {
      await loadSlashCommands({ silent: true, threadId: S.threadId });
    }
    const slashCommand = sendText ? matchLeadingSlashCommand(sendText) : null;
    S.sending = true;
    syncComposerState();
    try {
      if (!S.threadId) {
        const createBody = {
          text: sendText,
          model: S.settings.model,
          effort: S.settings.effort,
          permissionMode: S.settings.permissionMode,
          settings: { model: S.settings.model, effort: S.settings.effort, permissionMode: S.settings.permissionMode },
        };
        if (images.length) createBody.images = images;
        if (uploadedFiles.length) createBody.files = uploadedFiles;
        if (textBlocks.length) createBody.textBlocks = textBlocks;
        if (slashCommand) createBody.slashCommand = slashCommand;
        const created = await apiFetch(withBase('/remote/create'), createBody);
        const newId = created && created.id;
        if (inp) inp.value = '';
        S.attachments = [];
        S.btwRefs = [];
        autoGrowInput();
        renderBtwReferences();
        renderAttachments();
        await fetchThreads({ silent: true });
        if (newId) openThread(newId);
      } else {
        const tid = S.threadId;
        const sendBody = {
          text: sendText,
          model: S.settings.model,
          effort: S.settings.effort,
          permissionMode: S.settings.permissionMode,
          images,
          files: uploadedFiles,
        };
        if (textBlocks.length) sendBody.textBlocks = textBlocks;
        if (slashCommand) sendBody.slashCommand = slashCommand;
        const shouldQueue = Boolean(S.thread && S.thread.running);
        if (shouldQueue) {
          const qRes = await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/queue`), sendBody);
          if (S.thread && S.threadId === tid && qRes && Array.isArray(qRes.items)) {
            S.thread.queuedMessages = qRes.items;
            S.queuedCollapsed = false;
            renderQueuedBar(S.thread);
          }
        } else {
          await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(tid)}/send`), sendBody);
        }
        if (inp) inp.value = '';
        S.attachments = [];
        S.btwRefs = [];
        S.drafts.delete(tid);
        S.autoStick = true;
        autoGrowInput();
        renderBtwReferences();
        renderAttachments();
        if (!shouldQueue) {
          setTimeout(() => { if (S.threadId === tid) fetchThreadHttp(tid, { silent: true }); }, 350);
        }
      }
    } catch (err) {
      showToast(err.message || '发送失败', 'error');
    } finally {
      S.sending = false;
      syncComposerState();
    }
  }
  function ensureAppStyles() {
    if (document.getElementById('studio-app-extra-css')) return;
    const st = document.createElement('style');
    st.id = 'studio-app-extra-css';
    st.textContent = [
      '.proj-group-row{display:flex;align-items:center;gap:2px;}',
      '.proj-group-row .proj-group-header{flex:1;min-width:0;}',
      '.proj-add-btn{width:24px;height:24px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;color:var(--fg-muted);flex-shrink:0;opacity:.75;transition:background .12s,color .12s,opacity .12s;}',
      '.proj-add-btn:hover{background:var(--bg-hover);color:var(--accent);opacity:1;}',
      '.proj-add-btn svg{width:13px;height:13px;}',
      '.proj-more-btn{width:100%;padding:5px 9px;margin-top:2px;border-radius:7px;font-size:12px;color:var(--accent);text-align:left;transition:background .12s;}',
      '.proj-more-btn:hover{background:var(--accent-soft);}',
      '.thread-sub-badge{font-size:10.5px;padding:0 5px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-weight:600;flex-shrink:0;}',
      '.studio-form-col{display:flex;flex-direction:column;gap:14px;}',
      '.studio-field{display:flex;flex-direction:column;gap:6px;}',
      '.studio-field label{font-size:12.4px;font-weight:600;color:var(--fg-secondary);}',
      '.studio-select,.studio-input,.studio-textarea{width:100%;border-radius:10px;border:1px solid var(--border-strong);background:var(--bg-canvas);color:var(--fg);padding:8px 11px;font-size:13.6px;}',
      '.studio-textarea{min-height:84px;resize:vertical;line-height:1.5;}',
      '.studio-select:focus,.studio-input:focus,.studio-textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);}',
      '.seg-row{display:flex;flex-wrap:wrap;gap:6px;}',
      '.seg-btn{padding:6px 11px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-canvas);color:var(--fg-secondary);font-size:12.4px;font-weight:550;transition:all .13s;}',
      '.seg-btn:hover{border-color:var(--accent-border);color:var(--fg);}',
      '.seg-btn.is-active{background:var(--accent-soft);border-color:var(--accent);color:var(--accent);font-weight:620;}',
      '.model-route-group{display:flex;flex-direction:column;gap:4px;margin-bottom:12px;}',
      '.model-route-hd{font-size:11.2px;font-weight:650;color:var(--fg-muted);letter-spacing:.04em;padding:2px 4px;text-transform:uppercase;}',
      '.model-opt-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:9px 11px;border-radius:10px;border:1px solid var(--border);background:var(--bg-canvas);text-align:left;transition:border-color .13s,background .13s;}',
      '.model-opt-row:hover{border-color:var(--accent-border);background:var(--bg-hover);}',
      '.model-opt-row.is-active{border-color:var(--accent);background:var(--accent-soft);}',
      '.model-opt-name{font-size:13.2px;font-weight:580;color:var(--fg);}',
      '.model-opt-meta{font-size:11.4px;color:var(--fg-muted);}',
      '.mode-opt-row{display:flex;flex-direction:column;gap:2px;width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg-canvas);text-align:left;margin-bottom:7px;transition:all .13s;}',
      '.mode-opt-row:hover{border-color:var(--accent-border);background:var(--bg-hover);}',
      '.mode-opt-row.is-active{border-color:var(--accent);background:var(--accent-soft);}',
      '.mode-opt-title{font-size:13.4px;font-weight:600;color:var(--fg);display:flex;align-items:center;justify-content:space-between;}',
      '.mode-opt-desc{font-size:12px;color:var(--fg-muted);}',
      '.ask-err{font-size:12.4px;color:var(--err);}',
      '.status-badge[data-state="connected"] .status-dot{background:var(--ok);}',
      '.turn.is-highlighted{outline:2px solid var(--accent);outline-offset:6px;border-radius:12px;transition:outline-color .4s;}',
      '.composer-wrap.is-dragover,#new-chat-form.is-dragover{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);}',
      '#new-chat-form.is-dragover{border-radius:10px;}',
      '.nc-attachments{margin-bottom:2px;}',
      '.nc-att-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.nc-att-btn{font-size:12.6px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg-canvas);color:var(--fg-secondary);display:inline-flex;align-items:center;gap:6px;cursor:pointer;}',
      '.nc-att-btn:hover,.nc-att-btn.is-active{border-color:var(--accent-border);color:var(--accent);background:var(--accent-soft);}',
      '.nc-att-btn.is-active{border-color:var(--accent);}',
      '.nc-att-btn svg{width:15px;height:15px;}',
      '.nc-att-hint{font-size:11.6px;color:var(--fg-muted);}',
      '.nc-slash-menu{position:absolute;z-index:130;}',
      '.md-inline-img-btn{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;max-width:100%;}',
      '.md-inline-img-cap{font-size:11.5px;color:var(--fg-muted);}',
      '@media (max-width:860px){.studio-select,.studio-input,.studio-textarea{font-size:16px;}}',
    ].join('');
    document.head.appendChild(st);
  }

  function closeModal() {
    const root = $('modal-root');
    if (root) {
      root.querySelectorAll('.doc-preview-modal').forEach(m => {
        if (typeof m._cleanupHtmlPreview === 'function') {
          try { m._cleanupHtmlPreview(); } catch {}
          m._cleanupHtmlPreview = null;
        }
      });
      root.querySelectorAll('[data-modal-cleanup]').forEach(el => {
        if (typeof el._cleanupModal === 'function') {
          try { el._cleanupModal(); } catch {}
          el._cleanupModal = null;
        }
      });
      root.querySelectorAll('video, audio').forEach(m => {
        try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
      });
      const diffClose = root.querySelector('.diff-modal-backdrop [data-act="close"]');
      if (diffClose) diffClose.click();
      root.innerHTML = '';
    }
    S.modalCloseFn = null;
    S.modalSlashRefresh = null;
    S.modalSlashCloseIfOpen = null;
  }

  function openModal(content, opts = {}) {
    interruptLiveVoiceRecording();
    const root = $('modal-root');
    if (!root) return null;
    closeModal();

    let backdrop;
    if (content instanceof Element && content.classList.contains('modal-backdrop')) {
      backdrop = content;
    } else {
      backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      backdrop.setAttribute('role', 'presentation');
      if (opts.rawDialog) {
        mountContent(backdrop, content);
      } else {
        const dialog = document.createElement('div');
        dialog.className = `modal-dialog${opts.wide ? ' modal-wide' : ''}`;
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        if (opts.maxWidth) dialog.style.maxWidth = opts.maxWidth;
        mountContent(dialog, content);
        backdrop.appendChild(dialog);
      }
    }

    backdrop.addEventListener('click', ev => {
      if (ev.target === backdrop || ev.target.closest('[data-close-modal]')) {
        closeModal();
      }
    });
    root.appendChild(backdrop);
    S.modalCloseFn = closeModal;
    return backdrop;
  }

  const MAX_DOC_PREVIEW_BYTES = 2 * 1024 * 1024;

  function buildForceDownloadUrl(rawUrl) {
    const u = String(rawUrl || '').trim();
    if (!u) return '#';
    const hashIdx = u.indexOf('#');
    const main = hashIdx >= 0 ? u.slice(0, hashIdx) : u;
    const hash = hashIdx >= 0 ? u.slice(hashIdx) : '';
    if (/(?:^|[?&])download=(?:1|true)(?:&|$)/i.test(main)) return u;
    return `${main}${main.includes('?') ? '&' : '?'}download=1${hash}`;
  }

  function deriveHtmlPreviewUrl(fileUrl, fileName) {
    const u = String(fileUrl || '').trim();
    if (!u) return '';
    const m = /^(.*\/api\/sessions\/[^/]+)\/files\/([0-9a-f]{64})(?:[?#].*)?$/i.exec(u);
    if (!m) return '';
    const baseName = String(fileName || 'index.html').split(/[\\/]/).pop() || 'index.html';
    return `${m[1]}/preview/${m[2]}/${encodeURIComponent(baseName)}`;
  }

  function extractDocDir(rawPath) {
    const clean = stripLocalFileUri(rawPath || '').replace(/[?#].*$/, '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    return idx > 0 ? clean.slice(0, idx) : '';
  }

  function splitMarkdownFrontmatter(raw) {
    const text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
    if (!text.startsWith('---\n')) return { frontmatter: '', body: text };
    const lines = text.split('\n');
    const maxEnd = Math.min(lines.length - 1, 45);
    let endIdx = -1;
    for (let i = 1; i <= maxEnd; i++) {
      if (/^---\s*$/.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
    if (endIdx <= 1) return { frontmatter: '', body: text };
    const fmLines = lines.slice(1, endIdx);
    const hasKeyVal = fmLines.some(l => /^[A-Za-z0-9_.-]+\s*:/.test(l.trim()));
    if (!hasKeyVal) return { frontmatter: '', body: text };
    return {
      frontmatter: fmLines.join('\n').trim(),
      body: lines.slice(endIdx + 1).join('\n').replace(/^\n+/, ''),
    };
  }

  function parseLineRangeAnchor(anchor) {
    const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(String(anchor || '').trim());
    if (!m) return null;
    const start = parseInt(m[1], 10);
    const end = m[2] ? parseInt(m[2], 10) : start;
    if (!Number.isFinite(start) || start <= 0) return null;
    return { start, end: Number.isFinite(end) && end >= start ? end : start };
  }

  function renderDocSourceHtml(rawText, kind, lineRange) {
    const lines = String(rawText == null ? '' : rawText).replace(/\r\n?/g, '\n').split('\n');
    const lang = kind === 'html' ? 'html' : 'markdown';
    const hl = SR().highlightCode;
    const rows = lines.map((line, idx) => {
      const ln = idx + 1;
      const isHl = Boolean(lineRange && ln >= lineRange.start && ln <= lineRange.end);
      const codeHtml = hl ? hl(line, lang) : esc(line);
      return `<tr class="doc-src-row${isHl ? ' is-hl' : ''}" data-ln="${ln}"><td class="doc-src-ln">${ln}</td><td class="doc-src-code">${codeHtml || '&nbsp;'}</td></tr>`;
    }).join('');
    return `<div class="doc-preview-source"><table class="doc-src-table"><tbody>${rows}</tbody></table></div>`;
  }

  async function resolveFileEntryForPreview(cleanPath) {
    const p = stripLocalFileUri(cleanPath);
    if (!p) return null;
    const cached = S.resolvedFiles.get(p);
    if (cached && cached.ok && cached.file && cached.file.downloadUrl) return cached;
    const tid = S.threadId || S.swarmConvId || '';
    if (!tid || !S.authed) return cached || null;
    const res = await apiFetch(withBase('/api/v2/files/resolve'), { threadId: tid, paths: [p] });
    const map = (res && res.results) || {};
    const entry = map[p] || Object.values(map)[0] || null;
    if (entry) S.resolvedFiles.set(p, entry);
    return entry;
  }

  function openDocumentPreviewModal(initialTarget) {
    if (!initialTarget) return null;
    const history = [initialTarget];
    let curIdx = 0;
    let mode = 'rendered';
    let rawText = '';
    let loadSeq = 0;
    let loadedOk = false;
    let rawLoaded = false;
    let livePreviewUrl = '';
    let isFullscreen = false;

    const modal = document.createElement('div');
    modal.className = 'doc-preview-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const icons = SR().icons || {};
    const closeSvg = icons.close || '&times;';
    const svgBack = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgRefresh = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.42M13 3.2v2.4h-2.4" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgLink = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.6 9.4l2.8-2.8M5.4 10.6l-1.1 1.1a2.3 2.3 0 0 1-3.25-3.25l1.7-1.7a2.3 2.3 0 0 1 3.25 0M10.6 5.4l1.1-1.1a2.3 2.3 0 0 1 3.25 3.25l-1.7 1.7a2.3 2.3 0 0 1-3.25 0" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgCopy = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" stroke="currentColor" stroke-width="1.45"/><path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>';
    const svgCheck = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1L12.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgDownload = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.6v7.4M5 7.4L8 10.4l3-3M2.8 12.6h10.4" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgExpand = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 2.6h3.4V6M6 13.4H2.6V10M13.4 2.6L9.4 6.6M2.6 13.4l4-4" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const svgShrink = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.6 6.4h3.2M9.6 6.4V3.2M9.6 6.4l3.6-3.6M6.4 9.6H3.2M6.4 9.6v3.2M6.4 9.6l-3.6 3.6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    modal.innerHTML =
      '<div class="doc-preview-head">' +
        '<div class="doc-preview-top">' +
          '<div class="doc-preview-meta">' +
            '<button type="button" class="doc-icon-btn doc-preview-back" data-doc-act="back" aria-label="返回上一篇" title="返回上一篇" hidden>' + svgBack + '</button>' +
            '<span class="doc-preview-badge" data-doc-badge>MD</span>' +
            '<div class="doc-preview-title-box">' +
              '<div class="doc-preview-title-row">' +
                '<span class="doc-preview-title" data-doc-title>文档预览</span>' +
                '<span class="doc-preview-size" data-doc-size hidden></span>' +
              '</div>' +
              '<div class="doc-preview-sub" data-doc-path hidden></div>' +
            '</div>' +
          '</div>' +
          '<div class="doc-preview-win-btns">' +
            '<button type="button" class="doc-icon-btn" data-doc-act="fullscreen" aria-label="全屏切换" title="全屏">' + svgExpand + '</button>' +
            '<button type="button" class="doc-icon-btn doc-close-btn" data-close-modal="1" aria-label="关闭" title="关闭">' + closeSvg + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="doc-preview-bar">' +
          '<div class="doc-preview-seg" role="tablist" aria-label="预览视图">' +
            '<button type="button" class="doc-preview-seg-btn is-active" role="tab" aria-selected="true" data-doc-mode="rendered">渲染</button>' +
            '<button type="button" class="doc-preview-seg-btn" role="tab" aria-selected="false" data-doc-mode="source">源码</button>' +
          '</div>' +
          '<div class="doc-preview-tools">' +
            '<button type="button" class="doc-icon-btn" data-doc-act="reload" aria-label="刷新" title="重新加载最新内容">' + svgRefresh + '</button>' +
            '<button type="button" class="doc-icon-btn" data-doc-act="copy-link" aria-label="复制链接" title="复制在线预览链接" hidden>' + svgLink + '</button>' +
            '<button type="button" class="doc-icon-btn" data-doc-act="copy" aria-label="复制源码" title="复制源码">' + svgCopy + '</button>' +
            '<a class="doc-preview-dl" data-doc-dl href="#" download>' + svgDownload + '<span>下载</span></a>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="doc-preview-body" data-doc-body></div>';

    const backBtn = modal.querySelector('[data-doc-act="back"]');
    const badgeEl = modal.querySelector('[data-doc-badge]');
    const titleEl = modal.querySelector('[data-doc-title]');
    const sizeEl = modal.querySelector('[data-doc-size]');
    const pathEl = modal.querySelector('[data-doc-path]');
    const barEl = modal.querySelector('.doc-preview-bar');
    const segEl = modal.querySelector('.doc-preview-seg');
    const reloadBtn = modal.querySelector('[data-doc-act="reload"]');
    const copyLinkBtn = modal.querySelector('[data-doc-act="copy-link"]');
    const copyBtn = modal.querySelector('[data-doc-act="copy"]');
    const fsBtn = modal.querySelector('[data-doc-act="fullscreen"]');
    const dlLink = modal.querySelector('[data-doc-dl]');
    const bodyEl = modal.querySelector('[data-doc-body]');
    const modeBtns = Array.from(modal.querySelectorAll('[data-doc-mode]'));

    const releaseEmbeddedMedia = () => {
      bodyEl.querySelectorAll('video, audio').forEach(m => {
        try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
      });
      if (typeof modal._cleanupHtmlPreview === 'function') {
        try { modal._cleanupHtmlPreview(); } catch {}
        modal._cleanupHtmlPreview = null;
      }
    };

    const updateModeButtons = () => {
      modeBtns.forEach(btn => {
        const active = btn.dataset.docMode === mode;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    };

    const ensureRawText = async (seq) => {
      if (rawLoaded) return true;
      const cur = history[curIdx];
      if (!cur || !cur.url) return false;
      if (cur.size != null && cur.size > MAX_DOC_PREVIEW_BYTES) {
        return false;
      }
      const resp = await fetch(cur.url, { credentials: 'same-origin', cache: 'no-cache' });
      if (seq !== loadSeq) return false;
      if (!resp.ok) throw new Error(`加载失败（HTTP ${resp.status}）`);
      rawText = await resp.text();
      if (seq !== loadSeq) return false;
      rawLoaded = true;
      if (cur.size == null) {
        const byteLen = new Blob([rawText]).size;
        cur.size = byteLen;
        sizeEl.textContent = formatBytes(byteLen);
        sizeEl.hidden = false;
      }
      return true;
    };

    const renderContent = async () => {
      const cur = history[curIdx];
      if (!cur || !loadedOk) return;
      const seq = loadSeq;
      releaseEmbeddedMedia();
      bodyEl.scrollTop = 0;
      bodyEl.classList.toggle('is-iframe-mode', mode === 'rendered' && cur.kind === 'html');
      bodyEl.classList.toggle('is-video-mode', cur.kind === 'video');
      if (cur.kind === 'video') {
        const forceDlUrl = buildForceDownloadUrl(cur.url);
        const wrap = document.createElement('div');
        wrap.className = 'doc-preview-video-wrap';
        const video = document.createElement('video');
        video.className = 'doc-preview-video';
        video.controls = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.preload = 'metadata';
        video.src = cur.url;
        video.addEventListener('error', () => {
          if (seq !== loadSeq) return;
          wrap.innerHTML =
            `<div class="doc-preview-state is-error">` +
              `<p>当前浏览器/WebView 暂不支持该视频编码（例如 HEVC/H.265），请下载后用系统播放器打开。</p>` +
              `<a class="btn-primary" href="${esc(forceDlUrl)}" download="${esc(cur.name || 'video.mp4')}">下载视频</a>` +
            `</div>`;
        });
        wrap.appendChild(video);
        bodyEl.innerHTML = '';
        bodyEl.appendChild(wrap);
        return;
      }
      if (cur.kind === 'audio') {
        const wrap = document.createElement('div');
        wrap.className = 'doc-preview-audio-wrap';
        const label = document.createElement('div');
        label.className = 'doc-preview-audio-title';
        label.textContent = cur.name || '音频预览';
        const audio = document.createElement('audio');
        audio.className = 'doc-preview-audio';
        audio.controls = true;
        audio.preload = 'metadata';
        audio.src = cur.url;
        wrap.appendChild(label);
        wrap.appendChild(audio);
        bodyEl.innerHTML = '';
        bodyEl.appendChild(wrap);
        return;
      }
      if (mode === 'source') {
        if (!rawLoaded) {
          bodyEl.innerHTML = '<div class="doc-preview-state">正在读取源码…</div>';
          try {
            const ok = await ensureRawText(seq);
            if (!ok) {
              if (seq === loadSeq) {
                const forceDlUrl = buildForceDownloadUrl(cur.url);
                bodyEl.innerHTML =
                  `<div class="doc-preview-state">` +
                    `<p>该文件较大，超出源码查看上限（2 MB），请直接下载查看。</p>` +
                    `<a class="btn-primary" href="${esc(forceDlUrl)}" download="${esc(cur.name || 'document')}">下载文件</a>` +
                  `</div>`;
              }
              return;
            }
          } catch (err) {
            if (seq === loadSeq) {
              bodyEl.innerHTML = `<div class="doc-preview-state is-error">${esc((err && err.message) || '读取源码失败')}</div>`;
            }
            return;
          }
        }
        const lineRange = parseLineRangeAnchor(cur.lineAnchor);
        bodyEl.innerHTML = renderDocSourceHtml(rawText, cur.kind, lineRange);
        if (lineRange) {
          const firstHl = bodyEl.querySelector('.doc-src-row.is-hl');
          if (firstHl && typeof firstHl.scrollIntoView === 'function') {
            requestAnimationFrame(() => firstHl.scrollIntoView({ block: 'center' }));
          }
        }
        return;
      }
      if (cur.kind === 'html') {
        const wrap = document.createElement('div');
        wrap.className = 'doc-preview-iframe-wrap';

        const vpBox = document.createElement('div');
        vpBox.className = 'doc-html-viewport';

        const stage = document.createElement('div');
        stage.className = 'doc-html-stage';

        const sizer = document.createElement('div');
        sizer.className = 'doc-html-sizer';

        const iframe = document.createElement('iframe');
        iframe.className = 'doc-preview-iframe';
        iframe.title = cur.name || 'HTML 在线预览';
        if (livePreviewUrl) {
          iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads');
          iframe.setAttribute('referrerpolicy', 'same-origin');
          iframe.src = livePreviewUrl;
        } else {
          iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals');
          iframe.setAttribute('referrerpolicy', 'no-referrer');
          iframe.srcdoc = rawText;
        }
        sizer.appendChild(iframe);
        stage.appendChild(sizer);

        const panOverlay = document.createElement('div');
        panOverlay.className = 'doc-html-pan-overlay';
        panOverlay.hidden = true;
        vpBox.appendChild(stage);
        vpBox.appendChild(panOverlay);

        const htmlBar = document.createElement('div');
        htmlBar.className = 'doc-html-bar';
        htmlBar.innerHTML =
          '<button type="button" class="doc-html-chip" data-html-vp title="切换虚拟视口宽度">自适应</button>' +
          '<div class="doc-html-zoom">' +
            '<button type="button" class="doc-html-zbtn" data-html-zoom="out" aria-label="缩小">−</button>' +
            '<button type="button" class="doc-html-zpct" data-html-zoom="fit" title="点击恢复适合屏幕">100%</button>' +
            '<button type="button" class="doc-html-zbtn" data-html-zoom="in" aria-label="放大">+</button>' +
          '</div>' +
          '<button type="button" class="doc-html-chip" data-html-pan aria-pressed="false" title="开启后单指拖动平移页面，关闭可点击页面内按钮">移动</button>';

        wrap.appendChild(vpBox);
        wrap.appendChild(htmlBar);
        bodyEl.innerHTML = '';
        bodyEl.appendChild(wrap);

        const vpBtn = htmlBar.querySelector('[data-html-vp]');
        const zoomOutBtn = htmlBar.querySelector('[data-html-zoom="out"]');
        const zoomFitBtn = htmlBar.querySelector('[data-html-zoom="fit"]');
        const zoomInBtn = htmlBar.querySelector('[data-html-zoom="in"]');
        const panBtn = htmlBar.querySelector('[data-html-pan]');

        const MIN_SCALE = 0.2;
        const MAX_SCALE = 2.5;
        const VP_LABELS = { auto: '自适应', desktop: '桌面 1440', tablet: '平板 1024' };
        let vpMode = 'auto';
        let userPickedVp = false;
        let fitLocked = true;
        let scale = 1;
        let virtualW = 0;
        let virtualH = 0;
        let panMode = false;
        let settleTimers = [];

        const clampScale = (v) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(v * 1000) / 1000));

        const getVirtualWidth = () => {
          const sw = Math.max(280, stage.clientWidth || vpBox.clientWidth || 360);
          if (vpMode === 'desktop') return 1440;
          if (vpMode === 'tablet') return 1024;
          return sw;
        };

        const measureDocHeight = (vw, minH) => {
          try {
            const doc = iframe.contentDocument;
            if (!doc) return minH;
            const de = doc.documentElement;
            const bd = doc.body;
            const h = Math.max(
              de ? de.scrollHeight : 0,
              bd ? bd.scrollHeight : 0,
              minH
            );
            return Math.min(Math.max(h, minH), 14000);
          } catch {
            return minH;
          }
        };

        const applyViewportLayout = ({ keepCenter = false, anchorX = 0.5, anchorY = 0.5, nextScale = null } = {}) => {
          const sw = Math.max(260, stage.clientWidth || vpBox.clientWidth || 360);
          const sh = Math.max(260, stage.clientHeight || vpBox.clientHeight || 480);
          const prevScale = scale;
          const prevScrollL = stage.scrollLeft;
          const prevScrollT = stage.scrollTop;

          virtualW = getVirtualWidth();
          const fitScale = clampScale(vpMode === 'auto' ? 1 : Math.min(1, sw / virtualW));
          if (nextScale != null) {
            scale = clampScale(nextScale);
            fitLocked = Math.abs(scale - fitScale) < 0.015;
          } else if (fitLocked) {
            scale = fitScale;
          } else {
            scale = clampScale(scale);
          }

          const isScaled = vpMode !== 'auto' || Math.abs(scale - 1) > 0.01;
          vpBtn.textContent = VP_LABELS[vpMode] || '自适应';
          vpBtn.classList.toggle('is-active', vpMode !== 'auto');
          zoomFitBtn.textContent = `${Math.round(scale * 100)}%`;
          zoomOutBtn.disabled = scale <= MIN_SCALE + 0.005;
          zoomInBtn.disabled = scale >= MAX_SCALE - 0.005;

          if (!isScaled) {
            stage.classList.remove('is-scaled');
            sizer.style.width = '100%';
            sizer.style.height = '100%';
            iframe.style.width = '100%';
            iframe.style.height = '100%';
            iframe.style.transform = '';
            return;
          }

          stage.classList.add('is-scaled');
          const minVirtualH = Math.max(Math.ceil(sh / scale), vpMode === 'desktop' ? 900 : 720);
          iframe.style.width = `${virtualW}px`;
          iframe.style.transform = `scale(${scale})`;
          virtualH = measureDocHeight(virtualW, minVirtualH);
          iframe.style.height = `${virtualH}px`;
          sizer.style.width = `${Math.ceil(virtualW * scale)}px`;
          sizer.style.height = `${Math.ceil(virtualH * scale)}px`;

          if (keepCenter && prevScale > 0) {
            const ratio = scale / prevScale;
            const focalX = prevScrollL + sw * anchorX;
            const focalY = prevScrollT + sh * anchorY;
            stage.scrollLeft = Math.max(0, focalX * ratio - sw * anchorX);
            stage.scrollTop = Math.max(0, focalY * ratio - sh * anchorY);
          }
        };

        const setPanMode = (on) => {
          panMode = Boolean(on);
          panOverlay.hidden = !panMode;
          panBtn.classList.toggle('is-active', panMode);
          panBtn.setAttribute('aria-pressed', panMode ? 'true' : 'false');
          panBtn.textContent = panMode ? '移动中' : '移动';
        };

        const setVpMode = (nextMode, { manual = true } = {}) => {
          if (manual) userPickedVp = true;
          vpMode = nextMode;
          fitLocked = true;
          applyViewportLayout();
          stage.scrollLeft = 0;
          stage.scrollTop = 0;
          const t = setTimeout(() => applyViewportLayout(), 120);
          settleTimers.push(t);
        };

        vpBtn.addEventListener('click', () => {
          const order = ['auto', 'desktop', 'tablet'];
          const next = order[(order.indexOf(vpMode) + 1) % order.length];
          setVpMode(next, { manual: true });
        });

        zoomOutBtn.addEventListener('click', () => {
          applyViewportLayout({ keepCenter: true, nextScale: scale / 1.25 });
        });

        zoomInBtn.addEventListener('click', () => {
          applyViewportLayout({ keepCenter: true, nextScale: scale * 1.25 });
        });

        zoomFitBtn.addEventListener('click', () => {
          fitLocked = true;
          applyViewportLayout();
          stage.scrollLeft = 0;
          stage.scrollTop = 0;
        });

        panBtn.addEventListener('click', () => {
          setPanMode(!panMode);
          if (panMode && vpMode === 'auto' && Math.abs(scale - 1) < 0.01) {
            showToast('提示：可先点「缩放 +」或切到「桌面 1440」再拖移', 'info', 2200);
          }
        });

        // 拖拽平移 + 双指捏合缩放 + 双击放大/还原（覆盖层模式）
        let dragState = null;
        let pinchState = null;
        let lastTapAt = 0;

        const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

        panOverlay.addEventListener('pointerdown', ev => {
          if (ev.pointerType === 'touch') return;
          dragState = { x: ev.clientX, y: ev.clientY, sl: stage.scrollLeft, st: stage.scrollTop, pid: ev.pointerId };
          panOverlay.classList.add('is-dragging');
          try { panOverlay.setPointerCapture(ev.pointerId); } catch {}
        });
        panOverlay.addEventListener('pointermove', ev => {
          if (!dragState || ev.pointerId !== dragState.pid) return;
          stage.scrollLeft = dragState.sl - (ev.clientX - dragState.x);
          stage.scrollTop = dragState.st - (ev.clientY - dragState.y);
        });
        const endPointerDrag = () => {
          dragState = null;
          panOverlay.classList.remove('is-dragging');
        };
        panOverlay.addEventListener('pointerup', endPointerDrag);
        panOverlay.addEventListener('pointercancel', endPointerDrag);

        const attachPinchAndDrag = (el, { allowSingleDrag = false } = {}) => {
          let localPinch = null;
          let localDrag = null;
          const onTouchStart = (ev) => {
            if (ev.touches.length === 2) {
              localDrag = null;
              const d = touchDist(ev.touches[0], ev.touches[1]);
              if (d > 10) {
                const rect = stage.getBoundingClientRect();
                const mx = ((ev.touches[0].clientX + ev.touches[1].clientX) / 2 - rect.left) / Math.max(1, rect.width);
                const my = ((ev.touches[0].clientY + ev.touches[1].clientY) / 2 - rect.top) / Math.max(1, rect.height);
                localPinch = {
                  dist: d,
                  startScale: scale,
                  ax: Math.min(1, Math.max(0, mx)),
                  ay: Math.min(1, Math.max(0, my)),
                };
              }
            } else if (allowSingleDrag && ev.touches.length === 1) {
              const now = Date.now();
              if (now - lastTapAt < 280) {
                lastTapAt = 0;
                const sw = Math.max(260, stage.clientWidth || 360);
                const fitS = clampScale(vpMode === 'auto' ? 1 : Math.min(1, sw / getVirtualWidth()));
                const targetS = Math.abs(scale - fitS) < 0.08 ? Math.max(1, fitS * 2) : fitS;
                const rect = stage.getBoundingClientRect();
                const ax = Math.min(1, Math.max(0, (ev.touches[0].clientX - rect.left) / Math.max(1, rect.width)));
                const ay = Math.min(1, Math.max(0, (ev.touches[0].clientY - rect.top) / Math.max(1, rect.height)));
                applyViewportLayout({ keepCenter: true, anchorX: ax, anchorY: ay, nextScale: targetS });
                ev.preventDefault();
                return;
              }
              lastTapAt = now;
              localDrag = {
                x: ev.touches[0].clientX,
                y: ev.touches[0].clientY,
                sl: stage.scrollLeft,
                st: stage.scrollTop,
              };
            }
          };
          const onTouchMove = (ev) => {
            if (localPinch && ev.touches.length === 2) {
              ev.preventDefault();
              const d = touchDist(ev.touches[0], ev.touches[1]);
              if (d > 10) {
                const nextS = localPinch.startScale * (d / localPinch.dist);
                applyViewportLayout({ keepCenter: true, anchorX: localPinch.ax, anchorY: localPinch.ay, nextScale: nextS });
              }
              return;
            }
            if (allowSingleDrag && localDrag && ev.touches.length === 1) {
              ev.preventDefault();
              stage.scrollLeft = localDrag.sl - (ev.touches[0].clientX - localDrag.x);
              stage.scrollTop = localDrag.st - (ev.touches[0].clientY - localDrag.y);
            }
          };
          const onTouchEnd = (ev) => {
            if (ev.touches.length < 2) localPinch = null;
            if (ev.touches.length === 0) localDrag = null;
          };
          el.addEventListener('touchstart', onTouchStart, { passive: false });
          el.addEventListener('touchmove', onTouchMove, { passive: false });
          el.addEventListener('touchend', onTouchEnd, { passive: true });
          el.addEventListener('touchcancel', onTouchEnd, { passive: true });
          return () => {
            try {
              el.removeEventListener('touchstart', onTouchStart);
              el.removeEventListener('touchmove', onTouchMove);
              el.removeEventListener('touchend', onTouchEnd);
              el.removeEventListener('touchcancel', onTouchEnd);
            } catch {}
          };
        };

        const detachOverlayTouch = attachPinchAndDrag(panOverlay, { allowSingleDrag: true });
        const detachStageTouch = attachPinchAndDrag(stage, { allowSingleDrag: false });
        let detachInnerTouch = null;

        const onWheelZoom = (ev) => {
          if (!ev.ctrlKey && !ev.metaKey) return;
          ev.preventDefault();
          const factor = ev.deltaY < 0 ? 1.15 : (1 / 1.15);
          applyViewportLayout({ keepCenter: true, nextScale: scale * factor });
        };
        vpBox.addEventListener('wheel', onWheelZoom, { passive: false });

        const inspectLoadedIframe = () => {
          if (seq !== loadSeq) return;
          try {
            const doc = iframe.contentDocument;
            if (!doc) return;
            if (detachInnerTouch) { detachInnerTouch(); detachInnerTouch = null; }
            detachInnerTouch = attachPinchAndDrag(doc, { allowSingleDrag: false });
            doc.addEventListener('wheel', onWheelZoom, { passive: false });
            const sw = Math.max(260, stage.clientWidth || vpBox.clientWidth || 360);
            const docW = Math.max(
              doc.documentElement ? doc.documentElement.scrollWidth : 0,
              doc.body ? doc.body.scrollWidth : 0
            );
            if (!userPickedVp && sw < 860 && docW > sw + 28) {
              setVpMode('desktop', { manual: false });
              return;
            }
            if (vpMode !== 'auto' || Math.abs(scale - 1) > 0.01) {
              applyViewportLayout();
            }
          } catch {}
        };

        iframe.addEventListener('load', () => {
          inspectLoadedIframe();
          settleTimers.push(setTimeout(inspectLoadedIframe, 180));
        });

        let roObs = null;
        if (typeof ResizeObserver === 'function') {
          roObs = new ResizeObserver(() => {
            if (vpMode !== 'auto' || Math.abs(scale - 1) > 0.01) applyViewportLayout();
          });
          roObs.observe(vpBox);
        }

        modal._cleanupHtmlPreview = () => {
          settleTimers.forEach(t => clearTimeout(t));
          settleTimers = [];
          if (roObs) { try { roObs.disconnect(); } catch {} roObs = null; }
          if (detachOverlayTouch) detachOverlayTouch();
          if (detachStageTouch) detachStageTouch();
          if (detachInnerTouch) detachInnerTouch();
          vpBox.removeEventListener('wheel', onWheelZoom);
        };

        applyViewportLayout();
        return;
      }
      const { frontmatter, body } = splitMarkdownFrontmatter(rawText);
      const docDir = extractDocDir(cur.path);
      const mdWrap = document.createElement('div');
      mdWrap.className = 'md-body doc-preview-md';
      let html = '';
      if (frontmatter) {
        html += `<details class="md-frontmatter"><summary>文档属性 (Frontmatter)</summary><pre>${esc(frontmatter)}</pre></details>`;
      }
      html += SR().renderMarkdown
        ? SR().renderMarkdown(body, { resolvedFiles: S.resolvedFiles, basePath: BASE, docDir })
        : `<pre>${esc(rawText)}</pre>`;
      mdWrap.innerHTML = html;
      bodyEl.innerHTML = '';
      bodyEl.appendChild(mdWrap);
      if (SR().wireMarkdownInteractions) {
        SR().wireMarkdownInteractions(mdWrap, { onOpenLightbox: handleOpenLightbox });
      }
      collectAndResolveFiles(mdWrap);
    };

    const loadCurrent = async () => {
      const seq = ++loadSeq;
      releaseEmbeddedMedia();
      loadedOk = false;
      rawLoaded = false;
      rawText = '';
      livePreviewUrl = '';
      const cur = history[curIdx];
      if (!cur) return;
      backBtn.hidden = curIdx <= 0;
      const isHtml = cur.kind === 'html';
      const isVideo = cur.kind === 'video';
      const isAudio = cur.kind === 'audio';
      const isMedia = isVideo || isAudio;
      const extUpper = String((cur.name || cur.path || '').split('.').pop() || '').replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 4);
      badgeEl.textContent = isHtml ? 'HTML' : isVideo ? (extUpper || 'MP4') : isAudio ? (extUpper || 'AUDIO') : 'MD';
      badgeEl.dataset.kind = cur.kind || 'markdown';
      titleEl.textContent = cur.name || (cur.path ? cur.path.split(/[\\/]/).pop() : '文档预览');
      titleEl.title = cur.path || cur.name || '';
      if (cur.size != null && cur.size !== '' && Number.isFinite(Number(cur.size))) {
        sizeEl.textContent = formatBytes(Number(cur.size));
        sizeEl.hidden = false;
      } else {
        sizeEl.hidden = true;
      }
      if (cur.path) {
        pathEl.textContent = cur.path;
        pathEl.title = cur.path;
        pathEl.hidden = false;
      } else {
        pathEl.hidden = true;
      }
      if (segEl) segEl.hidden = isMedia;
      if (barEl) barEl.classList.toggle('is-media', isMedia);
      copyBtn.hidden = isMedia;
      fsBtn.hidden = isAudio;
      copyLinkBtn.hidden = !(isHtml || isMedia);
      updateModeButtons();
      bodyEl.classList.remove('is-iframe-mode', 'is-video-mode');
      bodyEl.innerHTML = `<div class="doc-preview-state">${isMedia ? '正在加载媒体…' : '正在加载文档…'}</div>`;

      let fileUrl = cur.url || '';
      let previewUrl = cur.previewUrl || '';
      let fileName = cur.name || '';
      let fileSize = cur.size != null && cur.size !== '' ? Number(cur.size) : null;
      if (!fileUrl && cur.path) {
        try {
          const entry = await resolveFileEntryForPreview(cur.path);
          if (seq !== loadSeq) return;
          if (!entry || !entry.ok || !entry.file || !entry.file.downloadUrl) {
            const reason = (entry && entry.unavailableReason) || '文件不存在或不在允许访问的目录内';
            bodyEl.innerHTML = `<div class="doc-preview-state is-error">${esc(reason)}</div>`;
            dlLink.href = '#';
            dlLink.classList.add('is-disabled');
            return;
          }
          fileUrl = apiUrl(entry.file.downloadUrl);
          previewUrl = entry.file.previewUrl ? apiUrl(entry.file.previewUrl) : '';
          fileName = fileName || entry.file.name || cur.path.split(/[\\/]/).pop() || '文档';
          if (entry.file.size != null) fileSize = Number(entry.file.size);
          cur.url = fileUrl;
          cur.previewUrl = previewUrl;
          cur.name = fileName;
          cur.size = fileSize;
          if (!cur.kind && SR().getPreviewableKind) {
            cur.kind = SR().getPreviewableKind(fileName || cur.path, entry.file.mime) || 'markdown';
          }
          titleEl.textContent = fileName;
          if (fileSize != null && Number.isFinite(fileSize)) {
            sizeEl.textContent = formatBytes(fileSize);
            sizeEl.hidden = false;
          }
        } catch (err) {
          if (seq !== loadSeq) return;
          bodyEl.innerHTML = `<div class="doc-preview-state is-error">${esc((err && err.message) || '解析文件失败')}</div>`;
          return;
        }
      }

      const forceDlUrl = buildForceDownloadUrl(fileUrl);
      dlLink.href = forceDlUrl;
      dlLink.download = fileName || 'document';
      dlLink.classList.remove('is-disabled');

      if (cur.kind === 'video' || cur.kind === 'audio') {
        livePreviewUrl = fileUrl;
        copyLinkBtn.hidden = !livePreviewUrl;
        loadedOk = true;
        renderContent();
        return;
      }

      if (cur.kind === 'html') {
        livePreviewUrl = previewUrl || deriveHtmlPreviewUrl(fileUrl, fileName);
        copyLinkBtn.hidden = !livePreviewUrl;
        if (livePreviewUrl) {
          loadedOk = true;
          renderContent();
          return;
        }
      }

      if (fileSize != null && fileSize > MAX_DOC_PREVIEW_BYTES) {
        bodyEl.innerHTML =
          `<div class="doc-preview-state">` +
            `<p>该文件较大（${esc(formatBytes(fileSize))}），超出在线渲染上限（2 MB），请直接下载查看。</p>` +
            `<a class="btn-primary" href="${esc(forceDlUrl)}" download="${esc(fileName || 'document')}">下载文件</a>` +
          `</div>`;
        return;
      }

      try {
        const ok = await ensureRawText(seq);
        if (!ok) return;
        loadedOk = true;
        renderContent();
      } catch (err) {
        if (seq !== loadSeq) return;
        bodyEl.innerHTML =
          `<div class="doc-preview-state is-error">` +
            `<p>${esc((err && err.message) || '读取文档内容失败')}</p>` +
            `<a class="mini-btn" href="${esc(forceDlUrl)}" download="${esc(fileName || 'document')}">改为下载文件</a>` +
          `</div>`;
      }
    };

    modal._navigatePreviewDoc = (nextTarget) => {
      if (!nextTarget) return;
      history.splice(curIdx + 1);
      history.push(nextTarget);
      curIdx = history.length - 1;
      mode = 'rendered';
      loadCurrent();
    };

    backBtn.addEventListener('click', () => {
      if (curIdx <= 0) return;
      curIdx -= 1;
      mode = 'rendered';
      loadCurrent();
    });

    reloadBtn.addEventListener('click', () => {
      const cur = history[curIdx];
      if (!cur) return;
      if (cur.kind === 'video' || cur.kind === 'audio') {
        const media = bodyEl.querySelector('video, audio');
        if (media) {
          try { media.load(); } catch {}
          return;
        }
      }
      if (mode === 'rendered' && cur.kind === 'html' && livePreviewUrl) {
        const iframe = bodyEl.querySelector('.doc-preview-iframe');
        if (iframe) {
          try {
            if (iframe.contentWindow) iframe.contentWindow.location.reload();
            else iframe.src = livePreviewUrl;
          } catch {
            iframe.src = livePreviewUrl;
          }
          return;
        }
      }
      loadCurrent();
    });

    copyLinkBtn.addEventListener('click', () => {
      if (!livePreviewUrl) return;
      let absUrl = livePreviewUrl;
      try { absUrl = new URL(livePreviewUrl, location.href).href; } catch {}
      const copyFn = SR().copyText;
      Promise.resolve(copyFn ? copyFn(absUrl) : navigator.clipboard.writeText(absUrl)).then(() => {
        copyLinkBtn.innerHTML = svgCheck;
        copyLinkBtn.classList.add('is-done');
        showToast('已复制在线预览链接', 'ok', 1600);
        setTimeout(() => {
          copyLinkBtn.innerHTML = svgLink;
          copyLinkBtn.classList.remove('is-done');
        }, 1400);
      }).catch(() => showToast('复制链接失败', 'error'));
    });

    fsBtn.addEventListener('click', () => {
      isFullscreen = !isFullscreen;
      modal.classList.toggle('is-fullscreen', isFullscreen);
      const bd = modal.closest('.modal-backdrop');
      if (bd) bd.classList.toggle('is-doc-fullscreen', isFullscreen);
      fsBtn.innerHTML = isFullscreen ? svgShrink : svgExpand;
      fsBtn.title = isFullscreen ? '还原窗口' : '全屏';
      fsBtn.setAttribute('aria-label', isFullscreen ? '还原窗口' : '全屏');
    });

    modeBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.docMode;
        if (!next || next === mode) return;
        mode = next;
        updateModeButtons();
        renderContent();
      });
    });

    copyBtn.addEventListener('click', async () => {
      const seq = loadSeq;
      if (!rawLoaded) {
        try {
          const ok = await ensureRawText(seq);
          if (!ok) {
            showToast('文档尚未加载完成或超出复制上限', 'warn');
            return;
          }
        } catch {
          showToast('读取源码失败', 'error');
          return;
        }
      }
      const copyFn = SR().copyText;
      Promise.resolve(copyFn ? copyFn(rawText) : navigator.clipboard.writeText(rawText)).then(() => {
        copyBtn.innerHTML = svgCheck;
        copyBtn.classList.add('is-done');
        showToast('已复制文档源码', 'ok', 1600);
        setTimeout(() => {
          copyBtn.innerHTML = svgCopy;
          copyBtn.classList.remove('is-done');
        }, 1400);
      }).catch(() => showToast('复制失败', 'error'));
    });

    const backdrop = openModal(modal, { rawDialog: true });
    loadCurrent();
    return backdrop;
  }

  function handlePreviewableFileChipClick(ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return false;
    const chip = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('.file-chip') : null;
    if (!chip || chip.classList.contains('is-missing')) return false;
    const rawPath = chip.dataset.resolvePath || '';
    const fileName = chip.dataset.fileName || (rawPath ? rawPath.split(/[\\/]/).pop() : '') || '';
    const kind = chip.dataset.previewKind || (SR().getPreviewableKind ? SR().getPreviewableKind(fileName || rawPath, '') : '');
    if (!kind) return false;

    ev.preventDefault();
    ev.stopPropagation();

    const target = {
      path: rawPath,
      url: chip.dataset.fileUrl || (chip.tagName === 'A' ? chip.getAttribute('href') || '' : ''),
      previewUrl: chip.dataset.previewUrl || '',
      name: fileName || chip.textContent.trim() || '文档',
      size: chip.dataset.fileSize ? Number(chip.dataset.fileSize) : null,
      kind,
      lineAnchor: chip.dataset.lineAnchor || '',
    };
    const activeModal = chip.closest('.doc-preview-modal');
    if (activeModal && typeof activeModal._navigatePreviewDoc === 'function') {
      activeModal._navigatePreviewDoc(target);
    } else {
      openDocumentPreviewModal(target);
    }
    return true;
  }
  function effortButtonsHtml(modelId, activeEffort) {
    const meta = findModelMeta(modelId);
    const efforts = (meta && Array.isArray(meta.supported_reasoning_efforts)) ? meta.supported_reasoning_efforts : [];
    if (!efforts.length) {
      return '<div class="model-opt-meta">此模型使用固定推理档位</div>';
    }
    return efforts.map(ef => {
      const on = ef === activeEffort;
      return `<button class="seg-btn${on ? ' is-active' : ''}" type="button" data-pick-effort="${esc(ef)}">${esc(EFFORT_LABELS[ef] || ef)}</button>`;
    }).join('');
  }

  function openComposerSettingsModal() {
    closeSlashMenu();
    if (isReadonly()) return;
    let curModel = S.settings.model || (S.models && S.models.default_model) || '';
    let curEffort = S.settings.effort || '';
    let curMode = S.settings.permissionMode || 'full-access';

    const wrap = document.createElement('div');
    const renderBody = () => {
      const prevBody = wrap.querySelector('.modal-body');
      const prevScroll = prevBody ? prevBody.scrollTop : 0;
      const list = getModelList();
      const routes = new Map();
      for (const m of list) {
        const r = m.route_name || '模型';
        if (!routes.has(r)) routes.set(r, []);
        routes.get(r).push(m);
      }
      const curMeta = findModelMeta(curModel);
      const isOrch = /orchestrator/i.test(curModel);
      const curPerm = PERM_MAP[curMode] || { label: curMode || '默认' };
      const modeCardsHtml = PERM_MODES.map(m => {
        const on = m.id === curMode;
        return `<button class="settings-mode-card${on ? ' is-active' : ''}" type="button" data-pick-mode="${esc(m.id)}">` +
          `<span class="settings-mode-title"><span>${esc(m.label)}</span>${on ? '<span class="settings-mode-check">✓</span>' : ''}</span>` +
          `<span class="settings-mode-desc">${esc(m.desc)}</span></button>`;
      }).join('');
      const groupsHtml = Array.from(routes.entries()).map(([route, items]) => {
        const rows = items.map(m => {
          const on = m.model === curModel;
          const effCount = (m.supported_reasoning_efforts || []).length;
          const hint = /orchestrator/i.test(m.model) ? '规划与执行路由' : (effCount ? `${effCount} 档思考强度` : '标准');
          return `<button class="model-opt-row${on ? ' is-active' : ''}" type="button" data-pick-model="${esc(m.model)}">` +
            `<span class="model-opt-name">${esc(m.model_display_name || m.model)}</span>` +
            `<span class="model-opt-meta">${esc(hint)}</span></button>`;
        }).join('');
        return `<div class="model-route-group"><div class="model-route-hd">${esc(route)}</div>${rows}</div>`;
      }).join('') || '<div class="sidebar-empty">暂无可用模型列表</div>';

      wrap.innerHTML =
        `<div class="modal-head"><h3 class="modal-title">模型与权限设置</h3>` +
        `<button class="icon-btn" type="button" data-close-modal aria-label="关闭">✕</button></div>` +
        `<div class="modal-body">` +
        `<section class="settings-modal-section">` +
        `<div class="settings-section-hd"><span>权限与执行模式</span><span class="settings-section-sub">当前：${esc(curPerm.label)}</span></div>` +
        `<div class="settings-mode-grid">${modeCardsHtml}</div>` +
        `</section>` +
        `<section class="settings-modal-section">` +
        `<div class="settings-section-hd"><span>${isOrch ? 'Orchestrator 思考档位' : '模型与思考档位'}</span>` +
        `${curMeta ? `<span class="settings-section-sub">${esc(cleanModelDisplay(curMeta.model_display_name))}</span>` : ''}</div>` +
        `<div class="seg-row" id="modal-effort-seg">${effortButtonsHtml(curModel, curEffort)}</div>` +
        groupsHtml +
        `</section>` +
        `<section class="settings-modal-section">` +
        `<div class="settings-section-hd"><span>语音识别引擎</span><span class="settings-section-sub">${esc(getVoiceEngineDisplayLabel())}</span></div>` +
        `<button class="btn-icon-text settings-voice-shortcut" type="button" data-open-voice-engine>` +
        `<span>切换本机 / 豆包火山 / 本地语音引擎</span><span class="settings-section-sub">设置 →</span>` +
        `</button>` +
        `</section>` +
        `</div>` +
        `<div class="modal-foot"><button class="btn-primary" type="button" data-close-modal>完成</button></div>`;
      const nextBody = wrap.querySelector('.modal-body');
      if (nextBody && prevScroll > 0) nextBody.scrollTop = prevScroll;
    };

    renderBody();
    wrap.addEventListener('click', ev => {
      const modeBtn = ev.target.closest('[data-pick-mode]');
      if (modeBtn) {
        curMode = modeBtn.dataset.pickMode;
        saveSettings({ permissionMode: curMode });
        renderBody();
        return;
      }
      const mBtn = ev.target.closest('[data-pick-model]');
      if (mBtn) {
        curModel = mBtn.dataset.pickModel;
        const meta = findModelMeta(curModel);
        const effs = (meta && meta.supported_reasoning_efforts) || [];
        if (effs.length && !effs.includes(curEffort)) {
          curEffort = (meta && meta.default_reasoning_effort) || effs[0];
        } else if (!effs.length) {
          curEffort = '';
        }
        saveSettings({ model: curModel, effort: curEffort });
        renderBody();
        return;
      }
      const eBtn = ev.target.closest('[data-pick-effort]');
      if (eBtn) {
        curEffort = eBtn.dataset.pickEffort;
        saveSettings({ model: curModel, effort: curEffort });
        renderBody();
        return;
      }
      if (ev.target.closest('[data-open-voice-engine]')) {
        openVoiceEngineModal();
      }
    });
    openModal(wrap, { maxWidth: '520px' });
    if (!getModelList().length) {
      loadModelsAndDefaults().then(() => {
        if (!wrap.isConnected) return;
        curModel = S.settings.model || (S.models && S.models.default_model) || curModel;
        curEffort = S.settings.effort || curEffort;
        curMode = S.settings.permissionMode || curMode;
        renderBody();
      }).catch(() => {});
    }
  }

  function encodeWav16k(float32Chunks, inputSampleRate) {
    const chunks = Array.isArray(float32Chunks) ? float32Chunks : [];
    const srcRate = (Number.isFinite(Number(inputSampleRate)) && Number(inputSampleRate) > 0)
      ? Number(inputSampleRate)
      : VOICE_TARGET_SAMPLE_RATE;
    let totalLen = 0;
    for (const c of chunks) {
      if (c && c.length) totalLen += c.length;
    }
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      if (!c || !c.length) continue;
      merged.set(c, offset);
      offset += c.length;
    }
    const targetRate = VOICE_TARGET_SAMPLE_RATE;
    let samples;
    if (totalLen === 0 || Math.abs(srcRate - targetRate) < 1) {
      samples = merged;
    } else {
      const ratio = srcRate / targetRate;
      const outLen = Math.max(1, Math.round(totalLen / ratio));
      samples = new Float32Array(outLen);
      if (ratio > 1) {
        const cutoff = 0.9 / ratio; // Nyquist-normalized (16kHz -> ~7.2 kHz)
        const halfWidth = Math.min(24, Math.max(10, Math.ceil(4 * ratio)));
        const piCutoff = Math.PI * cutoff;
        const piOverHw = Math.PI / halfWidth;
        const twoPiOverHw = (2 * Math.PI) / halfWidth;
        const maxIdx = totalLen - 1;
        for (let i = 0; i < outLen; i++) {
          const center = i * ratio;
          const jStart = Math.max(0, Math.ceil(center - halfWidth));
          const jEnd = Math.min(maxIdx, Math.floor(center + halfWidth));
          let acc = 0;
          let wSum = 0;
          for (let j = jStart; j <= jEnd; j++) {
            const x = j - center;
            const w = 0.42 + 0.5 * Math.cos(piOverHw * x) + 0.08 * Math.cos(twoPiOverHw * x);
            const arg = piCutoff * x;
            const sinc = Math.abs(x) < 1e-6 ? 1 : Math.sin(arg) / arg;
            const coef = w * sinc;
            acc += merged[j] * coef;
            wSum += coef;
          }
          samples[i] = wSum !== 0 ? (acc / wSum) : 0;
        }
      } else {
        const maxIdx = totalLen - 1;
        for (let i = 0; i < outLen; i++) {
          const pos = i * ratio;
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = merged[idx < maxIdx ? idx : maxIdx];
          const s1 = merged[idx + 1 < maxIdx ? idx + 1 : maxIdx];
          samples[i] = s0 + (s1 - s0) * frac;
        }
      }
    }
    const dataLen = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buffer);
    const writeStr = (pos, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataLen, true);
    for (let i = 0, p = 44; i < samples.length; i++, p += 2) {
      const raw = Number.isFinite(samples[i]) ? samples[i] : 0;
      const s = Math.max(-1, Math.min(1, raw));
      const v = s < 0 ? Math.max(-32768, Math.round(s * 0x8000)) : Math.min(32767, Math.round(s * 0x7FFF));
      view.setInt16(p, v, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function formatVoiceTimer(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function syncVoiceUi() {
    const btn = $('btn-voice');
    const cancelBtn = $('btn-voice-cancel');
    const wrap = $('composer-wrap');
    const st = S.voice.state;
    const ro = isReadonly();
    const busy = st === 'transcribing' || S.voice.holdFinishing;
    if (wrap) {
      wrap.dataset.voiceState = busy ? 'transcribing' : st;
    }
    if (btn) {
      btn.classList.toggle('is-recording', st === 'recording' && !S.voice.holdFinishing);
      btn.classList.toggle('is-transcribing', busy);
      btn.setAttribute('aria-pressed', String(st === 'recording'));
      btn.disabled = ro || busy;
      const timerEl = btn.querySelector('.voice-timer');
      if (st === 'recording' && !S.voice.holdFinishing) {
        const sec = Math.min(VOICE_MAX_SECONDS, Math.floor((Date.now() - (S.voice.startedAt || Date.now())) / 1000));
        if (timerEl) {
          timerEl.textContent = formatVoiceTimer(sec);
          timerEl.hidden = false;
        }
        btn.title = S.voice.liveMode ? '点击完成实时语音识别' : '点击停止并转写文字';
        btn.setAttribute('aria-label', S.voice.liveMode ? '完成实时语音识别' : '停止录音并转写');
      } else if (busy) {
        if (timerEl) timerEl.hidden = true;
        btn.title = '正在语音识别…';
        btn.setAttribute('aria-label', '正在语音识别');
      } else {
        if (timerEl) {
          timerEl.hidden = true;
          timerEl.textContent = '0:00';
        }
        btn.title = '语音转文字';
        btn.setAttribute('aria-label', '语音转文字');
      }
    }
    if (cancelBtn) {
      setVisible(cancelBtn, st === 'recording' && !S.voice.holdActive && !S.voice.holdFinishing && !ro);
      cancelBtn.disabled = ro;
    }
    const holdBtn = $('btn-hold-talk');
    if (holdBtn) {
      const holding = S.voice.holdActive && !ro;
      const busy = st === 'transcribing' || S.voice.holdFinishing;
      holdBtn.classList.toggle('is-holding', holding && !S.voice.holdCancel);
      holdBtn.classList.toggle('is-cancel', holding && S.voice.holdCancel);
      holdBtn.classList.toggle('is-transcribing', busy);
      holdBtn.disabled = ro || busy;
      const lbl = holdBtn.querySelector('.hold-talk-label');
      const txt = busy
        ? '语音识别中…'
        : (holding ? (S.voice.holdCancel ? '松开 取消' : '松开 结束') : '按住 说话');
      if (lbl) lbl.textContent = txt;
      else holdBtn.textContent = txt;
    }
    const hud = $('voice-hold-hud');
    if (hud) {
      const showHud = S.voice.holdActive && !ro && (st === 'recording' || S.voice.starting);
      setVisible(hud, showHud);
      if (showHud) {
        hud.classList.toggle('is-cancel', S.voice.holdCancel);
        const sec = st === 'recording'
          ? Math.min(VOICE_MAX_SECONDS, Math.floor((Date.now() - (S.voice.startedAt || Date.now())) / 1000))
          : 0;
        const tEl = hud.querySelector('.voice-hold-timer');
        if (tEl) tEl.textContent = formatVoiceTimer(sec);
        const hEl = hud.querySelector('.voice-hold-hint');
        if (hEl) hEl.textContent = S.voice.holdCancel ? '松开手指，取消' : '松开转文字 · 上滑取消';
      }
    }
  }

  function setMobileMoreOpen(open) {
    if (open) interruptLiveVoiceRecording();
    const want = Boolean(open) && isMobileLayout() && !isReadonly();
    S.mobileMoreOpen = want;
    if (want) {
      closeSlashMenu();
      const inp = $('composer-input');
      if (inp && document.activeElement === inp) {
        try { inp.blur(); } catch {}
      }
      syncSettingsUi();
      syncVoiceEngineUi();
      if (getVoiceEnginePref() === 'doubao' && isAiHubEmbed()) loadDoubaoQuota();
    }
    setVisible($('mobile-more-drawer'), want);
    const btn = $('btn-mobile-more');
    if (btn) btn.setAttribute('aria-expanded', String(want));
  }

  function syncMobileComposerUi() {
    const wrap = $('composer-wrap');
    const mode = S.mobileInputMode === 'voice' ? 'voice' : 'text';
    if (wrap) wrap.dataset.mobileMode = mode;
    const toggleBtn = $('btn-mobile-input-toggle');
    if (toggleBtn) {
      const toText = mode === 'voice';
      const label = toText ? '切换文字输入' : '切换语音输入';
      toggleBtn.title = label;
      toggleBtn.setAttribute('aria-label', label);
    }
    if (!isMobileLayout() && S.mobileMoreOpen) {
      setMobileMoreOpen(false);
    }
  }

  function setMobileInputMode(mode, opts = {}) {
    const next = mode === 'voice' ? 'voice' : 'text';
    if (next !== S.mobileInputMode && S.voice.state === 'recording') {
      cancelVoiceRecording({ silent: true });
    }
    S.mobileInputMode = next;
    if (next === 'text') setMobileMoreOpen(false);
    else closeSlashMenu();
    syncMobileComposerUi();
    syncComposerState();
    if (next === 'text' && opts.focus && isMobileLayout() && !isReadonly()) {
      const inp = $('composer-input');
      if (inp) {
        try { inp.focus({ preventScroll: true }); } catch { try { inp.focus(); } catch {} }
      }
    }
  }

  function releaseVoiceResources() {
    clearInterval(S.voice.tickTimer);
    clearTimeout(S.voice.maxTimer);
    clearTimeout(S.voice.tailTimer);
    clearInterval(S.voice.streamTimer);
    S.voice.tickTimer = null;
    S.voice.maxTimer = null;
    S.voice.tailTimer = null;
    S.voice.streamTimer = null;
    S.voice.holdFinishing = false;
    if (S.voice.processor) {
      try { S.voice.processor.onaudioprocess = null; } catch {}
      try { S.voice.processor.disconnect(); } catch {}
      S.voice.processor = null;
    }
    if (S.voice.source) {
      try { S.voice.source.disconnect(); } catch {}
      S.voice.source = null;
    }
    if (S.voice.sinkGain) {
      try { S.voice.sinkGain.disconnect(); } catch {}
      S.voice.sinkGain = null;
    }
    if (S.voice.stream) {
      try {
        S.voice.stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
      } catch {}
      S.voice.stream = null;
    }
    if (S.voice.audioCtx) {
      const ctx = S.voice.audioCtx;
      S.voice.audioCtx = null;
      if (ctx.state !== 'closed') {
        try { ctx.close().catch(() => {}); } catch {}
      }
    }
  }

  function insertVoiceTextIntoComposer(text) {
    const inp = $('composer-input');
    if (!inp || isReadonly()) return;
    const clean = String(text || '').trim();
    if (!clean) return;
    const val = inp.value || '';
    const hasSel = typeof inp.selectionStart === 'number' && typeof inp.selectionEnd === 'number';
    const start = hasSel ? inp.selectionStart : val.length;
    const end = hasSel ? inp.selectionEnd : val.length;
    const before = val.slice(0, start);
    const after = val.slice(end);
    const needLead = before.length > 0 && /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(clean);
    const needTrail = after.length > 0 && /[A-Za-z0-9]$/.test(clean) && /^[A-Za-z0-9]/.test(after);
    const inserted = `${needLead ? ' ' : ''}${clean}${needTrail ? ' ' : ''}`;
    inp.value = `${before}${inserted}${after}`;
    const pos = before.length + inserted.length;
    try {
      inp.focus();
      inp.setSelectionRange(pos, pos);
    } catch {}
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function genVoiceSessionId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID().replace(/-/g, '');
      }
    } catch {}
    let out = '';
    for (let i = 0; i < 24; i++) out += Math.floor(Math.random() * 16).toString(16);
    return out;
  }

  function smartJoinVoiceText(prefix, text, suffix) {
    const clean = String(text || '').trim();
    if (!clean) return { value: `${prefix}${suffix}`, caret: prefix.length };
    const needLead = prefix.length > 0 && /[A-Za-z0-9]$/.test(prefix) && /^[A-Za-z0-9]/.test(clean);
    const needTrail = suffix.length > 0 && /[A-Za-z0-9]$/.test(clean) && /^[A-Za-z0-9]/.test(suffix);
    const mid = `${needLead ? ' ' : ''}${clean}${needTrail ? ' ' : ''}`;
    return { value: `${prefix}${mid}${suffix}`, caret: prefix.length + mid.length };
  }

  function applyLiveVoiceText(text) {
    const inp = $('composer-input');
    if (!inp || isReadonly()) return;
    const clean = String(text || '').trim();
    if (!clean) return;
    if (clean === S.voice.lastAppliedText) return;
    if (inp.value !== S.voice.lastAppliedValue) {
      S.voice.anchorPrefix = inp.value;
      S.voice.anchorSuffix = '';
      S.voice.textBase = S.voice.lastAppliedText || '';
    }
    let visible = clean;
    if (S.voice.textBase && clean.startsWith(S.voice.textBase)) {
      visible = clean.slice(S.voice.textBase.length).trim();
    }
    if (!visible) {
      S.voice.lastAppliedText = clean;
      return;
    }
    const { value, caret } = smartJoinVoiceText(S.voice.anchorPrefix, visible, S.voice.anchorSuffix);
    S.voice.applyingLiveText = true;
    try {
      inp.value = value;
      S.voice.lastAppliedValue = value;
      S.voice.lastAppliedText = clean;
      try { inp.setSelectionRange(caret, caret); } catch {}
      autoGrowInput();
      inp.scrollTop = inp.scrollHeight;
      saveCurrentDraft();
      syncComposerState();
      syncVoiceUi();
    } finally {
      S.voice.applyingLiveText = false;
    }
  }

  function pushVoiceStreamDelta(gen) {
    if (gen !== S.voice.reqGen) return;
    if (S.voice.state !== 'recording' || !S.voice.liveMode || S.voice.streamInFlight || S.voice.streamFallback || S.voice.holdFinishing) return;
    const sr = S.voice.sampleRate || 48000;
    let pendingSamples = 0;
    for (const c of S.voice.streamPendingChunks) {
      if (c && c.length) pendingSamples += c.length;
    }
    if (pendingSamples < Math.round(sr * VOICE_STREAM_MIN_SEC)) return;

    const delta = S.voice.streamPendingChunks.splice(0);
    const seq = S.voice.streamSeq++;
    const sid = S.voice.streamSessionId;
    const wavBlob = encodeWav16k(delta, sr);

    S.voice.streamInFlight = true;
    const providerQs = getVoiceEnginePref() === 'doubao' ? '&provider=doubao' : '';
    const p = (async () => {
      try {
        const res = await fetch(`/ai/api/asr/stream?session=${encodeURIComponent(sid)}&seq=${seq}&final=0${providerQs}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'audio/wav' },
          body: wavBlob,
        });
        if (gen !== S.voice.reqGen) return;
        if (res.status === 404) {
          S.voice.streamFallback = true;
          return;
        }
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (res.ok && data && data.ok !== false && typeof data.text === 'string' && data.text.trim()) {
          applyLiveVoiceText(data.text);
        }
      } catch {} finally {
        if (S.voice.streamInFlightPromise === p) {
          S.voice.streamInFlight = false;
          S.voice.streamInFlightPromise = null;
        }
      }
    })();
    S.voice.streamInFlightPromise = p;
  }

  function getVoiceEnginePref() {
    const raw = lsGet(VOICE_ENGINE_STORAGE_KEY, 'native');
    if (raw === 'doubao' || raw === 'local' || raw === 'native') return raw;
    return 'native';
  }

  function setVoiceEnginePref(mode) {
    const next = (mode === 'doubao' || mode === 'local') ? mode : 'native';
    lsSet(VOICE_ENGINE_STORAGE_KEY, next);
    if (typeof syncVoiceEngineUi === 'function') syncVoiceEngineUi();
    if (next === 'doubao' && typeof isAiHubEmbed === 'function' && isAiHubEmbed() && typeof loadDoubaoQuota === 'function') {
      loadDoubaoQuota();
    }
    return next;
  }

  function loadDoubaoQuota({ force = false } = {}) {
    if (typeof isAiHubEmbed !== 'function' || !isAiHubEmbed()) return Promise.resolve(null);
    if (!force && S.voice.doubaoQuotaPromise) return S.voice.doubaoQuotaPromise;
    const now = Date.now();
    if (!force && S.voice.doubaoQuotaFetchedAt > 0 && (now - S.voice.doubaoQuotaFetchedAt) < 60000) {
      return Promise.resolve(S.voice.doubaoQuota);
    }
    S.voice.doubaoQuotaLoading = true;
    const req = (async () => {
      try {
        const url = force ? '/ai/api/asr/quota?refresh=1' : '/ai/api/asr/quota';
        const res = await fetch(url, { credentials: 'same-origin' });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (data && typeof data === 'object') {
          S.voice.doubaoQuota = data;
        } else if (!res.ok) {
          S.voice.doubaoQuota = { ok: false, configured: true, message: `额度查询失败（HTTP ${res.status}）` };
        }
        S.voice.doubaoQuotaFetchedAt = Date.now();
      } catch (err) {
        S.voice.doubaoQuota = {
          ok: false,
          configured: true,
          message: (err && err.message) ? `额度查询失败：${err.message}` : '额度查询失败',
        };
        S.voice.doubaoQuotaFetchedAt = Date.now();
      } finally {
        S.voice.doubaoQuotaLoading = false;
        if (S.voice.doubaoQuotaPromise === req) S.voice.doubaoQuotaPromise = null;
        if (typeof syncVoiceEngineUi === 'function') syncVoiceEngineUi();
      }
      return S.voice.doubaoQuota;
    })();
    S.voice.doubaoQuotaPromise = req;
    return req;
  }

  function getWebSpeechRecognitionCtor() {
    if (typeof window === 'undefined') return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function getNativeAsrPlatform() {
    const bridge = getNativeAsrBridge();
    if (bridge && typeof bridge.getPlatform === 'function') {
      try {
        const p = String(bridge.getPlatform() || '').trim().toLowerCase();
        if (p === 'harmony' || p === 'android') return p;
      } catch {}
    }
    try {
      if (typeof window !== 'undefined') {
        if (window.__aiHubHarmonyHost || (window.top && window.top !== window && window.top.__aiHubHarmonyHost)) {
          return 'harmony';
        }
      }
    } catch {}
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    if (/harmonyos|openharmony|arkweb|hmos/i.test(ua)) return 'harmony';
    if (/android/i.test(ua)) return 'android';
    return 'browser';
  }

  function getVoiceEngineDisplayLabel() {
    const pref = getVoiceEnginePref();
    if (pref === 'doubao') {
      const q = S.voice.doubaoQuota;
      if (q && q.ok && q.found && q.shortLabel) {
        return `豆包火山引擎 · ${q.shortLabel}`;
      }
      return '豆包火山引擎';
    }
    if (pref === 'local') return '本地服务端';
    const bridge = getNativeAsrBridge();
    const plat = getNativeAsrPlatform();
    if (bridge) {
      let avail = true;
      try {
        if (typeof bridge.isAvailable === 'function') avail = Boolean(bridge.isAvailable());
        else if (typeof bridge.isEnabled === 'function') avail = Boolean(bridge.isEnabled());
      } catch {
        avail = false;
      }
      if (!avail) return '本机（未启用）';
      if (plat === 'harmony') return '本机（鸿蒙）';
      if (plat === 'android') return '本机（安卓）';
      return '本机（鸿蒙/安卓）';
    }
    if (getWebSpeechRecognitionCtor()) return '本机（浏览器）';
    if (plat === 'harmony') return '本机（鸿蒙）';
    if (plat === 'android') return '本机（安卓）';
    return '本机（浏览器未就绪）';
  }

  function syncVoiceEngineUi() {
    const sub = $('mobile-more-voice-sub');
    if (sub) sub.textContent = getVoiceEngineDisplayLabel();
  }

  function getNativeAsrBridge() {
    try {
      if (typeof window === 'undefined') return null;
      if (window.__aiHubNativeAsr && typeof window.__aiHubNativeAsr.start === 'function') {
        return window.__aiHubNativeAsr;
      }
      if (window.top && window.top !== window && window.top.__aiHubNativeAsr
        && typeof window.top.__aiHubNativeAsr.start === 'function') {
        return window.top.__aiHubNativeAsr;
      }
    } catch {}
    return null;
  }

  function shouldUseNativeAsr() {
    const pref = typeof getVoiceEnginePref === 'function' ? getVoiceEnginePref() : 'native';
    if (pref === 'doubao' || pref === 'local') return false;
    const bridge = getNativeAsrBridge();
    if (bridge) {
      try {
        if (typeof bridge.isAvailable === 'function') return Boolean(bridge.isAvailable());
        if (typeof bridge.isEnabled === 'function') return Boolean(bridge.isEnabled());
        return true;
      } catch {
        return false;
      }
    }
    return typeof getWebSpeechRecognitionCtor === 'function' ? Boolean(getWebSpeechRecognitionCtor()) : false;
  }

  function clearNativeVoiceState() {
    if (S.voice.nativeFinishTimer) {
      clearTimeout(S.voice.nativeFinishTimer);
      S.voice.nativeFinishTimer = null;
    }
    if (S.voice.speechRec) {
      try {
        S.voice.speechRec.onresult = null;
        S.voice.speechRec.onerror = null;
        S.voice.speechRec.onend = null;
      } catch {}
      S.voice.speechRec = null;
    }
    S.voice.speechBuffer = '';
    const resolveStop = S.voice.nativeStopResolve;
    S.voice.nativeStopResolve = null;
    S.voice.nativeActive = false;
    S.voice.nativeSessionId = '';
    S.voice.nativeText = '';
    S.voice.nativeSwitchToText = false;
    if (typeof resolveStop === 'function') {
      try { resolveStop(); } catch {}
    }
  }

  function handleNativeAsrEvent(detail) {
    if (!S.voice.nativeActive || !detail || typeof detail !== 'object') return;
    const sid = String(detail.sessionId || '');
    if (!sid || sid !== S.voice.nativeSessionId) return;
    const evType = String(detail.type || '');
    if (evType === 'started') return;
    if (evType === 'result') {
      const txt = String(detail.text || '').trim();
      if (txt) {
        S.voice.nativeText = txt;
        if (S.voice.liveMode) {
          applyLiveVoiceText(txt);
        }
      }
      return;
    }
    if (evType === 'complete') {
      clearTimeout(S.voice.tailTimer);
      S.voice.tailTimer = null;
      releaseVoiceResources();
      const finalText = String(detail.text || S.voice.nativeText || '').trim();
      const isLive = Boolean(S.voice.liveMode);
      const switchToText = Boolean(S.voice.nativeSwitchToText);
      clearNativeVoiceState();
      S.voice.liveMode = false;
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      S.voice.holdFinishing = false;
      S.voice.state = 'idle';
      if (finalText) {
        if (isLive) {
          applyLiveVoiceText(finalText);
        } else {
          if (switchToText && isMobileLayout()) {
            setMobileInputMode('text', { focus: false });
          }
          insertVoiceTextIntoComposer(finalText);
        }
      } else if (!isLive || S.voice.lastAppliedValue === `${S.voice.anchorPrefix}${S.voice.anchorSuffix}`) {
        showToast('未识别到有效语音', 'info', 2200);
      }
      S.voice.lastAppliedText = '';
      S.voice.textBase = '';
      syncVoiceUi();
      autoGrowInput();
      return;
    }
    if (evType === 'error') {
      clearTimeout(S.voice.tailTimer);
      S.voice.tailTimer = null;
      releaseVoiceResources();
      clearNativeVoiceState();
      S.voice.liveMode = false;
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      S.voice.holdFinishing = false;
      S.voice.state = 'idle';
      S.voice.lastAppliedText = '';
      S.voice.textBase = '';
      showToast(String(detail.message || '本机语音识别失败'), 'error', 3600);
      syncVoiceUi();
      autoGrowInput();
      return;
    }
    if (evType === 'cancelled') {
      clearTimeout(S.voice.tailTimer);
      S.voice.tailTimer = null;
      releaseVoiceResources();
      clearNativeVoiceState();
      S.voice.liveMode = false;
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      S.voice.holdFinishing = false;
      S.voice.state = 'idle';
      S.voice.lastAppliedText = '';
      S.voice.textBase = '';
      syncVoiceUi();
      autoGrowInput();
    }
  }

  function startNativeVoiceRecording(opts = {}) {
    const bridge = getNativeAsrBridge();
    const SpeechRec = !bridge && typeof getWebSpeechRecognitionCtor === 'function' ? getWebSpeechRecognitionCtor() : null;
    if (!bridge && !SpeechRec) return false;
    const isLive = Boolean(opts.liveMode);
    const inp = $('composer-input');
    const curVal = inp ? String(inp.value || '') : '';
    const hasSel = inp && document.activeElement === inp
      && typeof inp.selectionStart === 'number' && typeof inp.selectionEnd === 'number';
    const selStart = hasSel ? inp.selectionStart : curVal.length;
    const selEnd = hasSel ? inp.selectionEnd : curVal.length;
    const sid = genVoiceSessionId();

    S.voice.reqGen += 1;
    S.voice.liveMode = isLive;
    S.voice.nativeActive = true;
    S.voice.nativeSessionId = sid;
    S.voice.nativeText = '';
    S.voice.speechBuffer = '';
    S.voice.nativeSwitchToText = Boolean(opts.holdMode);
    S.voice.anchorPrefix = curVal.slice(0, selStart);
    S.voice.anchorSuffix = curVal.slice(selEnd);
    S.voice.lastAppliedValue = curVal;
    S.voice.lastAppliedText = '';
    S.voice.textBase = '';
    S.voice.startedAt = Date.now();
    S.voice.state = 'recording';
    S.voice.tickTimer = setInterval(() => {
      if (S.voice.state === 'recording') syncVoiceUi();
    }, 250);
    S.voice.maxTimer = setTimeout(() => {
      if (S.voice.state === 'recording') {
        const fromHold = Boolean(opts.holdMode || S.voice.holdActive);
        S.voice.holdActive = false;
        S.voice.holdPointerId = null;
        S.voice.holdCancel = false;
        showToast(`已达单次录音上限（${VOICE_MAX_SECONDS} 秒），正在转写…`, 'info', 2400);
        stopAndTranscribeVoice({ switchToTextOnResult: fromHold });
      }
    }, VOICE_MAX_SECONDS * 1000);

    let started = false;
    if (bridge) {
      try {
        started = Boolean(bridge.start(sid, VOICE_MAX_SECONDS));
      } catch {
        started = false;
      }
    } else if (SpeechRec) {
      try {
        const rec = new SpeechRec();
        rec.lang = 'zh-CN';
        rec.interimResults = true;
        rec.continuous = true;
        rec.onresult = ev => {
          if (!S.voice.nativeActive || S.voice.nativeSessionId !== sid) return;
          const results = ev && ev.results;
          if (!results) return;
          let full = '';
          for (let i = 0; i < results.length; i++) {
            const alt = results[i] && results[i][0];
            if (alt && alt.transcript) full += alt.transcript;
          }
          const txt = full.trim();
          if (txt) {
            S.voice.speechBuffer = txt;
            handleNativeAsrEvent({ type: 'result', sessionId: sid, text: txt });
          }
        };
        rec.onerror = ev => {
          if (!S.voice.nativeActive || S.voice.nativeSessionId !== sid) return;
          const code = ev && ev.error ? String(ev.error) : '';
          if (code === 'aborted') return;
          if (code === 'no-speech') {
            handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText || S.voice.speechBuffer });
            return;
          }
          const msgMap = {
            'not-allowed': '未获得麦克风或本机语音识别权限',
            'service-not-allowed': '浏览器未允许使用本机语音识别服务',
            'audio-capture': '未检测到可用麦克风设备',
            network: '本机浏览器语音服务网络不可用，可切换为豆包引擎',
          };
          handleNativeAsrEvent({ type: 'error', sessionId: sid, message: msgMap[code] || `本机语音识别失败（${code || 'error'}）` });
        };
        rec.onend = () => {
          if (!S.voice.nativeActive || S.voice.nativeSessionId !== sid) return;
          handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText || S.voice.speechBuffer });
        };
        S.voice.speechRec = rec;
        rec.start();
        started = true;
      } catch {
        S.voice.speechRec = null;
        started = false;
      }
    }
    if (!started) {
      releaseVoiceResources();
      clearNativeVoiceState();
      S.voice.liveMode = false;
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      S.voice.state = 'idle';
      showToast('无法启动本机语音识别', 'error', 3200);
      syncVoiceUi();
      return false;
    }
    syncVoiceUi();
    autoGrowInput();
    return true;
  }

  function finalizeNativeVoiceRecording(opts = {}) {
    if (!S.voice.nativeActive) return Promise.resolve();
    const sid = S.voice.nativeSessionId;
    S.voice.nativeSwitchToText = Boolean((opts && opts.switchToTextOnResult) || S.voice.nativeSwitchToText);
    S.voice.holdActive = false;
    S.voice.holdPointerId = null;
    S.voice.holdCancel = false;
    S.voice.holdFinishing = false;
    releaseVoiceResources();
    S.voice.state = 'transcribing';
    syncVoiceUi();

    return new Promise(resolve => {
      S.voice.nativeStopResolve = resolve;
      S.voice.nativeFinishTimer = setTimeout(() => {
        S.voice.nativeFinishTimer = null;
        handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText });
      }, 3500);
      const bridge = getNativeAsrBridge();
      if (bridge && typeof bridge.stop === 'function') {
        try {
          bridge.stop(sid);
        } catch {
          handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText });
        }
        return;
      }
      if (S.voice.speechRec && typeof S.voice.speechRec.stop === 'function') {
        try {
          S.voice.speechRec.stop();
        } catch {
          handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText });
        }
        return;
      }
      handleNativeAsrEvent({ type: 'complete', sessionId: sid, text: S.voice.nativeText });
    });
  }

  function cancelVoiceRecording(opts = {}) {
    S.voice.reqGen += 1;
    const wasNative = Boolean(S.voice.nativeActive);
    const nativeSid = S.voice.nativeSessionId;
    const activeSpeechRec = S.voice.speechRec;
    if (activeSpeechRec) {
      try {
        activeSpeechRec.onresult = null;
        activeSpeechRec.onerror = null;
        activeSpeechRec.onend = null;
      } catch {}
    }
    clearNativeVoiceState();
    if (S.voice.abortCtrl) {
      try { S.voice.abortCtrl.abort(); } catch {}
      S.voice.abortCtrl = null;
    }
    const sid = S.voice.streamSessionId;
    const wasRec = S.voice.state === 'recording';
    clearTimeout(S.voice.tailTimer);
    clearInterval(S.voice.streamTimer);
    S.voice.tailTimer = null;
    S.voice.streamTimer = null;
    S.voice.holdFinishing = false;
    S.voice.liveMode = false;
    S.voice.lastAppliedText = '';
    S.voice.textBase = '';
    S.voice.streamSessionId = '';
    S.voice.streamSeq = 0;
    S.voice.streamPendingChunks = [];
    S.voice.streamInFlight = false;
    S.voice.streamInFlightPromise = null;
    S.voice.streamFallback = false;
    S.voice.stopPromise = null;
    releaseVoiceResources();
    S.voice.chunks = [];
    S.voice.starting = false;
    S.voice.holdActive = false;
    S.voice.holdPointerId = null;
    S.voice.holdCancel = false;
    S.voice.state = 'idle';
    syncVoiceUi();
    autoGrowInput();
    if (wasNative && nativeSid) {
      const bridge = getNativeAsrBridge();
      if (bridge && typeof bridge.cancel === 'function') {
        try { bridge.cancel(nativeSid); } catch {}
      }
      if (activeSpeechRec && typeof activeSpeechRec.abort === 'function') {
        try { activeSpeechRec.abort(); } catch {}
      }
    }
    if (sid) {
      const providerQs = getVoiceEnginePref() === 'doubao' ? '&provider=doubao' : '';
      fetch(`/ai/api/asr/stream?session=${encodeURIComponent(sid)}${providerQs}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => {});
    }
    if (wasRec && !opts.silent) {
      showToast('已取消录音', 'info', 1600);
    }
  }

  async function startVoiceRecording(opts = {}) {
    if (isReadonly() || S.voice.state !== 'idle' || S.voice.starting) return false;
    if (shouldUseNativeAsr()) {
      return startNativeVoiceRecording(opts);
    }
    if (!isAiHubEmbed()) {
      showToast('当前直连模式未配置语音服务，请通过 AI 管理中心访问', 'warn', 3600);
      return false;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      showToast('语音输入需要 HTTPS，请通过 AI 管理中心打开', 'warn', 3600);
      return false;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      showToast('当前浏览器不支持音频录制', 'error', 3200);
      return false;
    }
    S.voice.starting = true;
    const gen = ++S.voice.reqGen;
    let stream = null;
    let audioCtx = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (gen !== S.voice.reqGen || isReadonly()) {
        stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        return false;
      }
      audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      if (gen !== S.voice.reqGen || isReadonly()) {
        stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
        try { audioCtx.close().catch(() => {}); } catch {}
        return false;
      }
      const chunks = [];
      const isLive = Boolean(opts.liveMode);
      const inp = $('composer-input');
      const curVal = inp ? String(inp.value || '') : '';
      const hasSel = inp && document.activeElement === inp
        && typeof inp.selectionStart === 'number' && typeof inp.selectionEnd === 'number';
      const selStart = hasSel ? inp.selectionStart : curVal.length;
      const selEnd = hasSel ? inp.selectionEnd : curVal.length;
      const pendingChunks = [];
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(2048, 1, 1);
      const sinkGain = audioCtx.createGain();
      sinkGain.gain.value = 0;
      processor.onaudioprocess = ev => {
        if (S.voice.state !== 'recording') return;
        const ch = ev.inputBuffer && ev.inputBuffer.getChannelData(0);
        if (ch && ch.length) {
          const copy = new Float32Array(ch);
          chunks.push(copy);
          if (S.voice.liveMode) S.voice.streamPendingChunks.push(copy);
        }
      };
      source.connect(processor);
      processor.connect(sinkGain);
      sinkGain.connect(audioCtx.destination);

      S.voice.stream = stream;
      S.voice.audioCtx = audioCtx;
      S.voice.source = source;
      S.voice.processor = processor;
      S.voice.sinkGain = sinkGain;
      S.voice.chunks = chunks;
      S.voice.liveMode = isLive;
      S.voice.streamSessionId = isLive ? genVoiceSessionId() : '';
      S.voice.streamSeq = 0;
      S.voice.streamPendingChunks = pendingChunks;
      S.voice.streamInFlight = false;
      S.voice.streamInFlightPromise = null;
      S.voice.streamFallback = false;
      S.voice.anchorPrefix = curVal.slice(0, selStart);
      S.voice.anchorSuffix = curVal.slice(selEnd);
      S.voice.lastAppliedValue = curVal;
      S.voice.lastAppliedText = '';
      S.voice.textBase = '';
      S.voice.sampleRate = audioCtx.sampleRate || 48000;
      S.voice.startedAt = Date.now();
      S.voice.state = 'recording';
      S.voice.tickTimer = setInterval(() => {
        if (S.voice.state === 'recording') syncVoiceUi();
      }, 250);
      if (isLive) {
        S.voice.streamTimer = setInterval(() => pushVoiceStreamDelta(gen), VOICE_STREAM_INTERVAL_MS);
      }
      S.voice.maxTimer = setTimeout(() => {
        if (S.voice.state === 'recording') {
          const fromHold = Boolean(opts.holdMode || S.voice.holdActive);
          S.voice.holdActive = false;
          S.voice.holdPointerId = null;
          S.voice.holdCancel = false;
          showToast(`已达单次录音上限（${VOICE_MAX_SECONDS} 秒），正在转写…`, 'info', 2400);
          stopAndTranscribeVoice({ switchToTextOnResult: fromHold });
        }
      }, VOICE_MAX_SECONDS * 1000);
      syncVoiceUi();
      autoGrowInput();
      return true;
    } catch (err) {
      if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
      if (audioCtx && audioCtx.state !== 'closed') {
        try { audioCtx.close().catch(() => {}); } catch {}
      }
      const name = err && err.name;
      const msg = (name === 'NotAllowedError' || name === 'PermissionDeniedError')
        ? '未获得麦克风权限，请在浏览器设置中允许访问麦克风'
        : (name === 'NotFoundError' || name === 'DevicesNotFoundError')
          ? '未检测到可用麦克风设备'
          : (name === 'NotReadableError' || name === 'TrackStartError')
            ? '麦克风正被其他应用占用，无法录音'
            : ((err && err.message) || '无法启动录音');
      showToast(msg, 'error', 3600);
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      S.voice.state = 'idle';
      syncVoiceUi();
      return false;
    } finally {
      S.voice.starting = false;
    }
  }

  function toggleVoiceRecording() {
    if (isReadonly()) return;
    closeSlashMenu();
    setMobileMoreOpen(false);
    if (S.voice.state === 'transcribing' || S.voice.starting || S.voice.holdFinishing) return;
    if (S.voice.state === 'recording') {
      stopAndTranscribeVoice();
      return;
    }
    startVoiceRecording({ liveMode: true });
  }

  async function submitSingleShotAsr(chunks, sampleRate, gen, opts = {}, useLiveApply = false) {
    let totalSamples = 0;
    for (const c of chunks) {
      if (c && c.length) totalSamples += c.length;
    }
    if (totalSamples < 800) {
      if (gen === S.voice.reqGen) {
        S.voice.liveMode = false;
        S.voice.streamSessionId = '';
        S.voice.state = 'idle';
        syncVoiceUi();
        autoGrowInput();
      }
      showToast('录音时间过短，未采集到语音', 'info', 2200);
      return;
    }

    S.voice.state = 'transcribing';
    syncVoiceUi();

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    S.voice.abortCtrl = ctrl;
    let timedOut = false;
    const timeoutId = ctrl ? setTimeout(() => {
      timedOut = true;
      try { ctrl.abort(); } catch {}
    }, VOICE_ASR_TIMEOUT_MS) : null;

    try {
      const wavBlob = encodeWav16k(chunks, sampleRate);
      const isDoubao = getVoiceEnginePref() === 'doubao';
      const reqInit = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'audio/wav' },
        body: wavBlob,
        signal: ctrl ? ctrl.signal : undefined,
      };
      const res = isDoubao
        ? await fetch('/ai/api/asr?provider=doubao', reqInit)
        : await fetch('/ai/api/asr', reqInit);
      if (gen !== S.voice.reqGen) return;
      const raw = await res.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
      if (!res.ok || !data || data.ok === false) {
        const msg = (data && (data.message || data.error))
          || (res.status === 401 ? '登录态已过期，请刷新 AI 管理中心页面' : '')
          || (res.status === 413 ? '音频体积过大，请缩短单次录音时长' : '')
          || (res.status === 503 ? '语音识别服务暂未就绪，请稍后重试' : '')
          || (res.status === 504 ? '语音识别超时，请缩短录音后重试' : '')
          || `语音识别失败（HTTP ${res.status}）`;
        showToast(msg, 'error', 3600);
        return;
      }
      const text = String(data.text || '').trim();
      if (!text) {
        showToast('未识别到有效语音', 'info', 2400);
        return;
      }
      if (isDoubao) loadDoubaoQuota({ force: true });
      if (useLiveApply) {
        applyLiveVoiceText(text);
      } else {
        if (opts && opts.switchToTextOnResult && isMobileLayout()) {
          setMobileInputMode('text', { focus: false });
        }
        insertVoiceTextIntoComposer(text);
      }
    } catch (err) {
      if (gen !== S.voice.reqGen) return;
      if (timedOut) {
        showToast('语音识别超时，请重试', 'error', 3400);
      } else if (err && err.name === 'AbortError') {
        return;
      } else {
        showToast((err && err.message) ? `语音识别请求失败：${err.message}` : '语音识别请求失败，请检查网络', 'error', 3600);
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (S.voice.abortCtrl === ctrl) S.voice.abortCtrl = null;
      if (gen === S.voice.reqGen) {
        S.voice.liveMode = false;
        S.voice.streamSessionId = '';
        S.voice.state = 'idle';
        syncVoiceUi();
        autoGrowInput();
      }
    }
  }

  function interruptLiveVoiceRecording() {
    if (S.voice.state === 'recording' && S.voice.liveMode) {
      stopAndTranscribeVoice({ immediate: true });
    }
  }

  async function finalizeLiveVoiceStream(gen, opts = {}) {
    clearInterval(S.voice.streamTimer);
    S.voice.streamTimer = null;
    const immediate = Boolean(opts && opts.immediate);
    if (!immediate) {
      S.voice.holdFinishing = true;
      syncVoiceUi();

      await new Promise(resolve => {
        S.voice.tailTimer = setTimeout(() => {
          S.voice.tailTimer = null;
          resolve();
        }, VOICE_HOLD_TAIL_MS);
      });
      if (gen !== S.voice.reqGen) return;
    }

    const allChunks = S.voice.chunks.slice();
    const pending = S.voice.streamPendingChunks.splice(0);
    const sampleRate = S.voice.sampleRate || 48000;
    const sid = S.voice.streamSessionId;
    const inflight = S.voice.streamInFlightPromise;
    releaseVoiceResources();
    S.voice.chunks = [];
    S.voice.streamPendingChunks = [];
    S.voice.state = 'transcribing';
    syncVoiceUi();

    if (inflight) {
      try { await inflight; } catch {}
    }
    if (gen !== S.voice.reqGen) return;

    if (S.voice.streamFallback || !sid) {
      await submitSingleShotAsr(allChunks, sampleRate, gen, opts, true);
      return;
    }

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    S.voice.abortCtrl = ctrl;
    let timedOut = false;
    const timeoutId = ctrl ? setTimeout(() => {
      timedOut = true;
      try { ctrl.abort(); } catch {}
    }, VOICE_ASR_TIMEOUT_MS) : null;

    let pendingSamples = 0;
    for (const c of pending) {
      if (c && c.length) pendingSamples += c.length;
    }
    const seq = S.voice.streamSeq++;
    const hasBody = pendingSamples > 0;
    const body = hasBody ? encodeWav16k(pending, sampleRate) : undefined;
    const headers = hasBody ? { 'Content-Type': 'audio/wav' } : undefined;
    let fallbackSingle = false;

    const providerQs = getVoiceEnginePref() === 'doubao' ? '&provider=doubao' : '';
    try {
      const res = await fetch(`/ai/api/asr/stream?session=${encodeURIComponent(sid)}&seq=${seq}&final=1${providerQs}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body,
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (gen !== S.voice.reqGen) return;
      if (res.status === 404) {
        S.voice.streamFallback = true;
        fallbackSingle = true;
        return;
      }
      const raw = await res.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
      if (!res.ok || !data || data.ok === false) {
        const msg = (data && (data.message || data.error))
          || (res.status === 401 ? '登录态已过期，请刷新 AI 管理中心页面' : '')
          || (res.status === 503 ? '语音识别服务暂未就绪，请稍后重试' : '')
          || (res.status === 504 ? '语音识别超时，请缩短录音后重试' : '')
          || `语音识别失败（HTTP ${res.status}）`;
        showToast(msg, 'error', 3600);
        return;
      }
      const finalText = String(data.text || '').trim();
      if (getVoiceEnginePref() === 'doubao') loadDoubaoQuota({ force: true });
      if (finalText) {
        applyLiveVoiceText(finalText);
      } else if (S.voice.lastAppliedValue === `${S.voice.anchorPrefix}${S.voice.anchorSuffix}`) {
        showToast('未识别到有效语音', 'info', 2400);
      }
    } catch (err) {
      if (gen !== S.voice.reqGen) return;
      if (timedOut) {
        showToast('语音识别超时，请重试', 'error', 3400);
      } else if (err && err.name === 'AbortError') {
        return;
      } else {
        showToast((err && err.message) ? `语音识别请求失败：${err.message}` : '语音识别请求失败，请检查网络', 'error', 3600);
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (S.voice.abortCtrl === ctrl) S.voice.abortCtrl = null;
      if (!fallbackSingle && gen === S.voice.reqGen) {
        S.voice.liveMode = false;
        S.voice.streamSessionId = '';
        S.voice.state = 'idle';
        S.voice.lastAppliedText = '';
        S.voice.textBase = '';
        syncVoiceUi();
        autoGrowInput();
      }
    }

    if (fallbackSingle && gen === S.voice.reqGen) {
      await submitSingleShotAsr(allChunks, sampleRate, gen, opts, true);
    }
  }

  function stopAndTranscribeVoice(opts = {}) {
    if (S.voice.stopPromise) return S.voice.stopPromise;
    if (S.voice.state !== 'recording') return Promise.resolve();
    const run = (async () => {
      if (S.voice.nativeActive) {
        await finalizeNativeVoiceRecording(opts);
        return;
      }
      if (!isAiHubEmbed()) {
        S.voice.reqGen += 1;
        releaseVoiceResources();
        S.voice.chunks = [];
        S.voice.streamPendingChunks = [];
        S.voice.liveMode = false;
        S.voice.streamSessionId = '';
        S.voice.state = 'idle';
        syncVoiceUi();
        showToast('当前直连模式未配置语音服务，请通过 AI 管理中心访问', 'warn', 3600);
        return;
      }
      if (S.voice.liveMode && !S.voice.streamFallback) {
        await finalizeLiveVoiceStream(S.voice.reqGen, opts);
        return;
      }
      const chunks = S.voice.chunks.slice();
      const sampleRate = S.voice.sampleRate || 48000;
      const isLive = Boolean(S.voice.liveMode);
      const gen = ++S.voice.reqGen;
      S.voice.holdActive = false;
      S.voice.holdPointerId = null;
      S.voice.holdCancel = false;
      releaseVoiceResources();
      S.voice.chunks = [];
      S.voice.streamPendingChunks = [];
      await submitSingleShotAsr(chunks, sampleRate, gen, opts, isLive);
    })().finally(() => {
      if (S.voice.stopPromise === run) S.voice.stopPromise = null;
    });
    S.voice.stopPromise = run;
    return run;
  }

  function openVoiceEngineModal() {
    closeSlashMenu();
    if (isReadonly()) return;
    const embed = isAiHubEmbed();
    let activeEngine = getVoiceEnginePref();
    let loadingCfg = embed;
    let busy = false;
    let quotaBusy = false;
    let serverCfg = { doubao: null, local: null };
    let statusMsg = '';
    let statusKind = 'info';
    let quotaStatusMsg = '';
    let quotaStatusKind = 'info';
    let formDirty = false;
    let quotaFormDirty = false;
    const draft = {
      authMode: 'apikey',
      resourceId: 'volc.seedasr.sauc.duration',
      apiKey: '',
      appId: '',
      accessToken: '',
      volcAccessKeyId: '',
      volcSecretAccessKey: '',
      volcProjectName: 'default',
    };

    const wrap = document.createElement('div');
    const syncDraftFromDom = () => {
      const ridEl = wrap.querySelector('#ve-resource-id');
      if (ridEl) draft.resourceId = ridEl.value;
      const keyEl = wrap.querySelector('#ve-api-key');
      if (keyEl) draft.apiKey = keyEl.value;
      const appEl = wrap.querySelector('#ve-app-id');
      if (appEl) draft.appId = appEl.value;
      const tokEl = wrap.querySelector('#ve-access-token');
      if (tokEl) draft.accessToken = tokEl.value;
      const akEl = wrap.querySelector('#ve-volc-ak');
      if (akEl) draft.volcAccessKeyId = akEl.value;
      const skEl = wrap.querySelector('#ve-volc-sk');
      if (skEl) draft.volcSecretAccessKey = skEl.value;
      const projEl = wrap.querySelector('#ve-volc-project');
      if (projEl) draft.volcProjectName = projEl.value;
    };

    const nativeStatusText = () => {
      const bridge = getNativeAsrBridge();
      const plat = getNativeAsrPlatform();
      if (bridge) {
        let avail = true;
        try {
          if (typeof bridge.isAvailable === 'function') avail = Boolean(bridge.isAvailable());
          else if (typeof bridge.isEnabled === 'function') avail = Boolean(bridge.isEnabled());
        } catch {
          avail = false;
        }
        if (!avail) return '原生桥接当前未启用，将按需回退';
        if (plat === 'harmony') return '已连接鸿蒙原生 CoreSpeechKit，零流量';
        if (plat === 'android') return '已连接安卓原生语音引擎，零流量';
        return '已连接客户端原生语音引擎，零流量';
      }
      if (getWebSpeechRecognitionCtor()) {
        return '检测到浏览器 Web Speech API（本机识别）';
      }
      return '当前环境未检测到原生桥接或浏览器语音接口';
    };

    const renderBody = () => {
      const prevBody = wrap.querySelector('.modal-body');
      const prevScroll = prevBody ? prevBody.scrollTop : 0;
      const db = serverCfg.doubao;
      const loc = serverCfg.local;
      const q = S.voice.doubaoQuota;
      const quotaSuffix = (q && q.ok && q.found && q.shortLabel) ? ` · ${q.shortLabel}` : '';
      const dbDesc = !embed
        ? '需通过 AI 管理中心访问后配置与使用'
        : loadingCfg
          ? '正在读取火山引擎配置…'
          : (db && db.configured)
            ? `已配置（${db.mode === 'stream' ? '流式 2.0' : '极速识别'}）${quotaSuffix}`
            : '未配置密钥，请在下方填写并保存';
      const locDesc = !embed
        ? '备用 · 需通过 AI 管理中心访问'
        : (loc && loc.configured === false)
          ? '备用 · 服务端未配置本地 ASR 地址'
          : '备用 · 局域网自建 FunASR / Whisper';

      const cards = [
        { id: 'native', title: '本机语音（鸿蒙 / 安卓）', desc: nativeStatusText() },
        { id: 'doubao', title: '豆包火山引擎', desc: dbDesc },
        { id: 'local', title: '本地 PVE 服务', desc: locDesc },
      ];
      const cardsHtml = cards.map(c => {
        const on = c.id === activeEngine;
        return `<button class="settings-mode-card${on ? ' is-active' : ''}" type="button" data-pick-voice-engine="${esc(c.id)}">` +
          `<span class="settings-mode-title"><span>${esc(c.title)}</span>${on ? '<span class="settings-mode-check">✓</span>' : ''}</span>` +
          `<span class="settings-mode-desc">${esc(c.desc)}</span></button>`;
      }).join('');

      let configHtml = '';
      if (!embed) {
        configHtml = `<div class="voice-engine-status is-warn">当前为局域网直连模式，豆包火山引擎与本地 PVE 语音服务端需通过 AI 管理中心（HTTPS）访问。</div>`;
      } else {
        const badgeText = loadingCfg
          ? '加载中…'
          : (db && db.configured ? `已配置 · ${db.mode === 'stream' ? '流式' : '极速'}` : '未配置');
        const keyPh = (db && db.apiKeyMask) ? `已存 ${db.apiKeyMask}（留空不修改）` : '输入火山控制台 API Key';
        const appPh = (db && db.appIdMask) ? `已存 ${db.appIdMask}（留空不修改）` : '输入火山控制台 App ID';
        const tokPh = (db && db.accessTokenMask) ? `已存 ${db.accessTokenMask}（留空不修改）` : '输入 Access Token';

        const credFields = draft.authMode === 'app_token'
          ? `<div class="voice-engine-field">` +
            `<label for="ve-app-id"><span>App ID</span>${db && db.appIdMask ? `<span class="field-hint">${esc(db.appIdMask)}</span>` : ''}</label>` +
            `<input id="ve-app-id" type="text" autocomplete="off" value="${esc(draft.appId)}" placeholder="${esc(appPh)}" ${busy ? 'disabled' : ''}>` +
            `</div>` +
            `<div class="voice-engine-field">` +
            `<label for="ve-access-token"><span>Access Token</span>${db && db.accessTokenMask ? `<span class="field-hint">${esc(db.accessTokenMask)}</span>` : ''}</label>` +
            `<input id="ve-access-token" type="password" autocomplete="new-password" value="${esc(draft.accessToken)}" placeholder="${esc(tokPh)}" ${busy ? 'disabled' : ''}>` +
            `</div>`
          : `<div class="voice-engine-field">` +
            `<label for="ve-api-key"><span>API Key</span>${db && db.apiKeyMask ? `<span class="field-hint">${esc(db.apiKeyMask)}</span>` : ''}</label>` +
            `<input id="ve-api-key" type="password" autocomplete="new-password" value="${esc(draft.apiKey)}" placeholder="${esc(keyPh)}" ${busy ? 'disabled' : ''}>` +
            `</div>`;

        const presetsHtml = DOUBAO_ASR_PRESETS.map(p => {
          const on = String(draft.resourceId || '').trim() === p.id;
          return `<button class="voice-engine-preset-btn${on ? ' is-active' : ''}" type="button" data-ve-preset="${esc(p.id)}" ${busy ? 'disabled' : ''}>${esc(p.label)}</button>`;
        }).join('');

        const statusHtml = statusMsg
          ? `<div class="voice-engine-status is-${esc(statusKind)}">${esc(statusMsg)}</div>`
          : '';

        const akPh = (db && db.volcAccessKeyIdMask) ? `已存 ${db.volcAccessKeyIdMask}（留空不修改）` : '输入火山 IAM AccessKey ID';
        const skPh = (db && db.volcSecretAccessKeyMask) ? `已存 ${db.volcSecretAccessKeyMask}（留空不修改）` : '输入火山 IAM SecretAccessKey';
        const quotaBadge = loadingCfg
          ? '加载中…'
          : (db && db.quotaConfigured ? '已配置 AK/SK' : '未配置');

        let quotaCardHtml = '';
        if (S.voice.doubaoQuotaLoading && !q) {
          quotaCardHtml = `<div class="voice-quota-card"><div class="voice-quota-main">正在查询火山资源包余额…</div></div>`;
        } else if (q && q.ok && q.found) {
          const metaParts = [`资源 ID：${q.resourceId || draft.resourceId}`, `项目：${q.projectName || draft.volcProjectName || 'default'}`];
          if (q.packCount) metaParts.push(`有效资源包 ${q.packCount} 个`);
          if (q.cached) metaParts.push('缓存');
          quotaCardHtml = `<div class="voice-quota-card is-ok">` +
            `<div class="voice-quota-main">${esc(q.detailLabel || q.shortLabel || '已查到可用资源包')}</div>` +
            `<div class="voice-quota-meta">${esc(metaParts.join(' · '))}</div>` +
            `</div>`;
        } else if (q && q.ok === false) {
          quotaCardHtml = `<div class="voice-quota-card is-err">` +
            `<div class="voice-quota-main">${esc(q.message || '火山资源包余额查询失败')}</div>` +
            `${q.error ? `<div class="voice-quota-meta">错误码：${esc(q.error)}</div>` : ''}` +
            `</div>`;
        } else if ((q && q.configured === false) || (db && !db.quotaConfigured)) {
          quotaCardHtml = `<div class="voice-quota-card">` +
            `<div class="voice-quota-main">未配置火山 IAM AK/SK</div>` +
            `<div class="voice-quota-meta">填写具备 SpeechSaaSProdReadOnlyAccess 只读权限的 AK/SK 后，可展示剩余语音资源包时长</div>` +
            `</div>`;
        } else if (q && q.ok && !q.found) {
          quotaCardHtml = `<div class="voice-quota-card is-warn">` +
            `<div class="voice-quota-main">${esc(q.message || '未查到匹配的语音资源包')}</div>` +
            `<div class="voice-quota-meta">当前资源 ID：${esc(q.resourceId || draft.resourceId)} · 若使用按量付费则无预付资源包</div>` +
            `</div>`;
        } else {
          quotaCardHtml = `<div class="voice-quota-card"><div class="voice-quota-main">等待查询火山资源包余额</div></div>`;
        }

        const quotaStatusHtml = quotaStatusMsg
          ? `<div class="voice-engine-status is-${esc(quotaStatusKind)}">${esc(quotaStatusMsg)}</div>`
          : '';

        configHtml = `<section class="settings-modal-section">` +
          `<div class="settings-section-hd"><span>豆包火山引擎配置</span><span class="settings-section-sub">${esc(badgeText)}</span></div>` +
          `<div class="voice-engine-form">` +
          `<div class="voice-engine-field">` +
          `<label><span>鉴权方式</span></label>` +
          `<div class="seg-row">` +
          `<button class="seg-btn${draft.authMode === 'apikey' ? ' is-active' : ''}" type="button" data-doubao-auth="apikey" ${busy ? 'disabled' : ''}>API Key（新版）</button>` +
          `<button class="seg-btn${draft.authMode === 'app_token' ? ' is-active' : ''}" type="button" data-doubao-auth="app_token" ${busy ? 'disabled' : ''}>AppID + Access Token</button>` +
          `</div>` +
          `</div>` +
          credFields +
          `<div class="voice-engine-field">` +
          `<label for="ve-resource-id"><span>Resource ID</span><span class="field-hint">支持快捷选择或手填</span></label>` +
          `<div class="voice-engine-presets">${presetsHtml}</div>` +
          `<input id="ve-resource-id" type="text" autocomplete="off" value="${esc(draft.resourceId)}" placeholder="volc.seedasr.sauc.duration" ${busy ? 'disabled' : ''}>` +
          `</div>` +
          statusHtml +
          `<div class="voice-engine-actions">` +
          `<button id="btn-ve-save" class="btn-primary" type="button" ${busy ? 'disabled' : ''}>保存火山配置</button>` +
          `<button id="btn-ve-test" class="btn-icon-text" type="button" ${busy ? 'disabled' : ''}>测试连接</button>` +
          `${(db && db.configured) ? `<button id="btn-ve-clear" class="btn-ghost" type="button" ${busy ? 'disabled' : ''}>清空密钥</button>` : ''}` +
          `</div>` +
          `</div>` +
          `</section>` +
          `<section class="settings-modal-section">` +
          `<div class="settings-section-hd"><span>官方额度查询（火山 IAM AK/SK）</span><span class="settings-section-sub">${esc(quotaBadge)}</span></div>` +
          `<div class="voice-engine-form">` +
          quotaCardHtml +
          `<div class="voice-engine-field">` +
          `<label for="ve-volc-ak"><span>AccessKey ID (AK)</span>${db && db.volcAccessKeyIdMask ? `<span class="field-hint">${esc(db.volcAccessKeyIdMask)}</span>` : ''}</label>` +
          `<input id="ve-volc-ak" type="text" autocomplete="off" value="${esc(draft.volcAccessKeyId)}" placeholder="${esc(akPh)}" ${quotaBusy ? 'disabled' : ''}>` +
          `</div>` +
          `<div class="voice-engine-field">` +
          `<label for="ve-volc-sk"><span>SecretAccessKey (SK)</span>${db && db.volcSecretAccessKeyMask ? `<span class="field-hint">${esc(db.volcSecretAccessKeyMask)}</span>` : ''}</label>` +
          `<input id="ve-volc-sk" type="password" autocomplete="new-password" value="${esc(draft.volcSecretAccessKey)}" placeholder="${esc(skPh)}" ${quotaBusy ? 'disabled' : ''}>` +
          `</div>` +
          `<div class="voice-engine-field">` +
          `<label for="ve-volc-project"><span>项目名称 (ProjectName)</span><span class="field-hint">默认 default</span></label>` +
          `<input id="ve-volc-project" type="text" autocomplete="off" value="${esc(draft.volcProjectName)}" placeholder="default" ${quotaBusy ? 'disabled' : ''}>` +
          `</div>` +
          quotaStatusHtml +
          `<div class="voice-engine-actions">` +
          `<button id="btn-ve-quota-save" class="btn-primary" type="button" ${quotaBusy ? 'disabled' : ''}>保存并查额度</button>` +
          `<button id="btn-ve-quota-refresh" class="btn-icon-text" type="button" ${quotaBusy ? 'disabled' : ''}>刷新额度</button>` +
          `${(db && db.quotaConfigured) ? `<button id="btn-ve-quota-clear" class="btn-ghost" type="button" ${quotaBusy ? 'disabled' : ''}>清空 AK/SK</button>` : ''}` +
          `</div>` +
          `</div>` +
          `</section>`;
      }

      wrap.innerHTML =
        `<div class="modal-head"><h3 class="modal-title">语音引擎设置</h3>` +
        `<button class="icon-btn" type="button" data-close-modal aria-label="关闭">✕</button></div>` +
        `<div class="modal-body">` +
        `<section class="settings-modal-section">` +
        `<div class="settings-section-hd"><span>默认语音识别引擎</span><span class="settings-section-sub">${esc(getVoiceEngineDisplayLabel())}</span></div>` +
        `<div class="settings-mode-grid voice-engine-grid">${cardsHtml}</div>` +
        `</section>` +
        configHtml +
        `</div>` +
        `<div class="modal-foot"><button class="btn-primary" type="button" data-close-modal>完成</button></div>`;
      const nextBody = wrap.querySelector('.modal-body');
      if (nextBody && prevScroll > 0) nextBody.scrollTop = prevScroll;
    };

    const loadServerConfig = async () => {
      if (!embed) return;
      try {
        const res = await fetch('/ai/api/asr/config', { credentials: 'same-origin' });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!wrap.isConnected) return;
        loadingCfg = false;
        if (res.ok && data && data.ok !== false) {
          serverCfg = { doubao: data.doubao || null, local: data.local || null };
          if (!formDirty && serverCfg.doubao) {
            if (serverCfg.doubao.authMode === 'app_token' || serverCfg.doubao.authMode === 'apikey') {
              draft.authMode = serverCfg.doubao.authMode;
            }
            if (serverCfg.doubao.resourceId) {
              draft.resourceId = serverCfg.doubao.resourceId;
            }
          }
          if (!quotaFormDirty && serverCfg.doubao && serverCfg.doubao.volcProjectName) {
            draft.volcProjectName = serverCfg.doubao.volcProjectName;
          }
        } else if (data && data.message) {
          statusMsg = data.message;
          statusKind = 'warn';
        }
      } catch {
        if (!wrap.isConnected) return;
        loadingCfg = false;
        statusMsg = '读取服务端语音配置失败，请检查 AI 管理中心连接';
        statusKind = 'warn';
      }
      if (wrap.isConnected) renderBody();
    };

    const buildConfigPayload = () => {
      syncDraftFromDom();
      const payload = {
        authMode: draft.authMode === 'app_token' ? 'app_token' : 'apikey',
        resourceId: String(draft.resourceId || '').trim(),
      };
      if (payload.authMode === 'apikey') {
        const k = String(draft.apiKey || '').trim();
        if (k) payload.apiKey = k;
      } else {
        const appId = String(draft.appId || '').trim();
        const tok = String(draft.accessToken || '').trim();
        if (appId) payload.appId = appId;
        if (tok) payload.accessToken = tok;
      }
      return payload;
    };

    const handleSaveConfig = async (clearDoubao = false) => {
      if (busy) return;
      const payload = clearDoubao ? { clearDoubao: true } : buildConfigPayload();
      if (!clearDoubao && !/^[a-zA-Z0-9._-]{3,80}$/.test(payload.resourceId || '')) {
        statusMsg = 'Resource ID 格式无效（3-80 位字母、数字、点、下划线或连字符）';
        statusKind = 'err';
        renderBody();
        return;
      }
      busy = true;
      statusMsg = clearDoubao ? '正在清空火山密钥…' : '正在保存火山配置…';
      statusKind = 'info';
      renderBody();
      try {
        const res = await fetch('/ai/api/asr/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!wrap.isConnected) return;
        if (!res.ok || !data || data.ok === false) {
          statusMsg = (data && (data.message || data.error)) || `保存配置失败（HTTP ${res.status}）`;
          statusKind = 'err';
        } else {
          serverCfg = { doubao: data.doubao || null, local: data.local || null };
          draft.apiKey = '';
          draft.appId = '';
          draft.accessToken = '';
          formDirty = false;
          if (serverCfg.doubao && serverCfg.doubao.resourceId) {
            draft.resourceId = serverCfg.doubao.resourceId;
          }
          const db = serverCfg.doubao;
          statusMsg = clearDoubao
            ? '已清空豆包火山密钥'
            : (db && db.configured
              ? `配置已保存（${db.mode === 'stream' ? '流式 2.0' : '极速识别'} · ${db.resourceId}）`
              : '配置已保存（当前尚未填完整密钥）');
          statusKind = (clearDoubao || (db && db.configured)) ? 'ok' : 'warn';
          syncVoiceEngineUi();
        }
      } catch (err) {
        if (!wrap.isConnected) return;
        statusMsg = (err && err.message) ? `保存失败：${err.message}` : '保存请求失败，请检查网络';
        statusKind = 'err';
      } finally {
        busy = false;
        if (wrap.isConnected) renderBody();
      }
    };

    const handleTestConnection = async () => {
      if (busy) return;
      const payload = buildConfigPayload();
      busy = true;
      statusMsg = '正在测试豆包火山引擎连通性…';
      statusKind = 'info';
      renderBody();
      try {
        const res = await fetch('/ai/api/asr/test', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!wrap.isConnected) return;
        if (!res.ok || !data || data.ok === false) {
          statusMsg = (data && (data.message || data.error)) || `连通性测试失败（HTTP ${res.status}）`;
          statusKind = 'err';
        } else {
          const modeLabel = data.mode === 'stream' ? '流式 2.0' : '极速识别';
          const lat = typeof data.latencyMs === 'number' ? ` · ${data.latencyMs}ms` : '';
          statusMsg = `连接成功（${modeLabel}${lat}）${data.message ? ` · ${data.message}` : ''}`;
          statusKind = 'ok';
        }
      } catch (err) {
        if (!wrap.isConnected) return;
        statusMsg = (err && err.message) ? `测试失败：${err.message}` : '测试请求失败，请检查网络';
        statusKind = 'err';
      } finally {
        busy = false;
        if (wrap.isConnected) renderBody();
      }
    };

    const handleSaveQuotaConfig = async () => {
      if (quotaBusy) return;
      syncDraftFromDom();
      const proj = String(draft.volcProjectName || '').trim() || 'default';
      if (proj.length > 64) {
        quotaStatusMsg = '项目名称长度不可超过 64 个字符';
        quotaStatusKind = 'err';
        renderBody();
        return;
      }
      const payload = { volcProjectName: proj };
      const ak = String(draft.volcAccessKeyId || '').trim();
      const sk = String(draft.volcSecretAccessKey || '').trim();
      if (ak) payload.volcAccessKeyId = ak;
      if (sk) payload.volcSecretAccessKey = sk;
      quotaBusy = true;
      quotaStatusMsg = '正在保存 AK/SK 并查询额度…';
      quotaStatusKind = 'info';
      renderBody();
      try {
        const res = await fetch('/ai/api/asr/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!wrap.isConnected) return;
        if (!res.ok || !data || data.ok === false) {
          quotaStatusMsg = (data && (data.message || data.error)) || `保存 AK/SK 失败（HTTP ${res.status}）`;
          quotaStatusKind = 'err';
          return;
        }
        serverCfg = { doubao: data.doubao || null, local: data.local || null };
        draft.volcAccessKeyId = '';
        draft.volcSecretAccessKey = '';
        quotaFormDirty = false;
        if (serverCfg.doubao && serverCfg.doubao.volcProjectName) {
          draft.volcProjectName = serverCfg.doubao.volcProjectName;
        }
        const qRes = await loadDoubaoQuota({ force: true });
        if (!wrap.isConnected) return;
        if (qRes && qRes.ok === false) {
          quotaStatusMsg = qRes.message || 'AK/SK 已保存，但额度查询失败';
          quotaStatusKind = 'err';
        } else if (qRes && qRes.found) {
          quotaStatusMsg = `AK/SK 已保存 · ${qRes.detailLabel || qRes.shortLabel || '已刷新额度'}`;
          quotaStatusKind = 'ok';
        } else if (qRes && qRes.configured === false) {
          quotaStatusMsg = '已保存（AK 与 SK 均填写后可查询额度）';
          quotaStatusKind = 'warn';
        } else {
          quotaStatusMsg = (qRes && qRes.message) || 'AK/SK 已保存，当前未查到匹配资源包';
          quotaStatusKind = 'warn';
        }
      } catch (err) {
        if (!wrap.isConnected) return;
        quotaStatusMsg = (err && err.message) ? `保存失败：${err.message}` : '保存请求失败，请检查网络';
        quotaStatusKind = 'err';
      } finally {
        quotaBusy = false;
        if (wrap.isConnected) renderBody();
      }
    };

    const handleRefreshQuota = async () => {
      if (quotaBusy) return;
      syncDraftFromDom();
      const ak = String(draft.volcAccessKeyId || '').trim();
      const sk = String(draft.volcSecretAccessKey || '').trim();
      const proj = String(draft.volcProjectName || '').trim() || 'default';
      const rid = String(draft.resourceId || '').trim();
      quotaBusy = true;
      quotaStatusMsg = '正在刷新火山资源包余额…';
      quotaStatusKind = 'info';
      renderBody();
      try {
        let qRes = null;
        if (ak || sk) {
          const body = { volcProjectName: proj };
          if (ak) body.volcAccessKeyId = ak;
          if (sk) body.volcSecretAccessKey = sk;
          if (rid) body.resourceId = rid;
          const res = await fetch('/ai/api/asr/quota', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const raw = await res.text();
          try { qRes = raw ? JSON.parse(raw) : null; } catch { qRes = null; }
          if (!wrap.isConnected) return;
          if (!qRes) {
            qRes = { ok: false, configured: true, message: `额度查询失败（HTTP ${res.status}）` };
          }
          S.voice.doubaoQuota = qRes;
          S.voice.doubaoQuotaFetchedAt = Date.now();
          syncVoiceEngineUi();
        } else {
          qRes = await loadDoubaoQuota({ force: true });
          if (!wrap.isConnected) return;
        }
        if (qRes && qRes.ok === false) {
          quotaStatusMsg = qRes.message || '额度刷新失败';
          quotaStatusKind = 'err';
        } else if (qRes && qRes.found) {
          quotaStatusMsg = `已刷新：${qRes.detailLabel || qRes.shortLabel}`;
          quotaStatusKind = 'ok';
        } else if (qRes && qRes.configured === false) {
          quotaStatusMsg = qRes.message || '未配置火山 IAM AK/SK';
          quotaStatusKind = 'warn';
        } else {
          quotaStatusMsg = (qRes && qRes.message) || '未查到匹配资源包';
          quotaStatusKind = 'warn';
        }
      } catch (err) {
        if (!wrap.isConnected) return;
        quotaStatusMsg = (err && err.message) ? `刷新失败：${err.message}` : '刷新请求失败，请检查网络';
        quotaStatusKind = 'err';
      } finally {
        quotaBusy = false;
        if (wrap.isConnected) renderBody();
      }
    };

    const handleClearQuotaConfig = async () => {
      if (quotaBusy) return;
      quotaBusy = true;
      quotaStatusMsg = '正在清空火山 IAM AK/SK…';
      quotaStatusKind = 'info';
      renderBody();
      try {
        const res = await fetch('/ai/api/asr/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearVolcIam: true }),
        });
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!wrap.isConnected) return;
        if (!res.ok || !data || data.ok === false) {
          quotaStatusMsg = (data && (data.message || data.error)) || `清空失败（HTTP ${res.status}）`;
          quotaStatusKind = 'err';
        } else {
          serverCfg = { doubao: data.doubao || null, local: data.local || null };
          draft.volcAccessKeyId = '';
          draft.volcSecretAccessKey = '';
          quotaFormDirty = false;
          S.voice.doubaoQuota = null;
          S.voice.doubaoQuotaFetchedAt = 0;
          syncVoiceEngineUi();
          quotaStatusMsg = '已清空火山 IAM AK/SK';
          quotaStatusKind = 'ok';
        }
      } catch (err) {
        if (!wrap.isConnected) return;
        quotaStatusMsg = (err && err.message) ? `清空失败：${err.message}` : '清空请求失败，请检查网络';
        quotaStatusKind = 'err';
      } finally {
        quotaBusy = false;
        if (wrap.isConnected) renderBody();
      }
    };

    wrap.addEventListener('input', ev => {
      if (!ev.target) return;
      if (ev.target.closest('#ve-resource-id, #ve-api-key, #ve-app-id, #ve-access-token')) {
        formDirty = true;
        syncDraftFromDom();
        if (ev.target.id === 've-resource-id') {
          const curRid = String(draft.resourceId || '').trim();
          wrap.querySelectorAll('[data-ve-preset]').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.vePreset === curRid);
          });
        }
        return;
      }
      if (ev.target.closest('#ve-volc-ak, #ve-volc-sk, #ve-volc-project')) {
        quotaFormDirty = true;
        syncDraftFromDom();
      }
    });

    wrap.addEventListener('click', ev => {
      const card = ev.target.closest('[data-pick-voice-engine]');
      if (card) {
        syncDraftFromDom();
        activeEngine = setVoiceEnginePref(card.dataset.pickVoiceEngine);
        renderBody();
        return;
      }
      const authBtn = ev.target.closest('[data-doubao-auth]');
      if (authBtn && !busy) {
        syncDraftFromDom();
        formDirty = true;
        draft.authMode = authBtn.dataset.doubaoAuth === 'app_token' ? 'app_token' : 'apikey';
        renderBody();
        return;
      }
      const presetBtn = ev.target.closest('[data-ve-preset]');
      if (presetBtn && !busy) {
        syncDraftFromDom();
        formDirty = true;
        draft.resourceId = presetBtn.dataset.vePreset || 'volc.seedasr.sauc.duration';
        renderBody();
        return;
      }
      if (ev.target.closest('#btn-ve-save')) {
        handleSaveConfig(false);
        return;
      }
      if (ev.target.closest('#btn-ve-test')) {
        handleTestConnection();
        return;
      }
      if (ev.target.closest('#btn-ve-clear')) {
        handleSaveConfig(true);
        return;
      }
      if (ev.target.closest('#btn-ve-quota-save')) {
        handleSaveQuotaConfig();
        return;
      }
      if (ev.target.closest('#btn-ve-quota-refresh')) {
        handleRefreshQuota();
        return;
      }
      if (ev.target.closest('#btn-ve-quota-clear')) {
        handleClearQuotaConfig();
      }
    });

    renderBody();
    openModal(wrap, { maxWidth: '540px' });
    loadServerConfig();
    loadDoubaoQuota().then(() => {
      if (wrap.isConnected) renderBody();
    }).catch(() => {});
  }
  function openDiffModal(files, initialPath = '', opts = {}) {
    const list = Array.isArray(files) ? files : [];
    if (!list.length) {
      showToast('当前没有可审查的文件变更', 'info');
      return;
    }
    const diffOpts = Object.assign({}, opts);
    if (typeof diffOpts.onLoadStepDetail !== 'function') {
      const cid = (S.thread && S.thread.id) || S.threadId;
      diffOpts.onLoadStepDetail = stepIndex => loadStepDetail(cid, stepIndex);
    }
    const content = SR().renderDiffModal ? SR().renderDiffModal(list, initialPath, diffOpts) : '';
    if (content instanceof Element && (content.classList.contains('modal-backdrop')
      || content.classList.contains('diff-modal') || content.classList.contains('modal-dialog'))) {
      openModal(content, { rawDialog: true });
      return;
    }
    const shell = document.createElement('div');
    shell.className = 'diff-modal';
    shell.setAttribute('role', 'dialog');
    shell.setAttribute('aria-modal', 'true');
    if (!content) {
      shell.innerHTML =
        `<div class="diff-modal-head"><div class="diff-modal-title">变更 Diff 审查</div>` +
        `<button class="icon-btn" type="button" data-close-modal aria-label="关闭">✕</button></div>` +
        `<div class="modal-body">暂无 Diff 内容</div>`;
    } else {
      mountContent(shell, content);
    }
    openModal(shell, { rawDialog: true });
  }

  async function openNewChatModal(presetProjectId = '') {
    if (isReadonly()) return;
    if (!getModelList().length) await loadModelsAndDefaults();
    const list = getModelList();
    let pickProject = presetProjectId === '__standalone__' ? '' : (presetProjectId || '');
    if (!pickProject && presetProjectId !== '__standalone__' && S.thread && S.thread.projectId && S.thread.projectId !== 'outside-of-project') {
      pickProject = S.thread.projectId;
    }
    let pickModel = S.settings.model || (S.models && S.models.default_model) || '';
    let pickEffort = S.settings.effort || '';
    let pickMode = S.settings.permissionMode || 'full-access';

    const routes = new Map();
    for (const m of list) {
      const r = m.route_name || '模型';
      if (!routes.has(r)) routes.set(r, []);
      routes.get(r).push(m);
    }
    const modelOptsHtml = Array.from(routes.entries()).map(([route, items]) =>
      `<optgroup label="${esc(route)}">${items.map(m =>
        `<option value="${esc(m.model)}"${m.model === pickModel ? ' selected' : ''}>${esc(m.model_display_name || m.model)}</option>`
      ).join('')}</optgroup>`
    ).join('');

    const projOptsHtml = [
      `<option value=""${!pickProject ? ' selected' : ''}>独立对话（不指定工作目录）</option>`,
      ...S.projects.map(p =>
        `<option value="${esc(p.id)}"${p.id === pickProject ? ' selected' : ''}>${esc(p.name || p.cwd || p.id)}${p.cwd ? ` · ${esc(p.cwd)}` : ''}</option>`
      ),
      `<option value="__custom__">自定义目录路径…</option>`,
    ].join('');

    const seedFromDraft = !S.threadId && S.attachments.length > 0;
    const ncAttachments = seedFromDraft ? S.attachments.slice() : [];
    const draftPrompt = (!S.threadId && $('composer-input')) ? $('composer-input').value : '';

    const wrap = document.createElement('div');
    wrap.innerHTML =
      `<div class="modal-head"><h3 class="modal-title">新建会话</h3>` +
      `<button class="icon-btn" type="button" data-close-modal aria-label="关闭">✕</button></div>` +
      `<form class="modal-body studio-form-col" id="new-chat-form">` +
      `<div class="studio-field"><label for="nc-project">所属项目 / 工作目录</label>` +
      `<select id="nc-project" class="studio-select">${projOptsHtml}</select>` +
      `<input id="nc-custom-cwd" class="studio-input" type="text" placeholder="输入目录路径，例如 D:\\Projects\\app" style="display:none"></div>` +
      `<div class="studio-field"><label for="nc-model">模型</label>` +
      `<select id="nc-model" class="studio-select">${modelOptsHtml}</select></div>` +
      `<div class="studio-field"><label>思考强度</label>` +
      `<div class="seg-row" id="nc-effort-seg">${effortButtonsHtml(pickModel, pickEffort)}</div></div>` +
      `<div class="studio-field"><label>权限模式</label>` +
      `<div class="seg-row" id="nc-mode-seg">${PERM_MODES.map(m =>
        `<button class="seg-btn${m.id === pickMode ? ' is-active' : ''}" type="button" data-nc-mode="${esc(m.id)}">${esc(m.label)}</button>`
      ).join('')}</div></div>` +
      `<div class="studio-field"><label for="nc-prompt">首条消息（可选）</label>` +
      `<div id="nc-attachments" class="composer-attachments nc-attachments" hidden></div>` +
      `<textarea id="nc-prompt" class="studio-textarea" placeholder="描述你想完成的任务，输入 / 插入斜杠命令…" aria-autocomplete="list" aria-controls="nc-slash-menu" aria-expanded="false">${esc(draftPrompt)}</textarea>` +
      `<div class="nc-att-bar">` +
      `<button id="nc-btn-attach" class="nc-att-btn" type="button" title="上传图片或文件">` +
      `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M13.8 6.8L8.2 12.4A1.9 1.9 0 0 0 10.9 15.1L16.5 9.5A3.6 3.6 0 0 0 11.4 4.4L5.6 10.2A5.3 5.3 0 0 0 13.1 17.7L17.4 13.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `<span>添加文件/图片</span></button>` +
      `<button id="nc-btn-slash" class="nc-att-btn" type="button" title="插入斜杠命令 (/)" aria-label="插入斜杠命令" aria-haspopup="listbox" aria-expanded="false" aria-controls="nc-slash-menu">` +
      `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3.4" stroke="currentColor" stroke-width="1.45" opacity="0.58"/><path d="M11.7 6.3L8.3 13.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>` +
      `<span>斜杠命令</span></button>` +
      `<input id="nc-file-input" class="sr-file-input" type="file" multiple>` +
      `<span class="nc-att-hint">支持点击选择、拖拽或粘贴</span>` +
      `</div></div>` +
      `<div class="ask-err" id="nc-err"></div>` +
      `</form>` +
      `<div class="modal-foot"><button class="btn-ghost" type="button" data-close-modal>取消</button>` +
      `<button class="btn-primary" type="submit" form="new-chat-form" id="nc-submit">创建会话</button></div>`;

    const projSel = wrap.querySelector('#nc-project');
    const customCwd = wrap.querySelector('#nc-custom-cwd');
    const modelSel = wrap.querySelector('#nc-model');
    const effortSeg = wrap.querySelector('#nc-effort-seg');
    const modeSeg = wrap.querySelector('#nc-mode-seg');
    const promptEl = wrap.querySelector('#nc-prompt');
    const attWrap = wrap.querySelector('#nc-attachments');
    const attBtn = wrap.querySelector('#nc-btn-attach');
    const ncSlashBtn = wrap.querySelector('#nc-btn-slash');
    const fileInp = wrap.querySelector('#nc-file-input');
    const errEl = wrap.querySelector('#nc-err');
    const submitBtn = wrap.querySelector('#nc-submit');
    const form = wrap.querySelector('#new-chat-form');

    const renderModalAttachments = () => {
      if (!attWrap) return;
      if (!ncAttachments.length) {
        attWrap.innerHTML = '';
        setVisible(attWrap, false);
        return;
      }
      setVisible(attWrap, true);
      attWrap.innerHTML = renderAttachmentListHtml(ncAttachments, 'data-nc-remove-att');
    };
    const addModalFiles = async fileList => {
      errEl.textContent = '';
      await processAttachmentFiles(fileList, ncAttachments, {
        onChange: renderModalAttachments,
        onError: msg => {
          errEl.textContent = msg;
          showToast(msg, 'error');
        },
      });
    };
    renderModalAttachments();

    if (attBtn && fileInp) {
      attBtn.addEventListener('click', () => { fileInp.click(); });
      fileInp.addEventListener('change', () => {
        if (fileInp.files && fileInp.files.length) addModalFiles(fileInp.files);
        fileInp.value = '';
      });
    }
    if (attWrap) {
      attWrap.addEventListener('click', ev => {
        const rm = ev.target.closest('[data-nc-remove-att]');
        if (rm) {
          const idx = Number(rm.dataset.ncRemoveAtt);
          if (Number.isFinite(idx) && idx >= 0 && idx < ncAttachments.length) {
            const removed = ncAttachments[idx];
            if (removed && removed._abortCtrl) {
              try { removed._abortCtrl.abort(); } catch {}
            }
            ncAttachments.splice(idx, 1);
          }
          renderModalAttachments();
          return;
        }
        const thumb = ev.target.closest('[data-att-idx]');
        if (thumb) {
          const idx = Number(thumb.dataset.attIdx) || 0;
          const imgList = ncAttachments.filter(a => a && a.kind !== 'file' && a.dataUrl);
          const target = ncAttachments[idx];
          const imgIdx = Math.max(0, imgList.indexOf(target));
          if (imgList.length) {
            handleOpenLightbox(imgList.map(a => ({ url: a.dataUrl, fullUrl: a.dataUrl, name: a.name, mime: a.mime })), imgIdx);
          }
        }
      });
    }
    if (promptEl) {
      promptEl.addEventListener('paste', ev => {
        const pasted = extractClipboardFiles(ev.clipboardData);
        if (pasted.length) {
          ev.preventDefault();
          addModalFiles(pasted);
        }
      });
    }
    if (form) {
      form.addEventListener('dragover', ev => {
        if (ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files')) {
          ev.preventDefault();
          form.classList.add('is-dragover');
        }
      });
      form.addEventListener('dragleave', ev => {
        if (!form.contains(ev.relatedTarget)) form.classList.remove('is-dragover');
      });
      form.addEventListener('drop', ev => {
        form.classList.remove('is-dragover');
        if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
          ev.preventDefault();
          addModalFiles(ev.dataTransfer.files);
        }
      });
    }

    const getNcSlashScope = () => {
      const pv = projSel ? projSel.value : pickProject;
      if (pv === '__custom__') {
        return { threadId: '', projectId: '', cwd: customCwd ? customCwd.value.trim() : '' };
      }
      if (pv) return { threadId: '', projectId: pv, cwd: '' };
      return { threadId: '', projectId: '', cwd: '' };
    };
    let customCwdSlashTimer = null;
    loadSlashCommands({ silent: true, ...getNcSlashScope() });

    projSel.onchange = () => {
      customCwd.style.display = projSel.value === '__custom__' ? '' : 'none';
      if (projSel.value === '__custom__') customCwd.focus();
      loadSlashCommands({ silent: true, ...getNcSlashScope() });
    };
    customCwd.addEventListener('input', () => {
      if (projSel.value !== '__custom__') return;
      clearTimeout(customCwdSlashTimer);
      customCwdSlashTimer = setTimeout(() => {
        loadSlashCommands({ silent: true, ...getNcSlashScope() });
      }, 320);
    });
    customCwd.addEventListener('change', () => {
      if (projSel.value !== '__custom__') return;
      clearTimeout(customCwdSlashTimer);
      loadSlashCommands({ silent: true, ...getNcSlashScope() });
    });
    modelSel.onchange = () => {
      pickModel = modelSel.value;
      const meta = findModelMeta(pickModel);
      const effs = (meta && meta.supported_reasoning_efforts) || [];
      if (effs.length && !effs.includes(pickEffort)) pickEffort = (meta && meta.default_reasoning_effort) || effs[0];
      else if (!effs.length) pickEffort = '';
      effortSeg.innerHTML = effortButtonsHtml(pickModel, pickEffort);
    };
    effortSeg.onclick = ev => {
      const btn = ev.target.closest('[data-pick-effort]');
      if (!btn) return;
      pickEffort = btn.dataset.pickEffort;
      effortSeg.innerHTML = effortButtonsHtml(pickModel, pickEffort);
    };
    modeSeg.onclick = ev => {
      const btn = ev.target.closest('[data-nc-mode]');
      if (!btn) return;
      pickMode = btn.dataset.ncMode;
      modeSeg.querySelectorAll('[data-nc-mode]').forEach(b => b.classList.toggle('is-active', b === btn));
    };

    form.onsubmit = async ev => {
      ev.preventDefault();
      closeNcSlashMenu();
      errEl.textContent = '';
      if (ncAttachments.some(a => a && a.uploading)) {
        errEl.textContent = '附件正在上传中，请稍候';
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '创建中…';
      try {
        const pv = projSel.value;
        const payload = {
          model: pickModel,
          effort: pickEffort,
          permissionMode: pickMode,
          settings: { model: pickModel, effort: pickEffort, permissionMode: pickMode },
        };
        if (pv === '__custom__') {
          const p = customCwd.value.trim();
          if (p) payload.path = p;
        } else if (pv) {
          payload.projectId = pv;
        }
        const images = ncAttachments.filter(a => a && a.kind !== 'file' && a.dataUrl).map(a => ({ name: a.name, mime: a.mime, dataUrl: a.dataUrl }));
        const files = ncAttachments.filter(a => a && a.kind === 'file' && a.path).map(a => ({ name: a.name, mime: a.mime, size: a.size, path: a.path }));
        const msg = promptEl.value.trim();
        if (msg) {
          payload.text = msg;
          const ncScope = normalizeSlashScope(getNcSlashScope());
          if (msg.startsWith('/') && (!S.slashCommands.length || S.slashCommandsScopeKey !== ncScope.key)) {
            await loadSlashCommands({ silent: true, ...ncScope });
          }
          const sc = matchLeadingSlashCommand(msg);
          if (sc) payload.slashCommand = sc;
        }
        if (images.length) payload.images = images;
        if (files.length) payload.files = files;

        const created = await apiFetch(withBase('/remote/create'), payload);
        if (!S.threadId && (seedFromDraft || draftPrompt)) {
          S.attachments = [];
          if ($('composer-input') && draftPrompt) $('composer-input').value = '';
          autoGrowInput();
          renderAttachments();
          syncComposerState();
        }
        S.settings = { model: pickModel, effort: pickEffort, permissionMode: pickMode };
        syncSettingsUi();
        closeModal();
        await fetchThreads({ silent: true });
        if (created && created.id) openThread(created.id);
      } catch (err) {
        errEl.textContent = err.message || '创建会话失败';
        submitBtn.disabled = false;
        submitBtn.textContent = '创建会话';
      }
    };

    const backdrop = openModal(wrap, { maxWidth: '520px' });

    // 新建会话弹窗独立斜杠命令补全菜单（挂在 backdrop 上，避免被 modal-body overflow 裁剪）
    const ncSlashMenu = document.createElement('div');
    ncSlashMenu.id = 'nc-slash-menu';
    ncSlashMenu.className = 'slash-menu nc-slash-menu';
    ncSlashMenu.setAttribute('role', 'listbox');
    ncSlashMenu.setAttribute('aria-label', '斜杠命令');
    ncSlashMenu.hidden = true;
    if (backdrop) backdrop.appendChild(ncSlashMenu);

    const ncSlash = {
      open: false,
      query: '',
      replaceStart: 0,
      replaceEnd: 0,
      items: [],
      activeIndex: 0,
      listSig: '',
    };

    const positionNcSlashMenu = () => {
      if (!ncSlash.open || !backdrop || !promptEl) return;
      const rect = promptEl.getBoundingClientRect();
      const bRect = backdrop.getBoundingClientRect();
      const viewW = bRect.width || window.innerWidth;
      const viewH = bRect.height || window.innerHeight;
      const relTop = rect.top - bRect.top;
      const relBottom = rect.bottom - bRect.top;
      const relLeft = rect.left - bRect.left;
      const pad = 10;
      const width = Math.min(Math.max(rect.width, 240), Math.max(200, viewW - pad * 2));
      const left = Math.max(pad, Math.min(relLeft, viewW - width - pad));
      const spaceAbove = relTop - pad;
      const spaceBelow = viewH - relBottom - pad;

      ncSlashMenu.style.left = `${Math.round(left)}px`;
      ncSlashMenu.style.right = 'auto';
      ncSlashMenu.style.width = `${Math.round(width)}px`;

      if (spaceAbove >= 140 || spaceAbove >= spaceBelow) {
        ncSlashMenu.style.top = 'auto';
        ncSlashMenu.style.bottom = `${Math.max(pad, Math.round(viewH - relTop + 6))}px`;
        ncSlashMenu.style.maxHeight = `${Math.min(300, Math.max(120, Math.round(spaceAbove - 6)))}px`;
      } else {
        ncSlashMenu.style.bottom = 'auto';
        ncSlashMenu.style.top = `${Math.max(pad, Math.round(relBottom + 6))}px`;
        ncSlashMenu.style.maxHeight = `${Math.min(300, Math.max(120, Math.round(spaceBelow - 6)))}px`;
      }
    };

    function closeNcSlashMenu() {
      ncSlash.open = false;
      ncSlash.items = [];
      ncSlash.activeIndex = 0;
      ncSlash.listSig = '';
      ncSlashMenu.innerHTML = '';
      setVisible(ncSlashMenu, false);
      if (promptEl) {
        promptEl.setAttribute('aria-expanded', 'false');
        promptEl.removeAttribute('aria-activedescendant');
      }
      if (ncSlashBtn) {
        ncSlashBtn.setAttribute('aria-expanded', 'false');
        ncSlashBtn.classList.remove('is-active');
      }
    }

    const setNcSlashActive = (index, opts = {}) => {
      const items = ncSlash.items;
      if (!items.length) return;
      const len = items.length;
      const next = ((index % len) + len) % len;
      ncSlash.activeIndex = next;
      const nodes = ncSlashMenu.querySelectorAll('.slash-item');
      nodes.forEach((node, i) => {
        const on = i === next;
        node.classList.toggle('is-active', on);
        node.setAttribute('aria-selected', String(on));
        if (on && opts.scroll) {
          try { node.scrollIntoView({ block: 'nearest' }); } catch {}
        }
      });
      if (promptEl) promptEl.setAttribute('aria-activedescendant', `nc-slash-opt-${next}`);
    };

    const moveNcSlashActive = delta => {
      if (!ncSlash.open || !ncSlash.items.length) return;
      setNcSlashActive(ncSlash.activeIndex + delta, { scroll: true });
    };

    const renderNcSlashMenu = (opts = {}) => {
      const items = ncSlash.items;
      const sig = items.length
        ? items.map(c => `${c.type}:${c.name}`).join('|')
        : (S.slashCommandsLoading ? '__loading__' : '__empty__');
      if (ncSlash.listSig !== sig || ncSlashMenu.hidden) {
        ncSlash.listSig = sig;
        if (!items.length) {
          const msg = S.slashCommandsLoading ? '正在加载斜杠命令…' : '暂无可用斜杠命令';
          ncSlashMenu.innerHTML = `<div class="slash-menu-empty">${esc(msg)}</div>`;
        } else {
          const rows = items.map((cmd, idx) => {
            const active = idx === ncSlash.activeIndex;
            const tag = cmd.type === 'mcp' ? 'MCP' : (cmd.type === 'skill' ? 'Skill' : (cmd.type === 'workflow' ? 'Flow' : ''));
            const tip = `/${cmd.name}${cmd.description ? ` — ${cmd.description}` : ''}`;
            return `<button type="button" class="slash-item${active ? ' is-active' : ''}" role="option" id="nc-slash-opt-${idx}" aria-selected="${String(active)}" data-slash-idx="${idx}" data-cmd-type="${esc(cmd.type)}" title="${esc(tip)}">` +
              `<span class="slash-item-ico" aria-hidden="true">${slashIconSvg(cmd.icon, cmd.type)}</span>` +
              `<span class="slash-item-name">${esc(cmd.name)}</span>` +
              (cmd.description ? `<span class="slash-item-desc">${esc(cmd.description)}</span>` : '') +
              (tag ? `<span class="slash-item-tag">${esc(tag)}</span>` : '') +
              `</button>`;
          }).join('');
          ncSlashMenu.innerHTML = `<div class="slash-menu-list">${rows}</div>`;
          if (!opts.keepScroll) ncSlashMenu.scrollTop = 0;
        }
      }
      setVisible(ncSlashMenu, true);
      positionNcSlashMenu();
      if (promptEl) {
        promptEl.setAttribute('aria-expanded', 'true');
        if (items.length) promptEl.setAttribute('aria-activedescendant', `nc-slash-opt-${ncSlash.activeIndex}`);
        else promptEl.removeAttribute('aria-activedescendant');
      }
      if (ncSlashBtn) {
        ncSlashBtn.setAttribute('aria-expanded', 'true');
        ncSlashBtn.classList.add('is-active');
      }
    };

    const updateNcSlashMenu = (opts = {}) => {
      if (isReadonly() || !S.authed || !promptEl) {
        if (ncSlash.open) closeNcSlashMenu();
        return;
      }
      const hit = detectSlashToken(promptEl);
      if (!hit) {
        if (ncSlash.open) closeNcSlashMenu();
        return;
      }
      const ncScope = normalizeSlashScope(getNcSlashScope());
      if (!S.slashCommandsLoadedAt || S.slashCommandsScopeKey !== ncScope.key || (Date.now() - S.slashCommandsLoadedAt) >= SLASH_CMD_TTL_MS) {
        loadSlashCommands({ silent: true, ...ncScope });
      }
      const prevName = (opts.keepActive && ncSlash.items[ncSlash.activeIndex])
        ? ncSlash.items[ncSlash.activeIndex].name
        : '';
      const sameQuery = ncSlash.open && ncSlash.query === hit.query;
      const filtered = filterSlashCommands(hit.query);
      if (!filtered.length) {
        if (hit.query === '' && (S.slashCommandsLoading || opts.showEmpty)) {
          ncSlash.open = true;
          ncSlash.query = hit.query;
          ncSlash.replaceStart = hit.replaceStart;
          ncSlash.replaceEnd = hit.replaceEnd;
          ncSlash.items = [];
          ncSlash.activeIndex = 0;
          renderNcSlashMenu();
          return;
        }
        if (ncSlash.open) closeNcSlashMenu();
        return;
      }
      ncSlash.open = true;
      ncSlash.query = hit.query;
      ncSlash.replaceStart = hit.replaceStart;
      ncSlash.replaceEnd = hit.replaceEnd;
      ncSlash.items = filtered;
      if (sameQuery || opts.keepActive) {
        const keptIdx = prevName ? filtered.findIndex(c => c.name === prevName) : -1;
        ncSlash.activeIndex = keptIdx >= 0
          ? keptIdx
          : Math.min(ncSlash.activeIndex, filtered.length - 1);
      } else {
        ncSlash.activeIndex = 0;
      }
      renderNcSlashMenu({ keepScroll: sameQuery || Boolean(opts.keepActive) });
      if (sameQuery) setNcSlashActive(ncSlash.activeIndex);
    };

    const selectNcSlash = idx => {
      const cmd = ncSlash.items[idx];
      if (!cmd || !promptEl || isReadonly()) {
        closeNcSlashMenu();
        return;
      }
      const val = String(promptEl.value || '');
      const start = Math.max(0, Math.min(ncSlash.replaceStart, val.length));
      const end = Math.max(start, Math.min(ncSlash.replaceEnd, val.length));
      const before = val.slice(0, start);
      const after = val.slice(end);
      const needLead = before.length > 0 && !/\s$/.test(before);
      const prefix = needLead ? ' ' : '';
      const insertText = `${prefix}/${cmd.name}${after.startsWith(' ') ? '' : ' '}`;
      const nextCaret = start + insertText.length;
      promptEl.value = before + insertText + after;
      closeNcSlashMenu();
      try { promptEl.focus({ preventScroll: true }); } catch { try { promptEl.focus(); } catch {} }
      try { promptEl.setSelectionRange(nextCaret, nextCaret); } catch {}
    };

    const triggerNcSlashShortcut = () => {
      if (isReadonly() || !S.authed || !promptEl) return;
      if (ncSlash.open) {
        closeNcSlashMenu();
        try { promptEl.focus({ preventScroll: true }); } catch { try { promptEl.focus(); } catch {} }
        return;
      }
      const val = String(promptEl.value || '');
      const wasFocused = document.activeElement === promptEl;
      let start = typeof promptEl.selectionStart === 'number' ? promptEl.selectionStart : val.length;
      let end = typeof promptEl.selectionEnd === 'number' ? promptEl.selectionEnd : start;
      if (!wasFocused && val.length > 0 && start === 0 && end === 0) {
        start = val.length;
        end = val.length;
      }
      try { promptEl.focus({ preventScroll: true }); } catch { try { promptEl.focus(); } catch {} }
      try { promptEl.setSelectionRange(start, end); } catch {}
      if (detectSlashToken(promptEl)) {
        updateNcSlashMenu({ showEmpty: true });
        return;
      }
      const before = val.slice(0, start);
      const after = val.slice(end);
      const insert = (!before || /\s$/.test(before)) ? '/' : ' /';
      const nextCaret = start + insert.length;
      promptEl.value = before + insert + after;
      try { promptEl.setSelectionRange(nextCaret, nextCaret); } catch {}
      updateNcSlashMenu({ showEmpty: true });
    };

    if (promptEl) {
      promptEl.addEventListener('input', () => updateNcSlashMenu());
      promptEl.addEventListener('click', () => updateNcSlashMenu());
      promptEl.addEventListener('compositionend', () => updateNcSlashMenu());
      promptEl.addEventListener('keyup', ev => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter'
          || ev.key === 'Tab' || ev.key === 'Escape' || ev.key === 'Shift'
          || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') return;
        updateNcSlashMenu();
      });
      promptEl.addEventListener('keydown', ev => {
        const composing = Boolean(ev.isComposing || ev.keyCode === 229);
        if (!ncSlash.open || composing) return;
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          closeNcSlashMenu();
          return;
        }
        if (ncSlash.items.length > 0) {
          if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            moveNcSlashActive(1);
            return;
          }
          if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            moveNcSlashActive(-1);
            return;
          }
          if ((ev.key === 'Enter' && !ev.shiftKey) || ev.key === 'Tab') {
            ev.preventDefault();
            ev.stopPropagation();
            selectNcSlash(ncSlash.activeIndex);
          }
        }
      });
    }

    if (ncSlashBtn) {
      ncSlashBtn.addEventListener('mousedown', ev => {
        if (ev.button === 0) ev.preventDefault();
      });
      ncSlashBtn.addEventListener('click', () => triggerNcSlashShortcut());
    }

    ncSlashMenu.addEventListener('mousedown', ev => {
      if (ev.target.closest('[data-slash-idx]')) ev.preventDefault();
    });
    ncSlashMenu.addEventListener('pointermove', ev => {
      if (ev.pointerType !== 'mouse') return;
      const item = ev.target.closest('[data-slash-idx]');
      if (!item) return;
      const idx = Number(item.dataset.slashIdx);
      if (Number.isFinite(idx) && idx !== ncSlash.activeIndex) {
        setNcSlashActive(idx, { scroll: false });
      }
    });
    ncSlashMenu.addEventListener('click', ev => {
      const item = ev.target.closest('[data-slash-idx]');
      if (!item) return;
      ev.preventDefault();
      ev.stopPropagation();
      const idx = Number(item.dataset.slashIdx);
      if (Number.isFinite(idx)) selectNcSlash(idx);
    });

    const onNcReposition = () => { if (ncSlash.open) positionNcSlashMenu(); };
    if (form) form.addEventListener('scroll', onNcReposition, { passive: true });
    if (backdrop) {
      backdrop.addEventListener('pointerdown', ev => {
        if (!ncSlash.open) return;
        if (ncSlashMenu.contains(ev.target) || (promptEl && promptEl.contains(ev.target)) || (ncSlashBtn && ncSlashBtn.contains(ev.target))) return;
        closeNcSlashMenu();
      });
    }
    window.addEventListener('resize', onNcReposition);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', onNcReposition);
      window.visualViewport.addEventListener('scroll', onNcReposition);
    }

    S.modalSlashRefresh = () => {
      if (ncSlash.open || (promptEl && document.activeElement === promptEl && detectSlashToken(promptEl))) {
        updateNcSlashMenu({ keepActive: true });
      }
    };
    S.modalSlashCloseIfOpen = () => {
      if (!ncSlash.open) return false;
      closeNcSlashMenu();
      return true;
    };
    wrap.setAttribute('data-modal-cleanup', '1');
    wrap._cleanupModal = () => {
      clearTimeout(customCwdSlashTimer);
      window.removeEventListener('resize', onNcReposition);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', onNcReposition);
        window.visualViewport.removeEventListener('scroll', onNcReposition);
      }
      S.modalSlashRefresh = null;
      S.modalSlashCloseIfOpen = null;
      if (S.threadId) {
        const curScope = normalizeSlashScope({ threadId: S.threadId });
        if (S.slashCommandsScopeKey !== curScope.key) {
          loadSlashCommands({ silent: true, ...curScope });
        }
      }
    };

    setTimeout(() => { try { promptEl.focus(); } catch {} }, 40);
  }
  function syncInspectorTabs() {
    const tabs = $('inspector-tabs');
    if (!tabs) return;
    const sqCount = (S.thread && Array.isArray(S.thread.sideQuestions)) ? S.thread.sideQuestions.length : 0;
    tabs.querySelectorAll('[data-tab]').forEach(btn => {
      const on = btn.dataset.tab === S.inspectorTab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
      if (btn.dataset.tab === 'btw') {
        btn.textContent = sqCount > 0 ? `侧问 (${sqCount})` : '侧问';
      }
    });
  }

  function jumpToTurn(target, fallbackTurnId) {
    const stream = $('timeline-stream');
    if (!stream) return;
    const findEl = () => {
      let node = null;
      if (typeof target === 'string' && target) {
        node = stream.querySelector(`[data-turn-id="${CSS.escape(target)}"]`) || document.getElementById(target);
      } else if (target && typeof target === 'object') {
        const tid = target.id || target.turnId;
        if (tid) node = stream.querySelector(`[data-turn-id="${CSS.escape(String(tid))}"]`);
      } else if (typeof target === 'number' && S.thread && Array.isArray(S.thread.turns)) {
        const hit = S.thread.turns.find(t => target >= t.firstStepIndex && target <= t.lastStepIndex);
        if (hit) node = stream.querySelector(`[data-turn-id="${CSS.escape(hit.id)}"]`);
      }
      if (!node && typeof fallbackTurnId === 'string' && fallbackTurnId) {
        node = stream.querySelector(`[data-turn-id="${CSS.escape(fallbackTurnId)}"]`) || document.getElementById(fallbackTurnId);
      }
      return node;
    };
    let el = findEl();
    if (!el && S.thread && Array.isArray(S.thread.turns) && S.thread.turns.length > MAX_MAIN_TURNS) {
      const turns = S.thread.turns;
      const targetTid = typeof target === 'string'
        ? target
        : (target && typeof target === 'object' ? String(target.id || target.turnId || '') : '');
      const hitIdx = turns.findIndex(t => {
        if (targetTid && t.id === targetTid) return true;
        if (typeof target === 'number' && target >= t.firstStepIndex && target <= t.lastStepIndex) return true;
        if (fallbackTurnId && t.id === fallbackTurnId) return true;
        return false;
      });
      if (hitIdx >= 0) {
        S.autoStick = false;
        S.mainTurnWindowStart = Math.max(0, Math.min(hitIdx - 10, turns.length - MAX_MAIN_TURNS));
        renderTimeline(S.thread);
        renderHistoryBar(S.thread);
        el = findEl();
      }
    }
    if (!el) return;
    S.autoStick = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.add('is-highlighted');
    setTimeout(() => el.classList.remove('is-highlighted'), 1600);
    syncScrollUi();
    if (isMobileLayout()) setInspectorOpen(false);
  }

  function stopSubagentPoll() {
    clearInterval(S.subagentTimer);
    S.subagentTimer = null;
  }

  function abortSubagentRequest(subId) {
    if (!subId) return;
    const ctrl = S.subagentAbortCtrls.get(subId);
    if (ctrl) {
      try { ctrl.abort(); } catch {}
      S.subagentAbortCtrls.delete(subId);
    }
    S.subagentInFlight.delete(subId);
    S.subagentLoadingEarlier.delete(subId);
  }

  function clearAllSubagentState() {
    for (const ctrl of S.subagentAbortCtrls.values()) {
      try { ctrl.abort(); } catch {}
    }
    S.subagentAbortCtrls.clear();
    S.subagentInFlight.clear();
    S.subagentLoadingEarlier.clear();
    S.subagentErrors.clear();
    S.subagentExpandedIds.clear();
    S.subagentTailSteps.clear();
    S.subagentPinnedFrom.clear();
    S.subagentRenderedTurnSigs.clear();
    S.subagentThreads.clear();
    S.activeSubagentId = null;
    S.subagentPendingScrollBottom = false;
    S.subagentPendingScrollAnchor = null;
    S.subagentRenderedSubId = null;
    stopSubagentPoll();
  }

  function getSubagentExpandedIds(subId) {
    if (!subId) return new Set();
    let set = S.subagentExpandedIds.get(subId);
    if (!set) {
      set = new Set();
      S.subagentExpandedIds.set(subId, set);
    }
    return set;
  }

  function setSubagentThreadLRU(subId, subThread) {
    if (!subId || !subThread) return;
    S.subagentThreads.delete(subId);
    S.subagentThreads.set(subId, subThread);
    while (S.subagentThreads.size > MAX_SUBAGENT_CACHE) {
      let evictKey = null;
      for (const k of S.subagentThreads.keys()) {
        if (k !== S.activeSubagentId) { evictKey = k; break; }
      }
      if (!evictKey) evictKey = S.subagentThreads.keys().next().value;
      if (!evictKey) break;
      S.subagentThreads.delete(evictKey);
      S.subagentTailSteps.delete(evictKey);
      S.subagentPinnedFrom.delete(evictKey);
      S.subagentExpandedIds.delete(evictKey);
    }
  }

  function captureSubagentScrollAnchor() {
    const body = $('inspector-body');
    if (!body) return null;
    const scroller = body.querySelector('.insp-sub-detail-scroll');
    const stream = body.querySelector('.insp-sub-stream');
    if (!scroller || !stream) return null;
    const scRect = scroller.getBoundingClientRect();
    for (const child of Array.from(stream.children)) {
      if (!child.dataset || !child.dataset.turnId) continue;
      const r = child.getBoundingClientRect();
      if (r.bottom > scRect.top + 4) {
        return {
          subId: S.activeSubagentId,
          turnId: child.dataset.turnId,
          offsetTop: r.top - scRect.top,
          prevScrollHeight: scroller.scrollHeight,
          prevScrollTop: scroller.scrollTop,
        };
      }
    }
    return {
      subId: S.activeSubagentId,
      turnId: '',
      offsetTop: 0,
      prevScrollHeight: scroller.scrollHeight,
      prevScrollTop: scroller.scrollTop,
    };
  }

  function startSubagentPoll(subId) {
    stopSubagentPoll();
    if (!subId || !S.inspectorOpen || S.inspectorTab !== 'subagents' || S.bgSuspended) return;
    if (S.subagentErrors.has(subId)) return;
    S.subagentTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !isPageVisible() || S.bgSuspended) return;
      if (!S.authed || !S.inspectorOpen || S.inspectorTab !== 'subagents' || S.activeSubagentId !== subId || S.subagentErrors.has(subId)) {
        stopSubagentPoll();
        return;
      }
      if (S.subagentInFlight.has(subId)) return;
      const cur = S.subagentThreads.get(subId);
      const listItem = S.thread && Array.isArray(S.thread.subagents)
        ? S.thread.subagents.find(x => x.id === subId)
        : null;
      const stillRunning = Boolean((cur && cur.running) || (listItem && listItem.status === 'running'));
      if (stillRunning) {
        fetchSubagentThread(subId, { silent: true });
      } else if (cur) {
        stopSubagentPoll();
      }
    }, SUBAGENT_POLL_MS);
  }

  function subThreadSig(st) {
    if (!st) return '';
    const turns = Array.isArray(st.turns) ? st.turns : [];
    const first = turns[0];
    const last = turns[turns.length - 1];
    const r = st.range || {};
    return `${st.status}|${st.running ? 1 : 0}|${r.loadedFrom || 0}-${r.loadedTo || 0}/${r.totalSteps || 0}|${turns.length}|${first ? first.id : ''}|${last ? turnRenderSig(last, { expandAll: false }) : ''}`;
  }

  function mergeSubagentThreads(prev, incoming, isEarlierLoad, pinnedFrom = null) {
    if (!incoming) return prev || null;
    const nextRange = normalizeRange(incoming.range);
    const normIncoming = nextRange ? Object.assign({}, incoming, { range: nextRange }) : incoming;
    if (!prev) return normIncoming;

    const prevRange = normalizeRange(prev.range);
    // 1) 普通滑动窗口轮询（用户未点击「加载更早」固定起点）直接采用最新权威窗口，绝不将旧窗口无头回合拼在前头
    if (!isEarlierLoad && pinnedFrom == null) return normIncoming;
    // 2) 新响应区间已完整覆盖旧区间时，直接采用后端权威分组结果，避免跨步号重复/倒序
    if (prevRange && nextRange && nextRange.loadedFrom <= prevRange.loadedFrom && nextRange.loadedTo >= prevRange.loadedTo) {
      return normIncoming;
    }

    const prevTurns = Array.isArray(prev.turns) ? prev.turns : [];
    const nextTurns = Array.isArray(normIncoming.turns) ? normIncoming.turns : [];
    const nextFrom = nextRange ? nextRange.loadedFrom : 0;
    const nextTo = nextRange ? nextRange.loadedTo : Infinity;
    const isDisjointEarlier = isEarlierLoad && prevRange && nextRange && nextRange.loadedTo <= prevRange.loadedFrom;

    // 仅保留与 incoming 步号区间 [nextFrom, nextTo) 完全不重叠的旧回合，杜绝同段步骤被拆成两个错序回合
    const nonOverlappingPrev = prevTurns.filter(t => {
      if (!t || !t.id) return false;
      const pf = Number(t.firstStepIndex);
      const pl = Number(t.lastStepIndex);
      if (!Number.isFinite(pf) || !Number.isFinite(pl)) return false;
      return pl < nextFrom || pf >= nextTo;
    });

    const combined = [...nonOverlappingPrev, ...nextTurns].filter(t => t && t.id);
    combined.sort((a, b) => {
      const af = Number(a.firstStepIndex);
      const bf = Number(b.firstStepIndex);
      if (Number.isFinite(af) && Number.isFinite(bf) && af !== bf) return af - bf;
      return Number(a.index || 0) - Number(b.index || 0);
    });

    const mergedTurns = [];
    const seenIds = new Set();
    for (const t of combined) {
      if (seenIds.has(t.id)) continue;
      const last = mergedTurns[mergedTurns.length - 1];
      if (last && Number.isFinite(Number(last.lastStepIndex)) && Number.isFinite(Number(t.firstStepIndex))
        && Number(t.firstStepIndex) <= Number(last.lastStepIndex)) {
        continue;
      }
      seenIds.add(t.id);
      mergedTurns.push(t);
    }

    const loadedFrom = Math.min(
      prevRange ? prevRange.loadedFrom : Infinity,
      nextRange ? nextRange.loadedFrom : Infinity
    );
    const safeFrom = Number.isFinite(loadedFrom) ? loadedFrom : 0;
    const loadedTo = Math.max(prevRange ? prevRange.loadedTo : 0, nextRange ? nextRange.loadedTo : 0);
    const totalSteps = Math.max(prevRange ? prevRange.totalSteps : 0, nextRange ? nextRange.totalSteps : 0, loadedTo);
    const mergedRange = normalizeRange({
      loadedFrom: safeFrom,
      loadedTo,
      totalSteps,
      hasMore: safeFrom > 0,
      hasEarlier: safeFrom > 0,
    });

    const base = isDisjointEarlier
      ? Object.assign({}, normIncoming, prev)
      : Object.assign({}, prev, normIncoming);
    return Object.assign(base, {
      turns: mergedTurns,
      range: mergedRange,
    });
  }

  function syncMountedSubagentHistoryBar(subId) {
    if (!subId || !S.inspectorOpen || S.inspectorTab !== 'subagents' || S.activeSubagentId !== subId) return;
    const body = $('inspector-body');
    const stream = body && body.querySelector('.insp-sub-stream');
    const cur = S.subagentThreads.get(subId);
    if (!stream || !cur || !SR().syncSubagentHistoryBar) return;
    SR().syncSubagentHistoryBar(stream, normalizeRange(cur.range), {
      loadingEarlier: S.subagentLoadingEarlier.has(subId),
      onLoadEarlierSubagent: () => loadEarlierSubagent(subId),
      stepChunk: SUBAGENT_LOAD_EARLIER_STEP,
    });
  }

  function updateMountedSubagentDurations(subId, subThread) {
    if (!subId || !subThread || !S.inspectorOpen || S.inspectorTab !== 'subagents' || S.activeSubagentId !== subId) return;
    const body = $('inspector-body');
    const stream = body && body.querySelector('.insp-sub-stream');
    if (!stream) return;
    const byId = new Map();
    for (const child of Array.from(stream.children)) {
      if (child.dataset && child.dataset.turnId) byId.set(child.dataset.turnId, child);
    }
    for (const turn of (subThread.turns || [])) {
      const el = byId.get(turn.id);
      if (el) updateTurnDurationSafe(el, turn);
    }
  }

  async function fetchSubagentThread(subId, opts = {}) {
    if (!subId || !S.authed) return null;
    const isEarlier = opts.beforeStep !== undefined && opts.beforeStep !== null;
    const force = Boolean(opts.force);
    if (!isEarlier && !force && S.subagentInFlight.has(subId)) {
      return S.subagentInFlight.get(subId);
    }
    if (isEarlier || force) {
      abortSubagentRequest(subId);
    }

    const reqGen = ++S.subagentReqGen;
    const reqThreadId = S.threadId;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctrl) S.subagentAbortCtrls.set(subId, ctrl);
    if (isEarlier) {
      S.subagentLoadingEarlier.add(subId);
      S.subagentPendingScrollAnchor = captureSubagentScrollAnchor();
      syncMountedSubagentHistoryBar(subId);
    } else if (force) {
      S.subagentErrors.delete(subId);
      if (S.inspectorOpen && S.inspectorTab === 'subagents' && S.activeSubagentId === subId && !S.subagentThreads.has(subId)) {
        renderInspector();
      }
    }

    const curCachedSub = S.subagentThreads.get(subId) || null;
    const pinnedFrom = (!isEarlier && S.subagentPinnedFrom.has(subId)) ? S.subagentPinnedFrom.get(subId) : null;
    const curTotal = Number(curCachedSub && curCachedSub.range && curCachedSub.range.totalSteps) || 0;
    let tail = Math.max(20, Math.min(1200, Number(
      opts.tailSteps || (isEarlier ? SUBAGENT_LOAD_EARLIER_STEP : (S.subagentTailSteps.get(subId) || DEFAULT_SUBAGENT_TAIL_STEPS))
    )));
    if (pinnedFrom != null && curTotal > pinnedFrom) {
      tail = Math.max(tail, Math.min(1200, (curTotal - pinnedFrom) + SUBAGENT_LOAD_EARLIER_STEP));
    }
    const params = new URLSearchParams();
    params.set('tailSteps', String(tail));
    params.set('compact', '1');
    if (isEarlier) params.set('beforeStep', String(opts.beforeStep));
    else if (pinnedFrom != null) params.set('fromStep', String(pinnedFrom));
    const url = withBase(`/api/v2/subagent/${encodeURIComponent(subId)}?${params.toString()}`);

    const task = (async () => {
      try {
        const res = await apiFetch(url, undefined, {
          signal: ctrl ? ctrl.signal : undefined,
          timeoutMs: opts.timeoutMs || DEFAULT_API_TIMEOUT_MS,
        });
        if (ctrl && S.subagentAbortCtrls.get(subId) !== ctrl) return null;
        if (S.threadId !== reqThreadId || reqGen !== S.subagentReqGen || S.activeSubagentId !== subId) return null;
        const rawSub = (res && res.thread) || res;
        if (!rawSub) throw new Error('子代理返回数据为空');

        S.subagentErrors.delete(subId);
        S.subagentLoadingEarlier.delete(subId);
        const prevSub = S.subagentThreads.get(subId) || null;
        const prevSig = subThreadSig(prevSub);
        const merged = mergeSubagentThreads(prevSub, rawSub, isEarlier, pinnedFrom);
        if (isEarlier && merged && merged.range && Number.isFinite(Number(merged.range.loadedFrom))) {
          S.subagentPinnedFrom.set(subId, Number(merged.range.loadedFrom));
        }
        const nextSig = subThreadSig(merged);
        setSubagentThreadLRU(subId, merged);

        if (S.inspectorOpen && S.inspectorTab === 'subagents' && S.activeSubagentId === subId) {
          if (isEarlier || prevSig !== nextSig || S.subagentRenderedSubId !== subId) {
            renderInspector();
          } else {
            updateMountedSubagentDurations(subId, merged);
          }
        }
        const subMeta = S.thread && Array.isArray(S.thread.subagents)
          ? S.thread.subagents.find(x => x.id === subId)
          : null;
        const stillRunning = Boolean(merged.running || (subMeta && subMeta.status === 'running'));
        if (!stillRunning) stopSubagentPoll();
        return merged;
      } catch (err) {
        S.subagentLoadingEarlier.delete(subId);
        if (isEarlier) S.subagentPendingScrollAnchor = null;
        if (err && (err.isAbort || err.name === 'AbortError')) return null;
        if (err && err.status === 401) return null;
        if (S.threadId !== reqThreadId || reqGen !== S.subagentReqGen) return null;

        const msg = (err && (err.status === 404 || err.status === 410))
          ? '未找到该子代理记录，可能已被清理'
          : ((err && err.message) || '加载子代理轨迹失败');
        if (isEarlier && S.subagentThreads.has(subId)) {
          syncMountedSubagentHistoryBar(subId);
          showToast(msg, 'error');
          return null;
        }
        S.subagentErrors.set(subId, msg);
        stopSubagentPoll();
        if (S.inspectorOpen && S.inspectorTab === 'subagents' && S.activeSubagentId === subId) {
          renderInspector();
        }
        if (!opts.silent) showToast(msg, 'error');
        return null;
      } finally {
        if (S.subagentInFlight.get(subId) === task) S.subagentInFlight.delete(subId);
        if (ctrl && S.subagentAbortCtrls.get(subId) === ctrl) S.subagentAbortCtrls.delete(subId);
        S.subagentLoadingEarlier.delete(subId);
      }
    })();

    S.subagentInFlight.set(subId, task);
    return task;
  }

  function loadEarlierSubagent(subId) {
    const id = subId || S.activeSubagentId;
    if (!id || S.subagentLoadingEarlier.has(id)) return null;
    const cur = S.subagentThreads.get(id);
    const range = cur && normalizeRange(cur.range);
    if (!range || !range.hasMore || range.loadedFrom <= 0) return null;
    return fetchSubagentThread(id, {
      beforeStep: range.loadedFrom,
      tailSteps: SUBAGENT_LOAD_EARLIER_STEP,
    });
  }

  function openSubagentInInspector(subId) {
    stopSideQuestionPoll();
    const prevId = S.activeSubagentId;
    if (prevId && prevId !== subId) abortSubagentRequest(prevId);
    S.inspectorTab = 'subagents';
    S.inspectorTabSig = '';
    S.activeSubagentId = subId || null;
    S.subagentAutoStick = true;
    S.subagentPendingScrollBottom = Boolean(subId);
    S.subagentPendingScrollAnchor = null;
    S.subagentRenderedSubId = null;
    S.subagentRenderedTurnSigs.clear();
    if (subId) {
      S.subagentErrors.delete(subId);
      if (!S.subagentTailSteps.has(subId)) S.subagentTailSteps.set(subId, DEFAULT_SUBAGENT_TAIL_STEPS);
    }
    if (!S.inspectorOpen) setInspectorOpen(true);
    else renderInspector();
    if (subId) {
      fetchSubagentThread(subId);
      startSubagentPoll(subId);
    } else {
      stopSubagentPoll();
    }
  }

  function stopSideQuestionPoll() {
    clearInterval(S.sideQuestionTimer);
    S.sideQuestionTimer = null;
  }

  function startSideQuestionPoll(sideId) {
    stopSideQuestionPoll();
    if (!sideId || !S.inspectorOpen || S.inspectorTab !== 'btw' || S.bgSuspended) return;
    if (S.sideQuestionErrors.has(sideId)) return;
    S.sideQuestionTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !isPageVisible() || S.bgSuspended) return;
      if (!S.authed || !S.inspectorOpen || S.inspectorTab !== 'btw' || S.activeSideQuestionId !== sideId || S.sideQuestionErrors.has(sideId)) {
        stopSideQuestionPoll();
        return;
      }
      const cur = S.sideQuestionThreads.get(sideId);
      const listItem = S.thread && Array.isArray(S.thread.sideQuestions)
        ? S.thread.sideQuestions.find(x => x.id === sideId)
        : null;
      const stillRunning = (cur && cur.running) || (listItem && listItem.running);
      if (stillRunning || !cur) fetchSideQuestionThread(sideId, { silent: true });
      else stopSideQuestionPoll();
    }, SUBAGENT_POLL_MS);
  }

  async function fetchSideQuestionThread(sideId, opts = {}) {
    if (!sideId || !S.authed) return;
    try {
      const res = await apiFetch(withBase(`/api/v2/side-question/${encodeURIComponent(sideId)}`));
      const sqThread = (res && res.thread) || res;
      if (!sqThread) return;
      S.sideQuestionErrors.delete(sideId);
      const prevSig = subThreadSig(S.sideQuestionThreads.get(sideId));
      const nextSig = subThreadSig(sqThread);
      S.sideQuestionThreads.set(sideId, sqThread);
      if (S.inspectorOpen && S.inspectorTab === 'btw' && S.activeSideQuestionId === sideId && prevSig !== nextSig) {
        renderInspector();
      }
      if (!sqThread.running) stopSideQuestionPoll();
    } catch (err) {
      if (err && err.status === 401) return;
      const msg = (err && (err.status === 404 || err.status === 410))
        ? '未找到该 /btw 侧问记录，可能已被清理'
        : ((err && err.message) || '加载 /btw 对话失败');
      if (!S.sideQuestionThreads.has(sideId)) {
        S.sideQuestionErrors.set(sideId, msg);
        stopSideQuestionPoll();
        if (S.inspectorOpen && S.inspectorTab === 'btw' && S.activeSideQuestionId === sideId) {
          renderInspector();
        }
      }
      if (!opts.silent) showToast(msg, 'error');
    }
  }

  async function sendSideQuestionReply(sideId, text, inputEl) {
    if (!sideId || !text || S.sideQuestionSending || isReadonly()) return;
    S.sideQuestionSending = true;
    renderInspector();
    try {
      const payload = {
        text,
        model: S.settings.model,
        effort: S.settings.effort,
        permissionMode: S.settings.permissionMode,
      };
      await apiFetch(withBase(`/api/v2/threads/${encodeURIComponent(sideId)}/send`), payload);
      if (inputEl) inputEl.value = '';
      S.sideQuestionPendingScrollBottom = true;
      await fetchSideQuestionThread(sideId, { silent: true });
      startSideQuestionPoll(sideId);
    } catch (err) {
      showToast(err.message || '发送 /btw 追问失败', 'error');
    } finally {
      S.sideQuestionSending = false;
      renderInspector();
    }
  }

  function openSideQuestionInInspector(sideId) {
    stopSubagentPoll();
    const cid = sideId ? String(sideId).trim() : null;
    if (cid) S.sideQuestionErrors.delete(cid);
    S.inspectorTab = 'btw';
    S.inspectorTabSig = '';
    S.activeSideQuestionId = cid;
    S.sideQuestionPendingScrollBottom = Boolean(cid);
    S.sideQuestionRenderedId = null;
    if (!S.inspectorOpen) setInspectorOpen(true);
    else renderInspector();
    if (cid) {
      fetchSideQuestionThread(cid);
      startSideQuestionPoll(cid);
    } else {
      stopSideQuestionPoll();
    }
  }

  function openSideQuestionFromQuote(sideId, quote) {
    const cid = String(sideId || '').trim();
    if (!cid) {
      showToast('该引用未关联有效的侧问会话', 'warn');
      return;
    }
    const qTitle = quote && String(quote.title || '').trim();
    if (qTitle) S.sideQuestionFallbackTitles.set(cid, qTitle);
    openSideQuestionInInspector(cid);
  }

  function computeInspectorTabSig(tab, thread) {
    if (!thread) return '';
    if (tab === 'timeline') {
      const turns = Array.isArray(thread.turns) ? thread.turns : [];
      const r = thread.range || {};
      return `timeline|${thread.id}|${r.loadedFrom || 0}-${r.loadedTo || 0}/${r.totalSteps || 0}|${(thread.subagents || []).length}|` +
        turns.map(t => `${t.id}:${t.status}:${t.lastStepIndex}:${(t.blocks || []).length}:${t.fileChanges ? t.fileChanges.fileCount : 0}`).join(',');
    }
    if (tab === 'subagents') {
      const sw = thread.swarm && thread.swarm.exists
        ? `${thread.swarm.title || ''}:${thread.swarm.activeCount || 0}:${thread.swarm.memberCount ?? thread.swarm.totalMemberCount ?? 0}`
        : '0';
      const subs = Array.isArray(thread.subagents) ? thread.subagents : [];
      const pt = thread.powertools && thread.powertools.available && thread.powertools.hasData ? thread.powertools : null;
      const ptSubs = (pt && pt.settings && pt.settings.subagentTelemetry !== false && pt.subagents) ? pt.subagents : null;
      return `subagents|${thread.id}|${sw}|` +
        subs.map(s => {
          const ps = ptSubs && ptSubs[s.id];
          const ptSig = ps ? `:${ps.usedPercent ?? ''}:${ps.shortModel || ''}` : '';
          return `${s.id}:${s.status || ''}:${s.killed ? 1 : 0}:${s.stepCount ?? ''}:${s.role || ''}:${s.model || ''}:${Math.floor((Date.parse(s.updatedAt) || 0) / 60000)}${ptSig}`;
        }).join(',');
    }
    if (tab === 'btw') {
      const sqs = Array.isArray(thread.sideQuestions) ? thread.sideQuestions : [];
      return `btw|${thread.id}|` +
        sqs.map(q => `${q.id}:${q.running ? 1 : 0}:${q.status || ''}:${q.sideStepCount ?? ''}:${q.title || ''}:${Math.floor((Date.parse(q.updatedAt) || 0) / 60000)}`).join(',');
    }
    if (tab === 'changes') {
      const files = Array.isArray(thread.allFileChanges) ? thread.allFileChanges : [];
      return `changes|${thread.id}|` +
        files.map(f => `${f.path || f.filePath || ''}:${f.additions || 0}:${f.deletions || 0}:${f.stepIndex ?? ''}`).join(',');
    }
    return `${tab}|${thread.id}`;
  }

  function diffSubagentTurnsIntoStream(streamEl, rawTurns, subTurnCtx) {
    const subTurns = Array.isArray(rawTurns) ? rawTurns : [];
    const newlyMounted = [];
    if (!subTurns.length) {
      S.subagentRenderedTurnSigs.clear();
      for (const child of Array.from(streamEl.children)) {
        if (!child.classList.contains('insp-sub-history-bar')) child.remove();
      }
      const empty = document.createElement('div');
      empty.className = 'insp-empty';
      empty.textContent = '该子代理暂无轨迹步骤';
      streamEl.appendChild(empty);
      return newlyMounted;
    }

    const empty = streamEl.querySelector(':scope > .insp-empty');
    if (empty) empty.remove();

    const existingMap = new Map();
    for (const child of Array.from(streamEl.children)) {
      if (child.dataset && child.dataset.turnId) existingMap.set(child.dataset.turnId, child);
    }

    const wantedIds = new Set(subTurns.map(t => t.id));
    for (const [tid, node] of existingMap.entries()) {
      if (!wantedIds.has(tid)) {
        node.remove();
        existingMap.delete(tid);
        S.subagentRenderedTurnSigs.delete(tid);
      }
    }

    const offset = (streamEl.firstElementChild && streamEl.firstElementChild.classList.contains('insp-sub-history-bar')) ? 1 : 0;
    subTurns.forEach((turn, idx) => {
      const sig = turnRenderSig(turn, { expandAll: false });
      const oldNode = existingMap.get(turn.id);
      const oldSig = S.subagentRenderedTurnSigs.get(turn.id);
      let node = oldNode;
      if (!oldNode || oldSig !== sig) {
        node = renderTurnNode(turn, subTurnCtx);
        S.subagentRenderedTurnSigs.set(turn.id, sig);
        if (oldNode) oldNode.replaceWith(node);
        newlyMounted.push(node);
      } else {
        updateTurnDurationSafe(oldNode, turn);
      }
      const curAtIdx = streamEl.children[offset + idx];
      if (curAtIdx !== node) {
        streamEl.insertBefore(node, curAtIdx || null);
      }
    });
    return newlyMounted;
  }

  function cancelSubagentAutoScrollProtect() {
    if (S.subagentScrollProtectTimer) {
      clearTimeout(S.subagentScrollProtectTimer);
      S.subagentScrollProtectTimer = null;
    }
    S.subagentAutoScrolling = false;
  }

  function scrollSubagentToBottom(scroller) {
    if (!scroller) return;
    if (S.subagentScrollProtectTimer) {
      clearTimeout(S.subagentScrollProtectTimer);
      S.subagentScrollProtectTimer = null;
    }
    S.subagentAutoScrolling = true;
    scroller.scrollTop = scroller.scrollHeight;
    requestAnimationFrame(() => {
      if (S.subagentAutoScrolling && S.subagentAutoStick && scroller.isConnected) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      S.subagentAutoScrolling = false;
    });
  }

  function wireSubagentScroller(scroller) {
    if (!scroller || scroller.dataset.scrollWired === '1') return;
    scroller.dataset.scrollWired = '1';
    const onUserIntent = () => cancelSubagentAutoScrollProtect();
    scroller.addEventListener('touchstart', onUserIntent, { passive: true });
    scroller.addEventListener('wheel', onUserIntent, { passive: true });
    scroller.addEventListener('pointerdown', onUserIntent, { passive: true });
    let rafId = 0;
    scroller.addEventListener('scroll', () => {
      if (S.subagentAutoScrolling || rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (S.subagentAutoScrolling || !scroller.isConnected) return;
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        S.subagentAutoStick = dist <= 100;
      });
    }, { passive: true });
    scroller.addEventListener('load', ev => {
      if (ev.target && ev.target.tagName === 'IMG' && S.subagentAutoStick) {
        scrollSubagentToBottom(scroller);
      }
    }, true);
  }

  function renderSubagentDetailInInspector(body, subId) {
    stopSideQuestionPoll();
    S.sideQuestionRenderedId = null;
    S.inspectorTabSig = '';

    const subThread = S.subagentThreads.get(subId) || null;
    const loadError = S.subagentErrors.get(subId) || '';
    const subExpandedIds = getSubagentExpandedIds(subId);
    const onSelectSub = id => openSubagentInInspector(id);
    const onLoadEarlier = () => loadEarlierSubagent(subId);
    const onLoadStep = stepIndex => loadStepDetail(subId, stepIndex);
    const onRetry = () => {
      S.subagentErrors.delete(subId);
      fetchSubagentThread(subId, { force: true });
      startSubagentPoll(subId);
    };
    const subTurnCtx = {
      basePath: BASE,
      resolvedFiles: S.resolvedFiles,
      expandedIds: subExpandedIds,
      expandAll: false,
      onOpenLightbox: handleOpenLightbox,
      onOpenDiff: (a, b, c) => handleOpenDiff(a, b, (c && typeof c === 'object' && typeof c.onLoadStepDetail === 'function') ? c : subId),
      onOpenSubagent: onSelectSub,
      onLoadStepDetail: onLoadStep,
      onDomHydrated: rootEl => collectAndResolveFiles(rootEl),
    };
    const normRange = subThread && subThread.range ? normalizeRange(subThread.range) : null;
    const histOpts = {
      loadingEarlier: S.subagentLoadingEarlier.has(subId),
      onLoadEarlierSubagent: onLoadEarlier,
      stepChunk: SUBAGENT_LOAD_EARLIER_STEP,
    };

    const existingWrap = body.querySelector('.insp-subagents.is-detail');
    const existingScroller = existingWrap && existingWrap.querySelector('.insp-sub-detail-scroll');
    const existingStream = existingScroller && existingScroller.querySelector('.insp-sub-stream');
    const canIncremental = Boolean(
      subThread &&
      S.subagentRenderedSubId === subId &&
      existingWrap &&
      existingWrap.dataset.subagentId === subId &&
      existingWrap.dataset.detailState === 'ready' &&
      existingScroller &&
      existingStream
    );

    body.classList.add('is-subagent-detail');
    if (canIncremental) {
      wireSubagentScroller(existingScroller);
      if (SR().syncSubagentDetailHeader) {
        SR().syncSubagentDetailHeader(existingWrap, S.thread, subId, subThread, loadError);
      }
      const prevTop = existingScroller.scrollTop;
      const wasNearBottom = S.subagentAutoStick || (existingScroller.scrollHeight - existingScroller.scrollTop - existingScroller.clientHeight <= 100);
      if (SR().syncSubagentHistoryBar) {
        SR().syncSubagentHistoryBar(existingStream, normRange, histOpts);
      }
      const newlyMounted = diffSubagentTurnsIntoStream(existingStream, subThread.turns, subTurnCtx);
      if (S.subagentPendingScrollAnchor && S.subagentPendingScrollAnchor.subId === subId) {
        const anc = S.subagentPendingScrollAnchor;
        S.subagentPendingScrollAnchor = null;
        S.subagentAutoStick = false;
        const target = anc.turnId ? existingStream.querySelector(`[data-turn-id="${CSS.escape(anc.turnId)}"]`) : null;
        if (target) {
          const scRect = existingScroller.getBoundingClientRect();
          const tgRect = target.getBoundingClientRect();
          existingScroller.scrollTop += ((tgRect.top - scRect.top) - anc.offsetTop);
        } else {
          existingScroller.scrollTop = anc.prevScrollTop + (existingScroller.scrollHeight - anc.prevScrollHeight);
        }
      } else if (S.subagentPendingScrollBottom || wasNearBottom) {
        S.subagentAutoStick = true;
        scrollSubagentToBottom(existingScroller);
        S.subagentPendingScrollBottom = false;
      } else if (newlyMounted.length) {
        existingScroller.scrollTop = prevTop;
      }
      for (const n of newlyMounted) collectAndResolveFiles(n);
    } else if (subThread && typeof SR().createSubagentDetailShell === 'function') {
      S.subagentRenderedTurnSigs.clear();
      const shell = SR().createSubagentDetailShell(S.thread, subId, onSelectSub, {
        subThread,
        loadError,
        detailState: 'ready',
      });
      mountContent(body, shell.wrap);
      wireSubagentScroller(shell.scroller);
      if (SR().syncSubagentHistoryBar) {
        SR().syncSubagentHistoryBar(shell.stream, normRange, histOpts);
      }
      const newlyMounted = diffSubagentTurnsIntoStream(shell.stream, subThread.turns, subTurnCtx);
      S.subagentRenderedSubId = subId;
      if (S.subagentPendingScrollBottom || S.subagentAutoStick) {
        S.subagentAutoStick = true;
        scrollSubagentToBottom(shell.scroller);
        S.subagentPendingScrollBottom = false;
      }
      for (const n of newlyMounted) collectAndResolveFiles(n);
    } else {
      S.subagentRenderedTurnSigs.clear();
      const out = SR().renderInspectorSubagents
        ? SR().renderInspectorSubagents(S.thread, subId, onSelectSub, subThread, subTurnCtx, {
          loadError,
          onRetry,
          expandedIds: subExpandedIds,
          onLoadEarlierSubagent: onLoadEarlier,
          loadingEarlier: S.subagentLoadingEarlier.has(subId),
          onLoadStepDetail: onLoadStep,
          onDomHydrated: rootEl => collectAndResolveFiles(rootEl),
        })
        : '';
      mountContent(body, out);
      if (subThread) {
        for (const t of (subThread.turns || [])) {
          if (t && t.id) S.subagentRenderedTurnSigs.set(t.id, turnRenderSig(t, { expandAll: false }));
        }
        S.subagentRenderedSubId = subId;
        collectAndResolveFiles(body);
        const scroller = body.querySelector('.insp-sub-detail-scroll');
        if (scroller) {
          wireSubagentScroller(scroller);
          if (S.subagentPendingScrollBottom || S.subagentAutoStick) {
            S.subagentAutoStick = true;
            scrollSubagentToBottom(scroller);
            S.subagentPendingScrollBottom = false;
          }
        }
      } else {
        S.subagentRenderedSubId = null;
      }
    }

    const subMeta = (S.thread.subagents || []).find(s => s.id === subId);
    const stillRunning = Boolean((subThread && subThread.running) || (subMeta && subMeta.status === 'running'));
    if (!loadError && (stillRunning || !subThread)) {
      if (!S.subagentTimer && !S.bgSuspended) startSubagentPoll(subId);
    } else {
      stopSubagentPoll();
    }
  }

  function renderInspector() {
    const body = $('inspector-body');
    if (!body) return;
    syncInspectorTabs();
    if (!S.thread) {
      body.classList.remove('is-subagent-detail');
      S.subagentRenderedSubId = null;
      S.sideQuestionRenderedId = null;
      S.subagentRenderedTurnSigs.clear();
      S.inspectorTabSig = '';
      body.innerHTML = '<div class="insp-empty">请选择一个会话以查看时间轴、子代理、侧问或文件变更</div>';
      return;
    }

    if (S.inspectorTab === 'subagents' && S.activeSubagentId) {
      renderSubagentDetailInInspector(body, S.activeSubagentId);
      return;
    }

    const isBtwDetail = S.inspectorTab === 'btw' && Boolean(S.activeSideQuestionId);
    if (!isBtwDetail) {
      const tabSig = computeInspectorTabSig(S.inspectorTab, S.thread);
      if (S.inspectorTabSig === tabSig && body.childElementCount > 0 && !body.classList.contains('is-subagent-detail')) {
        return;
      }
      const prevTabScrollTop = !body.classList.contains('is-subagent-detail') ? body.scrollTop : 0;
      let out = null;
      if (S.inspectorTab === 'timeline') {
        stopSubagentPoll();
        stopSideQuestionPoll();
        out = SR().renderInspectorTimeline ? SR().renderInspectorTimeline(S.thread, jumpToTurn) : '';
      } else if (S.inspectorTab === 'subagents') {
        stopSideQuestionPoll();
        stopSubagentPoll();
        out = SR().renderInspectorSubagents
          ? SR().renderInspectorSubagents(S.thread, null, subId => openSubagentInInspector(subId), null, buildRenderCtx())
          : '';
      } else if (S.inspectorTab === 'btw') {
        stopSubagentPoll();
        stopSideQuestionPoll();
        out = SR().renderInspectorSideQuestions
          ? SR().renderInspectorSideQuestions(S.thread, null, sideId => openSideQuestionInInspector(sideId), null, buildRenderCtx(), {
            readonly: isReadonly(),
            sending: S.sideQuestionSending,
            onSendReply: sendSideQuestionReply,
            onInsertBtwTurn: insertSideQuestionTurnToComposer,
          })
          : '';
      } else if (S.inspectorTab === 'changes') {
        stopSubagentPoll();
        stopSideQuestionPoll();
        out = SR().renderInspectorChanges
          ? SR().renderInspectorChanges(S.thread, handleOpenDiff, {
            onLoadStepDetail: stepIndex => loadStepDetail((S.thread && S.thread.id) || S.threadId, stepIndex),
          })
          : '';
      }
      body.classList.remove('is-subagent-detail');
      S.subagentRenderedSubId = null;
      S.sideQuestionRenderedId = null;
      S.subagentRenderedTurnSigs.clear();
      mountContent(body, out);
      S.inspectorTabSig = tabSig;
      if (prevTabScrollTop > 0) body.scrollTop = prevTabScrollTop;
      collectAndResolveFiles(body);
      return;
    }

    // /btw 侧问详情视图（完整保留代入主会话、草稿与跳回）
    S.inspectorTabSig = '';
    S.subagentRenderedSubId = null;
    S.subagentRenderedTurnSigs.clear();
    stopSubagentPoll();
    const btwId = S.activeSideQuestionId;
    const btwThread = S.sideQuestionThreads.get(btwId) || null;
    const sameRenderedDetail = S.sideQuestionRenderedId === btwId;
    const prevScroller = sameRenderedDetail ? body.querySelector('.insp-sub-detail-scroll') : null;
    const prevScrollTop = prevScroller ? prevScroller.scrollTop : 0;
    const wasNearBottom = prevScroller
      ? (prevScroller.scrollHeight - prevScroller.scrollTop - prevScroller.clientHeight <= 80)
      : true;
    const shouldScrollBottom = S.sideQuestionPendingScrollBottom || S.sideQuestionRenderedId !== btwId || wasNearBottom;

    const btwCtx = buildRenderCtx({
      onOpenDiff: (a, b, c) => handleOpenDiff(a, b, (c && typeof c === 'object' && typeof c.onLoadStepDetail === 'function') ? c : btwId),
      onLoadStepDetail: stepIndex => loadStepDetail(btwId, stepIndex),
    });
    const out = SR().renderInspectorSideQuestions
      ? SR().renderInspectorSideQuestions(
        S.thread,
        btwId,
        sideId => openSideQuestionInInspector(sideId),
        btwThread,
        btwCtx,
        {
          readonly: isReadonly(),
          sending: S.sideQuestionSending,
          onSendReply: sendSideQuestionReply,
          onInsertBtwTurn: insertSideQuestionTurnToComposer,
          loadError: S.sideQuestionErrors.get(btwId) || '',
          fallbackTitle: S.sideQuestionFallbackTitles.get(btwId) || '',
        }
      )
      : '';
    if (!S.sideQuestionErrors.has(btwId)) startSideQuestionPoll(btwId);
    else stopSideQuestionPoll();

    body.classList.add('is-subagent-detail');
    mountContent(body, out);
    collectAndResolveFiles(body);

    const scroller = body.querySelector('.insp-sub-detail-scroll');
    if (scroller && btwThread) {
      if (shouldScrollBottom) {
        scroller.scrollTop = scroller.scrollHeight;
        requestAnimationFrame(() => {
          if (scroller.isConnected) scroller.scrollTop = scroller.scrollHeight;
        });
        S.sideQuestionPendingScrollBottom = false;
      } else {
        scroller.scrollTop = prevScrollTop;
      }
      S.sideQuestionRenderedId = btwId;
    } else {
      S.sideQuestionRenderedId = null;
    }
  }
  function stopTimers() {
    clearInterval(S.pollTimer);
    clearInterval(S.healthTimer);
    S.pollTimer = null;
    S.healthTimer = null;
    stopBgTaskTicker();
    stopPtTicker();
    stopSubagentPoll();
    stopSideQuestionPoll();
  }

  function startTimers() {
    stopTimers();
    S.threadPollTick = 0;
    S.pollTimer = setInterval(() => {
      if (!S.authed || S.bgSuspended || !isPageVisible()) return;
      S.threadPollTick += 1;
      const allIdle = !S.threads.some(t => t.running) && !(S.thread && S.thread.running);
      const mobileIdleClosed = isSidebarDrawerLayout()
        && !document.body.classList.contains('sidebar-open')
        && !(S.thread && S.thread.running);
      if ((allIdle || mobileIdleClosed) && (S.threadPollTick % 2 === 1)) return;
      fetchThreads({ silent: true });
    }, THREAD_POLL_MS);
    S.healthTimer = setInterval(() => {
      if (S.bgSuspended || !isPageVisible()) return;
      checkHealthz();
    }, HEALTH_POLL_MS);
  }

  function clearBgSuspendTimer() {
    if (S.bgSuspendTimer) {
      clearTimeout(S.bgSuspendTimer);
      S.bgSuspendTimer = null;
    }
  }

  function suspendForBackground() {
    clearBgSuspendTimer();
    if (S.bgSuspended) return;
    S.bgSuspended = true;
    closeWs();
    stopTimers();
  }

  function scheduleBgSuspend() {
    if (S.bgSuspended || S.bgSuspendTimer) return;
    S.bgSuspendTimer = setTimeout(() => {
      S.bgSuspendTimer = null;
      if (!isPageVisible()) {
        suspendForBackground();
      }
    }, BG_SUSPEND_GRACE_MS);
  }

  function resumeFromBackground() {
    clearBgSuspendTimer();
    const wasSuspended = S.bgSuspended;
    S.bgSuspended = false;
    if (!S.authed) return;
    if (wasSuspended) {
      S.wsRetryMs = WS_BASE_DELAY_MS;
      startTimers();
      updateBgTasksBar(S.thread);
      updatePowertoolsUi(S.thread);
      if (S.inspectorOpen && S.inspectorTab === 'subagents' && S.activeSubagentId) {
        const subId = S.activeSubagentId;
        const cur = S.subagentThreads.get(subId);
        const listItem = S.thread && Array.isArray(S.thread.subagents)
          ? S.thread.subagents.find(x => x.id === subId)
          : null;
        const stillRunning = (cur && cur.running) || (listItem && listItem.status === 'running');
        if (!S.subagentErrors.has(subId) && (stillRunning || !cur)) {
          fetchSubagentThread(subId, { silent: true });
          startSubagentPoll(subId);
        }
      } else if (S.inspectorOpen && S.inspectorTab === 'btw' && S.activeSideQuestionId) {
        const sqId = S.activeSideQuestionId;
        const cur = S.sideQuestionThreads.get(sqId);
        const listItem = S.thread && Array.isArray(S.thread.sideQuestions)
          ? S.thread.sideQuestions.find(x => x.id === sqId)
          : null;
        const stillRunning = (cur && cur.running) || (listItem && listItem.running);
        if (stillRunning || !cur) {
          fetchSideQuestionThread(sqId, { silent: true });
          startSideQuestionPoll(sqId);
        }
      }
      fetchThreads({ silent: true });
      checkHealthz();
      if (S.threadId) connectWs(S.threadId);
      return;
    }
    fetchThreads({ silent: true });
    checkHealthz();
    updateBgTasksBar(S.thread);
    if (S.threadId && (!S.ws || S.ws.readyState !== WebSocket.OPEN)) connectWs(S.threadId);
  }

  function handleVisibilityStateChange() {
    if (isPageVisible()) resumeFromBackground();
    else {
      interruptLiveVoiceRecording();
      scheduleBgSuspend();
    }
  }

  function bindLoginEvents() {
    const tabs = $('login-tabs');
    if (tabs) {
      tabs.addEventListener('click', ev => {
        const tab = ev.target.closest('[data-login-mode]');
        if (!tab || tab.disabled) return;
        setLoginMode(tab.dataset.loginMode);
        const errEl = $('login-err');
        if (errEl) errEl.textContent = '';
      });
    }

    if ($('btn-wxqr-refresh')) $('btn-wxqr-refresh').addEventListener('click', () => startWxQrFlow());
    if ($('btn-wxqr-retry')) $('btn-wxqr-retry').addEventListener('click', () => startWxQrFlow());

    const keyToggle = $('btn-toggle-key');
    const keyInput = $('login-key');
    if (keyToggle && keyInput) {
      keyToggle.addEventListener('click', () => {
        const reveal = keyInput.type === 'password';
        keyInput.type = reveal ? 'text' : 'password';
        keyToggle.setAttribute('aria-pressed', String(reveal));
        keyToggle.setAttribute('aria-label', reveal ? '隐藏 Access Key' : '显示 Access Key');
      });
    }

    const totpInput = $('login-totp');
    if (totpInput) {
      const sanitizeTotp = () => {
        const cleaned = totpInput.value.replace(/\D+/g, '').slice(0, 6);
        if (totpInput.value !== cleaned) totpInput.value = cleaned;
        const row = $('login-totp-row');
        if (row && row.classList.contains('is-error')) setTotpPromptState(false);
      };
      totpInput.addEventListener('input', sanitizeTotp);
      totpInput.addEventListener('paste', () => {
        queueMicrotask(sanitizeTotp);
      });
    }

    const form = $('login-form');
    if (!form) return;
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      if (S.loginMode === 'wxqr') return;
      const mode = S.loginMode === 'key' ? 'key' : 'password';
      const rem = $('login-remember') ? Boolean($('login-remember').checked) : true;
      const totp = ($('login-totp') && $('login-totp').value || '').replace(/\D+/g, '').slice(0, 6);
      const errEl = $('login-err');
      const btn = $('login-submit');
      setTotpPromptState(false);

      let payload;
      if (mode === 'key') {
        const key = ($('login-key') && $('login-key').value || '').trim();
        if (!key) {
          if (errEl) errEl.textContent = '请输入 Access Key';
          if ($('login-key')) { try { $('login-key').focus(); } catch {} }
          return;
        }
        payload = { mode: 'key', key, totp, remember: rem };
      } else {
        const u = ($('login-user') && $('login-user').value || '').trim();
        const p = $('login-pass') && $('login-pass').value || '';
        if (!u || !p) {
          if (errEl) errEl.textContent = '请输入用户名和密码';
          const target = !u ? $('login-user') : $('login-pass');
          if (target) { try { target.focus(); } catch {} }
          return;
        }
        payload = { mode: 'password', username: u, password: p, totp, remember: rem };
      }

      if (errEl) errEl.textContent = '';
      if (btn) btn.disabled = true;
      try {
        await performLogin(payload);
        if ($('login-pass')) $('login-pass').value = '';
        if ($('login-key')) {
          $('login-key').value = '';
          $('login-key').type = 'password';
          if ($('btn-toggle-key')) $('btn-toggle-key').setAttribute('aria-pressed', 'false');
        }
        if ($('login-totp')) $('login-totp').value = '';
        await enterApp(S.pendingDeepThread || '');
        S.pendingDeepThread = '';
      } catch (err) {
        const errData = err && err.data;
        const errCode = (err && err.code) || (errData && errData.code) || '';
        const isTotpErr = Boolean((errData && errData.needTotp) || errCode === 'totp_required' || errCode === 'totp_invalid');
        if (errEl) {
          errEl.textContent = err.message || (isTotpErr ? '请输入有效的 6 位两步验证码' : '登录失败');
        }
        if (isTotpErr) {
          const hintMsg = errCode === 'totp_invalid'
            ? '验证码错误或已过期，请重新输入'
            : '动态验证码（必填）';
          setTotpPromptState(true, hintMsg);
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  function bindSidebarEvents() {
    const search = $('sidebar-search');
    let searchTimer = null;
    if (search) {
      search.addEventListener('input', () => {
        S.searchQuery = search.value || '';
        renderProjectTree();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => fetchThreads({ silent: true }), 180);
      });
    }

    const tree = $('project-tree');
    if (tree) {
      tree.addEventListener('click', ev => {
        const pinBtn = ev.target.closest('[data-pin-thread]');
        if (pinBtn) {
          ev.stopPropagation();
          toggleThreadPin(pinBtn.dataset.pinThread, pinBtn.dataset.pinNext === '1');
          return;
        }
        const addBtn = ev.target.closest('[data-new-project]');
        if (addBtn) {
          ev.stopPropagation();
          openNewChatModal(addBtn.dataset.newProject);
          return;
        }
        const moreBtn = ev.target.closest('[data-more-group]');
        if (moreBtn) {
          const gid = moreBtn.dataset.moreGroup;
          if (S.expandedProjectGroups.has(gid)) S.expandedProjectGroups.delete(gid);
          else S.expandedProjectGroups.add(gid);
          renderProjectTree();
          return;
        }
        const toggleBtn = ev.target.closest('[data-toggle-group]');
        if (toggleBtn) {
          const gid = toggleBtn.dataset.toggleGroup;
          if (S.collapsedProjects.has(gid)) S.collapsedProjects.delete(gid);
          else S.collapsedProjects.add(gid);
          renderProjectTree();
          return;
        }
        const row = ev.target.closest('[data-thread-id]');
        if (row) openThread(row.dataset.threadId);
      });
    }

    if ($('btn-new-chat')) $('btn-new-chat').addEventListener('click', () => openNewChatModal(''));
    if ($('btn-theme')) $('btn-theme').addEventListener('click', toggleTheme);
    if ($('btn-logout')) $('btn-logout').addEventListener('click', handleLogout);
    if ($('btn-menu')) {
      $('btn-menu').addEventListener('click', () => {
        if (isSidebarDrawerLayout()) {
          setSidebarOpen(!document.body.classList.contains('sidebar-open'));
        } else {
          setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
        }
      });
    }
    if ($('sidebar-backdrop')) {
      $('sidebar-backdrop').addEventListener('click', () => {
        setSidebarOpen(false);
        if (window.innerWidth <= 1100) setInspectorOpen(false);
      });
    }
  }
  function bindMainStageEvents() {
    if ($('btn-swarm')) {
      $('btn-swarm').addEventListener('click', () => {
        if (S.swarmOpen) closeSwarmPanel();
        else openSwarmPanel();
      });
    }
    if ($('btn-expand-all')) $('btn-expand-all').addEventListener('click', toggleExpandAll);
    if ($('btn-inspector')) $('btn-inspector').addEventListener('click', () => setInspectorOpen(!S.inspectorOpen));
    if ($('btn-refresh')) {
      $('btn-refresh').addEventListener('click', () => {
        fetchThreads({ silent: true });
        if (S.threadId) fetchThreadHttp(S.threadId);
        loadSlashCommands({ force: true, silent: true, threadId: S.threadId });
        checkHealthz();
      });
    }

    const scroller = $('main-scroll');
    if (scroller) {
      let scrollRaf = 0;
      const markUserScrollInput = () => {
        S.lastUserScrollInputAt = Date.now();
        cancelMainAutoScrollProtect();
      };
      scroller.addEventListener('touchstart', markUserScrollInput, { passive: true });
      scroller.addEventListener('touchmove', () => { S.lastUserScrollInputAt = Date.now(); }, { passive: true });
      scroller.addEventListener('touchend', () => { S.lastUserScrollInputAt = Date.now(); }, { passive: true });
      scroller.addEventListener('wheel', markUserScrollInput, { passive: true });
      scroller.addEventListener('pointerdown', markUserScrollInput, { passive: true });
      window.addEventListener('keydown', ev => {
        if (ev.key !== 'PageUp' && ev.key !== 'ArrowUp' && ev.key !== 'Home') return;
        const tag = ev.target && ev.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (ev.target && ev.target.isContentEditable)) return;
        S.lastUserScrollInputAt = Date.now();
      });
      scroller.addEventListener('scroll', () => {
        if (S.isAutoScrolling) {
          S.lastMainScrollTop = scroller.scrollTop;
          return;
        }
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          if (S.isAutoScrolling) {
            S.lastMainScrollTop = scroller.scrollTop;
            return;
          }
          const curTop = scroller.scrollTop;
          const sh = scroller.scrollHeight;
          const ch = scroller.clientHeight;
          const dist = sh - curTop - ch;
          const stickThresh = Math.max(SCROLL_STICK_PX, 100);
          const now = Date.now();
          const scrolledUp = curTop < (S.lastMainScrollTop - 4);
          const recentUserInput = (now - (S.lastUserScrollInputAt || 0)) < 900;
          const continuingUpMomentum = (now - (S.lastUserScrollUpAt || 0)) < 450;
          const userScrolledUp = scrolledUp && (recentUserInput || continuingUpMomentum);
          if (userScrolledUp) S.lastUserScrollUpAt = now;
          S.lastMainScrollTop = curTop;

          if (S.autoStick) {
            if (dist >= stickThresh) {
              if (userScrolledUp) {
                S.autoStick = false;
              } else if (!S.pendingScrollAnchor && S.mainWindowClippedTail === 0) {
                scrollToBottom(false);
                return;
              }
            }
          } else if (dist < stickThresh) {
            S.autoStick = true;
          }
          syncScrollUi({ sh, ch, dist });
        });
      }, { passive: true });

      const streamEl = $('timeline-stream');
      if (typeof ResizeObserver === 'function') {
        const onLayoutResize = () => {
          if (!S.autoStick || S.pendingScrollAnchor || S.mainWindowClippedTail > 0) return;
          const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
          if (dist > 2) scrollToBottom(false);
        };
        const mainRo = new ResizeObserver(onLayoutResize);
        mainRo.observe(scroller);
        if (streamEl) mainRo.observe(streamEl);
      }
    }
    if ($('jump-bottom')) {
      $('jump-bottom').addEventListener('click', () => {
        S.autoStick = true;
        if (S.mainWindowClippedTail > 0 && S.thread) {
          S.mainTurnWindowStart = null;
          renderTimeline(S.thread);
          renderHistoryBar(S.thread);
        } else {
          scrollToBottom(true);
        }
      });
    }

    const bgDock = $('inspector-bg-tasks-dock');
    if (bgDock) {
      bgDock.addEventListener('click', ev => {
        if (!ev.target.closest('[data-action="toggle-bg-tasks"]')) return;
        S.bgTasksExpanded = !S.bgTasksExpanded;
        updateBgTasksBar(S.thread);
      });
    }

    const stream = $('timeline-stream');
    if (stream) {
      stream.addEventListener('load', ev => {
        if (ev.target && ev.target.tagName === 'IMG' && S.autoStick) scrollToBottom(false);
      }, true);
      stream.addEventListener('toggle', ev => syncExpandedIdFromDom(ev.target), true);
      stream.addEventListener('click', ev => {
        const swarmBtn = ev.target.closest('[data-open-swarm]');
        if (swarmBtn) {
          ev.preventDefault();
          openSwarmPanel({ tab: swarmBtn.dataset.swarmTab || '' });
          return;
        }
        const toggler = ev.target.closest('summary, .wg-toggle, .plan-pill, .step-row-btn, [data-expand-toggle], [data-toggle-id]');
        if (toggler) syncExpandedIdFromDom(toggler);
      });
    }

    const dock = $('interaction-dock');
    if (dock) {
      dock.addEventListener('click', ev => {
        const toggleBtn = ev.target.closest('[data-toggle-inter-collapse]');
        if (toggleBtn) {
          const id = toggleBtn.dataset.toggleInterCollapse;
          if (S.collapsedInteractions.has(id)) S.collapsedInteractions.delete(id);
          else S.collapsedInteractions.add(id);
          delete dock.dataset.sig;
          renderInteractionDock(S.thread);
          return;
        }
        const dismissBtn = ev.target.closest('[data-dismiss-inter]');
        if (dismissBtn) {
          const id = dismissBtn.dataset.dismissInter;
          S.dismissedInteractions.add(id);
          S.collapsedInteractions.delete(id);
          S.interactionDrafts.delete(id);
          delete dock.dataset.sig;
          if (S.thread) syncThreadHeaderAndControls(S.thread, false);
          else renderInteractionDock(null);
          return;
        }
        const prevStepBtn = ev.target.closest('[data-ask-step-prev]');
        if (prevStepBtn) {
          const id = prevStepBtn.dataset.askStepPrev;
          const draft = getInteractionDraft(id);
          setInteractionStep(id, (Number(draft.stepIdx) || 0) - 1);
          return;
        }
        const nextStepBtn = ev.target.closest('[data-ask-step-next]');
        if (nextStepBtn) {
          const id = nextStepBtn.dataset.askStepNext;
          const draft = getInteractionDraft(id);
          setInteractionStep(id, (Number(draft.stepIdx) || 0) + 1);
          return;
        }
        const gotoStepBtn = ev.target.closest('[data-ask-step-goto]');
        if (gotoStepBtn) {
          setInteractionStep(gotoStepBtn.dataset.askStepGoto, Number(gotoStepBtn.dataset.stepIdx) || 0);
          return;
        }
        if (isReadonly()) return;
        const optBtn = ev.target.closest('[data-inter-id][data-qkey][data-val]');
        if (optBtn) {
          const id = optBtn.dataset.interId;
          const qKey = optBtn.dataset.qkey;
          const val = optBtn.dataset.val;
          const multi = optBtn.dataset.multi === '1';
          const draft = getInteractionDraft(id);
          const cur = Array.isArray(draft.selected[qKey]) ? draft.selected[qKey] : [];
          if (multi) {
            draft.selected[qKey] = cur.includes(val) ? cur.filter(x => x !== val) : [...cur, val];
          } else {
            draft.selected[qKey] = cur[0] === val ? [] : [val];
          }
          syncInteractionCardUi(id);
          return;
        }
        const subBtn = ev.target.closest('[data-submit-inter]');
        if (subBtn) submitInteraction(subBtn.dataset.submitInter);
      });
      dock.addEventListener('input', ev => {
        if (isReadonly()) return;
        const inp = ev.target.closest('[data-inter-id][data-qkey]');
        if (!inp || inp.tagName !== 'INPUT') return;
        const id = inp.dataset.interId;
        const draft = getInteractionDraft(id);
        draft.custom[inp.dataset.qkey] = inp.value;
        syncInteractionCardUi(id);
      });
      dock.addEventListener('keydown', ev => {
        if (ev.key !== 'Enter' || ev.isComposing) return;
        const inp = ev.target.closest('.ask-custom-input');
        if (!inp) return;
        ev.preventDefault();
        inp.blur();
      });
    }
  }

  function bindComposerAndInspectorEvents() {
    const inp = $('composer-input');
    if (inp) {
      inp.addEventListener('input', () => {
        if (!S.voice.applyingLiveText && S.voice.state === 'recording' && S.voice.liveMode) {
          cancelVoiceRecording({ silent: true });
        }
        autoGrowInput();
        saveCurrentDraft();
        syncComposerState();
        updateSlashMenuFromInput();
      });
      inp.addEventListener('click', () => {
        updateSlashMenuFromInput();
      });
      inp.addEventListener('focus', () => {
        setMobileMoreOpen(false);
      });
      inp.addEventListener('blur', ev => {
        if (S.voice.state !== 'recording' || !S.voice.liveMode) return;
        const rel = ev.relatedTarget;
        const keep = rel && typeof rel.closest === 'function'
          && Boolean(rel.closest('#btn-voice, #btn-send'));
        if (!keep) interruptLiveVoiceRecording();
      });
      inp.addEventListener('compositionstart', () => {
        if (S.voice.state === 'recording' && S.voice.liveMode) {
          cancelVoiceRecording({ silent: true });
        }
      });
      inp.addEventListener('compositionend', () => {
        updateSlashMenuFromInput();
      });
      inp.addEventListener('keyup', ev => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter'
          || ev.key === 'Tab' || ev.key === 'Escape' || ev.key === 'Shift'
          || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') return;
        updateSlashMenuFromInput();
      });
      inp.addEventListener('keydown', ev => {
        const composing = Boolean(ev.isComposing || ev.keyCode === 229);
        if (S.slashMenu.open && !composing) {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            closeSlashMenu();
            return;
          }
          if (S.slashMenu.items.length > 0) {
            if (ev.key === 'ArrowDown') {
              ev.preventDefault();
              moveSlashMenuActive(1);
              return;
            }
            if (ev.key === 'ArrowUp') {
              ev.preventDefault();
              moveSlashMenuActive(-1);
              return;
            }
            if ((ev.key === 'Enter' && !ev.shiftKey) || ev.key === 'Tab') {
              ev.preventDefault();
              ev.stopPropagation();
              selectSlashCommand(S.slashMenu.activeIndex);
              return;
            }
          }
        }
        if (ev.key !== 'Enter' || composing) return;
        const fine = window.matchMedia && window.matchMedia('(pointer: fine)').matches;
        if ((fine && !ev.shiftKey) || ev.metaKey || ev.ctrlKey) {
          ev.preventDefault();
          sendMessage();
        }
      });
      inp.addEventListener('paste', ev => {
        const pasted = extractClipboardFiles(ev.clipboardData);
        if (pasted.length) {
          ev.preventDefault();
          addAttachmentFiles(pasted);
        }
      });
    }

    const wrap = $('composer-wrap');
    if (wrap) {
      wrap.addEventListener('dragover', ev => {
        if (isReadonly()) return;
        if (ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files')) {
          ev.preventDefault();
          wrap.classList.add('is-dragover');
        }
      });
      wrap.addEventListener('dragleave', ev => {
        if (!wrap.contains(ev.relatedTarget)) wrap.classList.remove('is-dragover');
      });
      wrap.addEventListener('drop', ev => {
        wrap.classList.remove('is-dragover');
        if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
          ev.preventDefault();
          addAttachmentFiles(ev.dataTransfer.files);
        }
      });
    }
    const fileInp = $('file-input');
    if ($('btn-attach') && fileInp) {
      $('btn-attach').addEventListener('click', () => {
        closeSlashMenu();
        if (!isReadonly()) fileInp.click();
      });
      fileInp.addEventListener('change', () => {
        if (!isReadonly() && fileInp.files && fileInp.files.length) addAttachmentFiles(fileInp.files);
        fileInp.value = '';
      });
    }

    const slashBtn = $('btn-slash');
    if (slashBtn) {
      slashBtn.addEventListener('mousedown', ev => {
        if (ev.button === 0) ev.preventDefault();
      });
      slashBtn.addEventListener('click', () => triggerSlashShortcut());
    }

    const slashMenu = $('slash-menu');
    if (slashMenu) {
      slashMenu.addEventListener('mousedown', ev => {
        if (ev.target.closest('[data-slash-idx]')) ev.preventDefault();
      });
      slashMenu.addEventListener('pointermove', ev => {
        if (ev.pointerType !== 'mouse') return;
        const item = ev.target.closest('[data-slash-idx]');
        if (!item) return;
        const idx = Number(item.dataset.slashIdx);
        if (Number.isFinite(idx) && idx !== S.slashMenu.activeIndex) {
          setSlashMenuActive(idx, { scroll: false });
        }
      });
      slashMenu.addEventListener('click', ev => {
        const item = ev.target.closest('[data-slash-idx]');
        if (!item) return;
        ev.preventDefault();
        ev.stopPropagation();
        const idx = Number(item.dataset.slashIdx);
        if (Number.isFinite(idx)) selectSlashCommand(idx);
      });
    }

    document.addEventListener('pointerdown', ev => {
      if (S.voice.state === 'recording' && S.voice.liveMode) {
        const t = ev.target;
        const keepVoice = t && typeof t.closest === 'function'
          && Boolean(t.closest('#btn-voice, #composer-input, #btn-send'));
        if (!keepVoice) interruptLiveVoiceRecording();
      }
      if (!S.slashMenu.open && !S.mobileMoreOpen) return;
      const wrapEl = $('composer-wrap');
      if (wrapEl && wrapEl.contains(ev.target)) return;
      if (S.slashMenu.open) closeSlashMenu();
      if (S.mobileMoreOpen) setMobileMoreOpen(false);
    });

    const refWrap = $('composer-references');
    if (refWrap) {
      refWrap.addEventListener('click', ev => {
        const rm = ev.target.closest('[data-remove-btw-ref]');
        if (rm) {
          if (isReadonly()) return;
          const idx = Number(rm.dataset.removeBtwRef);
          if (Number.isFinite(idx) && idx >= 0 && idx < S.btwRefs.length) {
            S.btwRefs.splice(idx, 1);
            saveCurrentDraft();
            renderBtwReferences();
            syncComposerState();
          }
          return;
        }
        const openBtn = ev.target.closest('[data-open-btw-ref]');
        if (openBtn) {
          const sid = openBtn.dataset.openBtwRef;
          if (sid) openSideQuestionFromQuote(sid);
        }
      });
    }

    const attWrap = $('composer-attachments');
    if (attWrap) {
      attWrap.addEventListener('click', ev => {
        const rm = ev.target.closest('[data-remove-att]');
        if (rm) {
          const idx = Number(rm.dataset.removeAtt);
          if (Number.isFinite(idx)) {
            const removed = S.attachments[idx];
            if (removed && removed._abortCtrl) {
              try { removed._abortCtrl.abort(); } catch {}
            }
            S.attachments.splice(idx, 1);
          }
          saveCurrentDraft();
          renderAttachments();
          syncComposerState();
          return;
        }
        const thumb = ev.target.closest('[data-att-idx]');
        if (thumb) {
          const idx = Number(thumb.dataset.attIdx) || 0;
          const imgList = S.attachments.filter(a => a && a.kind !== 'file' && a.dataUrl);
          const target = S.attachments[idx];
          const imgIdx = Math.max(0, imgList.indexOf(target));
          if (imgList.length) {
            handleOpenLightbox(imgList.map(a => ({ url: a.dataUrl, fullUrl: a.dataUrl, name: a.name, mime: a.mime })), imgIdx);
          }
        }
      });
    }

    if ($('btn-composer-settings')) $('btn-composer-settings').addEventListener('click', openComposerSettingsModal);
    if ($('btn-sidebar-version')) $('btn-sidebar-version').addEventListener('click', openAgyVersionModal);
    if ($('btn-voice')) $('btn-voice').addEventListener('click', toggleVoiceRecording);
    if ($('btn-voice-cancel')) $('btn-voice-cancel').addEventListener('click', () => cancelVoiceRecording());
    if ($('btn-send')) $('btn-send').addEventListener('click', sendMessage);
    const queuedBar = $('queued-bar');
    if (queuedBar) {
      queuedBar.addEventListener('click', ev => {
        const btn = ev.target.closest('[data-q-action]');
        if (!btn) return;
        handleQueuedBarAction(btn.dataset.qAction, btn.dataset.qid || '');
      });
    }

    const mobToggle = $('btn-mobile-input-toggle');
    if (mobToggle) {
      mobToggle.addEventListener('click', () => {
        if (isReadonly()) return;
        const next = S.mobileInputMode === 'voice' ? 'text' : 'voice';
        setMobileInputMode(next, { focus: next === 'text' });
      });
    }
    const mobMore = $('btn-mobile-more');
    if (mobMore) {
      mobMore.addEventListener('click', () => {
        if (isReadonly()) return;
        setMobileMoreOpen(!S.mobileMoreOpen);
      });
    }
    const mobDrawer = $('mobile-more-drawer');
    if (mobDrawer) {
      mobDrawer.addEventListener('click', ev => {
        const tile = ev.target.closest('[data-mobile-action]');
        if (!tile || isReadonly()) return;
        const act = tile.dataset.mobileAction;
        setMobileMoreOpen(false);
        if (act === 'attach') {
          const fi = $('file-input');
          if (fi) fi.click();
        } else if (act === 'slash') {
          if (isMobileLayout() && S.mobileInputMode !== 'text') {
            setMobileInputMode('text', { focus: false });
          }
          triggerSlashShortcut();
        } else if (act === 'voice-dictate') {
          if (isMobileLayout() && S.mobileInputMode !== 'text') {
            setMobileInputMode('text', { focus: false });
          }
          startVoiceRecording({ liveMode: true });
        } else if (act === 'settings') {
          openComposerSettingsModal();
        } else if (act === 'voice-engine') {
          openVoiceEngineModal();
        }
      });
    }
    const holdBtn = $('btn-hold-talk');
    if (holdBtn) {
      holdBtn.addEventListener('contextmenu', ev => ev.preventDefault());
      holdBtn.addEventListener('pointerdown', ev => {
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        if (isReadonly() || S.voice.state !== 'idle' || S.voice.starting || S.voice.holdActive || S.voice.holdFinishing) return;
        ev.preventDefault();
        closeSlashMenu();
        setMobileMoreOpen(false);
        if (!shouldUseNativeAsr() && (!isAiHubEmbed() || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function')) {
          startVoiceRecording({ holdMode: true });
          return;
        }
        try { holdBtn.setPointerCapture(ev.pointerId); } catch {}
        S.voice.holdActive = true;
        S.voice.holdPointerId = ev.pointerId;
        S.voice.holdStartY = ev.clientY;
        S.voice.holdStartAt = Date.now();
        S.voice.holdCancel = false;
        syncVoiceUi();
        startVoiceRecording({ holdMode: true });
      });
      holdBtn.addEventListener('pointermove', ev => {
        if (!S.voice.holdActive) return;
        if (S.voice.holdPointerId !== null && ev.pointerId !== S.voice.holdPointerId) return;
        const wantCancel = (S.voice.holdStartY - ev.clientY) > 52;
        if (wantCancel !== S.voice.holdCancel) {
          S.voice.holdCancel = wantCancel;
          syncVoiceUi();
        }
      });
      const finishHold = ev => {
        if (!S.voice.holdActive) return;
        if (S.voice.holdPointerId !== null && ev.pointerId !== S.voice.holdPointerId) return;
        try { holdBtn.releasePointerCapture(ev.pointerId); } catch {}
        const isCancelEv = ev.type === 'pointercancel';
        const heldMs = Date.now() - (S.voice.holdStartAt || Date.now());
        const wantCancel = isCancelEv || S.voice.holdCancel;
        const wasRecording = S.voice.state === 'recording';
        S.voice.holdActive = false;
        S.voice.holdPointerId = null;
        S.voice.holdCancel = false;
        if (wantCancel) {
          cancelVoiceRecording({ silent: isCancelEv });
          return;
        }
        if (heldMs < 250) {
          cancelVoiceRecording({ silent: true });
          showToast('说话时间太短', 'info', 1800);
          return;
        }
        if (!wasRecording) {
          cancelVoiceRecording({ silent: true });
          return;
        }
        S.voice.holdFinishing = true;
        syncVoiceUi();
        S.voice.tailTimer = setTimeout(() => {
          S.voice.tailTimer = null;
          S.voice.holdFinishing = false;
          stopAndTranscribeVoice({ switchToTextOnResult: true });
        }, VOICE_HOLD_TAIL_MS);
      };
      holdBtn.addEventListener('pointerup', finishHold);
      holdBtn.addEventListener('pointercancel', finishHold);
    }

    const btwBar = $('btw-bar');
    if (btwBar) {
      btwBar.addEventListener('click', ev => {
        const btn = ev.target.closest('[data-open-btw]');
        if (!btn) return;
        const sideId = btn.dataset.openBtw || null;
        openSideQuestionInInspector(sideId);
      });
    }

    const tabs = $('inspector-tabs');
    if (tabs) {
      tabs.addEventListener('click', ev => {
        const btn = ev.target.closest('[data-tab]');
        if (!btn) return;
        const tab = btn.dataset.tab;
        if (tab === 'subagents' && S.inspectorTab === 'subagents' && S.activeSubagentId) {
          abortSubagentRequest(S.activeSubagentId);
          S.activeSubagentId = null;
          S.subagentPendingScrollBottom = false;
          S.subagentPendingScrollAnchor = null;
          S.subagentRenderedSubId = null;
          S.subagentRenderedTurnSigs.clear();
          stopSubagentPoll();
        }
        if (tab === 'btw' && S.inspectorTab === 'btw' && S.activeSideQuestionId) {
          S.activeSideQuestionId = null;
          S.sideQuestionPendingScrollBottom = false;
          S.sideQuestionRenderedId = null;
          stopSideQuestionPoll();
        }
        S.inspectorTab = tab;
        S.inspectorTabSig = '';
        renderInspector();
      });
    }
    const inspClose = $('btn-inspector-close') || document.querySelector('[data-action="close-inspector"]');
    if (inspClose) inspClose.addEventListener('click', () => setInspectorOpen(false));

    const compTel = $('composer-telemetry');
    if (compTel) {
      compTel.addEventListener('click', ev => {
        const btn = ev.target.closest('[data-pt-pop]');
        if (!btn) return;
        ev.stopPropagation();
        const kind = btn.dataset.ptPop || '';
        const nextKind = (S.ptPopoverKind === kind) ? '' : kind;
        S.ptPopoverKind = nextKind;
        if (nextKind) {
          S.ptPopoverTab = 'main';
          S.ptMoreStatsOpen = false;
          S.ptSettingsOpen = false;
        }
        updatePowertoolsUi(S.thread);
      });
    }
    const telPop = $('telemetry-popover');
    if (telPop) {
      telPop.addEventListener('click', async ev => {
        ev.stopPropagation();
        const setBtn = ev.target.closest('[data-pt-set-key]');
        if (setBtn) {
          const key = setBtn.dataset.ptSetKey || '';
          const rawVal = setBtn.dataset.ptSetVal;
          if (!key || rawVal === undefined) return;
          if (isReadonly()) { showToast('当前为只读模式，禁止修改遥测设置', 'error'); return; }
          const val = rawVal === 'true' ? true : (rawVal === 'false' ? false : rawVal);
          try {
            const res = await apiFetch(withBase('/api/v2/powertools/settings'), { [key]: val });
            if (res && res.settings && S.thread && S.thread.powertools) {
              S.thread.powertools.settings = Object.assign({}, S.thread.powertools.settings, res.settings, {
                fxRate: res.rates && Number.isFinite(res.rates.fxRate) ? res.rates.fxRate : S.thread.powertools.settings.fxRate,
              });
            }
            updatePowertoolsUi(S.thread);
            if (S.threadId) void fetchThreadHttp(S.threadId, { silent: true });
          } catch (err) {
            showToast((err && err.message) || '更新遥测设置失败', 'error');
          }
          return;
        }
        const tabBtn = ev.target.closest('[data-pt-pop-tab]');
        if (tabBtn) {
          S.ptPopoverTab = tabBtn.dataset.ptPopTab || 'main';
          updatePowertoolsUi(S.thread);
          return;
        }
        const actBtn = ev.target.closest('[data-pt-pop-act]');
        if (actBtn) {
          const act = actBtn.dataset.ptPopAct;
          if (act === 'toggle-more-stats') {
            S.ptMoreStatsOpen = !S.ptMoreStatsOpen;
            updatePowertoolsUi(S.thread);
          } else if (act === 'toggle-settings') {
            S.ptSettingsOpen = !S.ptSettingsOpen;
            updatePowertoolsUi(S.thread);
          } else if (act === 'refresh-rates') {
            if (isReadonly()) { showToast('当前为只读模式，禁止刷新定价与汇率', 'error'); return; }
            if (S.ptRefreshingRates) return;
            S.ptRefreshingRates = true;
            updatePowertoolsUi(S.thread);
            try {
              const res = await apiFetch(withBase('/api/v2/powertools/refresh'), {});
              const fxVal = res && res.fx && Number(res.fx.rate) > 0 ? Number(res.fx.rate).toFixed(2) : '';
              const rateCnt = res && res.pricing && res.pricing.rateCount ? res.pricing.rateCount : 0;
              const pErr = res && res.pricing && res.pricing.error;
              const fErr = res && res.fx && res.fx.error;
              if (pErr && fErr) {
                showToast('定价与汇率刷新失败', 'error');
              } else {
                showToast(`已刷新${rateCnt ? ' ' + rateCnt + ' 条定价' : ''}${fxVal ? ' · 汇率 ' + fxVal : ''}`, 'info');
              }
              if (S.threadId) await fetchThreadHttp(S.threadId, { silent: true });
            } catch (err) {
              showToast((err && err.message) || '刷新定价与汇率失败', 'error');
            } finally {
              S.ptRefreshingRates = false;
              updatePowertoolsUi(S.thread);
            }
          } else if (act === 'close') {
            closePtPopover();
          }
          return;
        }
        const subBtn = ev.target.closest('[data-pt-open-sub]');
        if (subBtn) {
          const subId = subBtn.dataset.ptOpenSub || '';
          closePtPopover();
          if (subId) openSubagentInInspector(subId);
        }
      });
    }
    const telBd = $('telemetry-backdrop');
    if (telBd) {
      telBd.addEventListener('click', () => closePtPopover());
    }
    document.addEventListener('click', ev => {
      if (handlePreviewableFileChipClick(ev)) return;
      if (!S.ptPopoverKind) return;
      if (ev.target.closest('#composer-telemetry') || ev.target.closest('#telemetry-popover')) return;
      closePtPopover();
    });
    const ptDock = $('inspector-progress-dock');
    if (ptDock) {
      ptDock.addEventListener('click', ev => {
        const actBtn = ev.target.closest('[data-pt-act]');
        if (!actBtn) return;
        const act = actBtn.dataset.ptAct;
        if (act === 'toggle-progress') {
          S.ptProgressOpen = !S.ptProgressOpen;
          try { localStorage.setItem('agy_pt_progress_open', S.ptProgressOpen ? '1' : '0'); } catch {}
          updatePowertoolsUi(S.thread);
        } else if (act === 'toggle-trail') {
          S.ptTrailOpen = !S.ptTrailOpen;
          updatePowertoolsUi(S.thread);
        }
      });
    }
    const liveBar = $('live-status-bar');
    if (liveBar) {
      liveBar.addEventListener('click', ev => {
        if (ev.target.closest('[data-pt-open-insp]')) {
          setInspectorOpen(true);
        }
      });
    }

    const inspBody = $('inspector-body');
    if (inspBody) {
      inspBody.addEventListener('toggle', ev => {
        if (S.inspectorTab === 'subagents' && S.activeSubagentId) {
          syncExpandedIdFromDom(ev.target, getSubagentExpandedIds(S.activeSubagentId));
        }
      }, true);
      inspBody.addEventListener('click', ev => {
        const swarmBtn = ev.target.closest('[data-open-swarm]');
        if (swarmBtn) {
          ev.preventDefault();
          openSwarmPanel({ tab: swarmBtn.dataset.swarmTab || '' });
          return;
        }
        if (S.inspectorTab === 'subagents' && S.activeSubagentId) {
          const toggler = ev.target.closest('summary, .wg-toggle, .plan-pill, .step-row-btn, [data-expand-toggle], [data-toggle-id]');
          if (toggler) syncExpandedIdFromDom(toggler, getSubagentExpandedIds(S.activeSubagentId));
        }
      });
    }

    const swarmDrawer = $('swarm-drawer');
    if (swarmDrawer) {
      const swarmBd = swarmDrawer.querySelector('.swarm-drawer-backdrop');
      if (swarmBd) swarmBd.addEventListener('click', closeSwarmPanel);
    }
    if ($('btn-swarm-close')) $('btn-swarm-close').addEventListener('click', closeSwarmPanel);
    if ($('btn-swarm-reload')) $('btn-swarm-reload').addEventListener('click', reloadSwarmPanel);
    const swarmFrame = $('swarm-frame');
    if (swarmFrame) {
      swarmFrame.addEventListener('load', () => {
        const curSrc = swarmFrame.getAttribute('src') || '';
        if (S.swarmOpen && curSrc && curSrc !== 'about:blank') postSwarmTheme();
      });
    }

    window.addEventListener('message', ev => {
      const frame = $('swarm-frame');
      if (!frame || !frame.contentWindow) return;
      if (ev.origin !== location.origin) return;
      if (ev.source !== frame.contentWindow) return;
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'swarm:open-conversation') {
        const cid = String(data.conversationId || '').trim();
        closeSwarmPanel();
        if (!cid || cid === S.threadId) return;
        openSubagentInInspector(cid);
        return;
      }
      if (data.type === 'swarm:open-file') {
        const uri = String(data.uri || '').trim();
        if (uri) openSwarmFileUri(uri);
      }
    });

    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Escape') return;
      const lb = $('lightbox-root');
      if (lb && lb.children.length) return;
      if ($('modal-root') && $('modal-root').children.length) {
        if (typeof S.modalSlashCloseIfOpen === 'function' && S.modalSlashCloseIfOpen()) return;
        closeModal();
        return;
      }
      if (S.ptPopoverKind) {
        closePtPopover();
        return;
      }
      if (S.slashMenu.open) {
        closeSlashMenu();
        return;
      }
      if (S.mobileMoreOpen) {
        setMobileMoreOpen(false);
        return;
      }
      if (S.voice.state === 'recording') {
        cancelVoiceRecording();
        return;
      }
      if (S.swarmOpen) {
        closeSwarmPanel();
        return;
      }
      if (S.bgTasksExpanded) {
        S.bgTasksExpanded = false;
        updateBgTasksBar(S.thread);
        return;
      }
      if (isSidebarDrawerLayout() && document.body.classList.contains('sidebar-open')) setSidebarOpen(false);
      else if (S.inspectorOpen && window.innerWidth <= 1100) setInspectorOpen(false);
    });

    let lastHostVisEvent = null;
    const onHostVisibility = ev => {
      if (ev && ev === lastHostVisEvent) return;
      lastHostVisEvent = ev || null;
      const d = ev && ev.detail;
      if (typeof d === 'boolean') S.hostVisible = d;
      else if (d && typeof d.visible === 'boolean') S.hostVisible = d.visible;
      else if (d && typeof d.hidden === 'boolean') S.hostVisible = !d.hidden;
      else if (d && typeof d.visibilityState === 'string') S.hostVisible = d.visibilityState === 'visible';
      else S.hostVisible = document.visibilityState === 'visible' && !document.hidden;
      handleVisibilityStateChange();
    };
    document.addEventListener('visibilitychange', handleVisibilityStateChange);
    window.addEventListener('blur', () => {
      interruptLiveVoiceRecording();
    });
    window.addEventListener('pagehide', () => {
      cancelVoiceRecording({ silent: true });
      suspendForBackground();
    });
    window.addEventListener('beforeunload', () => {
      cancelVoiceRecording({ silent: true });
    });
    window.addEventListener('pageshow', ev => {
      if ((ev.persisted || S.bgSuspended) && isPageVisible()) resumeFromBackground();
    });
    window.addEventListener('aihub:host-visibility', onHostVisibility);
    document.addEventListener('aihub:host-visibility', onHostVisibility);
  }

  async function enterApp(deepThread) {
    clearBgSuspendTimer();
    S.bgSuspended = false;
    showAppShell();
    applyRoleUi();
    updateStatusBadge('idle');
    updateHeaderCrumbs(null);
    updateSwarmTopbar(null);
    renderBtwReferences();
    syncComposerState();
    await Promise.all([loadModelsAndDefaults(), checkHealthz()]);
    loadAgyUpdates({ silent: true }).catch(() => {});
    if (!S.agyUpdateTimer) {
      S.agyUpdateTimer = setInterval(() => {
        if (!S.bgSuspended && S.authed) loadAgyUpdates({ silent: true }).catch(() => {});
      }, 10 * 60 * 1000);
    }
    const explicitThread = normalizeThreadId(deepThread);
    const savedThread = explicitThread ? '' : readSavedThreadId();
    const targetThread = explicitThread || savedThread;
    loadSlashCommands({ silent: true, threadId: targetThread });
    await fetchThreads({ autoSelectFirst: !targetThread, silent: true });
    if (targetThread) openThread(targetThread, { isRestore: true });
    else if (!S.threadId && isSidebarDrawerLayout()) setSidebarOpen(true);
    startTimers();
    if (!isPageVisible()) scheduleBgSuspend();
  }

  async function boot() {
    ensureAppStyles();
    applyTheme(lsGet('agy_theme', 'light'));
    syncViewport();
    if (!isSidebarDrawerLayout()) {
      setSidebarCollapsed(lsGet('agy_sidebar_collapsed', '0') === '1', { persist: false });
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => scheduleSyncViewport(false));
      window.visualViewport.addEventListener('scroll', () => scheduleSyncViewport(false));
    }
    window.addEventListener('resize', () => scheduleSyncViewport(true));
    window.addEventListener('message', ev => {
      if (ev.origin !== window.location.origin) return;
      const d = ev.data;
      if (d && d.type === 'aihub:native-asr' && d.detail) {
        handleNativeAsrEvent(d.detail);
      }
    });
    syncComposerPlaceholder();
    syncMobileComposerUi();
    syncVoiceEngineUi();
    if (isAiHubEmbed() && getVoiceEnginePref() === 'doubao') loadDoubaoQuota();

    bindLoginEvents();
    bindSidebarEvents();
    bindMainStageEvents();
    bindComposerAndInspectorEvents();

    if (isAiHubEmbed()) {
      const lv = $('login-view');
      if (lv) lv.remove();
      const lo = $('btn-logout');
      if (lo) lo.remove();
      setVisible($('app-shell'), true);
      updateStatusBadge('connecting');
    }

    const authRes = await initAuth();
    if (!authRes.ok) {
      if (isAiHubEmbed()) {
        showEmbedReconnectState(authRes.error || '');
      } else {
        showLoginView(authRes.error || '', { needTotp: Boolean(authRes.needTotp) });
      }
      return;
    }
    await enterApp(authRes.deepThread || '');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => boot().catch(err => reportClientError('boot', err && err.stack || err)));
  } else {
    boot().catch(err => reportClientError('boot', err && err.stack || err));
  }
})();
