/* ==========================================================================
   Antigravity LAN Studio — Offline Rendering Engine (window.StudioRender)
   Zero external CDN · XSS-safe Markdown · 1:1 Desktop Timeline · Diff · Lightbox
   ========================================================================== */
(function (global) {
  'use strict';

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  }

  function toEpochMs(v) {
    if (v == null || v === '') return NaN;
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || v <= 0) return NaN;
      return v < 1e11 ? v * 1000 : v;
    }
    if (v instanceof Date) return v.getTime();
    const num = Number(v);
    if (Number.isFinite(num) && num > 0 && /^\d+(\.\d+)?$/.test(String(v).trim())) {
      return num < 1e11 ? num * 1000 : num;
    }
    const parsed = Date.parse(String(v));
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function formatClock(ms) {
    const t = toEpochMs(ms);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function formatRelative(isoOrMs) {
    const t = toEpochMs(isoOrMs);
    if (!Number.isFinite(t)) return '';
    const diffSec = Math.floor((Date.now() - t) / 1000);
    if (diffSec < 15) return '刚刚';
    if (diffSec < 60) return diffSec + ' 秒前';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + ' 分钟前';
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return diffHour + ' 小时前';
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 7) return diffDay + ' 天前';
    const d = new Date(t);
    const now = new Date();
    if (d.getFullYear() === now.getFullYear()) {
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function formatDuration(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '';
    const val = Number(ms);
    if (val < 0) return '';
    if (val === 0) return '0s';
    if (val < 1000) return '<1s';
    const sec = Math.round(val / 1000);
    if (sec < 60) return sec + 's';
    if (sec < 3600) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return s > 0 ? (m + ' 分 ' + s + ' 秒') : (m + ' 分');
    }
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return m > 0 ? (h + ' 小时 ' + m + ' 分') : (h + ' 小时');
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function stripFileUri(p) {
    if (!p) return '';
    let s = String(p).trim();
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, '');
      try { s = decodeURIComponent(s); } catch (_) {}
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    }
    return s;
  }

  function pathBasename(p) {
    const clean = stripFileUri(p).replace(/[?#].*$/, '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function pathDirname(p) {
    const clean = stripFileUri(p).replace(/[?#].*$/, '').replace(/[\\/]+$/, '');
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    return idx > 0 ? clean.slice(0, idx) : '';
  }

  function pathExt(p) {
    const base = pathBasename(p);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  }

  function isImagePath(p) {
    return /^(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(pathExt(p));
  }

  function isMarkdownPath(p) {
    return /^(md|markdown|mdx|mdown|mkd)$/i.test(pathExt(p));
  }

  function isHtmlPath(p) {
    return /^(html?|xhtml)$/i.test(pathExt(p));
  }

  function isVideoPath(p) {
    return /^(mp4|webm|mov|m4v|ogv)$/i.test(pathExt(p));
  }

  function isAudioPath(p) {
    return /^(mp3|wav|ogg|m4a|aac|flac)$/i.test(pathExt(p));
  }

  function getPreviewableKind(pathOrName, mime) {
    const m = String(mime || '').trim().toLowerCase();
    if (isMarkdownPath(pathOrName) || /^text\/(?:x-)?markdown\b/.test(m)) return 'markdown';
    if (isHtmlPath(pathOrName) || /^(?:text\/html|application\/xhtml\+xml)\b/.test(m)) return 'html';
    if (isVideoPath(pathOrName) || /^video\//.test(m)) return 'video';
    if (isAudioPath(pathOrName) || /^audio\//.test(m)) return 'audio';
    return '';
  }

  function resolveRelativeDocPath(href, docDir) {
    const raw = String(href || '').trim();
    if (!raw || !docDir) return '';
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(raw)) return '';
    const isWin = /^[A-Za-z]:[\\/]/.test(docDir);
    const normBase = String(docDir).replace(/\\/g, '/').replace(/\/+$/, '');
    let prefix = '';
    let restBase = normBase;
    if (isWin) {
      prefix = normBase.slice(0, 2);
      restBase = normBase.slice(2);
    } else if (normBase.startsWith('/')) {
      prefix = '/';
      restBase = normBase.slice(1);
    }
    const cleanHref = raw.split('?')[0].replace(/\\/g, '/');
    const parts = (restBase ? restBase.split('/') : []).concat(cleanHref.split('/'));
    const out = [];
    for (const seg of parts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length > 0) out.pop();
        continue;
      }
      out.push(seg);
    }
    const joined = isWin ? (prefix + '/' + out.join('/')) : (prefix + out.join('/'));
    return joined;
  }

  function lookupResolved(map, rawPath) {
    if (!map || !rawPath) return null;
    if (map instanceof Map) {
      if (map.has(rawPath)) return map.get(rawPath);
      const stripped = stripFileUri(rawPath);
      if (map.has(stripped)) return map.get(stripped);
      const norm = stripped.replace(/\\/g, '/');
      if (map.has(norm)) return map.get(norm);
      return null;
    }
    if (typeof map === 'object') {
      const stripped = stripFileUri(rawPath);
      return map[rawPath] || map[stripped] || map[stripped.replace(/\\/g, '/')] || null;
    }
    return null;
  }

  function copyText(text) {
    const str = String(text == null ? '' : text);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && global.isSecureContext) {
      return navigator.clipboard.writeText(str).then(() => true).catch(() => fallbackCopy(str));
    }
    return Promise.resolve(fallbackCopy(str));
  }

  function fallbackCopy(str) {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  function flashCopyButton(btn, labelAfter) {
    if (!btn) return;
    const orig = btn.innerHTML;
    btn.classList.add('is-copied');
    btn.textContent = labelAfter || '已复制';
    setTimeout(() => {
      btn.classList.remove('is-copied');
      btn.innerHTML = orig;
    }, 1500);
  }

  function showToast(msg) {
    const root = document.getElementById('toast-root');
    if (!root || !msg) return;
    const el = document.createElement('div');
    el.className = 'toast-pill';
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => { el.remove(); }, 2200);
  }

  const ICONS = {
    caret: '<svg class="wg-caret" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    stepCaret: '<svg class="step-caret" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    think: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2C5.2 2.2 3.2 4.2 3.2 6.8C3.2 8.4 4.1 9.8 5.4 10.6V12.2C5.4 12.7 5.8 13.1 6.3 13.1H9.7C10.2 13.1 10.6 12.7 10.6 12.2V10.6C11.9 9.8 12.8 8.4 12.8 6.8C12.8 4.2 10.8 2.2 8 2.2Z" stroke="currentColor" stroke-width="1.4"/><path d="M6.3 14.5H9.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    terminal: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" stroke="currentColor" stroke-width="1.35"/><path d="M4.5 6.2L6.8 8L4.5 9.8M8.3 9.8H11.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    mcp: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.2 3.2V6.4M9.8 3.2V6.4M4.4 6.4H11.6V8.5A3.6 3.6 0 0 1 8 12.1A3.6 3.6 0 0 1 4.4 8.5V6.4ZM8 12.1V14.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    swarm: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="3.5" r="1.8" stroke="currentColor" stroke-width="1.35"/><circle cx="3.5" cy="12" r="1.8" stroke="currentColor" stroke-width="1.35"/><circle cx="12.5" cy="12" r="1.8" stroke="currentColor" stroke-width="1.35"/><path d="M7 5.1L4.5 10.3M9 5.1L11.5 10.3M5.3 12H10.7" stroke="currentColor" stroke-width="1.25"/></svg>',
    edit: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M11.2 2.4L13.6 4.8L5.4 13H3V10.6L11.2 2.4Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>',
    file: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.2H9.4L12.6 5.4V13.8H4V2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M9.4 2.2V5.4H12.6" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>',
    image: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.8" width="12" height="10.4" rx="2" stroke="currentColor" stroke-width="1.35"/><circle cx="5.8" cy="6.2" r="1.1" fill="currentColor"/><path d="M2.6 11.4L6.2 8.2L9 10.6L11 8.8L13.5 11.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    diff: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.2V7.2M6 5.2H10M6 11.4H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><rect x="2.2" y="1.8" width="11.6" height="12.4" rx="2" stroke="currentColor" stroke-width="1.35"/></svg>',
    alert: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M8 6.2V9.2M8 11.2V11.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
    info: '<svg class="step-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.35"/><path d="M8 7.2V11.2M8 4.9V5.1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
    check: '<svg viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 7.3L5.7 10L11 4.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    close: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    prev: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M12.5 4.5L7 10L12.5 15.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    next: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M7.5 4.5L13 10L7.5 15.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    download: '<svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 3.2V11.5M9 11.5L5.8 8.4M9 11.5L12.2 8.4M3.5 14.5H14.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    insertToMain: '<svg class="btw-insert-ico" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.5 3.5V8.5A1.5 1.5 0 0 1 11 10H3.5M3.5 10L6.5 7M3.5 10L6.5 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };

  function sanitizeBtwLabel(sideQuestionId, title) {
    const cleanId = String(sideQuestionId == null ? '' : sideQuestionId).replace(/[\[\])\r\n]/g, '').trim();
    if (!cleanId) return 'Quote';
    const cleanTitle = String(title == null ? '' : title).replace(/[\[\]\r\n]/g, '').trim();
    return 'Side question (conversation ' + cleanId + '): ' + cleanTitle;
  }

  function summarizeBtwToolStep(step) {
    if (!step || typeof step !== 'object') return '';
    const kind = step.kind || 'tool';
    if (kind === 'thinking') return '';
    const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    if (kind === 'explore') {
      if (step.filePath) {
        const base = pathBasename(step.filePath) || stripFileUri(step.filePath);
        const range = clean(step.lineRange);
        return 'Analyzed ' + clean(base) + (range ? ' ' + range : '');
      }
      const label = clean(step.title || step.subtitle);
      return label ? ('Analyzed ' + label) : 'Explored workspace';
    }
    if (kind === 'command') {
      const cmd = clean(step.title || (step.command ? String(step.command).split('\n')[0] : ''));
      return 'Ran command: ' + (cmd || 'command');
    }
    if (kind === 'edit' || kind === 'artifact') {
      const target = clean(step.filePath ? pathBasename(step.filePath) : (step.title || 'file'));
      return (kind === 'artifact' ? 'Updated artifact: ' : 'Edited ') + target;
    }
    if (kind === 'mcp') {
      const label = clean(step.title || step.subtitle);
      return 'Used tool: ' + (label || 'MCP tool');
    }
    if (kind === 'swarm') {
      const label = clean(step.subagentRole || step.title || step.subtitle);
      return 'Used tool: ' + (label || 'subagent');
    }
    const label = clean(step.title || step.subtitle);
    return 'Used tool: ' + (label || 'tool');
  }

  function collectSideQuestionTurnParts(turn) {
    const sections = [];
    if (!turn || typeof turn !== 'object') return { sections, hasAssistant: false, hasTools: false };
    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    let pendingTools = [];
    let hasAssistant = false;
    let hasTools = false;
    const flushTools = () => {
      if (pendingTools.length) {
        sections.push(pendingTools.join('\n'));
        pendingTools = [];
      }
    };
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || !b.type) continue;
      if (b.type === 'workGroup') {
        const steps = Array.isArray(b.steps) ? b.steps : [];
        for (let j = 0; j < steps.length; j++) {
          const line = summarizeBtwToolStep(steps[j]);
          if (line) {
            pendingTools.push(line);
            hasTools = true;
          }
        }
      } else if (b.type === 'assistant') {
        const md = String(b.markdown != null ? b.markdown : (b.text || '')).trim();
        if (md) {
          flushTools();
          sections.push(md);
          hasAssistant = true;
        }
      } else if (b.type === 'error') {
        const errText = [b.title, b.message].filter((x) => x && String(x).trim()).map((x) => String(x).trim()).join(': ');
        if (errText) {
          flushTools();
          sections.push(errText);
        }
      }
    }
    flushTools();
    return { sections, hasAssistant, hasTools };
  }

  function turnHasBtwContent(turn) {
    return collectSideQuestionTurnParts(turn).sections.length > 0;
  }

  function formatSideQuestionTurnForMain(turn) {
    const info = collectSideQuestionTurnParts(turn);
    if (info.sections.length) return info.sections.join('\n\n');
    const fallbackUser = turn && turn.user && String(turn.user.text || '').trim();
    return fallbackUser || '';
  }

  /* ------------------------------------------------------------------------
     Pure Local Syntax Highlighter (Single-pass tokenizer, lossless textContent)
     ------------------------------------------------------------------------ */
  const KW_SETS = {
    js: new Set('abstract,as,async,await,break,case,catch,class,const,continue,debugger,default,delete,do,else,enum,export,extends,finally,for,from,function,get,if,implements,import,in,instanceof,interface,let,new,of,package,private,protected,public,readonly,return,set,static,super,switch,this,throw,try,type,typeof,var,void,while,with,yield'.split(',')),
    py: new Set('and,as,assert,async,await,break,class,continue,def,del,elif,else,except,finally,for,from,global,if,import,in,is,lambda,match,case,nonlocal,not,or,pass,raise,return,try,while,with,yield'.split(',')),
    c: new Set('auto,bool,break,case,catch,char,class,const,constexpr,continue,default,delete,do,double,else,enum,explicit,extern,float,for,friend,goto,if,inline,int,long,mutable,namespace,new,noexcept,nullptr,operator,override,private,protected,public,register,return,short,signed,sizeof,static,struct,switch,template,this,throw,try,typedef,typename,union,unsigned,using,virtual,void,volatile,while,include,define,ifdef,ifndef,endif,pragma'.split(',')),
    sh: new Set('if,then,else,elif,fi,for,in,do,done,while,until,case,esac,function,return,local,export,readonly,unset,set,shift,exit,echo,printf,cd,ls,cat,grep,rg,awk,sed,find,curl,git,node,npm,python,python3,sudo,true,false'.split(',')),
    sql: new Set('select,from,where,join,left,right,inner,outer,on,group,by,order,asc,desc,limit,offset,insert,into,values,update,set,delete,create,table,index,view,alter,drop,as,and,or,not,null,is,in,like,between,union,all,distinct,having,case,when,then,else,end,primary,key,foreign,references,default,exists'.split(',')),
    go: new Set('break,case,chan,const,continue,default,defer,else,fallthrough,for,func,go,goto,if,import,interface,map,package,range,return,select,struct,switch,type,var'.split(',')),
    rs: new Set('as,async,await,break,const,continue,crate,dyn,else,enum,extern,fn,for,if,impl,in,let,loop,match,mod,move,mut,pub,ref,return,self,Self,static,struct,super,trait,type,unsafe,use,where,while'.split(','))
  };
  const BUILTINS = new Set('true,false,null,undefined,None,True,False,NaN,Infinity,String,Number,Boolean,Array,Object,Map,Set,Promise,Error,Date,RegExp,JSON,Math,console,window,document,int8_t,int16_t,int32_t,int64_t,uint8_t,uint16_t,uint32_t,uint64_t,size_t,std,string,vector,u8,u16,u32,u64,i8,i16,i32,i64,usize,isize,f32,f64,Option,Result,Vec,Box,Arc,Rc,error,byte,rune,any'.split(','));

  function normLang(raw) {
    const l = String(raw || '').trim().toLowerCase();
    if (/^(js|jsx|mjs|cjs|javascript|ts|tsx|typescript)$/.test(l)) return 'js';
    if (/^(py|python|python3)$/.test(l)) return 'py';
    if (/^(c|h|cpp|cc|cxx|hpp|hh|c\+\+|java|cs|csharp)$/.test(l)) return 'c';
    if (/^(sh|bash|zsh|shell|ps1|powershell|cmd)$/.test(l)) return 'sh';
    if (/^(json|jsonc)$/.test(l)) return 'json';
    if (/^(css|scss|less)$/.test(l)) return 'css';
    if (/^(sql|sqlite|postgres|mysql)$/.test(l)) return 'sql';
    if (/^(go|golang)$/.test(l)) return 'go';
    if (/^(rs|rust)$/.test(l)) return 'rs';
    if (/^(html|xml|svg)$/.test(l)) return 'html';
    if (/^(yaml|yml)$/.test(l)) return 'yaml';
    if (/^(diff|patch)$/.test(l)) return 'diff';
    return '';
  }

  function highlightCode(code, rawLang) {
    const src = String(code == null ? '' : code);
    const lang = normLang(rawLang);
    if (!lang || src.length > 60000) return escapeHtml(src);

    if (lang === 'diff') {
      return src.split('\n').map((line) => {
        const esc = escapeHtml(line);
        if (/^@@/.test(line)) return '<span class="tok-keyword">' + esc + '</span>';
        if (/^\+(?!\+\+)/.test(line)) return '<span class="tok-string">' + esc + '</span>';
        if (/^-(?!--)/.test(line)) return '<span class="tok-number">' + esc + '</span>';
        if (/^(diff |index |---|\+\+\+)/.test(line)) return '<span class="tok-comment">' + esc + '</span>';
        return esc;
      }).join('\n');
    }

    if (lang === 'json') {
      const re = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
      let out = '', last = 0, m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) out += escapeHtml(src.slice(last, m.index));
        if (m[1] && m[2]) out += '<span class="tok-prop">' + escapeHtml(m[1]) + '</span>' + escapeHtml(m[2]);
        else if (m[1]) out += '<span class="tok-string">' + escapeHtml(m[1]) + '</span>';
        else if (m[3]) out += '<span class="tok-keyword">' + escapeHtml(m[3]) + '</span>';
        else out += '<span class="tok-number">' + escapeHtml(m[4]) + '</span>';
        last = re.lastIndex;
      }
      return out + escapeHtml(src.slice(last));
    }

    if (lang === 'css') {
      const re = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|s|ms|deg)?\b)|(@[a-zA-Z-]+|--[a-zA-Z0-9-]+)|([a-z-]+)(?=\s*:)/g;
      let out = '', last = 0, m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) out += escapeHtml(src.slice(last, m.index));
        const cls = m[1] ? 'tok-comment' : m[2] ? 'tok-string' : m[3] ? 'tok-number' : m[4] ? 'tok-keyword' : 'tok-prop';
        out += '<span class="' + cls + '">' + escapeHtml(m[0]) + '</span>';
        last = re.lastIndex;
      }
      return out + escapeHtml(src.slice(last));
    }

    if (lang === 'html') {
      const re = /(<!--[\s\S]*?-->)|(<\/?[a-zA-Z][\w:-]*)|(\s+[a-zA-Z_:][\w:.-]*)(=)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
      let out = '', last = 0, m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) out += escapeHtml(src.slice(last, m.index));
        if (m[1]) out += '<span class="tok-comment">' + escapeHtml(m[1]) + '</span>';
        else if (m[2]) out += '<span class="tok-keyword">' + escapeHtml(m[2]) + '</span>';
        else if (m[3]) out += '<span class="tok-prop">' + escapeHtml(m[3]) + '</span>' + escapeHtml(m[4]);
        else out += '<span class="tok-string">' + escapeHtml(m[5]) + '</span>';
        last = re.lastIndex;
      }
      return out + escapeHtml(src.slice(last));
    }

    if (lang === 'yaml') {
      const re = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(^[\t ]*[a-zA-Z0-9_.-]+)(?=\s*:)|(\b(?:true|false|null|yes|no)\b|\b\d+(?:\.\d+)?\b)/gm;
      let out = '', last = 0, m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) out += escapeHtml(src.slice(last, m.index));
        const cls = m[1] ? 'tok-comment' : m[2] ? 'tok-string' : m[3] ? 'tok-prop' : 'tok-number';
        out += '<span class="' + cls + '">' + escapeHtml(m[0]) + '</span>';
        last = re.lastIndex;
      }
      return out + escapeHtml(src.slice(last));
    }

    const kws = KW_SETS[lang] || KW_SETS.js;
    const isHashComment = (lang === 'py' || lang === 'sh');
    const isSql = (lang === 'sql');
    const re = isHashComment
      ? /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\$[A-Za-z_]\w*|\$\{[^}]+\})|(\b[A-Za-z_]\w*\b)(?=\s*\()|(\b[A-Za-z_]\w*\b)/g
      : isSql
      ? /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*'|"(?:\\.|[^"\\])*")|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[uUlLfF]*\b)|(#[a-zA-Z_]\w*)|(\b[A-Za-z_]\w*\b)(?=\s*\()|(\b[A-Za-z_]\w*\b)/g;

    let out = '', last = 0, m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out += escapeHtml(src.slice(last, m.index));
      const tok = m[0];
      if (m[1]) out += '<span class="tok-comment">' + escapeHtml(tok) + '</span>';
      else if (m[2]) out += '<span class="tok-string">' + escapeHtml(tok) + '</span>';
      else if (m[3]) out += '<span class="tok-number">' + escapeHtml(tok) + '</span>';
      else if (!isSql && m[4]) out += '<span class="tok-prop">' + escapeHtml(tok) + '</span>';
      else if (!isSql && m[5]) {
        const cls = kws.has(tok) ? 'tok-keyword' : 'tok-fn';
        out += '<span class="' + cls + '">' + escapeHtml(tok) + '</span>';
      } else {
        const key = isSql ? tok.toLowerCase() : tok;
        if (kws.has(key)) out += '<span class="tok-keyword">' + escapeHtml(tok) + '</span>';
        else if (BUILTINS.has(tok) || (!isSql && /^[A-Z][A-Za-z0-9_]+$/.test(tok))) out += '<span class="tok-type">' + escapeHtml(tok) + '</span>';
        else out += escapeHtml(tok);
      }
      last = re.lastIndex;
    }
    return out + escapeHtml(src.slice(last));
  }

  /* ------------------------------------------------------------------------
     XSS-Safe Editorial Markdown Engine
     ------------------------------------------------------------------------ */
  function prefixApiUrl(url, basePath) {
    if (!url) return '';
    const u = String(url);
    const bp = String(basePath || '').replace(/\/+$/, '');
    if (!bp) return u;
    if (u === bp || u.startsWith(bp + '/') || u.startsWith(bp + '?')) return u;
    if (/^\/(api|media|assets)\//i.test(u)) return bp + u;
    return u;
  }

  function isLocalRef(href, opts) {
    if (!href) return false;
    const h = String(href).trim();
    const bp = opts && opts.basePath ? String(opts.basePath).replace(/\/+$/, '') : '';
    if (bp && (h.startsWith(bp + '/api/') || h.startsWith(bp + '/media/') || h.startsWith(bp + '/assets/'))) return false;
    if (/^file:\/\//i.test(h)) return true;
    if (/^[A-Za-z]:[\\/]/.test(h)) return true;
    if (/^\//.test(h) && !/^\/(api|media|assets)\//i.test(h)) return true;
    if (opts && opts.docDir && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(h)) return true;
    return false;
  }

  function isSafeHref(href, opts) {
    const h = String(href || '').trim();
    if (/^(https?:|mailto:|#)/i.test(h)) return true;
    if (/^\/(api|media|assets)\//i.test(h)) return true;
    const bp = opts && opts.basePath ? String(opts.basePath).replace(/\/+$/, '') : '';
    if (bp && (h.startsWith(bp + '/api/') || h.startsWith(bp + '/media/') || h.startsWith(bp + '/assets/'))) return true;
    return false;
  }

  function renderLocalFileOrImage(label, href, asImage, opts) {
    const hashIdx = href.indexOf('#');
    const rawNoHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const lineAnchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
    const docDir = opts && opts.docDir ? String(opts.docDir) : '';
    const isAbsLocal = /^file:\/\//i.test(rawNoHash) || /^[A-Za-z]:[\\/]/.test(rawNoHash) || /^\//.test(rawNoHash);
    const cleanPath = (!isAbsLocal && docDir)
      ? (resolveRelativeDocPath(rawNoHash, docDir) || stripFileUri(rawNoHash))
      : stripFileUri(rawNoHash);
    const name = label || pathBasename(cleanPath) || cleanPath;
    const ext = pathExt(cleanPath);
    const resolved = lookupResolved(opts && opts.resolvedFiles, cleanPath) || lookupResolved(opts && opts.resolvedFiles, rawNoHash);
    const wantsImg = asImage || (opts && opts.inlineImages !== false && isImagePath(cleanPath));
    const basePath = opts && opts.basePath;

    if (wantsImg) {
      if (resolved && resolved.ok && resolved.file && resolved.file.downloadUrl) {
        const url = escapeHtml(prefixApiUrl(resolved.file.downloadUrl, basePath));
        const rawCaption = String(label || '').trim();
        const fileName = String(resolved.file.name || pathBasename(cleanPath) || '').trim();
        const displayTitle = rawCaption || fileName || name;
        const title = escapeHtml(displayTitle);
        const capHtml = (rawCaption && rawCaption !== fileName)
          ? '<span class="md-img-caption">' + escapeHtml(rawCaption) + '</span>'
          : '';
        return '<span class="md-inline-img-wrap">' +
          '<img class="md-inline-img" src="' + url + '" alt="' + title + '" loading="lazy" data-lightbox-src="' + url + '" data-lightbox-title="' + title + '">' +
          capHtml +
          '</span>';
      }
      if (resolved && (resolved.missing || resolved.ok === false)) {
        const reason = escapeHtml(resolved.unavailableReason || '图片文件不可访问或已清理');
        return '<span class="file-missing-note" title="' + reason + '">' + ICONS.image + '<span>' + escapeHtml(name) + ' · ' + reason + '</span></span>';
      }
      return '<span class="md-img-placeholder" data-resolve-path="' + escapeHtml(cleanPath) + '" data-resolve-kind="image" data-label="' + escapeHtml(name) + '">' +
        ICONS.image + '<span>正在解析本地图片：' + escapeHtml(name) + '</span></span>';
    }

    const lineTag = lineAnchor ? '<span class="file-chip-line">#' + escapeHtml(lineAnchor) + '</span>' : '';
    const lineAttr = lineAnchor ? ' data-line-anchor="' + escapeHtml(lineAnchor) + '"' : '';
    const extTag = ext ? '<span class="ext-badge" data-ext="' + escapeHtml(ext) + '">' + escapeHtml(ext.slice(0, 4)) + '</span>' : '';
    const previewKind = getPreviewableKind((resolved && resolved.file && resolved.file.name) || cleanPath, resolved && resolved.file && resolved.file.mime);
    if (resolved && resolved.ok && resolved.file && resolved.file.downloadUrl) {
      const dlUrl = escapeHtml(prefixApiUrl(resolved.file.downloadUrl, basePath));
      const dlName = escapeHtml(resolved.file.name || name);
      if (previewKind) {
        const sizeAttr = resolved.file.size != null ? ' data-file-size="' + escapeHtml(String(resolved.file.size)) + '"' : '';
        const pvUrl = resolved.file.previewUrl ? escapeHtml(prefixApiUrl(resolved.file.previewUrl, basePath)) : '';
        const pvAttr = pvUrl ? ' data-preview-url="' + pvUrl + '"' : '';
        return '<a class="file-chip is-resolved is-previewable" href="' + (pvUrl || dlUrl) + '" data-preview-kind="' + escapeHtml(previewKind) + '" data-file-url="' + dlUrl + '"' + pvAttr + ' data-file-name="' + dlName + '"' + sizeAttr + lineAttr + ' data-resolve-path="' + escapeHtml(cleanPath) + '" title="点击在线预览：' + escapeHtml(cleanPath) + '">' +
          extTag + '<span>' + escapeHtml(name) + '</span>' + lineTag + '</a>';
      }
      return '<a class="file-chip" href="' + dlUrl + '" target="_blank" rel="noopener noreferrer" download="' + dlName + '" data-resolve-path="' + escapeHtml(cleanPath) + '" title="' + escapeHtml(cleanPath) + '">' +
        extTag + '<span>' + escapeHtml(name) + '</span>' + lineTag + '</a>';
    }
    if (resolved && (resolved.missing || resolved.ok === false)) {
      const reason = escapeHtml(resolved.unavailableReason || '文件不存在或已清理');
      return '<span class="file-chip is-missing" data-resolve-path="' + escapeHtml(cleanPath) + '" title="' + reason + '">' +
        extTag + '<span>' + escapeHtml(name) + '</span>' + lineTag + '</span>';
    }
    const previewAttr = previewKind ? ' data-preview-kind="' + escapeHtml(previewKind) + '"' : '';
    return '<span class="file-chip' + (previewKind ? ' is-previewable' : '') + '"' + previewAttr + lineAttr + ' data-resolve-path="' + escapeHtml(cleanPath) + '" title="' + escapeHtml(cleanPath) + '">' +
      extTag + '<span>' + escapeHtml(name) + '</span>' + lineTag + '</span>';
  }

  function renderInline(raw, opts) {
    const tokens = [];
    const stash = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return '\x00T' + idx + '\x00';
    };

    let s = String(raw == null ? '' : raw);
    // 1. Protect inline code spans first
    s = s.replace(/(`+)([^`]+?)\1/g, (_, _ticks, inner) => {
      return stash('<code class="md-inline-code">' + escapeHtml(inner.trim()) + '</code>');
    });

    // 2. Markdown images ![alt](src) — 支持 alt 中包含单层方括号（如 [PASS 9.2/10] / [?]）
    s = s.replace(/!\[((?:[^\[\]]|\[[^\]]*\])*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt, src) => {
      if (isLocalRef(src, opts)) return stash(renderLocalFileOrImage(alt, src, true, opts));
      const bp = opts && opts.basePath ? String(opts.basePath).replace(/\/+$/, '') : '';
      const isPrefixedApi = bp && (src.startsWith(bp + '/api/') || src.startsWith(bp + '/media/'));
      if (/^(\/(?:api|media)\/|data:image\/)/i.test(src) || isPrefixedApi) {
        const resolvedSrc = /^data:image\//i.test(src) ? src : prefixApiUrl(src, bp);
        const u = escapeHtml(resolvedSrc);
        const rawCap = String(alt || '').trim();
        const t = escapeHtml(rawCap || pathBasename(src) || '图片');
        const capHtml = rawCap ? '<span class="md-img-caption">' + escapeHtml(rawCap) + '</span>' : '';
        return stash('<span class="md-inline-img-wrap"><img class="md-inline-img" src="' + u + '" alt="' + t + '" loading="lazy" data-lightbox-src="' + u + '" data-lightbox-title="' + t + '">' + capHtml + '</span>');
      }
      return stash('<span class="file-missing-note">' + ICONS.image + '<span>' + escapeHtml(alt || src) + '</span></span>');
    });

    // 3. Markdown links [label](href) — 同样兼容嵌套单层方括号
    s = s.replace(/\[((?:[^\[\]]|\[[^\]]*\])+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label, href) => {
      if (/^sidecar:\/\/swarm\/swarm_board(?:\/|\?|$)/i.test(href)) {
        let tab = '';
        const qIdx = href.indexOf('?');
        if (qIdx >= 0) {
          try {
            const sp = new URLSearchParams(href.slice(qIdx + 1).replace(/#.*$/, ''));
            const rawTab = String(sp.get('tab') || '').trim().toLowerCase();
            if (/^[a-z0-9_-]{1,24}$/.test(rawTab)) tab = rawTab;
          } catch (_) {}
        }
        const cleanLabel = String(label || '').replace(/^\s*🐝\s*/, '') || label;
        return stash(
          '<button type="button" class="swarm-link-pill" data-open-swarm="1" data-swarm-tab="' + escapeHtml(tab) + '">' +
            '<span class="swarm-link-ico" aria-hidden="true">🐝</span>' +
            '<span>' + escapeHtml(cleanLabel) + '</span>' +
          '</button>'
        );
      }
      if (isLocalRef(href, opts)) return stash(renderLocalFileOrImage(label, href, false, opts));
      if (isSafeHref(href, opts)) {
        const resolvedHref = prefixApiUrl(href, opts && opts.basePath);
        return stash('<a class="md-link" href="' + escapeHtml(resolvedHref) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(label) + '</a>');
      }
      return stash(escapeHtml(label));
    });

    // 3.5 Safe inline HTML line breaks (<br>, <br/>, <br />) — 仅放行无属性换行标签，其余 HTML 全部转义
    s = s.replace(/<br\s*\/?>/gi, () => stash('<br>'));

    // 4. Escape remaining raw HTML completely
    s = escapeHtml(s);

    // 5. Bold / Italic / Strikethrough / Auto-link bare URLs
    s = s.replace(/\*\*\*([^\s*][\s\S]*?[^\s*]|[^\s*])\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^\s*][\s\S]*?[^\s*]|[^\s*])\*\*/g, '<strong>$1</strong>');
    s = s.replace(/~~([^\s~][\s\S]*?[^\s~]|[^\s~])~~/g, '<del>$1</del>');
    s = s.replace(/(^|[^\\*])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[\s(\x00])(https?:\/\/[^\s<>"')\x00]+)/g, '$1<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$2</a>');

    // 6. Restore protected tokens
    return s.replace(/\x00T(\d+)\x00/g, (_, idx) => tokens[Number(idx)] || '');
  }

  function parseTableCells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '', esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (esc) { cur += ch; esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '|') { cells.push(cur.trim()); cur = ''; } else { cur += ch; }
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableSep(line) {
    if (!line || line.indexOf('|') < 0) return false;
    const cells = parseTableCells(line);
    return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function renderCodeFence(lang, codeLines) {
    const rawCode = codeLines.join('\n');
    const safeLang = escapeHtml((lang || 'text').trim());
    const highlighted = highlightCode(rawCode, lang);
    return '<div class="md-code-block">' +
      '<div class="md-code-head">' +
        '<span class="md-code-lang">' + safeLang + '</span>' +
        '<button type="button" class="mini-btn" data-action="copy-code">复制</button>' +
      '</div>' +
      '<pre class="md-code-pre"><code>' + highlighted + '</code></pre>' +
    '</div>';
  }

  const CALLOUT_META = {
    NOTE: { cls: 'callout-note', label: 'NOTE', icon: ICONS.info },
    TIP: { cls: 'callout-tip', label: 'TIP', icon: ICONS.think },
    IMPORTANT: { cls: 'callout-important', label: 'IMPORTANT', icon: ICONS.info },
    WARNING: { cls: 'callout-warning', label: 'WARNING', icon: ICONS.alert },
    CAUTION: { cls: 'callout-caution', label: 'CAUTION', icon: ICONS.alert }
  };

  function renderListBlock(lines, startIdx, opts) {
    const stack = [];
    const out = [];
    let i = startIdx;

    function closeToIndent(targetIndent, tag) {
      while (stack.length > 0 && stack[stack.length - 1].indent > targetIndent) {
        out.push('</li></' + stack.pop().tag + '>');
      }
      if (stack.length > 0 && stack[stack.length - 1].indent === targetIndent && stack[stack.length - 1].tag !== tag) {
        out.push('</li></' + stack.pop().tag + '>');
      }
    }

    while (i < lines.length) {
      const line = lines[i];
      const m = line.match(/^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/);
      if (!m) break;
      const indent = m[1].replace(/\t/g, '  ').length;
      const tag = m[2] ? 'ul' : 'ol';
      let content = m[4];
      const taskMatch = tag === 'ul' ? content.match(/^\[([ xX])\]\s*(.*)$/) : null;
      const isTask = Boolean(taskMatch);

      if (stack.length === 0) {
        stack.push({ indent, tag });
        out.push(isTask ? '<ul class="md-task-list">' : '<' + tag + '>');
      } else {
        const top = stack[stack.length - 1];
        if (indent > top.indent) {
          stack.push({ indent, tag });
          out.push(isTask ? '<ul class="md-task-list">' : '<' + tag + '>');
        } else {
          closeToIndent(indent, tag);
          if (stack.length === 0) {
            stack.push({ indent, tag });
            out.push(isTask ? '<ul class="md-task-list">' : '<' + tag + '>');
          } else {
            out.push('</li>');
          }
        }
      }

      if (isTask) {
        const checked = taskMatch[1].toLowerCase() === 'x';
        out.push('<li class="md-task-item"><span class="md-task-box' + (checked ? ' is-checked' : '') + '">' +
          (checked ? ICONS.check : '') + '</span><span>' + renderInline(taskMatch[2], opts) + '</span>');
      } else {
        out.push('<li>' + renderInline(content, opts));
      }
      i++;
    }

    while (stack.length > 0) {
      out.push('</li></' + stack.pop().tag + '>');
    }
    return { html: out.join(''), nextIndex: i };
  }

  function renderCarouselBlock(codeLines, opts) {
    const raw = (Array.isArray(codeLines) ? codeLines : []).join('\n');
    const slides = raw
      .split(/^\s*<!--\s*slide\s*-->\s*$/mi)
      .map(part => part.trim())
      .filter(Boolean);
    if (!slides.length) return '';
    const count = slides.length;
    const slidesHtml = slides.map((slideMd, idx) =>
      '<div class="md-carousel-slide" data-slide-idx="' + idx + '">' +
        renderMarkdown(slideMd, opts) +
      '</div>'
    ).join('');
    if (count === 1) {
      return '<div class="md-carousel is-single" data-carousel-count="1">' +
        '<div class="md-carousel-track">' + slidesHtml + '</div>' +
      '</div>';
    }
    const dotsHtml = slides.map((_, idx) =>
      '<button type="button" class="md-carousel-dot' + (idx === 0 ? ' is-active' : '') + '" data-carousel-dot="' + idx + '" aria-label="第 ' + (idx + 1) + ' 张"></button>'
    ).join('');
    return '<div class="md-carousel" data-carousel-count="' + count + '" data-carousel-idx="0">' +
      '<div class="md-carousel-head">' +
        '<span class="md-carousel-counter" data-carousel-counter>1 / ' + count + '</span>' +
        '<div class="md-carousel-nav">' +
          '<button type="button" class="md-carousel-btn" data-carousel-nav="prev" aria-label="上一张" disabled>‹ 上一张</button>' +
          '<button type="button" class="md-carousel-btn" data-carousel-nav="next" aria-label="下一张">下一张 ›</button>' +
        '</div>' +
      '</div>' +
      '<div class="md-carousel-track" data-carousel-track>' + slidesHtml + '</div>' +
      '<div class="md-carousel-dots">' + dotsHtml + '</div>' +
    '</div>';
  }

  function renderMarkdown(md, opts) {
    if (!md) return '';
    const text = String(md).replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const html = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Blank line
      if (/^\s*$/.test(line)) { i++; continue; }

      // Fenced code block (``` or ~~~, 3+ chars)
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*).*$/);
      if (fenceMatch) {
        const fenceChar = fenceMatch[1][0];
        const fenceLen = fenceMatch[1].length;
        const lang = fenceMatch[2] || '';
        const closeRe = new RegExp('^\\s*' + fenceChar + '{' + fenceLen + ',}\\s*$');
        const codeLines = [];
        i++;
        while (i < lines.length && !closeRe.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        if (lang.toLowerCase() === 'carousel') {
          html.push(renderCarouselBlock(codeLines, opts));
        } else {
          html.push(renderCodeFence(lang, codeLines));
        }
        continue;
      }

      // Headings H1-H6
      const hMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
      if (hMatch) {
        const lvl = hMatch[1].length;
        html.push('<h' + lvl + '>' + renderInline(hMatch[2], opts) + '</h' + lvl + '>');
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        html.push('<hr>');
        i++;
        continue;
      }

      // Blockquote & GitHub Callout
      if (/^\s*>/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const calloutMatch = qLines[0] && qLines[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (calloutMatch) {
          const key = calloutMatch[1].toUpperCase();
          const meta = CALLOUT_META[key] || CALLOUT_META.NOTE;
          const rest = (calloutMatch[2] ? [calloutMatch[2]] : []).concat(qLines.slice(1)).join('\n');
          html.push('<div class="md-callout ' + meta.cls + '">' +
            '<div class="md-callout-head">' + meta.icon + '<span>' + meta.label + '</span></div>' +
            '<div class="md-callout-body">' + renderMarkdown(rest, opts) + '</div>' +
          '</div>');
        } else {
          html.push('<blockquote class="md-quote">' + renderMarkdown(qLines.join('\n'), opts) + '</blockquote>');
        }
        continue;
      }

      // GFM Pipe Table
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = parseTableCells(line);
        const aligns = parseTableCells(lines[i + 1]).map((c) => {
          const left = c.startsWith(':'), right = c.endsWith(':');
          return left && right ? 'center' : right ? 'right' : 'left';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() !== '' && lines[i].indexOf('|') >= 0) {
          rows.push(parseTableCells(lines[i]));
          i++;
        }
        let tbl = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        for (let c = 0; c < headers.length; c++) {
          tbl += '<th style="text-align:' + (aligns[c] || 'left') + '">' + renderInline(headers[c], opts) + '</th>';
        }
        tbl += '</tr></thead><tbody>';
        for (let r = 0; r < rows.length; r++) {
          tbl += '<tr>';
          for (let c = 0; c < headers.length; c++) {
            tbl += '<td style="text-align:' + (aligns[c] || 'left') + '">' + renderInline(rows[r][c] || '', opts) + '</td>';
          }
          tbl += '</tr>';
        }
        tbl += '</tbody></table></div>';
        html.push(tbl);
        continue;
      }

      // Lists (nested + task lists)
      if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
        const res = renderListBlock(lines, i, opts);
        html.push(res.html);
        i = res.nextIndex;
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        !/^\s*$/.test(lines[i]) &&
        !/^\s*(?:`{3,}|~{3,}|#{1,6}\s|>|[-*+]\s|\d+\.\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i]) &&
        !(lines[i].indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i++;
      }
      if (pLines.length) {
        html.push('<p>' + pLines.map((pl) => renderInline(pl, opts)).join('<br>') + '</p>');
      } else {
        i++;
      }
    }
    return html.join('');
  }

  /* ------------------------------------------------------------------------
     Unified Diff Table Builder (accurate old/new line numbers)
     ------------------------------------------------------------------------ */
  function buildDiffTableHtml(diffText) {
    const raw = String(diffText || '').replace(/\r\n?/g, '\n');
    if (!raw.trim()) {
      return '<div class="insp-empty">暂无 Diff 明细内容</div>';
    }
    const lines = raw.split('\n');
    const hasHunkHeader = lines.some((l) => /^@@\s+-\d+/.test(l));
    let oldLn = hasHunkHeader ? 0 : 1;
    let newLn = hasHunkHeader ? 0 : 1;
    const rows = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hunk = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
      if (hunk) {
        oldLn = Number(hunk[1]);
        newLn = Number(hunk[2]);
        rows.push('<tr class="diff-line is-hunk"><td class="diff-ln">…</td><td class="diff-ln">…</td><td class="diff-sign">@@</td><td class="diff-code">' + escapeHtml(line) + '</td></tr>');
        continue;
      }
      if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|\\ No newline)/.test(line)) {
        rows.push('<tr class="diff-line is-meta"><td class="diff-ln"></td><td class="diff-ln"></td><td class="diff-sign"></td><td class="diff-code">' + escapeHtml(line) + '</td></tr>');
        continue;
      }
      if (line.startsWith('+')) {
        const curNew = newLn > 0 ? newLn++ : '';
        rows.push('<tr class="diff-line is-add"><td class="diff-ln"></td><td class="diff-ln">' + curNew + '</td><td class="diff-sign">+</td><td class="diff-code">' + escapeHtml(line.slice(1)) + '</td></tr>');
      } else if (line.startsWith('-')) {
        const curOld = oldLn > 0 ? oldLn++ : '';
        rows.push('<tr class="diff-line is-del"><td class="diff-ln">' + curOld + '</td><td class="diff-ln"></td><td class="diff-sign">-</td><td class="diff-code">' + escapeHtml(line.slice(1)) + '</td></tr>');
      } else {
        const curOld = oldLn > 0 ? oldLn++ : '';
        const curNew = newLn > 0 ? newLn++ : '';
        const body = line.startsWith(' ') ? line.slice(1) : line;
        rows.push('<tr class="diff-line"><td class="diff-ln">' + curOld + '</td><td class="diff-ln">' + curNew + '</td><td class="diff-sign"> </td><td class="diff-code">' + escapeHtml(body) + '</td></tr>');
      }
    }
    return '<table class="diff-table"><tbody>' + rows.join('') + '</tbody></table>';
  }

  function formatCompactJson(val) {
    if (val == null) return '';
    if (typeof val === 'string') {
      const t = val.trim();
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try { return JSON.stringify(JSON.parse(t), null, 2); } catch (_) { return val; }
      }
      return val;
    }
    try { return JSON.stringify(val, null, 2); } catch (_) { return String(val); }
  }

  function syncCarouselUi(carousel, idx) {
    if (!carousel) return;
    const count = Number(carousel.getAttribute('data-carousel-count') || 0);
    if (count <= 1) return;
    const clamped = Math.min(Math.max(0, Number(idx) || 0), count - 1);
    carousel.setAttribute('data-carousel-idx', String(clamped));
    const counter = carousel.querySelector('[data-carousel-counter]');
    if (counter) counter.textContent = (clamped + 1) + ' / ' + count;
    const prev = carousel.querySelector('[data-carousel-nav="prev"]');
    const next = carousel.querySelector('[data-carousel-nav="next"]');
    if (prev) prev.disabled = clamped <= 0;
    if (next) next.disabled = clamped >= count - 1;
    carousel.querySelectorAll('[data-carousel-dot]').forEach((dot) => {
      dot.classList.toggle('is-active', Number(dot.getAttribute('data-carousel-dot')) === clamped);
    });
  }

  function wireMarkdownInteractions(container, ctx) {
    if (!container) return;
    container.querySelectorAll('.md-carousel[data-carousel-count]').forEach((carousel) => {
      const track = carousel.querySelector('[data-carousel-track]');
      if (!track || track._carouselScrollWired) return;
      track._carouselScrollWired = true;
      let raf = 0;
      track.addEventListener('scroll', () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const w = track.clientWidth || 1;
          const idx = Math.round(track.scrollLeft / w);
          syncCarouselUi(carousel, idx);
        });
      }, { passive: true });
    });
    container.addEventListener('click', (e) => {
      const navBtn = e.target.closest('[data-carousel-nav]');
      if (navBtn) {
        const carousel = navBtn.closest('.md-carousel');
        const track = carousel && carousel.querySelector('[data-carousel-track]');
        if (carousel && track) {
          const cur = Number(carousel.getAttribute('data-carousel-idx') || 0);
          const count = Number(carousel.getAttribute('data-carousel-count') || 1);
          const dir = navBtn.getAttribute('data-carousel-nav') === 'prev' ? -1 : 1;
          const nextIdx = Math.min(Math.max(0, cur + dir), count - 1);
          syncCarouselUi(carousel, nextIdx);
          track.scrollTo({ left: nextIdx * track.clientWidth, behavior: 'smooth' });
        }
        return;
      }
      const dotBtn = e.target.closest('[data-carousel-dot]');
      if (dotBtn) {
        const carousel = dotBtn.closest('.md-carousel');
        const track = carousel && carousel.querySelector('[data-carousel-track]');
        if (carousel && track) {
          const idx = Number(dotBtn.getAttribute('data-carousel-dot') || 0);
          syncCarouselUi(carousel, idx);
          track.scrollTo({ left: idx * track.clientWidth, behavior: 'smooth' });
        }
        return;
      }
      const copyBtn = e.target.closest('[data-action="copy-code"]');
      if (copyBtn) {
        const block = copyBtn.closest('.md-code-block');
        const codeEl = block && block.querySelector('pre code');
        if (codeEl) {
          copyText(codeEl.textContent || '').then(() => flashCopyButton(copyBtn, '已复制'));
        }
        return;
      }
      const img = e.target.closest('.md-inline-img');
      if (img) {
        const allImgs = Array.from(container.querySelectorAll('.md-inline-img'));
        const list = allImgs.map((el) => ({
          fullUrl: el.getAttribute('data-lightbox-src') || el.src,
          name: el.getAttribute('data-lightbox-title') || el.alt || '图片'
        }));
        const idx = Math.max(0, allImgs.indexOf(img));
        const openFn = (ctx && ctx.onOpenLightbox) || openLightbox;
        openFn(list, idx);
      }
    });
  }

  function openTextModal(title, content, isTerminal) {
    const root = document.getElementById('modal-root');
    if (!root) return;
    const bd = document.createElement('div');
    bd.className = 'modal-backdrop';
    bd.innerHTML =
      '<div class="diff-modal" style="height:min(82vh,740px);width:min(960px,100%)">' +
        '<div class="diff-modal-head">' +
          '<div class="diff-modal-title">' + escapeHtml(title || '详细输出') + '</div>' +
          '<div style="display:flex;align-items:center;gap:8px">' +
            '<button type="button" class="mini-btn" data-act="copy">复制全部</button>' +
            '<button type="button" class="icon-btn" data-act="close" aria-label="关闭">' + ICONS.close + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="diff-pane-scroll" style="background:' + (isTerminal ? 'var(--bg-terminal)' : 'var(--bg-code)') + '">' +
          '<pre class="' + (isTerminal ? 'step-terminal-out' : 'step-pre') + '" style="max-height:none">' + escapeHtml(content || '') + '</pre>' +
        '</div>' +
      '</div>';
    const close = () => { document.removeEventListener('keydown', onKey); bd.remove(); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    bd.addEventListener('click', (ev) => {
      if (ev.target === bd || ev.target.closest('[data-act="close"]')) { close(); return; }
      const cbtn = ev.target.closest('[data-act="copy"]');
      if (cbtn) copyText(content || '').then(() => flashCopyButton(cbtn, '已复制'));
    });
    root.appendChild(bd);
  }

  const WG_SYNC_LIMIT = 60;
  const WG_FRAME_CHUNK = 50;
  const LONG_LINE_THRESHOLD = 400;
  const LONG_LINE_PREVIEW = 200;

  function pickAttThumb(att) {
    if (!att || typeof att !== 'object') return '';
    return att.thumbUrl || att.fullUrl || att.url || att.downloadUrl || att.src || '';
  }

  function pickAttFull(att) {
    if (!att || typeof att !== 'object') return '';
    return att.fullUrl || att.url || att.downloadUrl || att.src || att.thumbUrl || '';
  }

  function scheduleFrame(fn) {
    if (typeof global.requestAnimationFrame === 'function') {
      return { kind: 'raf', id: global.requestAnimationFrame(fn) };
    }
    return { kind: 'timer', id: setTimeout(fn, 0) };
  }

  function cancelFrame(handle) {
    if (!handle) return;
    if (handle.kind === 'raf' && typeof global.cancelAnimationFrame === 'function') {
      global.cancelAnimationFrame(handle.id);
    } else if (handle.kind === 'timer') {
      clearTimeout(handle.id);
    }
  }

  function sliceLongText(raw, showAll) {
    const str = String(raw == null ? '' : raw);
    if (!str || showAll) return { text: str, truncated: false, totalLines: 0 };
    const lines = str.split('\n');
    if (lines.length <= LONG_LINE_THRESHOLD) {
      return { text: str, truncated: false, totalLines: lines.length };
    }
    return {
      text: lines.slice(0, LONG_LINE_PREVIEW).join('\n'),
      truncated: true,
      totalLines: lines.length
    };
  }

  function mergeStepDetail(step, rawRes) {
    const full = (rawRes && rawRes.step && typeof rawRes.step === 'object') ? rawRes.step : rawRes;
    if (!full || typeof full !== 'object') return false;
    if (full.output != null && (full.output !== '' || !step.output)) step.output = full.output;
    const loadedDiff = full.diff != null ? full.diff : full.unifiedDiff;
    if (loadedDiff != null && (loadedDiff !== '' || !step.diff)) step.diff = loadedDiff;
    if (full.command != null && (full.command !== '' || !step.command)) step.command = full.command;
    if (full.input != null && (full.input !== '' || !step.input)) step.input = full.input;
    if (step.kind === 'thinking' && full.thinking) step.output = full.thinking;
    if (full.filePath && !step.filePath) step.filePath = full.filePath;
    if (full.added != null && !step.additions) step.additions = Number(full.added);
    else if (full.additions != null && !step.additions) step.additions = Number(full.additions);
    if (full.removed != null && !step.deletions) step.deletions = Number(full.removed);
    else if (full.deletions != null && !step.deletions) step.deletions = Number(full.deletions);
    step.outputTruncated = false;
    step.diffTruncated = false;
    step.detailTruncated = false;
    step._detailLoaded = true;
    return true;
  }

  function buildLazyBannerHtml(step, state) {
    if (state.loading) {
      const totalChars = Number(step.diffTruncated ? step.diffTotalChars : step.outputTotalChars) || 0;
      const sizeHint = totalChars > 0 ? ('（共 ' + formatBytes(totalChars) + '）') : '';
      return '<div class="step-lazy-loading"><span class="live-spinner" aria-hidden="true"></span><span>正在加载完整内容' + escapeHtml(sizeHint) + '…</span></div>';
    }
    if (state.error) {
      return '<div class="step-lazy-loading is-error">' +
        '<span>完整内容加载失败：' + escapeHtml(state.error) + '</span>' +
        '<button type="button" class="mini-btn" data-act="retry-detail">重试</button>' +
      '</div>';
    }
    if ((step.outputTruncated || step.diffTruncated || step.detailTruncated) && !step._detailLoaded && !state.canFetch) {
      const totalChars = Number(step.diffTruncated ? step.diffTotalChars : step.outputTotalChars) || 0;
      const hint = totalChars > 0 ? ('当前为截断预览（原始约 ' + formatBytes(totalChars) + '）') : '当前为截断预览';
      return '<div class="step-lazy-loading is-hint"><span>' + escapeHtml(hint) + '</span></div>';
    }
    return '';
  }

  function buildExpandLinesBtnHtml(totalLines) {
    return '<button type="button" class="step-expand-all-btn" data-act="expand-all-lines">展开全部 ' + Number(totalLines) + ' 行（当前显示前 ' + LONG_LINE_PREVIEW + ' 行）</button>';
  }

  function buildStepDetailHtml(step, meta, state) {
    const kind = meta.kind;
    const mainLabel = meta.mainLabel;
    const banner = buildLazyBannerHtml(step, state);
    const expandBtn = (a, b) => {
      const n = Math.max((a && a.truncated ? a.totalLines : 0), (b && b.truncated ? b.totalLines : 0));
      return n > 0 ? buildExpandLinesBtnHtml(n) : '';
    };

    if (kind === 'explore') {
      const barPath = step.filePath ? stripFileUri(step.filePath) + (step.lineRange ? ' ' + step.lineRange : '') : mainLabel;
      const inSlice = step.input ? sliceLongText(formatCompactJson(step.input), state.showAllLines) : null;
      const outSlice = step.output ? sliceLongText(step.output, state.showAllLines) : null;
      const codeHtml = outSlice && outSlice.text ? highlightCode(outSlice.text, meta.ext || '') : '';
      return '<div class="step-detail-bar">' +
          '<span class="step-detail-path" title="' + escapeHtml(barPath) + '">' + escapeHtml(barPath) + '</span>' +
          '<div class="step-detail-actions">' +
            (step.filePath ? '<span class="file-chip" data-resolve-path="' + escapeHtml(stripFileUri(step.filePath)) + '">打开文件</span>' : '') +
            (step.output ? '<button type="button" class="mini-btn" data-act="copy">复制</button>' : '') +
            (outSlice && outSlice.truncated ? '<button type="button" class="mini-btn" data-act="popout">全屏</button>' : '') +
          '</div>' +
        '</div>' + banner +
        (inSlice ? '<div class="step-kv-label">参数</div><pre class="step-pre">' + escapeHtml(inSlice.text) + '</pre>' : '') +
        (outSlice ? '<pre class="step-pre"><code>' + codeHtml + '</code></pre>' : '') +
        expandBtn(inSlice, outSlice);
    }
    if (kind === 'command') {
      const outSlice = sliceLongText(step.output || '', state.showAllLines);
      return '<div class="step-detail-bar">' +
          '<span class="step-detail-path">' + escapeHtml(step.cwd || 'Shell') + '</span>' +
          '<div class="step-detail-actions">' +
            '<button type="button" class="mini-btn" data-act="copy-cmd">复制命令</button>' +
            (step.output ? '<button type="button" class="mini-btn" data-act="copy">复制输出</button>' : '') +
            (step.output ? '<button type="button" class="mini-btn" data-act="popout">全屏</button>' : '') +
          '</div>' +
        '</div>' + banner +
        '<div class="step-terminal">' +
          (step.command ? '<div class="step-terminal-cmd">$ ' + escapeHtml(step.command) + '</div>' : '') +
          '<pre class="step-terminal-out">' + escapeHtml(outSlice.text || (state.loading ? '' : '(无终端输出)')) + '</pre>' +
        '</div>' + expandBtn(outSlice);
    }
    if (kind === 'mcp') {
      const inSlice = step.input ? sliceLongText(formatCompactJson(step.input), state.showAllLines) : null;
      const outStr = formatCompactJson(step.output);
      const outSlice = sliceLongText(outStr, state.showAllLines);
      const outIsJson = outSlice.text.startsWith('{') || outSlice.text.startsWith('[');
      return '<div class="step-detail-bar">' +
          '<span class="step-detail-path">' + escapeHtml(mainLabel) + '</span>' +
          '<div class="step-detail-actions">' +
            (outStr ? '<button type="button" class="mini-btn" data-act="copy">复制结果</button>' : '') +
            (outStr ? '<button type="button" class="mini-btn" data-act="popout">全屏</button>' : '') +
          '</div>' +
        '</div>' + banner +
        (inSlice ? '<div class="step-kv-label">入参</div><pre class="step-pre">' + highlightCode(inSlice.text, 'json') + '</pre>' : '') +
        '<div class="step-kv-label">输出</div><pre class="step-pre">' + (outSlice.text ? highlightCode(outSlice.text, outIsJson ? 'json' : '') : (state.loading ? '' : '(无输出)')) + '</pre>' +
        expandBtn(inSlice, outSlice);
    }
    if (kind === 'edit' || kind === 'artifact') {
      const diffRaw = step.diff || '';
      const diffSlice = diffRaw ? sliceLongText(diffRaw, state.showAllLines) : null;
      return '<div class="step-detail-bar">' +
          '<span class="step-detail-path" title="' + escapeHtml(step.filePath || mainLabel) + '">' + escapeHtml(step.filePath || mainLabel) + '</span>' +
          '<div class="step-detail-actions"><button type="button" class="mini-btn" data-act="open-diff">全屏 Diff</button></div>' +
        '</div>' + banner +
        (diffSlice
          ? '<div class="step-pre" style="padding:0;background:var(--bg-surface)">' + buildDiffTableHtml(diffSlice.text) + '</div>' + expandBtn(diffSlice)
          : (!state.loading && !state.error ? '<div class="insp-empty">暂无 Diff 明细内容</div>' : ''));
    }
    const inLabel = kind === 'swarm' ? '指令 / 参数' : '入参';
    const outLabel = kind === 'swarm' ? '返回' : '输出';
    const inSlice = step.input ? sliceLongText(formatCompactJson(step.input), state.showAllLines) : null;
    const outSlice = step.output ? sliceLongText(formatCompactJson(step.output), state.showAllLines) : null;
    return '<div class="step-detail-bar"><span class="step-detail-path">' + escapeHtml(mainLabel) + '</span>' +
        '<div class="step-detail-actions">' +
          '<button type="button" class="mini-btn" data-act="copy">复制</button>' +
          (outSlice && outSlice.truncated ? '<button type="button" class="mini-btn" data-act="popout">全屏</button>' : '') +
        '</div></div>' + banner +
      (inSlice ? '<div class="step-kv-label">' + inLabel + '</div><pre class="step-pre">' + escapeHtml(inSlice.text) + '</pre>' : '') +
      (outSlice ? '<div class="step-kv-label">' + outLabel + '</div><pre class="step-pre">' + escapeHtml(outSlice.text) + '</pre>' : '') +
      expandBtn(inSlice, outSlice);
  }

  function renderThinkingStep(el, step, stepId, isStepOpen, ctx) {
    const expandedSet = ctx && ctx.expandedIds;
    const canFetch = Boolean(step.stepIndex != null && ctx && typeof ctx.onLoadStepDetail === 'function');
    const state = { open: isStepOpen, loading: false, error: '', showAllLines: false, loadSeq: 0, canFetch };

    function renderThinkingDom() {
      const durText = step.status === 'running'
        ? ('思考中' + (step.durationMs ? ' ' + formatDuration(step.durationMs) : '…'))
        : ('Thinking' + (step.durationMs ? ' ' + formatDuration(step.durationMs) : ''));
      const rawBody = step.output || step.subtitle || step.title || '';
      const hasTruncated = Boolean((step.outputTruncated || step.detailTruncated) && !step._detailLoaded);
      const isLong = hasTruncated || rawBody.length > 620 || rawBody.split('\n').length > 10;
      const bodySlice = state.open ? sliceLongText(rawBody, state.showAllLines) : { text: rawBody, truncated: false, totalLines: 0 };
      const banner = state.open ? buildLazyBannerHtml(step, state) : '';
      el.classList.toggle('is-open', state.open);
      el.innerHTML =
        '<div class="step-thinking-head">' +
          '<span class="badge-thinking">' + ICONS.think + '<span data-dur-target="step-thinking">' + escapeHtml(durText) + '</span></span>' +
          (step.at ? '<span class="step-time">' + escapeHtml(formatClock(step.at)) + '</span>' : '') +
        '</div>' +
        banner +
        (bodySlice.text ? '<div class="step-thinking-body' + (isLong && !state.open ? ' is-clamped' : '') + '">' + escapeHtml(bodySlice.text) + '</div>' : '') +
        (state.open && bodySlice.truncated ? buildExpandLinesBtnHtml(bodySlice.totalLines) : '') +
        (isLong ? '<button type="button" class="step-more-link" data-act="toggle-think">' + (state.open ? '收起思考' : '展开完整思考') + '</button>' : '');
    }

    function fetchThinkingDetail() {
      if (!canFetch || state.loading || step._detailLoaded) return;
      if (!(step.outputTruncated || step.detailTruncated)) return;
      const seq = ++state.loadSeq;
      state.loading = true;
      state.error = '';
      renderThinkingDom();
      Promise.resolve(ctx.onLoadStepDetail(step.stepIndex)).then((res) => {
        if (seq !== state.loadSeq) return;
        state.loading = false;
        if (!mergeStepDetail(step, res)) state.error = '未能获取完整思考内容';
        renderThinkingDom();
      }).catch((err) => {
        if (seq !== state.loadSeq) return;
        state.loading = false;
        state.error = (err && err.message) ? String(err.message) : '请求失败';
        renderThinkingDom();
      });
    }

    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'toggle-think') {
        state.open = !state.open;
        if (expandedSet) { if (state.open) expandedSet.add(stepId); else expandedSet.delete(stepId); }
        renderThinkingDom();
        if (state.open && (step.outputTruncated || step.detailTruncated) && !step._detailLoaded && canFetch) {
          fetchThinkingDetail();
        }
      } else if (act === 'retry-detail') {
        fetchThinkingDetail();
      } else if (act === 'expand-all-lines') {
        state.showAllLines = true;
        renderThinkingDom();
      }
    });

    renderThinkingDom();
    if (state.open && (step.outputTruncated || step.detailTruncated) && !step._detailLoaded && canFetch) {
      fetchThinkingDetail();
    }
    return el;
  }

  function resolveStepRowMeta(step, kind) {
    let leadHtml = ICONS.file;
    let verb = '';
    let mainLabel = step.title || '';
    let subLabel = step.subtitle || '';
    let extraBadges = '';
    let hasDetail = false;
    let ext = '';
    const hasTrunc = Boolean(step.outputTruncated || step.detailTruncated);

    if (kind === 'explore') {
      ext = (step.ext || pathExt(step.filePath || '')).toLowerCase();
      leadHtml = ext
        ? '<span class="ext-badge" data-ext="' + escapeHtml(ext) + '">' + escapeHtml(ext.slice(0, 4)) + '</span>'
        : ICONS.file;
      verb = step.filePath ? 'Analyzed' : 'Explored';
      mainLabel = step.filePath ? pathBasename(step.filePath) : (step.title || '检索工作区');
      subLabel = step.lineRange || step.subtitle || '';
      hasDetail = Boolean(step.output || step.input || step.filePath || hasTrunc);
    } else if (kind === 'command') {
      leadHtml = ICONS.terminal;
      verb = 'Ran';
      mainLabel = step.title || (step.command ? String(step.command).split('\n')[0] : '终端命令');
      if (step.status === 'running') {
        extraBadges += '<span class="exit-pill">运行中…</span>';
      } else if (step.exitCode != null) {
        const isZero = Number(step.exitCode) === 0;
        extraBadges += '<span class="exit-pill ' + (isZero ? 'is-ok' : 'is-err') + '">退出码 ' + escapeHtml(step.exitCode) + '</span>';
      }
      hasDetail = Boolean(step.command || step.output || step.cwd || hasTrunc);
    } else if (kind === 'mcp') {
      leadHtml = ICONS.mcp;
      verb = 'MCP';
      mainLabel = step.title || 'MCP 工具调用';
      subLabel = step.subtitle || '';
      if (step.status === 'error') extraBadges += '<span class="exit-pill is-err">失败</span>';
      hasDetail = Boolean(step.input || step.output || hasTrunc);
    } else if (kind === 'swarm') {
      leadHtml = ICONS.swarm;
      verb = 'Swarm';
      mainLabel = step.subagentRole || step.title || '子代理协作';
      subLabel = step.subtitle || '';
      if (step.subagentId) {
        extraBadges += '<span class="step-inline-btn" data-open-subagent="' + escapeHtml(step.subagentId) + '">查看子代理轨迹 →</span>';
      }
      hasDetail = Boolean(step.input || step.output || hasTrunc);
    } else if (kind === 'edit' || kind === 'artifact') {
      leadHtml = ICONS.edit;
      verb = kind === 'artifact' ? 'Artifact' : 'Edited';
      mainLabel = step.filePath ? pathBasename(step.filePath) : (step.title || '文件修改');
      if (kind === 'artifact') extraBadges += '<span class="tag-artifact">Artifact</span>';
      if (step.additions || step.deletions) {
        extraBadges += '<span class="diff-stat">' +
          (step.additions ? '<span class="diff-add">+' + Number(step.additions) + '</span>' : '') +
          (step.deletions ? '<span class="diff-del">-' + Number(step.deletions) + '</span>' : '') +
        '</span>';
      }
      if (step.diff || step.diffTruncated) {
        extraBadges += '<span class="step-inline-btn" data-open-step-diff="1">审查 Diff</span>';
        hasDetail = true;
      } else if (step.output || hasTrunc) {
        hasDetail = true;
      }
    } else {
      leadHtml = ICONS.info;
      verb = '';
      mainLabel = step.title || '工具操作';
      subLabel = step.subtitle || '';
      hasDetail = Boolean(step.input || step.output || hasTrunc);
    }
    return { kind, ext, leadHtml, verb, mainLabel, subLabel, extraBadges, hasDetail };
  }

  function renderStepItem(step, ctx) {
    const el = document.createElement('div');
    const stepId = step.id || ('step-' + step.stepIndex);
    const kind = step.kind || 'tool';
    const expandedSet = ctx && ctx.expandedIds;
    const isStepOpen = Boolean(expandedSet && expandedSet.has(stepId));
    el.className = 'step-item step-kind-' + kind + (isStepOpen ? ' is-open' : '');
    el.dataset.stepId = stepId;
    if (step.stepIndex != null) el.dataset.stepIndex = String(step.stepIndex);

    // 1. Thinking step
    if (kind === 'thinking') {
      return renderThinkingStep(el, step, stepId, isStepOpen, ctx);
    }

    // 2. Non-thinking compact rows — strictly defer detail DOM / highlighting / JSON / diff until open
    const meta = resolveStepRowMeta(step, kind);
    const rowBtn = document.createElement('button');
    rowBtn.type = 'button';
    rowBtn.className = 'step-row-btn';
    const { leadHtml, verb, mainLabel, subLabel, extraBadges, hasDetail } = meta;

    rowBtn.innerHTML =
      leadHtml +
      '<span class="step-row-main">' +
        (verb ? '<span class="step-verb">' + escapeHtml(verb) + '</span>' : '') +
        '<span class="step-title" title="' + escapeHtml(step.filePath || mainLabel) + '">' + escapeHtml(mainLabel) + '</span>' +
        (subLabel ? '<span class="step-sub">' + escapeHtml(subLabel) + '</span>' : '') +
        extraBadges +
      '</span>' +
      '<span class="step-row-right">' +
        (step.at ? '<span class="step-time">' + escapeHtml(formatClock(step.at)) + '</span>' : '') +
        (hasDetail ? ICONS.stepCaret : '') +
      '</span>';

    const openStepDiff = () => {
      const fObj = {
        path: step.filePath || mainLabel,
        kind: 'edit',
        additions: Number(step.additions || 0),
        deletions: Number(step.deletions || 0),
        diff: step.diff || '',
        diffTruncated: Boolean(step.diffTruncated),
        diffTotalChars: step.diffTotalChars,
        stepIndex: step.stepIndex
      };
      const fn = (ctx && ctx.onOpenDiff) || openDiffModal;
      fn([fObj], fObj.path, { onLoadStepDetail: ctx && ctx.onLoadStepDetail });
    };

    const canFetch = Boolean(step.stepIndex != null && ctx && typeof ctx.onLoadStepDetail === 'function');
    const detailState = { hydrated: false, loading: false, error: '', showAllLines: false, loadSeq: 0, canFetch };
    let detailEl = null;

    function paintDetail() {
      if (!detailEl) return;
      detailEl.innerHTML = buildStepDetailHtml(step, meta, detailState);
      if (ctx && typeof ctx.onDomHydrated === 'function') ctx.onDomHydrated(detailEl);
    }

    function triggerLoadDetail() {
      if (!canFetch || detailState.loading || step._detailLoaded) return;
      if (!(step.outputTruncated || step.diffTruncated || step.detailTruncated)) return;
      const seq = ++detailState.loadSeq;
      detailState.loading = true;
      detailState.error = '';
      paintDetail();
      Promise.resolve(ctx.onLoadStepDetail(step.stepIndex)).then((res) => {
        if (seq !== detailState.loadSeq) return;
        detailState.loading = false;
        if (!mergeStepDetail(step, res)) detailState.error = '未能获取完整内容';
        paintDetail();
      }).catch((err) => {
        if (seq !== detailState.loadSeq) return;
        detailState.loading = false;
        detailState.error = (err && err.message) ? String(err.message) : '请求失败';
        paintDetail();
      });
    }

    function ensureDetail() {
      if (!hasDetail) return;
      if (!detailEl) {
        detailEl = document.createElement('div');
        detailEl.className = 'step-detail';
        detailEl.addEventListener('click', (e) => {
          const actBtn = e.target.closest('[data-act]');
          if (!actBtn) return;
          const act = actBtn.getAttribute('data-act');
          if (act === 'copy') copyText(formatCompactJson(step.output || step.input || '')).then(() => flashCopyButton(actBtn, '已复制'));
          else if (act === 'copy-cmd') copyText(step.command || '').then(() => flashCopyButton(actBtn, '已复制'));
          else if (act === 'popout') openTextModal(mainLabel, formatCompactJson(step.output || ''), kind === 'command');
          else if (act === 'open-diff') openStepDiff();
          else if (act === 'retry-detail') triggerLoadDetail();
          else if (act === 'expand-all-lines') { detailState.showAllLines = true; paintDetail(); }
        });
        el.appendChild(detailEl);
      }
      if (!detailState.hydrated) {
        detailState.hydrated = true;
        paintDetail();
      }
      if ((step.outputTruncated || step.diffTruncated || step.detailTruncated) && !step._detailLoaded && canFetch) {
        triggerLoadDetail();
      }
    }

    rowBtn.addEventListener('click', (e) => {
      const subTrigger = e.target.closest('[data-open-subagent]');
      if (subTrigger) {
        e.stopPropagation();
        const sid = subTrigger.getAttribute('data-open-subagent');
        if (ctx && typeof ctx.onOpenSubagent === 'function') ctx.onOpenSubagent(sid);
        return;
      }
      const diffTrigger = e.target.closest('[data-open-step-diff]');
      if (diffTrigger) {
        e.stopPropagation();
        openStepDiff();
        return;
      }
      if (!hasDetail) return;
      const nowOpen = el.classList.toggle('is-open');
      if (expandedSet) { if (nowOpen) expandedSet.add(stepId); else expandedSet.delete(stepId); }
      if (nowOpen) ensureDetail();
    });

    el.appendChild(rowBtn);
    if (hasDetail && isStepOpen) ensureDetail();
    return el;
  }

  /* ------------------------------------------------------------------------
     Block Renderers — workGroup / imageView / plan / assistant / error / notice
     ------------------------------------------------------------------------ */
  function buildWorkGroupSummary(block) {
    if (block.summary && typeof block.summary === 'string' && block.summary.trim()) {
      return block.summary.trim();
    }
    const counts = block.counts || {};
    const steps = Array.isArray(block.steps) ? block.steps : [];
    let thinkMs = Number(block.thinkingMs || 0);
    let cExplore = Number(counts.explore || 0);
    let cCmd = Number(counts.command || 0);
    let cEdit = Number(counts.edit || 0);
    let cMcp = Number(counts.mcp || 0);
    let cSwarm = Number(counts.swarm || 0);
    if (!block.counts && steps.length) {
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        if (st.kind === 'thinking') thinkMs += Number(st.durationMs || 0);
        else if (st.kind === 'explore') cExplore++;
        else if (st.kind === 'command') cCmd++;
        else if (st.kind === 'edit' || st.kind === 'artifact') cEdit++;
        else if (st.kind === 'mcp') cMcp++;
        else if (st.kind === 'swarm') cSwarm++;
      }
    }
    const parts = [];
    if (block.running) parts.push('进行中');
    if (block.durationMs > 0) parts.push('用时 ' + formatDuration(block.durationMs));
    if (thinkMs > 0) parts.push('思考 ' + formatDuration(thinkMs));
    if (cExplore > 0) parts.push('探索 ' + cExplore);
    if (cCmd > 0) parts.push('命令 ' + cCmd);
    if (cEdit > 0) parts.push('编辑 ' + cEdit);
    if (cMcp > 0) parts.push('MCP ' + cMcp);
    if (cSwarm > 0) parts.push('协同 ' + cSwarm);
    if (!parts.length) parts.push('执行过程（' + steps.length + ' 步）');
    return parts.join(' · ');
  }

  function renderWorkGroup(block, ctx) {
    const id = block.id || ('wg-' + (block.startStep != null ? block.startStep : Math.random().toString(36).slice(2, 7)));
    const expandedSet = ctx && ctx.expandedIds;
    const isOpen = Boolean(block.running || (ctx && ctx.expandAll) || (expandedSet && expandedSet.has(id)));
    const wrap = document.createElement('section');
    wrap.className = 'wg-block' + (block.running ? ' is-running' : '') + (isOpen ? ' is-open' : '');
    wrap.dataset.blockId = id;
    if (block.startStep != null) wrap.dataset.stepIndex = String(block.startStep);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'wg-toggle';
    toggle.setAttribute('aria-expanded', String(isOpen));
    const ts = formatClock(block.completedAt || block.startedAt);
    toggle.innerHTML =
      '<span class="wg-toggle-left">' +
        '<span class="wg-dot" aria-hidden="true"></span>' +
        '<span class="wg-summary" data-dur-target="wg">' + escapeHtml(buildWorkGroupSummary(block)) + '</span>' +
        ICONS.caret +
      '</span>' +
      '<span class="wg-time" data-time-target="wg"' + (ts ? '' : ' hidden') + '>' + escapeHtml(ts) + '</span>';

    const rail = document.createElement('div');
    rail.className = 'wg-rail';
    rail.dataset.lazyHydrated = '0';
    const steps = Array.isArray(block.steps) ? block.steps : [];
    let hydratedCount = 0;
    let pendingFrame = null;
    let wasConnected = false;

    function mountRange(startIdx, endIdx) {
      if (endIdx <= startIdx) return;
      const frag = document.createDocumentFragment();
      for (let i = startIdx; i < endIdx; i++) {
        frag.appendChild(renderStepItem(steps[i], ctx));
      }
      rail.appendChild(frag);
      hydratedCount = endIdx;
      if (ctx && typeof ctx.onDomHydrated === 'function') ctx.onDomHydrated(rail);
    }

    function cancelPendingChunks() {
      if (pendingFrame) {
        cancelFrame(pendingFrame);
        pendingFrame = null;
      }
    }

    function pumpNextChunk() {
      pendingFrame = null;
      if (wrap.isConnected) wasConnected = true;
      else if (wasConnected) return;
      if (!wrap.classList.contains('is-open')) return;
      if (hydratedCount >= steps.length) {
        rail.dataset.lazyHydrated = '1';
        return;
      }
      const nextEnd = Math.min(steps.length, hydratedCount + WG_FRAME_CHUNK);
      mountRange(hydratedCount, nextEnd);
      if (hydratedCount >= steps.length) {
        rail.dataset.lazyHydrated = '1';
      } else {
        rail.dataset.lazyHydrated = 'partial';
        pendingFrame = scheduleFrame(pumpNextChunk);
      }
    }

    function hydrateRail() {
      if (wrap.isConnected) wasConnected = true;
      if (hydratedCount >= steps.length) {
        rail.dataset.lazyHydrated = '1';
        return;
      }
      if (hydratedCount === 0) {
        const firstBatch = Math.min(steps.length, WG_SYNC_LIMIT);
        mountRange(0, firstBatch);
      }
      if (hydratedCount >= steps.length) {
        rail.dataset.lazyHydrated = '1';
      } else {
        rail.dataset.lazyHydrated = 'partial';
        if (!pendingFrame) pendingFrame = scheduleFrame(pumpNextChunk);
      }
    }

    if (isOpen) hydrateRail();

    toggle.addEventListener('click', () => {
      const next = wrap.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', String(next));
      if (expandedSet) {
        if (next) expandedSet.add(id);
        else expandedSet.delete(id);
      }
      if (next) hydrateRail();
      else cancelPendingChunks();
      if (ctx && typeof ctx.onToggleExpand === 'function') ctx.onToggleExpand(id, next);
    });

    wrap.appendChild(toggle);
    wrap.appendChild(rail);
    return wrap;
  }

  function renderImageView(block, ctx) {
    const att = block.attachment || {};
    const bp = ctx && ctx.basePath;
    const label = block.label || att.name || pathBasename(block.filePath || '') || '图片预览';
    const thumb = prefixApiUrl(pickAttThumb(att), bp);
    const full = prefixApiUrl(pickAttFull(att), bp);
    const card = document.createElement('section');
    card.className = 'imageview-card';
    card.dataset.blockId = block.id || ('img-' + block.stepIndex);
    if (block.stepIndex != null) card.dataset.stepIndex = String(block.stepIndex);

    const ts = formatClock(block.at);
    card.innerHTML =
      '<div class="imageview-head">' +
        '<div class="imageview-head-left">' + ICONS.image + '<span title="' + escapeHtml(block.filePath || label) + '">' + escapeHtml(label) + '</span></div>' +
        '<div class="imageview-head-right">' +
          (ts ? '<span class="step-time">' + escapeHtml(ts) + '</span>' : '') +
          (full ? '<button type="button" class="mini-btn" data-act="lightbox">全屏查看</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="imageview-body">' +
        (thumb
          ? '<img src="' + escapeHtml(thumb) + '" alt="' + escapeHtml(label) + '" loading="lazy">'
          : '<div class="file-missing-note">' + ICONS.image + '<span>图片文件不可访问或已清理</span></div>') +
      '</div>';

    const imgEl = card.querySelector('img');
    const lbBtn = card.querySelector('[data-act="lightbox"]');
    if (imgEl) {
      imgEl.addEventListener('error', () => {
        const body = card.querySelector('.imageview-body');
        if (body) {
          body.innerHTML = '<div class="file-missing-note">' + ICONS.image + '<span>图片加载失败或文件不可预览</span></div>';
        }
        if (lbBtn) lbBtn.remove();
      }, { once: true });
    }
    if (full) {
      const open = () => {
        const fn = (ctx && ctx.onOpenLightbox) || openLightbox;
        fn([{ fullUrl: full, thumbUrl: thumb, name: label }], 0);
      };
      if (imgEl) imgEl.addEventListener('click', open);
      if (lbBtn) lbBtn.addEventListener('click', open);
    }
    return card;
  }

  function renderPlanBlock(block, ctx) {
    const id = block.id || ('plan-' + block.stepIndex);
    const expandedSet = ctx && ctx.expandedIds;
    // Strictly collapsed by default unless expandAll or explicitly expanded
    const isOpen = Boolean((ctx && ctx.expandAll) || (expandedSet && expandedSet.has(id)));
    const steps = Array.isArray(block.steps) ? block.steps : [];
    const total = block.total != null ? Number(block.total) : steps.length;
    const done = block.done != null ? Number(block.done) : steps.filter((s) => s.status === 'done' || s.status === 'completed').length;
    const current = steps.find((s) => s.status === 'in_progress' || s.status === 'running');
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    const wrap = document.createElement('section');
    wrap.className = 'plan-block' + (isOpen ? ' is-open' : '');
    wrap.dataset.blockId = id;
    if (block.stepIndex != null) wrap.dataset.stepIndex = String(block.stepIndex);

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'plan-pill';
    pill.setAttribute('aria-expanded', String(isOpen));
    pill.innerHTML =
      '<span class="plan-pill-ico" aria-hidden="true">◷</span>' +
      '<span class="plan-pill-count">' + done + '/' + total + ' 步</span>' +
      (current ? '<span class="plan-pill-current">· ' + escapeHtml(current.title || '') + '</span>' : '') +
      '<svg class="plan-pill-caret" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const card = document.createElement('div');
    card.className = 'plan-card';
    const markFor = (st) => st === 'done' || st === 'completed' ? '✓' : st === 'in_progress' || st === 'running' ? '◉' : st === 'failed' || st === 'error' ? '✕' : st === 'skipped' ? '⊘' : '○';
    card.innerHTML =
      '<div class="plan-progress"><div class="plan-progress-fill" style="width:' + pct + '%"></div></div>' +
      '<ul class="plan-list">' +
        steps.map((s) => {
          const st = s.status || 'pending';
          return '<li class="plan-step is-' + escapeHtml(st) + '"><span class="plan-step-mark">' + markFor(st) + '</span><span>' + escapeHtml(s.title || '') + '</span></li>';
        }).join('') +
      '</ul>';

    pill.addEventListener('click', () => {
      const next = wrap.classList.toggle('is-open');
      pill.setAttribute('aria-expanded', String(next));
      if (expandedSet) { if (next) expandedSet.add(id); else expandedSet.delete(id); }
      if (ctx && typeof ctx.onToggleExpand === 'function') ctx.onToggleExpand(id, next);
    });

    wrap.appendChild(pill);
    wrap.appendChild(card);
    return wrap;
  }

  function renderAssistantBlock(block, ctx) {
    const rawMd = block.markdown != null ? block.markdown : (block.text || '');
    const wrap = document.createElement('section');
    wrap.className = 'assistant-block';
    wrap.dataset.blockId = block.id || ('asst-' + block.stepIndex);
    if (block.stepIndex != null) wrap.dataset.stepIndex = String(block.stepIndex);

    const body = document.createElement('div');
    body.className = 'md-body';
    body.innerHTML = renderMarkdown(rawMd, { resolvedFiles: ctx && ctx.resolvedFiles, basePath: ctx && ctx.basePath });
    wireMarkdownInteractions(body, ctx);

    const foot = document.createElement('div');
    foot.className = 'assistant-foot';
    const ts = formatClock(block.completedAt || block.at);
    foot.innerHTML =
      (ts ? '<span>' + escapeHtml(ts) + '</span>' : '') +
      '<button type="button" class="mini-btn" data-act="copy-md">复制回答</button>';
    const copyBtn = foot.querySelector('[data-act="copy-md"]');
    copyBtn.addEventListener('click', () => copyText(rawMd).then(() => flashCopyButton(copyBtn, '已复制')));

    wrap.appendChild(body);
    wrap.appendChild(foot);
    return wrap;
  }

  function renderNoticeBlock(block, ctx) {
    const isErr = block.type === 'error' || block.tone === 'error';
    const toneCls = isErr ? 'is-error' : block.tone === 'info' ? 'is-info' : block.tone === 'warn' || block.tone === 'warning' ? 'is-warn' : '';
    const card = document.createElement('section');
    card.className = 'notice-card ' + toneCls;
    card.dataset.blockId = block.id || ('notice-' + block.stepIndex);
    if (block.stepIndex != null) card.dataset.stepIndex = String(block.stepIndex);

    const title = block.title || (isErr ? '执行出现异常' : '系统通知');
    const msg = block.message || '';
    const detail = block.detail || '';
    const ts = formatClock(block.at);

    card.innerHTML =
      '<div class="notice-head">' +
        '<div class="notice-head-left">' + (isErr ? ICONS.alert : ICONS.info) + '<span>' + escapeHtml(title) + '</span></div>' +
        '<div class="step-row-right">' +
          (block.subagentId ? '<button type="button" class="step-inline-btn" data-open-sub="' + escapeHtml(block.subagentId) + '">查看子代理轨迹 →</button>' : '') +
          (ts ? '<span class="step-time">' + escapeHtml(ts) + '</span>' : '') +
        '</div>' +
      '</div>' +
      (msg ? '<div class="notice-msg">' + escapeHtml(msg) + '</div>' : '') +
      (detail ? '<button type="button" class="notice-detail-toggle">展开详情</button><pre class="notice-detail-pre">' + escapeHtml(detail) + '</pre>' : '') +
      (block.errorId ? '<div class="notice-error-id">Error ID: ' + escapeHtml(block.errorId) + '</div>' : '');

    const tog = card.querySelector('.notice-detail-toggle');
    if (tog) {
      tog.addEventListener('click', () => {
        const open = card.classList.toggle('is-detail-open');
        tog.textContent = open ? '收起详情' : '展开详情';
      });
    }
    const subBtn = card.querySelector('[data-open-sub]');
    if (subBtn && ctx && typeof ctx.onOpenSubagent === 'function') {
      subBtn.addEventListener('click', () => ctx.onOpenSubagent(subBtn.getAttribute('data-open-sub')));
    }
    return card;
  }

  function renderUserSection(user, turn, ctx) {
    const row = document.createElement('div');
    row.className = 'user-row';
    const text = (user.text || '').trim();
    const ctxText = (user.contextText || '').trim();
    const sqQuotes = Array.isArray(user.sideQuestionQuotes) ? user.sideQuestionQuotes.filter(Boolean) : [];
    if (sqQuotes.length || text || ctxText) {
      const bubble = document.createElement('div');
      bubble.className = 'user-bubble';
      if (sqQuotes.length) {
        const quotesWrap = document.createElement('div');
        quotesWrap.className = 'user-btw-quotes';
        for (let i = 0; i < sqQuotes.length; i++) {
          const q = sqQuotes[i];
          const cid = String(q.conversationId || '').trim();
          const qTitle = String(q.title || q.label || '侧问 (/btw)').trim();
          const preview = String(q.contentPreview || '').trim();
          const tip = preview ? (qTitle + '\n\n' + preview) : qTitle;
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'user-btw-quote-pill' + (cid ? '' : ' is-static');
          pill.dataset.act = 'open-side-question';
          if (cid) pill.dataset.conversationId = cid;
          pill.title = tip;
          pill.innerHTML =
            '<span class="user-btw-quote-badge">/btw</span>' +
            '<span class="user-btw-quote-title">' + escapeHtml(qTitle) + '</span>' +
            (cid ? '<span class="user-btw-quote-arrow" aria-hidden="true">↗</span>' : '');
          if (cid) {
            pill.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (ctx && typeof ctx.onOpenSideQuestion === 'function') {
                ctx.onOpenSideQuestion(cid, q);
              }
            });
          } else {
            pill.disabled = true;
          }
          quotesWrap.appendChild(pill);
        }
        bubble.appendChild(quotesWrap);
      }
      if (text) {
        const tDiv = document.createElement('div');
        tDiv.className = 'user-text';
        tDiv.textContent = text;
        bubble.appendChild(tDiv);
      }
      if (ctxText) {
        const fold = document.createElement('div');
        fold.className = 'user-context-fold';
        fold.innerHTML =
          '<button type="button" class="user-context-toggle">附加上下文 ▸</button>' +
          '<pre class="user-context-body" hidden>' + escapeHtml(ctxText) + '</pre>';
        const btn = fold.querySelector('.user-context-toggle');
        const pre = fold.querySelector('.user-context-body');
        btn.addEventListener('click', () => {
          const open = pre.hidden;
          pre.hidden = !open;
          btn.textContent = open ? '附加上下文 ▾' : '附加上下文 ▸';
        });
        bubble.appendChild(fold);
      }
      row.appendChild(bubble);
    }

    if (Array.isArray(user.fileComments) && user.fileComments.length) {
      const fcWrap = document.createElement('div');
      fcWrap.className = 'user-file-comments';
      for (let i = 0; i < user.fileComments.length; i++) {
        const fc = user.fileComments[i];
        const count = Array.isArray(fc.comments) ? fc.comments.length : 0;
        const chip = document.createElement('span');
        chip.className = 'file-comment-chip';
        chip.title = (fc.file || '') + (count ? '\n' + fc.comments.join('\n') : '');
        chip.innerHTML = '<strong>' + escapeHtml(pathBasename(fc.file || '文件')) + '</strong>' + (count ? '<span>' + count + ' 条批注</span>' : '');
        fcWrap.appendChild(chip);
      }
      row.appendChild(fcWrap);
    }

    if (Array.isArray(user.attachments) && user.attachments.length) {
      const bp = ctx && ctx.basePath;
      const imgAtts = user.attachments.filter((a) => a && (a.isImage !== false) && Boolean(pickAttThumb(a)));
      if (imgAtts.length) {
        const grid = document.createElement('div');
        grid.className = 'user-attachments';
        const lbList = imgAtts.map((a) => ({
          fullUrl: prefixApiUrl(pickAttFull(a), bp),
          thumbUrl: prefixApiUrl(pickAttThumb(a), bp),
          name: a.name || '附件图片'
        }));
        imgAtts.forEach((a, idx) => {
          const card = document.createElement('div');
          card.className = 'user-att-card';
          const thumbSrc = prefixApiUrl(pickAttThumb(a), bp);
          card.innerHTML = '<img src="' + escapeHtml(thumbSrc) + '" alt="' + escapeHtml(a.name || '图片') + '" loading="lazy">' +
            (a.name ? '<div class="user-att-name">' + escapeHtml(a.name) + '</div>' : '');
          card.addEventListener('click', () => {
            const fn = (ctx && ctx.onOpenLightbox) || openLightbox;
            fn(lbList, idx);
          });
          grid.appendChild(card);
        });
        row.appendChild(grid);
      }
    }

    const ts = formatClock(user.at || turn.startedAt);
    if (ts) {
      const meta = document.createElement('div');
      meta.className = 'user-meta';
      meta.textContent = ts;
      row.appendChild(meta);
    }
    return row;
  }

  function normalizeFileChanges(fc) {
    if (!fc) return null;
    if (Array.isArray(fc)) {
      if (!fc.length) return null;
      let adds = 0, dels = 0;
      for (let i = 0; i < fc.length; i++) {
        adds += Number(fc[i].additions || 0);
        dels += Number(fc[i].deletions || 0);
      }
      return { fileCount: fc.length, additions: adds, deletions: dels, files: fc };
    }
    const files = Array.isArray(fc.files) ? fc.files : [];
    if (!files.length && !fc.fileCount) return null;
    return {
      fileCount: Number(fc.fileCount || files.length),
      additions: Number(fc.additions || 0),
      deletions: Number(fc.deletions || 0),
      files
    };
  }

  function renderTurn(turn, ctx) {
    const safeCtx = ctx || {};
    const turnId = turn.id || ('turn-' + (turn.index != null ? turn.index : 0));
    const article = document.createElement('article');
    article.className = 'turn' + (turn.status === 'running' ? ' is-running' : '');
    article.id = 'turn-' + turnId.replace(/^turn-/, '');
    article.dataset.turnId = turnId;
    if (turn.firstStepIndex != null) article.dataset.stepIndex = String(turn.firstStepIndex);

    if (turn.user) {
      article.appendChild(renderUserSection(turn.user, turn, safeCtx));
    }

    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    const assistantParts = [];
    if (blocks.length) {
      const stream = document.createElement('div');
      stream.className = 'turn-blocks';
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b || !b.type) continue;
        if (b.type === 'workGroup') stream.appendChild(renderWorkGroup(b, safeCtx));
        else if (b.type === 'imageView') stream.appendChild(renderImageView(b, safeCtx));
        else if (b.type === 'plan') stream.appendChild(renderPlanBlock(b, safeCtx));
        else if (b.type === 'assistant') {
          assistantParts.push(b.markdown != null ? b.markdown : (b.text || ''));
          stream.appendChild(renderAssistantBlock(b, safeCtx));
        } else if (b.type === 'error' || b.type === 'systemNotice') {
          stream.appendChild(renderNoticeBlock(b, safeCtx));
        }
      }
      article.appendChild(stream);
    }

    const fc = normalizeFileChanges(turn.fileChanges);
    if (fc && fc.files.length) {
      const bar = document.createElement('div');
      bar.className = 'turn-changes-bar';
      bar.innerHTML =
        '<div class="turn-changes-left">' +
          ICONS.diff +
          '<span>' + fc.fileCount + ' 个文件变更</span>' +
          '<span class="diff-stat">' +
            '<span class="diff-add">+' + fc.additions + '</span>' +
            '<span class="diff-del">-' + fc.deletions + '</span>' +
          '</span>' +
        '</div>' +
        '<button type="button" class="btn-review-diff">审查 Diff</button>';
      bar.querySelector('.btn-review-diff').addEventListener('click', () => {
        const firstPath = fc.files[0] && (fc.files[0].path || fc.files[0].filePath);
        const fn = safeCtx.onOpenDiff || openDiffModal;
        fn(fc.files, firstPath, { onLoadStepDetail: safeCtx.onLoadStepDetail });
      });
      article.appendChild(bar);
    }

    const footerDisp = formatTurnFooterDisplay(turn);
    const endTs = footerDisp.timeText;
    const durText = footerDisp.durText;
    const canInsertBtw = Boolean(
      safeCtx.isSideQuestionDetail &&
      !safeCtx.readonly &&
      typeof safeCtx.onInsertBtwTurn === 'function' &&
      turnHasBtwContent(turn)
    );
    if (safeCtx.turnMeta && (safeCtx.turnMeta.shortModel || safeCtx.turnMeta.totalInputTokens || safeCtx.turnMeta.outputTokens || safeCtx.turnMeta.cacheHitPercent != null || Number.isFinite(safeCtx.turnMeta.costUsd))) {
      var ptMetaHtml = buildTurnPowertoolsMetaHtml(safeCtx.turnMeta, safeCtx.powertoolsSettings);
    } else {
      var ptMetaHtml = '';
    }
    if (endTs || durText || assistantParts.length || canInsertBtw || ptMetaHtml) {
      const footer = document.createElement('footer');
      footer.className = 'turn-footer';
      footer.innerHTML =
        '<div class="turn-footer-left">' +
          '<span data-time-target="turn"' + (endTs ? '' : ' hidden') + '>' + escapeHtml(endTs) + '</span>' +
          '<span data-dur-target="turn"' + (durText ? '' : ' hidden') + '>' + escapeHtml(durText) + '</span>' +
          ptMetaHtml +
        '</div>' +
        '<div class="turn-footer-actions">' +
          (canInsertBtw
            ? '<button type="button" class="mini-btn btw-insert-btn" data-act="insert-btw-turn" title="将本轮侧问作为引用插入主会话输入框">' + ICONS.insertToMain + '<span>代入主会话</span></button>'
            : '') +
          (assistantParts.length ? '<button type="button" class="mini-btn" data-act="copy-turn">复制本轮回复</button>' : '') +
        '</div>';
      const ibtn = footer.querySelector('[data-act="insert-btw-turn"]');
      if (ibtn && canInsertBtw) {
        ibtn.addEventListener('click', () => {
          safeCtx.onInsertBtwTurn(turn, safeCtx.turnIndex, safeCtx.sideQuestionId);
        });
      }
      const cbtn = footer.querySelector('[data-act="copy-turn"]');
      if (cbtn) {
        cbtn.addEventListener('click', () => {
          copyText(assistantParts.join('\n\n')).then(() => flashCopyButton(cbtn, '已复制'));
        });
      }
      article.appendChild(footer);
    }
    return article;
  }

  function formatTurnFooterDisplay(turn) {
    if (!turn) return { timeText: '', durText: '' };
    let lastBlockAt = null;
    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      const ts = b && (b.completedAt || b.at || b.startedAt);
      if (ts) { lastBlockAt = ts; break; }
    }
    const isRunning = turn.status === 'running';
    let timeText = '';
    if (isRunning) {
      if (turn.completedAt) timeText = formatClock(turn.completedAt);
      else if (lastBlockAt) timeText = formatClock(lastBlockAt);
      else if (turn.startedAt) timeText = '始于 ' + formatClock(turn.startedAt);
    } else {
      timeText = formatClock(turn.completedAt || lastBlockAt || turn.startedAt);
    }
    const dur = turn.durationMs > 0 ? formatDuration(turn.durationMs) : '';
    const durText = dur ? ((isRunning ? '· 已用时 ' : '· 回合耗时 ') + dur) : '';
    return { timeText, durText };
  }

  function updateTurnDurationInPlace(turnEl, turn) {
    if (!turnEl || !turn) return false;
    const footerDisp = formatTurnFooterDisplay(turn);
    const durEl = turnEl.querySelector('[data-dur-target="turn"]');
    if (durEl) {
      if (footerDisp.durText) {
        durEl.hidden = false;
        if (durEl.textContent !== footerDisp.durText) durEl.textContent = footerDisp.durText;
      } else {
        durEl.hidden = true;
        if (durEl.textContent !== '') durEl.textContent = '';
      }
    }
    const timeEl = turnEl.querySelector('[data-time-target="turn"]');
    if (timeEl && footerDisp.timeText) {
      timeEl.hidden = false;
      if (timeEl.textContent !== footerDisp.timeText) timeEl.textContent = footerDisp.timeText;
    }
    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    const wgNodes = Array.from(turnEl.querySelectorAll('.wg-block'));
    const wgById = new Map();
    for (let i = 0; i < wgNodes.length; i++) {
      if (wgNodes[i].dataset && wgNodes[i].dataset.blockId) wgById.set(wgNodes[i].dataset.blockId, wgNodes[i]);
    }
    let wgIdx = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || b.type !== 'workGroup') continue;
      const wgEl = (b.id && wgById.get(b.id)) || wgNodes[wgIdx] || null;
      wgIdx++;
      if (!wgEl) continue;
      const wgDur = wgEl.querySelector('[data-dur-target="wg"]');
      if (wgDur) {
        const nextSum = buildWorkGroupSummary(b);
        if (wgDur.textContent !== nextSum) wgDur.textContent = nextSum;
      }
      const wgTime = wgEl.querySelector('[data-time-target="wg"]');
      const bTs = formatClock(b.completedAt || b.startedAt);
      if (wgTime && bTs) {
        wgTime.hidden = false;
        if (wgTime.textContent !== bTs) wgTime.textContent = bTs;
      }
      const steps = Array.isArray(b.steps) ? b.steps : [];
      if (steps.length) {
        const thinkNodes = wgEl.querySelectorAll('.step-kind-thinking');
        if (thinkNodes.length) {
          const tById = new Map();
          for (let k = 0; k < thinkNodes.length; k++) {
            if (thinkNodes[k].dataset && thinkNodes[k].dataset.stepId) tById.set(thinkNodes[k].dataset.stepId, thinkNodes[k]);
          }
          for (let j = 0; j < steps.length; j++) {
            const st = steps[j];
            if (!st || st.kind !== 'thinking') continue;
            const sid = st.id || ('step-' + st.stepIndex);
            const tEl = tById.get(sid);
            const span = tEl && tEl.querySelector('[data-dur-target="step-thinking"]');
            if (span) {
              const nextT = st.status === 'running'
                ? ('思考中' + (st.durationMs ? ' ' + formatDuration(st.durationMs) : '…'))
                : ('Thinking' + (st.durationMs ? ' ' + formatDuration(st.durationMs) : ''));
              if (span.textContent !== nextT) span.textContent = nextT;
            }
          }
        }
      }
    }
    return true;
  }

  /* ------------------------------------------------------------------------
     Two-Pane Unified Diff Review Modal
     ------------------------------------------------------------------------ */
  function renderDiffModal(files, initialPath, opts) {
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    const onLoadStepDetail = typeof opts === 'function'
      ? opts
      : (opts && typeof opts.onLoadStepDetail === 'function' ? opts.onLoadStepDetail : null);
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop diff-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', '代码变更审查');

    let totalAdd = 0, totalDel = 0;
    for (let i = 0; i < list.length; i++) {
      totalAdd += Number(list[i].additions || 0);
      totalDel += Number(list[i].deletions || 0);
    }

    let activeIdx = 0;
    if (initialPath) {
      const idx = list.findIndex((f) => (f.path || f.filePath) === initialPath);
      if (idx >= 0) activeIdx = idx;
    }

    const modal = document.createElement('div');
    modal.className = 'diff-modal';
    modal.innerHTML =
      '<div class="diff-modal-head">' +
        '<div class="diff-modal-title">' +
          ICONS.diff +
          '<span>代码变更审查 · ' + list.length + ' 个文件</span>' +
          '<span class="diff-stat"><span class="diff-add">+' + totalAdd + '</span><span class="diff-del">-' + totalDel + '</span></span>' +
        '</div>' +
        '<button type="button" class="icon-btn" data-act="close" aria-label="关闭">' + ICONS.close + '</button>' +
      '</div>' +
      '<div class="diff-modal-body">' +
        '<div class="diff-file-list" role="listbox" aria-label="变更文件列表"></div>' +
        '<div class="diff-viewer-pane">' +
          '<div class="diff-pane-bar">' +
            '<span class="diff-pane-path"></span>' +
            '<div class="step-detail-actions">' +
              '<span class="diff-stat" data-pane-stat></span>' +
              '<button type="button" class="mini-btn" data-act="copy-path">复制路径</button>' +
              '<button type="button" class="mini-btn" data-act="copy-diff">复制 Diff</button>' +
            '</div>' +
          '</div>' +
          '<div class="diff-pane-scroll"></div>' +
        '</div>' +
      '</div>';

    const listEl = modal.querySelector('.diff-file-list');
    const pathEl = modal.querySelector('.diff-pane-path');
    const statEl = modal.querySelector('[data-pane-stat]');
    const scrollEl = modal.querySelector('.diff-pane-scroll');

    let activeLoadSeq = 0;

    function renderActive() {
      const buttons = listEl.querySelectorAll('.diff-file-btn');
      buttons.forEach((b, idx) => b.classList.toggle('is-active', idx === activeIdx));
      const f = list[activeIdx];
      activeLoadSeq++;
      if (!f) {
        pathEl.textContent = '无文件变更';
        statEl.innerHTML = '';
        scrollEl.innerHTML = '<div class="insp-empty">暂无可审查的文件差异</div>';
        return;
      }
      const p = f.path || f.filePath || '(未知文件)';
      pathEl.textContent = p;
      pathEl.title = p;
      statEl.innerHTML = '<span class="diff-add">+' + Number(f.additions || 0) + '</span><span class="diff-del">-' + Number(f.deletions || 0) + '</span>';
      const rawDiff = f.diff || f.unifiedDiff || '';
      if (!rawDiff && f.diffTruncated && f.stepIndex != null && onLoadStepDetail) {
        const seq = activeLoadSeq;
        scrollEl.innerHTML = '<div class="step-lazy-loading is-modal"><span class="live-spinner" aria-hidden="true"></span><span>正在加载完整 Diff…</span></div>';
        scrollEl.scrollTop = 0;
        Promise.resolve(onLoadStepDetail(f.stepIndex)).then((res) => {
          const detail = (res && res.step && typeof res.step === 'object') ? res.step : res;
          const loadedDiff = detail && (detail.diff || detail.unifiedDiff || '');
          if (loadedDiff) {
            f.diff = loadedDiff;
            f.diffTruncated = false;
            if (detail.added != null && !f.additions) f.additions = Number(detail.added);
            if (detail.removed != null && !f.deletions) f.deletions = Number(detail.removed);
          }
          if (seq !== activeLoadSeq || list[activeIdx] !== f) return;
          if (loadedDiff) {
            statEl.innerHTML = '<span class="diff-add">+' + Number(f.additions || 0) + '</span><span class="diff-del">-' + Number(f.deletions || 0) + '</span>';
            scrollEl.innerHTML = buildDiffTableHtml(loadedDiff);
            scrollEl.scrollTop = 0;
          } else {
            scrollEl.innerHTML =
              '<div class="insp-sub-error-card is-inline">' +
                '<div class="insp-sub-error-msg">未能获取该文件的完整 Diff 明细</div>' +
                '<div class="insp-sub-error-actions"><button type="button" class="mini-btn" data-act="retry-diff">重试</button></div>' +
              '</div>';
          }
        }).catch((err) => {
          if (seq !== activeLoadSeq || list[activeIdx] !== f) return;
          const msg = (err && err.message) ? String(err.message) : '加载 Diff 失败';
          scrollEl.innerHTML =
            '<div class="insp-sub-error-card is-inline">' +
              '<div class="insp-sub-error-msg">' + escapeHtml(msg) + '</div>' +
              '<div class="insp-sub-error-actions"><button type="button" class="mini-btn" data-act="retry-diff">重试</button></div>' +
            '</div>';
        });
        return;
      }
      scrollEl.innerHTML = buildDiffTableHtml(rawDiff);
      scrollEl.scrollTop = 0;
    }

    list.forEach((f, idx) => {
      const p = f.path || f.filePath || '(未知文件)';
      const ext = pathExt(p);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diff-file-btn' + (idx === activeIdx ? ' is-active' : '');
      btn.innerHTML =
        (ext ? '<span class="ext-badge" data-ext="' + escapeHtml(ext) + '">' + escapeHtml(ext.slice(0, 4)) + '</span>' : ICONS.file) +
        '<span class="diff-file-meta">' +
          '<span class="diff-file-name" title="' + escapeHtml(p) + '">' + escapeHtml(pathBasename(p) || p) + '</span>' +
          '<span class="diff-file-dir">' + escapeHtml(pathDirname(p)) + '</span>' +
        '</span>' +
        '<span class="diff-stat"><span class="diff-add">+' + Number(f.additions || 0) + '</span><span class="diff-del">-' + Number(f.deletions || 0) + '</span></span>';
      btn.addEventListener('click', () => { activeIdx = idx; renderActive(); });
      listEl.appendChild(btn);
    });

    const close = () => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
    };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop || ev.target.closest('[data-act="close"]')) { close(); return; }
      const retryBtn = ev.target.closest('[data-act="retry-diff"]');
      if (retryBtn) { renderActive(); return; }
      const cp = ev.target.closest('[data-act="copy-path"]');
      if (cp && list[activeIdx]) {
        copyText(list[activeIdx].path || list[activeIdx].filePath || '').then(() => flashCopyButton(cp, '已复制'));
        return;
      }
      const cd = ev.target.closest('[data-act="copy-diff"]');
      if (cd && list[activeIdx]) {
        const txt = list[activeIdx].diff || list[activeIdx].unifiedDiff || '';
        if (!txt && list[activeIdx].diffTruncated) {
          showToast('完整 Diff 尚未加载完成');
          return;
        }
        copyText(txt).then(() => flashCopyButton(cd, '已复制'));
      }
    });

    backdrop.appendChild(modal);
    renderActive();
    return backdrop;
  }

  function openDiffModal(files, initialPath, opts) {
    const root = document.getElementById('modal-root') || document.body;
    root.querySelectorAll('.diff-modal-backdrop').forEach((el) => el.remove());
    const el = renderDiffModal(files, initialPath, opts);
    root.appendChild(el);
    return el;
  }

  /* ------------------------------------------------------------------------
     Right Inspector Renderers — Timeline / Subagents / Changes
     ------------------------------------------------------------------------ */
  function renderInspectorTimeline(thread, onJump) {
    const wrap = document.createElement('div');
    wrap.className = 'insp-timeline';
    if (!thread || !Array.isArray(thread.turns) || !thread.turns.length) {
      wrap.innerHTML = '<div class="insp-empty">当前会话暂无可浏览的时间轴节点</div>';
      return wrap;
    }

    const range = thread.range || {};
    const stats = document.createElement('div');
    stats.className = 'insp-stats-card';
    stats.innerHTML =
      '<div class="insp-stat"><span class="insp-stat-val">' + thread.turns.length + '</span><span class="insp-stat-lbl">已载入回合</span></div>' +
      '<div class="insp-stat"><span class="insp-stat-val">' + (range.totalSteps != null ? range.totalSteps : '—') + '</span><span class="insp-stat-lbl">总步数</span></div>' +
      '<div class="insp-stat"><span class="insp-stat-val">' + ((thread.subagents && thread.subagents.length) || 0) + '</span><span class="insp-stat-lbl">子代理</span></div>';
    wrap.appendChild(stats);

    const list = document.createElement('div');
    list.className = 'insp-list';
    for (let i = 0; i < thread.turns.length; i++) {
      const turn = thread.turns[i];
      const turnId = turn.id || ('turn-' + (turn.index != null ? turn.index : i));
      const prompt = (turn.user && turn.user.text) ? turn.user.text.trim() : ('过程分段 #' + (i + 1));
      const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
      let nSteps = 0, nPlans = 0, nImgs = 0, nErrs = 0;
      for (let j = 0; j < blocks.length; j++) {
        const b = blocks[j];
        if (b.type === 'workGroup' && Array.isArray(b.steps)) nSteps += b.steps.length;
        else if (b.type === 'plan') nPlans++;
        else if (b.type === 'imageView') nImgs++;
        else if (b.type === 'error') nErrs++;
      }
      const fc = normalizeFileChanges(turn.fileChanges);
      const chips = [];
      if (nSteps) chips.push(nSteps + ' 内部步');
      if (nPlans) chips.push('计划 ' + nPlans);
      if (nImgs) chips.push('图片 ' + nImgs);
      if (fc && fc.fileCount) chips.push('变更 ' + fc.fileCount + ' 文件');
      if (nErrs) chips.push('异常 ' + nErrs);

      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'insp-tl-item';
      item.innerHTML =
        '<div class="insp-tl-top">' +
          '<span>#' + (i + 1) + ' · ' + escapeHtml(formatClock(turn.startedAt) || '—') + '</span>' +
          '<span>' + escapeHtml(turn.durationMs > 0 ? formatDuration(turn.durationMs) : (turn.status === 'running' ? '运行中' : '')) + '</span>' +
        '</div>' +
        '<div class="insp-tl-title">' + escapeHtml(prompt.slice(0, 120)) + '</div>' +
        (chips.length ? '<div class="insp-tl-chips">' + chips.map((c) => '<span class="insp-chip">' + escapeHtml(c) + '</span>').join('') + '</div>' : '');

      item.addEventListener('click', () => {
        if (typeof onJump === 'function') {
          onJump(turn.firstStepIndex != null ? turn.firstStepIndex : turnId, turnId);
        }
      });
      list.appendChild(item);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function subagentStatusRank(s) {
    const st = String((s && s.status) || 'done').toLowerCase();
    if (st === 'running' || st === 'working' || st === 'in_progress' || st === 'active') return 0;
    return 1;
  }

  function parseSubagentTimeMs(v) {
    if (!v) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : 0;
  }

  function sortSubagents(list) {
    return list.slice().sort((a, b) => {
      const ra = subagentStatusRank(a);
      const rb = subagentStatusRank(b);
      if (ra !== rb) return ra - rb;
      const ta = parseSubagentTimeMs(a && (a.updatedAt || a.createdAt));
      const tb = parseSubagentTimeMs(b && (b.updatedAt || b.createdAt));
      if (ta !== tb) return tb - ta;
      return 0;
    });
  }

  function shortModelName(raw) {
    if (!raw) return '';
    let m = String(raw).trim().replace(/^models\//i, '');
    m = m.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    return m.length > 26 ? m.slice(0, 25) + '…' : m;
  }

  function resolveSubagentHeaderInfo(thread, activeSub, subThread, loadError) {
    const subs = (thread && Array.isArray(thread.subagents)) ? thread.subagents : [];
    const activeId = typeof activeSub === 'string' ? activeSub : ((activeSub && activeSub.id) || '');
    const meta = subs.find((s) => s.id === activeId) || (activeSub && typeof activeSub === 'object' ? activeSub : { id: activeId, role: activeId });
    const roleText = meta.role || meta.typeName || (subThread && subThread.title) || activeId;
    const isRunning = Boolean((subThread && subThread.running) || meta.status === 'running');
    const isKilled = Boolean(meta.killed && !isRunning);
    const isError = Boolean((loadError && !subThread) || (subThread && subThread.status === 'error') || meta.status === 'error');
    const badgeCls = isRunning ? 'running' : isKilled ? 'killed' : isError ? 'error' : 'done';
    const badgeText = isRunning ? '运行中' : isKilled ? '已结束' : isError ? '异常' : '已完成';
    return { activeId, meta, roleText, badgeCls, badgeText };
  }

  function syncSubagentDetailHeader(wrapOrHead, thread, activeSub, subThread, loadError) {
    if (!wrapOrHead) return false;
    const head = (wrapOrHead.classList && wrapOrHead.classList.contains('insp-sub-detail-head'))
      ? wrapOrHead
      : (wrapOrHead.querySelector ? wrapOrHead.querySelector('.insp-sub-detail-head') : null);
    if (!head) return false;
    const info = resolveSubagentHeaderInfo(thread, activeSub, subThread, loadError);
    const roleEl = head.querySelector('.insp-sub-role');
    if (roleEl) {
      if (roleEl.textContent !== info.roleText) roleEl.textContent = info.roleText;
      if (roleEl.title !== info.roleText) roleEl.title = info.roleText;
    }
    const badgeEl = head.querySelector('.insp-sub-badge');
    if (badgeEl) {
      const nextCls = 'insp-sub-badge is-' + info.badgeCls;
      if (badgeEl.className !== nextCls) badgeEl.className = nextCls;
      if (badgeEl.textContent !== info.badgeText) badgeEl.textContent = info.badgeText;
    }
    const ptSlot = head.querySelector('.insp-sub-pt-slot');
    if (ptSlot) {
      const ptObj = resolveSubagentTelemetryForDetail(thread, info.activeId, subThread);
      const nextHtml = ptObj ? buildSubagentPtHtml(ptObj.stat, ptObj.settings) : '';
      if (nextHtml) {
        ptSlot.hidden = false;
        if (ptSlot.dataset.ptHtml !== nextHtml) {
          ptSlot.dataset.ptHtml = nextHtml;
          ptSlot.innerHTML = nextHtml;
        }
      } else {
        ptSlot.hidden = true;
        if (ptSlot.dataset.ptHtml) {
          ptSlot.dataset.ptHtml = '';
          ptSlot.innerHTML = '';
        }
      }
    }
    return true;
  }

  function createSubagentDetailShell(thread, activeSub, onSelectSub, opts = {}) {
    const safeOpts = opts || {};
    const info = resolveSubagentHeaderInfo(thread, activeSub, safeOpts.subThread, safeOpts.loadError);
    const wrap = document.createElement('div');
    wrap.className = 'insp-subagents is-detail';
    wrap.dataset.subagentId = info.activeId;
    wrap.dataset.detailState = safeOpts.detailState || 'ready';

    const ptObj = resolveSubagentTelemetryForDetail(thread, info.activeId, safeOpts.subThread);
    const ptHtml = ptObj ? buildSubagentPtHtml(ptObj.stat, ptObj.settings) : '';
    const head = document.createElement('div');
    head.className = 'insp-sub-detail-head';
    head.innerHTML =
      '<button type="button" class="mini-btn insp-sub-back-btn" data-act="back">← 返回列表</button>' +
      '<span class="insp-sub-role" style="flex:1" title="' + escapeHtml(info.roleText) + '">' + escapeHtml(info.roleText) + '</span>' +
      '<span class="insp-sub-pt-slot"' + (ptHtml ? ' data-pt-html="' + escapeHtml(ptHtml) + '"' : ' hidden') + '>' + ptHtml + '</span>' +
      '<span class="insp-sub-badge is-' + escapeHtml(info.badgeCls) + '">' + escapeHtml(info.badgeText) + '</span>' +
      '<button type="button" class="mini-btn insp-sub-bottom-btn" data-act="to-bottom" title="跳至最新内容" aria-label="跳至最新内容">↓</button>';

    const scroller = document.createElement('div');
    scroller.className = 'insp-sub-detail-scroll';
    const stream = document.createElement('div');
    stream.className = 'insp-sub-stream';
    scroller.appendChild(stream);

    head.querySelector('[data-act="back"]').addEventListener('click', () => {
      if (typeof onSelectSub === 'function') onSelectSub(null);
    });
    head.querySelector('[data-act="to-bottom"]').addEventListener('click', () => {
      scroller.scrollTop = scroller.scrollHeight;
    });

    wrap.appendChild(head);
    wrap.appendChild(scroller);
    const roleEl = head.querySelector('.insp-sub-role');
    const badgeEl = head.querySelector('.insp-sub-badge');
    const syncHeader = (nextThreadOrSub, nextLoadError) => {
      const nextSub = nextThreadOrSub && Array.isArray(nextThreadOrSub.turns) ? nextThreadOrSub : safeOpts.subThread;
      const nextMain = nextThreadOrSub && Array.isArray(nextThreadOrSub.subagents) ? nextThreadOrSub : thread;
      return syncSubagentDetailHeader(head, nextMain, activeSub, nextSub, nextLoadError);
    };
    return { wrap, head, scroller, stream, roleEl, badgeEl, syncHeader };
  }

  function syncSubagentHistoryBar(streamEl, range, opts = {}) {
    const safeOpts = opts || {};
    const target = (streamEl && streamEl.classList && streamEl.classList.contains('insp-sub-stream'))
      ? streamEl
      : (streamEl && streamEl.querySelector ? (streamEl.querySelector('.insp-sub-stream') || streamEl) : null);
    if (!target) return null;

    let bar = null;
    const children = target.children || [];
    for (let i = 0; i < children.length; i++) {
      if (children[i].classList && children[i].classList.contains('insp-sub-history-bar')) {
        bar = children[i];
        break;
      }
    }

    if (!range || !(range.hasMore || range.hasEarlier)) {
      if (bar) bar.remove();
      return null;
    }

    const totalSteps = Number(range.totalSteps || 0);
    const loadedFrom = Math.max(0, Number(range.loadedFrom || 0));
    const loadedTo = Number(range.loadedTo != null ? range.loadedTo : totalSteps);
    const loadedCount = Math.max(0, loadedTo - loadedFrom);
    const stepChunk = Math.max(1, Number(safeOpts.stepChunk || 200));
    const nextBatch = loadedFrom > 0 ? Math.min(stepChunk, loadedFrom) : stepChunk;
    const infoText = (loadedTo >= totalSteps && totalSteps > 0)
      ? ('已加载最近 ' + loadedCount + ' 步 / 共 ' + totalSteps + ' 步')
      : ('已加载第 ' + (loadedFrom + 1) + '–' + loadedTo + ' 步 / 共 ' + totalSteps + ' 步');
    const loading = Boolean(safeOpts.loadingEarlier);
    const btnText = loading ? '加载中…' : ('加载更早 ' + nextBatch + ' 步');

    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'insp-sub-history-bar';
      bar.innerHTML =
        '<span class="insp-sub-history-info"></span>' +
        '<button type="button" class="mini-btn insp-sub-history-btn" data-act="load-earlier-subagent"></button>';
      const btn = bar.querySelector('[data-act="load-earlier-subagent"]');
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        if (typeof bar._onLoadEarlier === 'function') bar._onLoadEarlier();
      });
      target.insertBefore(bar, target.firstChild);
    } else if (target.firstChild !== bar) {
      target.insertBefore(bar, target.firstChild);
    }

    bar._onLoadEarlier = safeOpts.onLoadEarlierSubagent || null;
    const infoEl = bar.querySelector('.insp-sub-history-info');
    if (infoEl && infoEl.textContent !== infoText) infoEl.textContent = infoText;
    const btnEl = bar.querySelector('[data-act="load-earlier-subagent"]');
    if (btnEl) {
      if (btnEl.textContent !== btnText) btnEl.textContent = btnText;
      btnEl.disabled = loading;
    }
    return bar;
  }

  function renderInspectorSubagents(thread, activeSub, onSelectSub, subThread, ctx, opts = {}) {
    const safeOpts = opts || {};
    const wrap = document.createElement('div');
    wrap.className = 'insp-subagents';
    const subs = (thread && Array.isArray(thread.subagents)) ? thread.subagents : [];

    // Active subagent trajectory view: 固定返回顶栏 + 独立滚动内容区
    if (activeSub) {
      const activeId = typeof activeSub === 'string' ? activeSub : activeSub.id;
      const loadError = safeOpts.loadError ? String(safeOpts.loadError) : '';
      const detailState = !subThread ? (loadError ? 'error' : 'loading') : 'ready';
      const shell = createSubagentDetailShell(thread, activeSub, onSelectSub, { subThread, loadError, detailState });

      if (!subThread) {
        shell.stream.remove();
        if (loadError) {
          const errCard = document.createElement('div');
          errCard.className = 'insp-sub-error-card';
          errCard.setAttribute('role', 'alert');
          errCard.innerHTML =
            '<div class="insp-sub-error-head">' + ICONS.alert + '<span>加载子代理轨迹失败</span></div>' +
            '<div class="insp-sub-error-msg">' + escapeHtml(loadError) + '</div>' +
            '<div class="insp-sub-error-actions">' +
              '<button type="button" class="mini-btn insp-sub-retry-btn" data-act="retry">重试</button>' +
              '<button type="button" class="mini-btn insp-sub-error-back" data-act="back-empty">返回列表</button>' +
            '</div>';
          errCard.querySelector('[data-act="retry"]').addEventListener('click', () => {
            if (typeof safeOpts.onRetry === 'function') safeOpts.onRetry(activeId);
          });
          errCard.querySelector('[data-act="back-empty"]').addEventListener('click', () => {
            if (typeof onSelectSub === 'function') onSelectSub(null);
          });
          shell.scroller.appendChild(errCard);
        } else {
          const loading = document.createElement('div');
          loading.className = 'insp-empty';
          loading.textContent = '正在加载子代理完整轨迹…';
          shell.scroller.appendChild(loading);
        }
        return shell.wrap;
      }

      syncSubagentHistoryBar(shell.stream, subThread.range, {
        loadingEarlier: Boolean(safeOpts.loadingEarlier),
        onLoadEarlierSubagent: safeOpts.onLoadEarlierSubagent
      });

      const subTurns = Array.isArray(subThread.turns) ? subThread.turns : [];
      if (!subTurns.length) {
        const empty = document.createElement('div');
        empty.className = 'insp-empty';
        empty.textContent = '该子代理暂无轨迹步骤';
        shell.stream.appendChild(empty);
      } else {
        const expandedIds = (safeOpts.expandedIds instanceof Set)
          ? safeOpts.expandedIds
          : ((ctx && ctx.expandedIds instanceof Set) ? ctx.expandedIds : new Set());
        const subCtx = {
          basePath: ctx && ctx.basePath,
          resolvedFiles: ctx && ctx.resolvedFiles,
          expandedIds,
          expandAll: false,
          onOpenLightbox: (ctx && ctx.onOpenLightbox) || openLightbox,
          onOpenDiff: (ctx && ctx.onOpenDiff) || openDiffModal,
          onOpenSubagent: onSelectSub,
          onOpenSideQuestion: ctx && ctx.onOpenSideQuestion,
          onLoadStepDetail: (typeof safeOpts.onLoadStepDetail === 'function')
            ? safeOpts.onLoadStepDetail
            : (ctx && ctx.onLoadStepDetail),
          onDomHydrated: (typeof safeOpts.onDomHydrated === 'function')
            ? safeOpts.onDomHydrated
            : (ctx && ctx.onDomHydrated)
        };
        const frag = document.createDocumentFragment();
        for (let i = 0; i < subTurns.length; i++) {
          frag.appendChild(renderTurn(subTurns[i], subCtx));
        }
        shell.stream.appendChild(frag);
      }
      return shell.wrap;
    }

    // Roster list view: Swarm 快捷入口 + 进行中置顶，同组按最近活跃时间倒序
    const hasSwarm = Boolean(thread && thread.swarm && thread.swarm.exists);
    if (hasSwarm) {
      const sw = thread.swarm;
      const swTitle = sw.title || 'Swarm 协同面板';
      const actCnt = Number.isFinite(Number(thread && thread.runningSubagentCount))
        ? Number(thread.runningSubagentCount)
        : subs.filter(s => s && s.status === 'running').length;
      const memCnt = Number(sw.memberCount != null ? sw.memberCount : sw.totalMemberCount) || subs.length;
      const swMeta = actCnt > 0
        ? (actCnt + ' 个运行中' + (memCnt > 0 ? ' · 共 ' + memCnt + ' 成员' : ''))
        : (memCnt > 0 ? ('共 ' + memCnt + ' 成员 · 空闲') : '点击查看协同看板');
      const entry = document.createElement('button');
      entry.type = 'button';
      entry.className = 'insp-swarm-entry' + (actCnt > 0 ? ' is-active-swarm' : '');
      entry.setAttribute('data-open-swarm', '1');
      entry.setAttribute('data-swarm-tab', 'overview');
      entry.innerHTML =
        '<span class="insp-swarm-ico" aria-hidden="true">🐝</span>' +
        '<span class="insp-swarm-info">' +
          '<span class="insp-swarm-cta">打开 Swarm 看板</span>' +
          '<span class="insp-swarm-sub" title="' + escapeHtml(swTitle) + '">' + escapeHtml(swTitle) + ' · ' + escapeHtml(swMeta) + '</span>' +
        '</span>' +
        (actCnt > 0 ? '<span class="insp-swarm-count">' + actCnt + '</span>' : '<span class="insp-swarm-arrow" aria-hidden="true">→</span>');
      wrap.appendChild(entry);
    }

    if (!subs.length) {
      const empty = document.createElement('div');
      empty.className = 'insp-empty';
      empty.textContent = hasSwarm ? '暂无独立子代理轨迹，可点击上方打开 Swarm 看板' : '当前会话未发现 Swarm 或子代理记录';
      wrap.appendChild(empty);
      return wrap;
    }
    const sortedSubs = sortSubagents(subs);
    const pt = thread && thread.powertools && thread.powertools.available && thread.powertools.hasData ? thread.powertools : null;
    const ptSubs = (pt && pt.settings && pt.settings.subagentTelemetry !== false && pt.subagents && typeof pt.subagents === 'object')
      ? pt.subagents
      : null;
    const list = document.createElement('div');
    list.className = 'insp-list';
    for (let i = 0; i < sortedSubs.length; i++) {
      const s = sortedSubs[i];
      const st = s.status || 'done';
      const isKilled = Boolean(s.killed && st !== 'running');
      const badgeCls = isKilled ? 'killed' : st;
      const badgeText = st === 'running' ? '运行中' : isKilled ? '已结束' : st === 'error' ? '异常' : '已完成';
      const ptStat = ptSubs ? ptSubs[s.id] : null;
      const ptHtml = ptStat ? buildSubagentPtHtml(ptStat, pt.settings) : '';
      const modelShort = s.model ? shortModelName(s.model) : '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'insp-sub-item';
      btn.innerHTML =
        '<div class="insp-sub-top">' +
          '<span class="insp-sub-role" title="' + escapeHtml(s.role || s.typeName || s.id) + '">' + escapeHtml(s.role || s.typeName || s.id) + '</span>' +
          ptHtml +
          '<span class="insp-sub-badge is-' + escapeHtml(badgeCls) + '">' + badgeText + '</span>' +
        '</div>' +
        '<div class="insp-sub-meta">' +
          (!ptStat && modelShort ? '<span class="insp-sub-model" title="' + escapeHtml(s.model) + '">' + escapeHtml(modelShort) + '</span>' : '') +
          (s.typeName ? '<span>' + escapeHtml(s.typeName) + '</span>' : '') +
          (s.stepCount != null ? '<span>' + s.stepCount + ' 步</span>' : '') +
          (s.updatedAt ? '<span>' + escapeHtml(formatRelative(s.updatedAt)) + '</span>' : '') +
        '</div>';
      btn.addEventListener('click', () => {
        if (typeof onSelectSub === 'function') onSelectSub(s.id);
      });
      list.appendChild(btn);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function renderInspectorSideQuestions(thread, activeSideId, onSelectSide, sideThread, ctx, opts = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'insp-subagents insp-side-questions';
    const items = (thread && Array.isArray(thread.sideQuestions)) ? thread.sideQuestions : [];

    if (activeSideId) {
      wrap.className = 'insp-subagents insp-side-questions is-detail';
      const fallbackTitle = (opts && opts.fallbackTitle) || '侧问 (/btw)';
      const meta = items.find((x) => x.id === activeSideId) || { id: activeSideId, title: (sideThread && sideThread.title) || fallbackTitle };
      const st = (sideThread && (sideThread.running ? 'running' : sideThread.status)) || meta.status || (opts && opts.loadError ? 'error' : 'done');
      const titleText = (sideThread && sideThread.title) || meta.title || fallbackTitle;
      const head = document.createElement('div');
      head.className = 'insp-sub-detail-head';
      head.innerHTML =
        '<button type="button" class="mini-btn insp-sub-back-btn" data-act="back">← 全部侧问</button>' +
        '<span class="insp-sub-role" style="flex:1" title="' + escapeHtml(titleText) + '">' + escapeHtml(titleText) + '</span>' +
        '<span class="insp-sub-badge is-' + escapeHtml(st === 'idle' ? 'done' : st) + '">' +
          (st === 'running' ? '回答中' : st === 'error' ? '异常' : '已完成') +
        '</span>' +
        '<button type="button" class="mini-btn insp-sub-bottom-btn" data-act="to-bottom" title="跳至最新内容" aria-label="跳至最新内容">↓</button>';
      head.querySelector('[data-act="back"]').addEventListener('click', () => {
        if (typeof onSelectSide === 'function') onSelectSide(null);
      });
      wrap.appendChild(head);

      const scroller = document.createElement('div');
      scroller.className = 'insp-sub-detail-scroll';
      head.querySelector('[data-act="to-bottom"]').addEventListener('click', () => {
        scroller.scrollTop = scroller.scrollHeight;
      });

      const turns = (sideThread && Array.isArray(sideThread.turns)) ? sideThread.turns : [];
      if (!sideThread) {
        const loading = document.createElement('div');
        loading.className = 'insp-empty';
        if (opts && opts.loadError) {
          loading.innerHTML =
            '<div class="insp-btw-error-msg">' + escapeHtml(opts.loadError) + '</div>' +
            '<button type="button" class="mini-btn insp-btw-error-back" data-act="back-empty">返回全部侧问</button>';
          const bbtn = loading.querySelector('[data-act="back-empty"]');
          if (bbtn) {
            bbtn.addEventListener('click', () => {
              if (typeof onSelectSide === 'function') onSelectSide(null);
            });
          }
        } else {
          loading.textContent = '正在加载 /btw 侧问对话…';
        }
        scroller.appendChild(loading);
      } else {
        const stream = document.createElement('div');
        stream.className = 'insp-sub-stream';
        if (!turns.length) {
          stream.innerHTML = '<div class="insp-empty">该 /btw 侧问暂无回复内容</div>';
        } else {
          const sqCtx = {
            basePath: ctx && ctx.basePath,
            resolvedFiles: ctx && ctx.resolvedFiles,
            expandedIds: (opts && opts.expandedIds instanceof Set) ? opts.expandedIds : new Set(),
            expandAll: false,
            isSideQuestionDetail: true,
            readonly: Boolean(opts.readonly),
            onOpenLightbox: (ctx && ctx.onOpenLightbox) || openLightbox,
            onOpenDiff: (ctx && ctx.onOpenDiff) || openDiffModal,
            onOpenSubagent: (ctx && ctx.onOpenSubagent) || null,
            onOpenSideQuestion: (ctx && ctx.onOpenSideQuestion) || null,
            onLoadStepDetail: (opts && typeof opts.onLoadStepDetail === 'function')
              ? opts.onLoadStepDetail
              : (ctx && ctx.onLoadStepDetail),
            onDomHydrated: (opts && typeof opts.onDomHydrated === 'function')
              ? opts.onDomHydrated
              : (ctx && ctx.onDomHydrated),
            onInsertBtwTurn: (!opts.readonly && typeof opts.onInsertBtwTurn === 'function')
              ? opts.onInsertBtwTurn
              : null
          };
          for (let i = 0; i < turns.length; i++) {
            const turn = turns[i];
            const turnIdx = (turn && turn.index != null) ? turn.index : i;
            stream.appendChild(renderTurn(turn, Object.assign({}, sqCtx, {
              sideQuestionId: activeSideId,
              turnIndex: turnIdx
            })));
          }
        }
        scroller.appendChild(stream);
      }
      wrap.appendChild(scroller);

      if (!opts.readonly && typeof opts.onSendReply === 'function') {
        const form = document.createElement('form');
        form.className = 'insp-btw-reply';
        form.innerHTML =
          '<input type="text" class="insp-btw-input" placeholder="在这条 /btw 中继续追问…" ' + (opts.sending ? 'disabled ' : '') + '/>' +
          '<button type="submit" class="mini-btn insp-btw-send" ' + (opts.sending ? 'disabled' : '') + '>' + (opts.sending ? '发送中' : '追问') + '</button>';
        const inp = form.querySelector('.insp-btw-input');
        form.addEventListener('submit', (ev) => {
          ev.preventDefault();
          const val = (inp && inp.value || '').trim();
          if (!val || opts.sending) return;
          opts.onSendReply(activeSideId, val, inp);
        });
        wrap.appendChild(form);
      }
      return wrap;
    }

    if (!items.length) {
      wrap.innerHTML = '<div class="insp-empty">当前会话暂无 /btw 侧问记录</div>';
      return wrap;
    }
    const list = document.createElement('div');
    list.className = 'insp-list';
    for (let i = 0; i < items.length; i++) {
      const sq = items[i];
      const st = sq.running ? 'running' : (sq.status || 'done');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'insp-sub-item insp-btw-item';
      btn.innerHTML =
        '<div class="insp-sub-top">' +
          '<span class="insp-btw-pill">/btw</span>' +
          '<span class="insp-sub-role" style="flex:1">' + escapeHtml(sq.title || '侧问 (/btw)') + '</span>' +
          '<span class="insp-sub-badge is-' + escapeHtml(st) + '">' + (st === 'running' ? '回答中' : st === 'error' ? '异常' : '已完成') + '</span>' +
        '</div>' +
        '<div class="insp-sub-meta">' +
          (sq.sideStepCount != null ? '<span>' + sq.sideStepCount + ' 步</span>' : '') +
          (sq.updatedAt ? '<span>' + escapeHtml(formatRelative(sq.updatedAt)) + '</span>' : '') +
        '</div>';
      btn.addEventListener('click', () => {
        if (typeof onSelectSide === 'function') onSelectSide(sq.id);
      });
      list.appendChild(btn);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function renderInspectorChanges(thread, onOpenDiff, opts) {
    const wrap = document.createElement('div');
    wrap.className = 'insp-changes';
    let files = (thread && Array.isArray(thread.allFileChanges)) ? thread.allFileChanges.filter(Boolean) : [];
    if (!files.length && thread && Array.isArray(thread.turns)) {
      const byPath = new Map();
      for (let i = 0; i < thread.turns.length; i++) {
        const fc = normalizeFileChanges(thread.turns[i].fileChanges);
        if (!fc) continue;
        for (let j = 0; j < fc.files.length; j++) {
          const f = fc.files[j];
          const p = f.path || f.filePath;
          if (p) byPath.set(p, f);
        }
      }
      files = Array.from(byPath.values());
    }

    if (!files.length) {
      wrap.innerHTML = '<div class="insp-empty">当前窗口内暂无代码文件变更</div>';
      return wrap;
    }

    let totalAdd = 0, totalDel = 0;
    for (let i = 0; i < files.length; i++) {
      totalAdd += Number(files[i].additions || 0);
      totalDel += Number(files[i].deletions || 0);
    }

    const head = document.createElement('div');
    head.className = 'insp-changes-head';
    head.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600">' +
        '<span>' + files.length + ' 个文件</span>' +
        '<span class="diff-stat"><span class="diff-add">+' + totalAdd + '</span><span class="diff-del">-' + totalDel + '</span></span>' +
      '</div>' +
      '<button type="button" class="btn-review-diff">全部审查</button>';
    head.querySelector('.btn-review-diff').addEventListener('click', () => {
      const fn = onOpenDiff || openDiffModal;
      fn(files, files[0] && (files[0].path || files[0].filePath), opts);
    });
    wrap.appendChild(head);

    const list = document.createElement('div');
    list.className = 'insp-list';
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const p = f.path || f.filePath || '(未知文件)';
      const ext = pathExt(p);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'insp-change-row';
      row.innerHTML =
        (ext ? '<span class="ext-badge" data-ext="' + escapeHtml(ext) + '">' + escapeHtml(ext.slice(0, 4)) + '</span>' : ICONS.file) +
        '<span class="insp-change-info">' +
          '<span class="insp-change-name" title="' + escapeHtml(p) + '">' + escapeHtml(pathBasename(p) || p) + '</span>' +
          '<span class="insp-change-dir">' + escapeHtml(pathDirname(p)) + '</span>' +
        '</span>' +
        '<span class="diff-stat"><span class="diff-add">+' + Number(f.additions || 0) + '</span><span class="diff-del">-' + Number(f.deletions || 0) + '</span></span>';
      row.addEventListener('click', () => {
        const fn = onOpenDiff || openDiffModal;
        fn(files, p, opts);
      });
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  /* ------------------------------------------------------------------------
     Fullscreen Image Lightbox (Multi-image, Cursor Wheel Zoom, Pinch, Pan)
     ------------------------------------------------------------------------ */
  let activeLightboxCleanup = null;

  function closeLightbox() {
    if (typeof activeLightboxCleanup === 'function') {
      const fn = activeLightboxCleanup;
      activeLightboxCleanup = null;
      fn();
    }
    const root = document.getElementById('lightbox-root');
    if (root) root.innerHTML = '';
  }

  function openLightbox(images, startIndex) {
    closeLightbox();
    const list = (Array.isArray(images) ? images : [images])
      .map((item) => {
        if (!item) return null;
        if (typeof item === 'string') return { src: item, name: pathBasename(item) || '图片' };
        const src = item.fullUrl || item.src || item.url || item.downloadUrl || item.thumbUrl || '';
        return src ? { src, name: item.name || item.title || pathBasename(src) || '图片' } : null;
      })
      .filter(Boolean);
    if (!list.length) return;

    let root = document.getElementById('lightbox-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'lightbox-root';
      root.className = 'lightbox-root';
      document.body.appendChild(root);
    }

    let idx = Math.max(0, Math.min(Number(startIndex) || 0, list.length - 1));
    let scale = 1, fitScale = 1, tx = 0, ty = 0;
    let natW = 0, natH = 0;
    let dragging = false, dragMoved = false, dragStartX = 0, dragStartY = 0, dragOrigX = 0, dragOrigY = 0;
    let pinchStartDist = 0, pinchStartScale = 1, pinchMidX = 0, pinchMidY = 0, pinchOrigX = 0, pinchOrigY = 0;
    let lastTapAt = 0;

    const overlay = document.createElement('div');
    overlay.className = 'lb-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '图片预览');
    overlay.innerHTML =
      '<div class="lb-topbar">' +
        '<div class="lb-meta">' +
          '<span class="lb-counter"></span>' +
          '<span class="lb-title"></span>' +
        '</div>' +
        '<div class="lb-tools">' +
          '<button type="button" class="lb-btn" data-act="zoom-out" title="缩小">−</button>' +
          '<span class="lb-zoom-readout">100%</span>' +
          '<button type="button" class="lb-btn" data-act="zoom-in" title="放大">+</button>' +
          '<button type="button" class="lb-btn" data-act="actual" title="原始 1:1 尺寸">1:1</button>' +
          '<button type="button" class="lb-btn" data-act="fit" title="适应窗口">适应窗口</button>' +
          '<a class="lb-btn" data-act="download" download title="下载原图">' + ICONS.download + '<span>原图</span></a>' +
          '<button type="button" class="lb-btn" data-act="close" aria-label="关闭">' + ICONS.close + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="lb-stage">' +
        '<img class="lb-img" alt="">' +
        (list.length > 1 ? '<button type="button" class="lb-nav is-prev" data-act="prev" aria-label="上一张">' + ICONS.prev + '</button>' : '') +
        (list.length > 1 ? '<button type="button" class="lb-nav is-next" data-act="next" aria-label="下一张">' + ICONS.next + '</button>' : '') +
      '</div>';

    const counterEl = overlay.querySelector('.lb-counter');
    const titleEl = overlay.querySelector('.lb-title');
    const readoutEl = overlay.querySelector('.lb-zoom-readout');
    const dlEl = overlay.querySelector('[data-act="download"]');
    const stage = overlay.querySelector('.lb-stage');
    const imgEl = overlay.querySelector('.lb-img');

    function applyTransform() {
      imgEl.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) scale(' + scale.toFixed(4) + ')';
      readoutEl.textContent = Math.round(scale * 100) + '%';
    }

    function centerAt(newScale) {
      const rect = stage.getBoundingClientRect();
      const minScale = Math.min(0.05, fitScale || 0.05);
      scale = Math.max(minScale, Math.min(8, newScale));
      const w = natW || imgEl.naturalWidth || 400;
      const h = natH || imgEl.naturalHeight || 300;
      tx = (rect.width - w * scale) / 2;
      ty = (rect.height - h * scale) / 2;
      applyTransform();
    }

    function fitToStage() {
      const rect = stage.getBoundingClientRect();
      const w = natW || imgEl.naturalWidth || rect.width || 400;
      const h = natH || imgEl.naturalHeight || rect.height || 300;
      const pad = rect.width < 600 ? 12 : 28;
      fitScale = Math.min(1, (rect.width - pad * 2) / w, (rect.height - pad * 2) / h);
      if (!Number.isFinite(fitScale) || fitScale <= 0) fitScale = 1;
      centerAt(fitScale);
    }

    function zoomAround(factor, clientX, clientY) {
      const rect = stage.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const minScale = Math.min(0.05, fitScale || 0.05);
      const next = Math.max(minScale, Math.min(8, scale * factor));
      const ratio = next / scale;
      tx = px - (px - tx) * ratio;
      ty = py - (py - ty) * ratio;
      scale = next;
      applyTransform();
    }

    function showIndex(nextIdx) {
      idx = (nextIdx + list.length) % list.length;
      const cur = list[idx];
      counterEl.textContent = list.length > 1 ? ((idx + 1) + ' / ' + list.length) : '1 / 1';
      titleEl.textContent = cur.name;
      titleEl.title = cur.name;
      dlEl.href = cur.src;
      dlEl.setAttribute('download', cur.name || 'image');
      natW = 0; natH = 0;
      imgEl.onload = () => {
        natW = imgEl.naturalWidth || 0;
        natH = imgEl.naturalHeight || 0;
        fitToStage();
      };
      imgEl.src = cur.src;
      imgEl.alt = cur.name;
      if (imgEl.complete && imgEl.naturalWidth) {
        natW = imgEl.naturalWidth;
        natH = imgEl.naturalHeight;
        fitToStage();
      }
    }

    const onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
      zoomAround(factor, e.clientX, e.clientY);
    };

    const onMouseDown = (e) => {
      if (e.button !== 0 || e.target.closest('.lb-nav')) return;
      dragging = true;
      dragMoved = false;
      stage.classList.add('is-dragging');
      dragStartX = e.clientX; dragStartY = e.clientY;
      dragOrigX = tx; dragOrigY = ty;
    };
    const onMouseMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.hypot(dx, dy) > 4) dragMoved = true;
      tx = dragOrigX + dx;
      ty = dragOrigY + dy;
      applyTransform();
    };
    const onMouseUp = () => { dragging = false; stage.classList.remove('is-dragging'); };

    const onDblClick = (e) => {
      if (e.target.closest('.lb-nav')) return;
      if (Math.abs(scale - fitScale) < 0.05) zoomAround(Math.max(2, 1 / Math.max(0.25, fitScale)), e.clientX, e.clientY);
      else fitToStage();
    };

    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
    const onTouchStart = (e) => {
      if (e.target.closest('.lb-nav')) return;
      if (e.touches.length === 2) {
        dragging = false;
        const t1 = e.touches[0], t2 = e.touches[1];
        pinchStartDist = touchDist(t1, t2) || 1;
        pinchStartScale = scale;
        const rect = stage.getBoundingClientRect();
        pinchMidX = (t1.clientX + t2.clientX) / 2 - rect.left;
        pinchMidY = (t1.clientY + t2.clientY) / 2 - rect.top;
        pinchOrigX = tx; pinchOrigY = ty;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        if (now - lastTapAt < 280) {
          onDblClick({ clientX: e.touches[0].clientX, clientY: e.touches[0].clientY, target: e.target });
          lastTapAt = 0;
          return;
        }
        lastTapAt = now;
        dragging = true;
        dragMoved = false;
        dragStartX = e.touches[0].clientX; dragStartY = e.touches[0].clientY;
        dragOrigX = tx; dragOrigY = ty;
      }
    };
    const onTouchMove = (e) => {
      e.preventDefault();
      if (e.touches.length === 2 && pinchStartDist > 0) {
        dragMoved = true;
        const dist = touchDist(e.touches[0], e.touches[1]);
        const minScale = Math.min(0.05, fitScale || 0.05);
        const next = Math.max(minScale, Math.min(8, pinchStartScale * (dist / pinchStartDist)));
        const ratio = next / pinchStartScale;
        tx = pinchMidX - (pinchMidX - pinchOrigX) * ratio;
        ty = pinchMidY - (pinchMidY - pinchOrigY) * ratio;
        scale = next;
        applyTransform();
      } else if (e.touches.length === 1 && dragging) {
        const dx = e.touches[0].clientX - dragStartX;
        const dy = e.touches[0].clientY - dragStartY;
        if (Math.hypot(dx, dy) > 4) dragMoved = true;
        tx = dragOrigX + dx;
        ty = dragOrigY + dy;
        applyTransform();
      }
    };
    const onTouchEnd = (e) => {
      if (e.touches.length < 2) pinchStartDist = 0;
      if (e.touches.length === 0) dragging = false;
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
      else if (e.key === 'ArrowLeft' && list.length > 1) { e.preventDefault(); showIndex(idx - 1); }
      else if (e.key === 'ArrowRight' && list.length > 1) { e.preventDefault(); showIndex(idx + 1); }
      else if (e.key === '+' || e.key === '=') { const r = stage.getBoundingClientRect(); zoomAround(1.25, r.left + r.width / 2, r.top + r.height / 2); }
      else if (e.key === '-') { const r = stage.getBoundingClientRect(); zoomAround(1 / 1.25, r.left + r.width / 2, r.top + r.height / 2); }
      else if (e.key === '0') fitToStage();
    };
    const onResize = () => fitToStage();

    overlay.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) {
        if (dragMoved) { dragMoved = false; return; }
        if (e.target === stage) closeLightbox();
        return;
      }
      const act = btn.getAttribute('data-act');
      const r = stage.getBoundingClientRect();
      if (act === 'close') closeLightbox();
      else if (act === 'prev') showIndex(idx - 1);
      else if (act === 'next') showIndex(idx + 1);
      else if (act === 'zoom-in') zoomAround(1.25, r.left + r.width / 2, r.top + r.height / 2);
      else if (act === 'zoom-out') zoomAround(1 / 1.25, r.left + r.width / 2, r.top + r.height / 2);
      else if (act === 'actual') centerAt(1);
      else if (act === 'fit') fitToStage();
    });

    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('mousedown', onMouseDown);
    stage.addEventListener('dblclick', onDblClick);
    stage.addEventListener('touchstart', onTouchStart, { passive: true });
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    stage.addEventListener('touchend', onTouchEnd);
    global.addEventListener('mousemove', onMouseMove);
    global.addEventListener('mouseup', onMouseUp);
    global.addEventListener('keydown', onKeyDown);
    global.addEventListener('resize', onResize);

    activeLightboxCleanup = () => {
      global.removeEventListener('mousemove', onMouseMove);
      global.removeEventListener('mouseup', onMouseUp);
      global.removeEventListener('keydown', onKeyDown);
      global.removeEventListener('resize', onResize);
    };

    root.appendChild(overlay);
    showIndex(idx);
  }

  /* ------------------------------------------------------------------------
     Powertools 兼容遥测与任务进度渲染（零外部依赖 / XSS 安全）
     ------------------------------------------------------------------------ */
  function formatCompactTokens(n, tokenUnit) {
    const val = Number(n);
    if (!Number.isFinite(val) || val < 0) return '0';
    if (tokenUnit === 'full') return Math.round(val).toLocaleString('en-US');
    if (val >= 1e6) return (val / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (val >= 1e3) return (val / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(val));
  }

  function formatCurrency(usd, settings) {
    const val = Number(usd);
    if (!Number.isFinite(val) || val < 0) return '';
    const isCny = settings && settings.currency === 'CNY';
    const fx = (settings && Number(settings.fxRate) > 0) ? Number(settings.fxRate) : 6.7;
    const amount = isCny ? val * fx : val;
    const sym = isCny ? '¥' : '$';
    if (amount > 0 && amount < 0.01) return '<' + sym + '0.01';
    return sym + amount.toFixed(2);
  }

  function formatMmSs(ms) {
    const val = Number(ms);
    if (!Number.isFinite(val) || val < 0) return '';
    const totalSec = Math.floor(val / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return h + ':' + pad2(m) + ':' + pad2(s);
    return pad2(m) + ':' + pad2(s);
  }

  function buildTurnPowertoolsMetaHtml(meta, settings) {
    if (!meta || (settings && settings.turnMeta === false)) return '';
    const tokenUnit = settings && settings.tokenUnit;
    const costText = Number.isFinite(meta.costUsd) && meta.costUsd >= 0 ? formatCurrency(meta.costUsd, settings) : '';
    const hasIo = (meta.totalInputTokens > 0 || meta.outputTokens > 0);
    if (!costText && !meta.shortModel && !hasIo && meta.cacheHitPercent == null) return '';

    const tips = [];
    const modelFull = (Array.isArray(meta.models) && meta.models.length) ? meta.models.join(' → ') : meta.modelName;
    if (modelFull) tips.push('模型: ' + modelFull);
    if (meta.totalInputTokens > 0) {
      tips.push('总输入: ' + formatCompactTokens(meta.totalInputTokens, tokenUnit) +
        ' (新增 ' + formatCompactTokens(meta.newInputTokens, tokenUnit) +
        ' / 缓存 ' + formatCompactTokens(meta.cacheReadTokens, tokenUnit) + ')');
    }
    if (meta.cacheHitPercent != null) tips.push('缓存命中: ' + meta.cacheHitPercent + '%');
    if (meta.outputTokens > 0) tips.push('输出: ' + formatCompactTokens(meta.outputTokens, tokenUnit));
    if (meta.thinkingTokens > 0) tips.push('思考: ' + formatCompactTokens(meta.thinkingTokens, tokenUnit));
    if (meta.tps != null) tips.push('速度: ' + meta.tps + ' tok/s');
    if (meta.requestCount > 0) tips.push('请求: ' + meta.requestCount + ' 次');
    if (costText) tips.push('费用: ' + costText);

    const parts = [];
    if (meta.shortModel) parts.push('<span class="turn-pt-model">' + escapeHtml(meta.shortModel) + '</span>');
    if (meta.cacheHitPercent != null) parts.push('<span>缓存 ' + escapeHtml(String(meta.cacheHitPercent)) + '%</span>');
    if (hasIo) {
      parts.push('<span>输入 ' + escapeHtml(formatCompactTokens(meta.totalInputTokens, tokenUnit)) +
        ' / 输出 ' + escapeHtml(formatCompactTokens(meta.outputTokens, tokenUnit)) + '</span>');
    }
    if (costText) parts.push('<span>' + escapeHtml(costText) + '</span>');
    return '<span class="turn-pt-meta" title="' + escapeHtml(tips.join('\n')) + '">' + parts.join('') + '</span>';
  }

  function renderContextRingSvg(percent) {
    const pct = Number.isFinite(Number(percent)) ? Math.max(0, Math.min(100, Number(percent))) : 0;
    const r = 5.6;
    const c = 2 * Math.PI * r;
    const offset = c - (pct / 100) * c;
    return '<svg class="pt-ring-svg" viewBox="0 0 16 16" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="' + r + '" fill="none" stroke="currentColor" stroke-width="2" opacity="0.22"/>' +
      (pct > 0
        ? '<circle cx="8" cy="8" r="' + r + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
          'stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '" transform="rotate(-90 8 8)"/>'
        : '') +
      '</svg>';
  }

  function renderSpeedGaugeSvg() {
    return '<svg class="pt-speed-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M2.6 11.4A6 6 0 1 1 13.4 11.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
      '<path d="M8 8.4L11.2 5.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '<circle cx="8" cy="8.6" r="1.2" fill="currentColor"/>' +
      '</svg>';
  }

  function buildSubagentPtHtml(stat, ptSettings) {
    if (!stat || typeof stat !== 'object') return '';
    const tu = ptSettings && ptSettings.tokenUnit;
    const pct = stat.usedPercent;
    const pctText = pct != null
      ? ((stat.compactedPending ? '≈' : '') + pct + '%')
      : (stat.usedTokens > 0 ? formatCompactTokens(stat.usedTokens, tu) : '');
    const model = stat.shortModel || (stat.modelName ? shortModelName(stat.modelName) : '');
    if (!pctText && !model) return '';

    const toneCls = pct >= 95 ? ' is-danger' : (pct >= 80 ? ' is-warn' : ' is-info');
    const tips = [];
    if (stat.modelName) tips.push('模型: ' + stat.modelName);
    if (stat.usedTokens > 0 || stat.maxTokens) {
      tips.push('上下文: ' + formatCompactTokens(stat.usedTokens || 0, tu) +
        (stat.maxTokens ? ' / ' + formatCompactTokens(stat.maxTokens, tu) : '') +
        (pct != null ? ' (' + pct + '%)' : ''));
    }
    const spd = stat.tps != null ? stat.tps : stat.latestTps;
    if (spd != null) tips.push('速度: ' + spd + ' tok/s');
    if (Number.isFinite(stat.costUsd) && stat.costUsd >= 0) tips.push('费用: ' + formatCurrency(stat.costUsd, ptSettings));

    return (
      '<span class="pt-sub-telemetry" title="' + escapeHtml(tips.join('\n')) + '">' +
        (pctText
          ? '<span class="pt-sub-ctx' + toneCls + '">' +
              renderContextRingSvg(pct) +
              '<span>' + escapeHtml(pctText) + '</span>' +
            '</span>'
          : '') +
        (model ? '<span class="pt-sub-model">' + escapeHtml(model) + '</span>' : '') +
      '</span>'
    );
  }

  function resolveSubagentTelemetryForDetail(thread, activeId, subThread) {
    const subPt = subThread && subThread.powertools && subThread.powertools.available && subThread.powertools.hasData
      ? subThread.powertools
      : null;
    if (subPt && (!subPt.settings || subPt.settings.subagentTelemetry !== false)) {
      const cw = subPt.contextWindow || {};
      const tel = subPt.telemetry || {};
      const lastTurnMeta = Array.isArray(subPt.turnsMeta) && subPt.turnsMeta.length ? subPt.turnsMeta[subPt.turnsMeta.length - 1] : null;
      const modelName = (lastTurnMeta && lastTurnMeta.modelName) || '';
      const shortModel = (lastTurnMeta && lastTurnMeta.shortModel) || '';
      return {
        settings: subPt.settings,
        stat: {
          modelName,
          shortModel,
          usedPercent: cw.usedPercent,
          usedTokens: cw.usedTokens,
          maxTokens: cw.maxTokens,
          compactedPending: cw.compactedPending,
          tps: tel.tps,
          latestTps: tel.latestTps,
          costUsd: tel.costUsd,
        },
      };
    }
    const mainPt = thread && thread.powertools && thread.powertools.available && thread.powertools.hasData
      ? thread.powertools
      : null;
    if (mainPt && mainPt.settings && mainPt.settings.subagentTelemetry !== false && mainPt.subagents && activeId && mainPt.subagents[activeId]) {
      return { settings: mainPt.settings, stat: mainPt.subagents[activeId] };
    }
    return null;
  }

  function renderComposerTelemetry(pt, activeKind) {
    if (!pt || !pt.available || !pt.hasData) return '';
    const st = pt.settings || {};
    const cw = pt.contextWindow || {};
    const tel = pt.telemetry || {};
    const showCtx = st.contextRing !== false && (cw.usedPercent != null || cw.usedTokens > 0);
    const showSpd = st.speedStats !== false && (tel.latestTps != null || tel.tps != null);
    if (!showCtx && !showSpd) return '';

    const muted = st.tone === 'muted';
    const compact = Boolean(st.compact);
    const chunks = [];

    if (showCtx) {
      const prefix = cw.compactedPending ? '≈' : '';
      const pct = cw.usedPercent;
      const ringText = pct != null
        ? (pct > 0 ? prefix + pct + '%' : '0%')
        : prefix + formatCompactTokens(cw.usedTokens, st.tokenUnit);
      const toneCls = muted ? '' : (pct >= 95 ? ' is-danger' : (pct >= 80 ? ' is-warn' : ''));
      const actCls = activeKind === 'context' ? ' is-active' : '';
      chunks.push(
        '<button type="button" class="pt-ind-btn' + toneCls + actCls + '" data-pt-pop="context" ' +
          'aria-expanded="' + (activeKind === 'context' ? 'true' : 'false') + '" title="上下文窗口详情">' +
          renderContextRingSvg(pct) +
          (compact ? '' : '<span class="pt-ind-val">' + escapeHtml(ringText) + '</span>') +
        '</button>'
      );
    }

    if (showSpd) {
      const tps = tel.latestTps != null ? tel.latestTps : tel.tps;
      const toneCls = muted ? '' : (tps >= 60 ? ' is-ok' : (tps < 25 ? ' is-warn' : ''));
      const actCls = activeKind === 'speed' ? ' is-active' : '';
      chunks.push(
        '<button type="button" class="pt-ind-btn' + toneCls + actCls + '" data-pt-pop="speed" ' +
          'aria-expanded="' + (activeKind === 'speed' ? 'true' : 'false') + '" title="生成速度与会话统计">' +
          renderSpeedGaugeSvg() +
          (compact ? '' : '<span class="pt-ind-val">' + escapeHtml(String(tps)) + ' tok/s</span>') +
        '</button>'
      );
    }
    return chunks.join('');
  }

  const PT_CTX_PALETTE = ['#2563eb', '#ea580c', '#0d9488', '#64748b', '#78716c', '#6366f1', '#8b5cf6', '#94a3b8'];

  function resolveCtxCategoryMeta(cat, idx) {
    const key = String((cat && cat.key) || '').toLowerCase();
    const raw = String((cat && cat.label) || key || '').trim();
    const norm = raw.toLowerCase();
    if (key === 'free' || norm === '剩余空间' || norm === 'free') {
      return { name: '剩余空间', color: 'var(--bg-subtle)', isFree: true };
    }
    if (norm === 'chat messages' || norm === 'messages' || key === 'messages-compacted' || norm === '消息') {
      return { name: '消息', color: '#2563eb' };
    }
    if (norm === 'system prompt' || norm === '系统提示') return { name: '系统提示', color: '#ea580c' };
    if (norm === 'system tools' || norm === '系统工具') return { name: '系统工具', color: '#0d9488' };
    if (norm === 'rules' || norm === '规则') return { name: '规则', color: '#64748b' };
    if (norm === 'skills' || key === 'skills' || norm === '技能') return { name: '技能', color: '#78716c' };
    if (norm === 'subagents' || norm === '子智能体') return { name: '子智能体', color: '#6366f1' };
    if (norm === 'plugins' || norm === '插件') return { name: '插件', color: '#8b5cf6' };
    if (norm === 'mcp tools' || norm === 'mcp 工具') return { name: 'MCP 工具', color: '#94a3b8' };
    if (norm === 'other' || norm === 'overhead' || norm === '其他开销') return { name: '其他开销', color: '#9ca3af' };
    if (norm === '输入上下文' || key === 'input') return { name: '输入上下文', color: '#2563eb' };
    return { name: raw || '其他', color: PT_CTX_PALETTE[idx % PT_CTX_PALETTE.length] };
  }

  function formatCompactDurationCn(ms) {
    const val = Number(ms);
    if (!Number.isFinite(val) || val < 0) return '—';
    if (val === 0) return '0秒';
    if (val < 1000) return Math.round(val) + 'ms';
    const totalSec = Math.round(val / 1000);
    if (totalSec < 60) return totalSec + '秒';
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return h + '时' + (m > 0 ? m + '分' : '');
    return m + '分' + (s > 0 ? s + '秒' : '');
  }

  function collectSubagentPopoverItems(pt, thread) {
    const st = (pt && pt.settings) || {};
    if (st.subagentTelemetry === false || !pt || !pt.subagents || typeof pt.subagents !== 'object') return [];
    const metaById = new Map();
    const rawSubs = (thread && Array.isArray(thread.subagents)) ? thread.subagents : [];
    for (let i = 0; i < rawSubs.length; i++) {
      if (rawSubs[i] && rawSubs[i].id) metaById.set(rawSubs[i].id, rawSubs[i]);
    }
    const items = [];
    for (const [id, stat] of Object.entries(pt.subagents)) {
      if (!stat || typeof stat !== 'object') continue;
      const meta = metaById.get(id) || null;
      const title = (meta && (meta.role || meta.typeName)) || ('子智能体 ' + id.slice(0, 6));
      const status = (meta && meta.status) || 'done';
      items.push({ id, title, status, stat });
    }
    items.sort((a, b) => {
      const ar = a.status === 'running' ? 1 : 0;
      const br = b.status === 'running' ? 1 : 0;
      if (ar !== br) return br - ar;
      return (b.stat.usedPercent ?? -1) - (a.stat.usedPercent ?? -1);
    });
    return items;
  }

  function renderTelemetryPopover(pt, kind, opts) {
    if (!pt || !pt.available || !pt.hasData || !kind) return '';
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const st = pt.settings || {};
    const tu = st.tokenUnit;
    const subItems = collectSubagentPopoverItems(pt, safeOpts.thread);
    const hasSubs = subItems.length > 0;
    const activeTab = (hasSubs && safeOpts.tab === 'subagents') ? 'subagents' : 'main';
    const moreOpen = Boolean(safeOpts.moreOpen);
    const settingsOpen = Boolean(safeOpts.settingsOpen);
    const refreshingRates = Boolean(safeOpts.refreshingRates);

    const gearBtn = '<button type="button" class="pt-pop-gear' + (settingsOpen ? ' is-active' : '') +
      '" data-pt-pop-act="toggle-settings" aria-expanded="' + (settingsOpen ? 'true' : 'false') +
      '" title="遥测显示设置">⚙</button>';
    const closeBtn = '<button type="button" class="pt-pop-close" data-pt-pop-act="close" aria-label="关闭弹窗" title="关闭">✕</button>';

    let settingsPanelHtml = '';
    if (settingsOpen) {
      const segBtn = (key, val, label, active) =>
        '<button type="button" class="pt-set-seg-btn' + (active ? ' is-active' : '') +
          '" data-pt-set-key="' + key + '" data-pt-set-val="' + val + '">' + escapeHtml(label) + '</button>';
      const chipBtn = (key, curBool, label) =>
        '<button type="button" class="pt-set-chip' + (curBool ? ' is-on' : '') +
          '" data-pt-set-key="' + key + '" data-pt-set-val="' + (curBool ? 'false' : 'true') + '">' +
          escapeHtml(label) + '</button>';
      const curCurrency = st.currency === 'CNY' ? 'CNY' : 'USD';
      const curPricing = st.pricingMode === 'promo' ? 'promo' : 'standard';
      const curUnit = st.tokenUnit === 'full' ? 'full' : 'compact';
      const curTone = st.tone === 'muted' ? 'muted' : 'semantic';
      const fxText = curCurrency === 'CNY' && Number(st.fxRate) > 0 ? (' · 1 USD = ¥' + Number(st.fxRate).toFixed(2)) : '';
      settingsPanelHtml =
        '<div class="pt-pop-settings">' +
          '<div class="pt-set-row">' +
            '<span class="pt-set-lbl">币种' + escapeHtml(fxText) + '</span>' +
            '<div class="pt-set-seg">' +
              segBtn('currency', 'USD', 'USD ($)', curCurrency === 'USD') +
              segBtn('currency', 'CNY', 'CNY (¥)', curCurrency === 'CNY') +
            '</div>' +
          '</div>' +
          '<div class="pt-set-row">' +
            '<span class="pt-set-lbl">计价</span>' +
            '<div class="pt-set-seg">' +
              segBtn('pricingMode', 'standard', '标准', curPricing === 'standard') +
              segBtn('pricingMode', 'promo', '优惠', curPricing === 'promo') +
            '</div>' +
          '</div>' +
          '<div class="pt-set-row">' +
            '<span class="pt-set-lbl">Token</span>' +
            '<div class="pt-set-seg">' +
              segBtn('tokenUnit', 'compact', '缩写', curUnit === 'compact') +
              segBtn('tokenUnit', 'full', '完整', curUnit === 'full') +
            '</div>' +
          '</div>' +
          '<div class="pt-set-row">' +
            '<span class="pt-set-lbl">样式</span>' +
            '<div class="pt-set-seg">' +
              segBtn('tone', 'semantic', '语义色', curTone === 'semantic') +
              segBtn('tone', 'muted', '柔和', curTone === 'muted') +
              chipBtn('compact', Boolean(st.compact), '紧凑') +
            '</div>' +
          '</div>' +
          '<div class="pt-set-chips">' +
            chipBtn('contextRing', st.contextRing !== false, '上下文环') +
            chipBtn('speedStats', st.speedStats !== false, '速度统计') +
            chipBtn('progress', st.progress !== false, '任务进度') +
            chipBtn('turnMeta', st.turnMeta !== false, '轮次统计') +
            chipBtn('subagentTelemetry', st.subagentTelemetry !== false, '子智能体') +
          '</div>' +
          '<button type="button" class="pt-set-refresh" data-pt-pop-act="refresh-rates"' + (refreshingRates ? ' disabled' : '') + '>' +
            (refreshingRates ? '刷新中…' : '刷新定价与汇率') +
          '</button>' +
        '</div>';
    }
    const tabsHtml = hasSubs
      ? '<div class="pt-pop-tabs" role="tablist">' +
          '<button type="button" class="pt-pop-tab' + (activeTab === 'main' ? ' is-active' : '') + '" data-pt-pop-tab="main" role="tab" aria-selected="' + (activeTab === 'main' ? 'true' : 'false') + '">' +
            (kind === 'context' ? '概览' : '主会话') +
          '</button>' +
          '<button type="button" class="pt-pop-tab' + (activeTab === 'subagents' ? ' is-active' : '') + '" data-pt-pop-tab="subagents" role="tab" aria-selected="' + (activeTab === 'subagents' ? 'true' : 'false') + '">' +
            '子智能体 <span class="pt-pop-tab-cnt">' + subItems.length + '</span>' +
          '</button>' +
        '</div>'
      : '';

    if (kind === 'context') {
      const cw = pt.contextWindow || {};
      const pct = cw.usedPercent;
      const pctLabel = pct != null ? ((cw.compactedPending ? '≈' : '') + pct.toFixed(1) + '%') : '—';
      const usedStr = formatCompactTokens(cw.usedTokens || 0, tu);
      const maxStr = cw.maxTokens ? formatCompactTokens(cw.maxTokens, tu) : '未知';
      const compactBadge = cw.compactedPending
        ? '<span class="pt-pop-pill is-accent">刚完成压缩（估）</span>'
        : (cw.compactions > 0 ? '<span class="pt-pop-pill">已压缩 ' + cw.compactions + ' 次</span>' : '');

      const headHtml =
        '<div class="pt-pop-sticky">' +
          '<div class="pt-pop-handle" aria-hidden="true"></div>' +
          '<div class="pt-pop-head">' +
            '<span class="pt-pop-title">上下文窗口</span>' +
            '<div class="pt-pop-head-right">' + compactBadge + gearBtn + closeBtn + '</div>' +
          '</div>' +
          tabsHtml +
        '</div>';

      let bodyHtml = '';
      if (activeTab === 'subagents' && hasSubs) {
        bodyHtml =
          '<div class="pt-pop-sublist">' +
            subItems.map(({ id, title, status, stat }) => {
              const barPct = Math.min(100, Math.max(0, stat.usedPercent ?? 0));
              const barCls = stat.usedPercent >= 95 ? ' is-err' : (stat.usedPercent >= 80 ? ' is-warn' : ' is-info');
              const dotCls = status === 'running' ? ' is-live' : (status === 'killed' ? ' is-muted' : ' is-ok');
              const capText = stat.maxTokens
                ? (formatCompactTokens(stat.usedTokens || 0, tu) + ' / ' + formatCompactTokens(stat.maxTokens, tu))
                : formatCompactTokens(stat.usedTokens || 0, tu);
              const metaBits = [];
              if (stat.totalTokens > 0) metaBits.push('总 ' + formatCompactTokens(stat.totalTokens, tu));
              if (stat.cacheHitPercent != null) metaBits.push('缓存 ' + stat.cacheHitPercent + '%');
              const spd = stat.tps != null ? stat.tps : stat.latestTps;
              if (spd != null) metaBits.push(spd + ' tok/s');
              if (Number.isFinite(stat.costUsd) && stat.costUsd > 0) metaBits.push(formatCurrency(stat.costUsd, st));
              return (
                '<button type="button" class="pt-pop-subcard" data-pt-open-sub="' + escapeHtml(id) + '" title="' + escapeHtml(stat.modelName || title) + '">' +
                  '<div class="pt-pop-subcard-top">' +
                    '<span class="pt-pop-dot' + dotCls + '" aria-hidden="true"></span>' +
                    '<span class="pt-pop-subcard-name">' + escapeHtml(title) + '</span>' +
                    (stat.shortModel ? '<span class="pt-pop-pill">' + escapeHtml(stat.shortModel) + '</span>' : '') +
                    (stat.compactions > 0 ? '<span class="pt-pop-pill">' + stat.compactions + '</span>' : '') +
                    (stat.usedPercent != null ? '<strong class="pt-pop-subcard-pct">' + escapeHtml(stat.usedPercent.toFixed(1)) + '%</strong>' : '') +
                  '</div>' +
                  '<div class="pt-pop-subcard-bar-row">' +
                    '<div class="pt-pop-thin-bar"><i class="' + barCls + '" style="width:' + barPct + '%"></i></div>' +
                    '<span class="pt-pop-cap">' + escapeHtml(capText) + '</span>' +
                  '</div>' +
                  (metaBits.length ? '<div class="pt-pop-subcard-meta">' + metaBits.map(x => '<span>' + escapeHtml(x) + '</span>').join('') + '</div>' : '') +
                '</button>'
              );
            }).join('') +
          '</div>';
      } else {
        const cats = (Array.isArray(cw.categories) ? cw.categories : []).filter(c => c && (c.tokens > 0 || c.key === 'free'));
        const usedCats = cats.filter(c => c.key !== 'free' && (c.percent || 0) > 0);
        const segBarHtml =
          '<div class="pt-ctx-segbar" role="meter" aria-label="上下文用量">' +
            usedCats.map((c, idx) => {
              const meta = resolveCtxCategoryMeta(c, idx);
              return '<span style="width:' + Math.max(0.5, c.percent || 0) + '%;background:' + meta.color + '"></span>';
            }).join('') +
          '</div>';
        const catsListHtml = cats.length
          ? '<div class="pt-ctx-rows">' +
              cats.map((c, idx) => {
                const meta = resolveCtxCategoryMeta(c, idx);
                const swatchStyle = 'background:' + meta.color + (meta.isFree ? ';box-shadow:inset 0 0 0 1px var(--border-strong)' : '');
                return '<div class="pt-ctx-row">' +
                  '<span class="pt-ctx-swatch" style="' + swatchStyle + '" aria-hidden="true"></span>' +
                  '<span class="pt-ctx-name">' + escapeHtml(meta.name) + '</span>' +
                  '<span class="pt-ctx-tok">' + escapeHtml(formatCompactTokens(c.tokens, tu)) + '</span>' +
                  '<span class="pt-ctx-pct">' + escapeHtml(c.percent == null ? '-' : Number(c.percent).toFixed(1) + '%') + '</span>' +
                '</div>';
              }).join('') +
            '</div>'
          : '';

        const stepTotalIn = (cw.cacheReadTokens || 0) + (cw.inputTokens || 0);
        let stepCacheHtml = '';
        if (stepTotalIn > 0) {
          const cachePctNum = Math.min(100, Math.max(0, (cw.cacheReadTokens / stepTotalIn) * 100));
          const newPctNum = Math.max(0, 100 - cachePctNum);
          stepCacheHtml =
            '<div class="pt-pop-sec pt-step-cache">' +
              '<div class="pt-step-cache-bar">' +
                (cachePctNum > 0 ? '<span class="is-cached" style="width:' + cachePctNum.toFixed(2) + '%"></span>' : '') +
                (newPctNum > 0 ? '<span class="is-new" style="width:' + newPctNum.toFixed(2) + '%"></span>' : '') +
              '</div>' +
              '<div class="pt-ctx-row">' +
                '<span class="pt-ctx-dot is-cached" aria-hidden="true"></span>' +
                '<span class="pt-ctx-name">缓存复用上下文</span>' +
                '<span class="pt-ctx-tok">' + escapeHtml(formatCompactTokens(cw.cacheReadTokens || 0, tu)) + '</span>' +
                '<span class="pt-ctx-pct">' + escapeHtml(cachePctNum.toFixed(1) + '%') + '</span>' +
              '</div>' +
              '<div class="pt-ctx-row">' +
                '<span class="pt-ctx-dot is-new" aria-hidden="true"></span>' +
                '<span class="pt-ctx-name">本步新增输入</span>' +
                '<span class="pt-ctx-tok">' + escapeHtml(formatCompactTokens(cw.inputTokens || 0, tu)) + '</span>' +
                '<span class="pt-ctx-pct">' + escapeHtml(newPctNum.toFixed(1) + '%') + '</span>' +
              '</div>' +
            '</div>';
        }

        const models = Array.isArray(cw.models) ? cw.models : [];
        let modelsHtml = '';
        if (cw.hasOrchestrator && models.length > 1) {
          modelsHtml =
            '<div class="pt-pop-sec">' +
              '<div class="pt-pop-sec-title">Orchestrator 上下文</div>' +
              '<div class="pt-orch-list">' +
                models.map(m => {
                  const roleText = m.role === 'execution' ? '执行' : (m.role === 'planner' ? '规划' : '');
                  const barPct = Math.min(100, Math.max(0, m.usedPercent ?? 0));
                  const barCls = m.usedPercent >= 95 ? ' is-err' : (m.usedPercent >= 80 ? ' is-warn' : (m.isCurrent ? ' is-info' : ' is-soft-info'));
                  const capStr = m.maxTokens ? (formatCompactTokens(m.usedTokens, tu) + ' / ' + formatCompactTokens(m.maxTokens, tu)) : formatCompactTokens(m.usedTokens, tu);
                  return '<div class="pt-orch-item" title="' + escapeHtml(m.fullName || m.shortName) + '">' +
                    '<div class="pt-orch-top">' +
                      '<span class="pt-orch-dot' + (m.isCurrent ? ' is-current' : '') + '" aria-hidden="true"></span>' +
                      (roleText ? '<span class="pt-pop-pill">' + escapeHtml(roleText) + '</span>' : '') +
                      '<span class="pt-orch-name' + (m.isCurrent ? ' is-current' : '') + '">' + escapeHtml(m.shortName || m.fullName) + '</span>' +
                      (m.isCurrent ? '<span class="pt-pop-pill is-accent">当前</span>' : '') +
                      (m.compactions > 0 ? '<span class="pt-pop-pill">' + m.compactions + '</span>' : '') +
                      (m.usedPercent != null ? '<strong class="pt-orch-pct">' + escapeHtml(m.usedPercent.toFixed(1)) + '%</strong>' : '') +
                    '</div>' +
                    '<div class="pt-pop-subcard-bar-row">' +
                      '<div class="pt-pop-thin-bar"><i class="' + barCls + '" style="width:' + barPct + '%"></i></div>' +
                      '<span class="pt-pop-cap">' + escapeHtml(capStr) + '</span>' +
                    '</div>' +
                  '</div>';
                }).join('') +
              '</div>' +
            '</div>';
        }

        bodyHtml =
          '<div class="pt-ctx-summary">' +
            '<strong>已使用 ' + escapeHtml(pctLabel) + '</strong>' +
            '<span>' + escapeHtml(usedStr) + ' / ' + escapeHtml(maxStr) + '</span>' +
          '</div>' +
          segBarHtml +
          catsListHtml +
          stepCacheHtml +
          modelsHtml;
      }

      return headHtml + '<div class="pt-pop-scroll">' + settingsPanelHtml + bodyHtml + '</div>';
    }

    if (kind === 'speed') {
      const tel = pt.telemetry || {};
      const statRow = (label, val) =>
        '<div class="pt-stat-row"><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(val) + '</strong></div>';

      const headHtml =
        '<div class="pt-pop-sticky">' +
          '<div class="pt-pop-handle" aria-hidden="true"></div>' +
          '<div class="pt-pop-head">' +
            '<span class="pt-pop-title">会话统计</span>' +
            '<div class="pt-pop-head-right">' +
              (tel.latestTps != null ? '<span class="pt-pop-pill is-accent">' + escapeHtml(String(tel.latestTps)) + ' tok/s</span>' : '') +
              gearBtn +
              closeBtn +
            '</div>' +
          '</div>' +
          tabsHtml +
        '</div>';

      let bodyHtml = '';
      if (activeTab === 'subagents' && hasSubs) {
        let subTokens = 0, subIn = 0, subCache = 0, subReqs = 0, subTools = 0, subCost = 0, subPriced = 0;
        for (const item of subItems) {
          const s = item.stat;
          subTokens += s.totalTokens || 0;
          subIn += s.inputTokens || 0;
          subCache += s.cacheReadTokens || 0;
          subReqs += s.requestCount || 0;
          subTools += s.toolCount || 0;
          if (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd)) { subCost += s.costUsd; subPriced++; }
        }
        const subCachePct = (subIn + subCache) > 0 ? Number((subCache / (subIn + subCache) * 100).toFixed(1)) : null;
        const mainCost = (typeof tel.costUsd === 'number' && Number.isFinite(tel.costUsd)) ? tel.costUsd : null;

        bodyHtml =
          '<div class="pt-pop-sec-title pt-pop-subhead">子智能体汇总 <span class="pt-pop-pill">' + subItems.length + '</span></div>' +
          statRow('子智能体 Token', formatCompactTokens(subTokens, tu)) +
          statRow('含子智能体总计', formatCompactTokens((tel.totalTokens || 0) + subTokens, tu)) +
          statRow('请求 / 工具调用', subReqs + ' / ' + subTools) +
          (subCachePct != null ? statRow('子智能体缓存命中', subCachePct + '%') : '') +
          (subPriced > 0 ? statRow('子智能体参考费用', formatCurrency(subCost, st)) : '') +
          (subPriced > 0 && mainCost != null ? statRow('含子智能体总费用', formatCurrency(mainCost + subCost, st)) : '') +
          '<div class="pt-pop-sec">' +
            '<div class="pt-pop-sec-title">分项明细（点击跳转）</div>' +
            '<div class="pt-pop-sublist">' +
              subItems.map(({ id, title, status, stat }) => {
                const dotCls = status === 'running' ? ' is-live' : (status === 'killed' ? ' is-muted' : ' is-ok');
                const spd = stat.tps != null ? stat.tps : stat.latestTps;
                const costTxt = (Number.isFinite(stat.costUsd) && stat.costUsd > 0) ? formatCurrency(stat.costUsd, st) : '';
                return '<button type="button" class="pt-pop-subcard is-compact" data-pt-open-sub="' + escapeHtml(id) + '">' +
                  '<div class="pt-pop-subcard-top">' +
                    '<span class="pt-pop-dot' + dotCls + '" aria-hidden="true"></span>' +
                    '<span class="pt-pop-subcard-name">' + escapeHtml(title) + '</span>' +
                    (stat.shortModel ? '<span class="pt-pop-pill">' + escapeHtml(stat.shortModel) + '</span>' : '') +
                    (costTxt ? '<strong class="pt-pop-subcard-pct">' + escapeHtml(costTxt) + '</strong>' : '') +
                  '</div>' +
                  '<div class="pt-pop-subcard-meta">' +
                    (stat.totalTokens > 0 ? '<span>总 ' + escapeHtml(formatCompactTokens(stat.totalTokens, tu)) + '</span>' : '') +
                    (stat.cacheHitPercent != null ? '<span>缓存 ' + escapeHtml(String(stat.cacheHitPercent)) + '%</span>' : '') +
                    (spd != null ? '<span>' + escapeHtml(String(spd)) + ' tok/s</span>' : '') +
                    '<span>工具 ' + escapeHtml(String(stat.toolCount || 0)) + '</span>' +
                  '</div>' +
                '</button>';
              }).join('') +
            '</div>' +
          '</div>';
      } else {
        const speeds = Array.isArray(tel.recentSpeeds) ? tel.recentSpeeds.filter(v => Number.isFinite(v) && v > 0) : [];
        let sparkCardHtml = '';
        if (speeds.length >= 2) {
          const w = 264, h = 52, padX = 5, padTop = 7, padBot = 5;
          const avg = tel.tps != null && Number.isFinite(Number(tel.tps)) ? Number(tel.tps) : null;
          const maxVal = Math.max(...speeds, avg || 0, 1) * 1.08;
          const minVal = Math.max(0, Math.min(...speeds, avg != null ? avg : speeds[0]) * 0.72);
          const span = Math.max(maxVal - minVal, 1);
          const coords = speeds.map((v, idx) => ({
            x: padX + (idx / Math.max(speeds.length - 1, 1)) * (w - padX * 2),
            y: h - padBot - ((v - minVal) / span) * (h - padTop - padBot),
          }));
          let linePath = 'M' + coords[0].x.toFixed(1) + ',' + coords[0].y.toFixed(1);
          for (let i = 0; i < coords.length - 1; i++) {
            const p0 = coords[i], p1 = coords[i + 1];
            const cx = (p0.x + p1.x) / 2;
            linePath += ' C' + cx.toFixed(1) + ',' + p0.y.toFixed(1) + ' ' + cx.toFixed(1) + ',' + p1.y.toFixed(1) + ' ' + p1.x.toFixed(1) + ',' + p1.y.toFixed(1);
          }
          const areaPath = linePath + ' L' + coords[coords.length - 1].x.toFixed(1) + ',' + (h - 2) + ' L' + coords[0].x.toFixed(1) + ',' + (h - 2) + ' Z';
          const avgY = avg != null ? (h - padBot - ((avg - minVal) / span) * (h - padTop - padBot)) : null;
          const lastPt = coords[coords.length - 1];
          const gradId = 'pt-spark-grad-' + Math.floor(Math.random() * 1e6);
          sparkCardHtml =
            '<div class="pt-spark-card">' +
              '<div class="pt-spark-head">' +
                '<span>近期吞吐趋势</span>' +
                '<span class="pt-spark-meta">' + escapeHtml('近 ' + speeds.length + ' 次' + (avg != null ? ' 均值 ' + avg + ' tok/s' : '')) + '</span>' +
              '</div>' +
              '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
                '<defs><linearGradient id="' + gradId + '" x1="0" y1="0" x2="0" y2="1">' +
                  '<stop offset="0%" stop-color="currentColor" stop-opacity="0.24"/>' +
                  '<stop offset="100%" stop-color="currentColor" stop-opacity="0"/>' +
                '</linearGradient></defs>' +
                (avgY != null ? '<line x1="' + padX + '" y1="' + avgY.toFixed(1) + '" x2="' + (w - padX) + '" y2="' + avgY.toFixed(1) + '" stroke="var(--fg-muted)" stroke-width="1" stroke-dasharray="3 3" opacity="0.55"/>' : '') +
                '<path d="' + areaPath + '" fill="url(#' + gradId + ')"/>' +
                '<path d="' + linePath + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
                '<circle cx="' + lastPt.x.toFixed(1) + '" cy="' + lastPt.y.toFixed(1) + '" r="4.5" fill="currentColor" opacity="0.22"/>' +
                '<circle cx="' + lastPt.x.toFixed(1) + '" cy="' + lastPt.y.toFixed(1) + '" r="2.5" fill="currentColor"/>' +
              '</svg>' +
            '</div>';
        }

        const costStr = Number.isFinite(tel.costUsd) && tel.costUsd >= 0 ? formatCurrency(tel.costUsd, st) : '';
        const moreDetailsHtml = moreOpen
          ? '<div class="pt-more-stats-body">' +
              statRow('输入', formatCompactTokens(tel.inputTokens || 0, tu)) +
              statRow('缓存读取', formatCompactTokens(tel.cacheReadTokens || 0, tu)) +
              statRow('输出', formatCompactTokens(tel.outputTokens || 0, tu)) +
              statRow('思考 Token', formatCompactTokens(tel.thinkingTokens || 0, tu)) +
              statRow('请求次数', String(tel.requestCount || 0)) +
              statRow('错误次数', String(tel.errorCount || 0)) +
              statRow('工具调用', String(tel.toolCount || 0)) +
            '</div>'
          : '';

        bodyHtml =
          statRow('轮次 / 步数', String(tel.turnCount || 0) + ' / ' + String(tel.stepCount || 0)) +
          statRow('累计 Token', formatCompactTokens(tel.totalTokens || 0, tu)) +
          (costStr ? statRow('API 参考费用', costStr) : '') +
          statRow('平均速度', tel.tps != null ? tel.tps + ' tok/s' : '—') +
          statRow('峰值速度', tel.peakTps != null ? tel.peakTps + ' tok/s' : '—') +
          statRow('最近速度', tel.latestTps != null ? tel.latestTps + ' tok/s' : '—') +
          sparkCardHtml +
          statRow('缓存命中', tel.cacheHitPercent != null ? tel.cacheHitPercent + '%' : '—') +
          '<button type="button" class="pt-more-stats-btn" data-pt-pop-act="toggle-more-stats" aria-expanded="' + (moreOpen ? 'true' : 'false') + '">' +
            '<span>更多统计</span><span class="pt-tools-chev" aria-hidden="true">›</span>' +
          '</button>' +
          moreDetailsHtml +
          '<div class="pt-pop-sec">' +
            statRow('模型用时', formatCompactDurationCn(tel.modelTimeMs)) +
            statRow('工具用时', formatCompactDurationCn(tel.toolTimeMs)) +
            statRow('首 Token 延迟', formatCompactDurationCn(tel.avgTtftMs)) +
          '</div>';
      }

      return headHtml + '<div class="pt-pop-scroll">' + settingsPanelHtml + bodyHtml + '</div>';
    }
    return '';
  }

  function resolveProgressHeadline(p, nowMs) {
    const tasks = p.stale ? [] : (Array.isArray(p.tasks) ? p.tasks : []);
    const done = tasks.filter(x => x.status === 'complete').length;
    const status = p.status || (tasks.length && done === tasks.length ? 'complete' : 'idle');
    const isLive = status === 'running' || status === 'canceling';
    const phaseElapsedMs = isLive && Number.isFinite(p.phaseStartedAtMs)
      ? Math.max(p.phaseElapsedMs || 0, nowMs - p.phaseStartedAtMs)
      : p.phaseElapsedMs;
    const waitSec = Number.isFinite(phaseElapsedMs) ? Math.floor(phaseElapsedMs / 1000) : 0;

    let phaseText = '';
    if (status === 'running' && p.phase) {
      if (p.phase === 'subagent') {
        phaseText = p.activeSubagentCount > 1
          ? '子智能体运行中（' + p.activeSubagentCount + ' 个）'
          : '子智能体运行中' + (p.phaseDetail ? '：' + p.phaseDetail : '');
      } else if (p.phase === 'background') {
        phaseText = '等待后台任务完成';
      } else if (p.phase === 'waiting') {
        phaseText = '等待操作确认' + (p.phaseDetail ? '：' + p.phaseDetail : '');
      } else if (p.phase === 'retrying') {
        phaseText = '正在重试' + (p.retryCount > 0 ? '（第 ' + p.retryCount + ' 次）' : '');
      } else if (p.phase === 'tool') {
        phaseText = '正在执行：' + (p.phaseDetail || '工具');
      } else if (p.phase === 'streaming') {
        phaseText = '正在生成回复';
      } else if (p.phaseDetail === 'thinking') {
        phaseText = '正在思考' + (waitSec >= 3 ? ' (' + waitSec + 's)' : '');
      } else if (p.phaseDetail === 'waiting-model') {
        phaseText = '等待模型响应' + (waitSec >= 3 ? ' (' + waitSec + 's)' : '');
      } else {
        phaseText = '思考与响应中' + (waitSec >= 3 ? ' (' + waitSec + 's)' : '');
      }
    }
    const stateLabel = status === 'stopped' ? '已停止'
      : status === 'canceling' ? '正在停止'
      : status === 'running' ? '进行中'
      : status === 'error' ? '错误'
      : status === 'complete' ? '已完成'
      : '等待任务';
    const runningTask = tasks.find(x => x.status === 'running');
    const pendingTask = tasks.find(x => x.status !== 'complete');
    const current = (!p.stale && (p.current || p.title)) || (runningTask && runningTask.title) || (pendingTask && pendingTask.title) || '';
    const headline = phaseText || current || stateLabel;
    const isWarning = status === 'running' && (p.phase === 'waiting' || p.phase === 'retrying');
    return { tasks, done, status, isLive, isWarning, headline, phaseText, stateLabel };
  }

  function renderProgressDock(pt, opts) {
    if (!pt || !pt.available || !pt.hasData) return '';
    const st = pt.settings || {};
    if (st.progress === false) return '';
    const p = pt.progress || {};
    const open = !opts || opts.open !== false;
    const trailOpen = Boolean(opts && opts.trailOpen);
    const nowMs = (opts && Number.isFinite(opts.nowMs)) ? opts.nowMs : Date.now();
    const info = resolveProgressHeadline(p, nowMs);
    const hasTasks = info.tasks.length > 0;
    const hasTrail = Array.isArray(p.recentActivity) && p.recentActivity.length > 0;
    const toolCountDisplay = p.toolCount > 0 ? p.toolCount : (hasTasks && hasTrail ? p.recentActivity.length : 0);
    const liveElapsedMs = info.isLive && Number.isFinite(p.startedAtMs)
      ? Math.max(p.elapsedMs || 0, nowMs - p.startedAtMs)
      : p.elapsedMs;
    const elapsedText = formatMmSs(liveElapsedMs);

    if (!hasTasks && !info.isLive && toolCountDisplay === 0 && !elapsedText) return '';

    const percent = hasTasks ? Math.round((info.done / info.tasks.length) * 100) : null;
    const badgeTone = info.isWarning ? 'warning' : (info.isLive ? 'active' : (info.status === 'error' ? 'critical' : ''));
    const badge = open
      ? (hasTasks ? (info.done + '/' + info.tasks.length) : (p.toolCount > 0 ? String(p.toolCount) : ''))
      : (hasTasks ? (info.done + '/' + info.tasks.length) : (elapsedText ? (info.stateLabel + ' ' + elapsedText) : info.stateLabel));

    const barState = info.isWarning ? 'warning'
      : info.isLive ? 'running'
      : info.status === 'error' ? 'error'
      : info.status === 'stopped' ? 'stopped'
      : (info.status === 'complete' && percent === 100 ? 'complete' : 'running');

    let dotsHtml = '';
    if (percent != null) {
      const totalDots = 20;
      const filled = Math.round((percent / 100) * totalDots);
      const dotList = [];
      for (let i = 0; i < totalDots; i++) {
        const isFilled = i < filled;
        const isTip = info.isLive && i === Math.min(totalDots - 1, filled);
        dotList.push('<span class="pt-dot' + (isFilled ? ' is-on' : '') + (isTip ? ' is-tip' : '') + '"></span>');
      }
      dotsHtml = '<div class="pt-dots" data-state="' + escapeHtml(barState) + '" aria-hidden="true">' + dotList.join('') + '</div>';
    }

    const tasksHtml = hasTasks
      ? '<div class="pt-task-list">' + info.tasks.map(task => {
          const paused = task.status === 'running' && !info.isLive;
          const ico = task.status === 'complete' ? '✓'
            : task.status === 'running' ? (info.isLive ? '◉' : '⏸')
            : task.status === 'failed' ? '✕'
            : task.status === 'skipped' ? '⊘'
            : '○';
          return '<div class="pt-task" data-status="' + escapeHtml(task.status) + '"' + (paused ? ' data-paused="true"' : '') + '>' +
            '<span class="pt-task-ico" aria-hidden="true">' + ico + '</span>' +
            '<span class="pt-task-label" title="' + escapeHtml(task.title) + '">' + escapeHtml(task.title) + '</span>' +
          '</div>';
        }).join('') + '</div>'
      : '';

    const collapseTrail = hasTasks && hasTrail;
    const showTrail = hasTrail && (!collapseTrail || trailOpen);
    const trailHtml = showTrail
      ? '<div class="pt-trail">' + p.recentActivity.map(call => {
          const dur = call.status === 'running' ? '执行中' : (call.durationMs != null ? formatDuration(call.durationMs) : '');
          return '<div class="pt-trail-node" data-status="' + escapeHtml(call.status || 'complete') + '" title="' + escapeHtml(call.detail || call.label) + '">' +
            '<span class="pt-trail-dot" aria-hidden="true"></span>' +
            '<span class="pt-trail-label">' + escapeHtml(call.label) + '</span>' +
            (dur ? '<span class="pt-trail-dur">' + escapeHtml(dur) + '</span>' : '') +
          '</div>';
        }).join('') + '</div>'
      : '';

    const retrySub = (info.status === 'running' && p.phase === 'retrying' && p.retrySummary && p.retrySummary.zh)
      ? '<div class="pt-progress-sub" title="' + escapeHtml(p.retryError || p.retrySummary.zh) + '">' + escapeHtml(p.retrySummary.zh) + '</div>'
      : '';

    const orbCls = info.isWarning ? 'is-warn' : (info.isLive ? 'is-live' : (info.status === 'complete' ? 'is-done' : (info.status === 'error' ? 'is-err' : '')));

    const footHtml = (toolCountDisplay > 0 || elapsedText)
      ? '<div class="pt-progress-foot">' +
          (collapseTrail
            ? '<button type="button" class="pt-progress-tools-btn" data-pt-act="toggle-trail" aria-expanded="' + (trailOpen ? 'true' : 'false') + '">' +
                '<span>工具调用 ' + escapeHtml(String(toolCountDisplay)) + '</span>' +
                '<span class="pt-tools-chev" aria-hidden="true">›</span>' +
              '</button>'
            : (toolCountDisplay > 0 ? '<span class="pt-progress-tools-stat">工具调用 ' + escapeHtml(String(toolCountDisplay)) + '</span>' : '')) +
          (elapsedText ? '<span class="pt-progress-elapsed" data-pt-elapsed="1">用时 ' + escapeHtml(elapsedText) + '</span>' : '') +
        '</div>'
      : '';

    return (
      '<button type="button" class="pt-ov-toggle" data-pt-act="toggle-progress" aria-expanded="' + (open ? 'true' : 'false') + '">' +
        '<span class="pt-ov-title">任务进度</span>' +
        (badge ? '<span class="pt-ov-badge"' + (badgeTone ? ' data-tone="' + escapeHtml(badgeTone) + '"' : '') + '>' + escapeHtml(badge) + '</span>' : '') +
        '<span class="pt-ov-chev" aria-hidden="true">›</span>' +
      '</button>' +
      (open
        ? '<div class="pt-ov-body">' +
            '<div class="pt-progress-top">' +
              '<div class="pt-progress-header">' +
                '<span class="pt-progress-orb ' + orbCls + '" aria-hidden="true"><i></i></span>' +
                '<div class="pt-progress-heading">' +
                  '<div class="pt-progress-title" data-pt-phase-head="1">' + escapeHtml(info.headline) + '</div>' +
                  retrySub +
                '</div>' +
                (percent != null ? '<span class="pt-progress-pct">' + escapeHtml(String(percent)) + '%</span>' : '') +
              '</div>' +
              dotsHtml +
            '</div>' +
            tasksHtml +
            (!collapseTrail ? trailHtml : '') +
            footHtml +
            (collapseTrail ? trailHtml : '') +
          '</div>'
        : '')
    );
  }

  global.StudioRender = {
    escapeHtml,
    prefixApiUrl,
    formatClock,
    formatRelative,
    formatDuration,
    formatBytes,
    copyText,
    showToast,
    highlightCode,
    isMarkdownPath,
    isHtmlPath,
    isVideoPath,
    isAudioPath,
    getPreviewableKind,
    resolveRelativeDocPath,
    wireMarkdownInteractions,
    renderInline,
    renderMarkdown,
    renderTurn,
    updateTurnDurationInPlace,
    renderDiffModal,
    openDiffModal,
    renderInspectorTimeline,
    renderInspectorSubagents,
    createSubagentDetailShell,
    syncSubagentDetailHeader,
    syncSubagentHistoryBar,
    renderInspectorSideQuestions,
    renderInspectorChanges,
    sanitizeBtwLabel,
    turnHasBtwContent,
    formatSideQuestionTurnForMain,
    openLightbox,
    closeLightbox,
    formatCompactTokens,
    formatCurrency,
    formatMmSs,
    resolveProgressHeadline,
    renderComposerTelemetry,
    renderTelemetryPopover,
    renderProgressDock,
    icons: ICONS
  };
})(window);
