'use strict';

/**
 * 会话「后续消息（Follow-up Queue）」服务端持久化队列与自动派发器。
 *
 * - Agent 正在执行时，用户发出的消息先进入本队列（支持多条、带图片与引用块）；
 * - 持久化在 `${DATA}/queued-messages.json`（图片落盘到 `${DATA}/queued-media/`），
 *   即使手机锁屏、切设备或服务重启也不会丢失；
 * - 支持：立即发送（→）、编辑（✎）、删除（🗑），以及 Agent 空闲后按 FIFO 自动派发。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_QUEUE_PER_THREAD = 20;
const MAX_IMAGES_PER_ITEM = 4;
const AUTO_DISPATCH_INTERVAL_MS = 2000;
const ENQUEUE_GRACE_MS = 1500;
const AUTO_RETRY_BACKOFF_MS = 10000;
const MAX_AUTO_RETRIES = 3;

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  return 'jpg';
}

function parseDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || '').trim());
  if (!m) return null;
  try {
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length) return null;
    return { mime: m[1].toLowerCase(), buf };
  } catch {
    return null;
  }
}

function createQueuedMessageStore(opts = {}) {
  const dataDir = opts.dataDir || '';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const dispatchIntervalMs = typeof opts.dispatchIntervalMs === 'number' ? opts.dispatchIntervalMs : AUTO_DISPATCH_INTERVAL_MS;
  const graceMs = typeof opts.graceMs === 'number' ? opts.graceMs : ENQUEUE_GRACE_MS;

  const storeFile = dataDir ? path.join(dataDir, 'queued-messages.json') : '';
  const mediaDir = dataDir ? path.join(dataDir, 'queued-media') : '';

  // Map<threadId, Array<InternalItem>>
  const queues = new Map();
  // Map<threadId, number> 用于 WS 快速脏戳
  const stamps = new Map();
  // Set<threadId> 防止同一会话并发派发
  const dispatching = new Set();

  let timer = null;
  let tickBusy = false;

  function bumpStamp(threadId) {
    stamps.set(threadId, (stamps.get(threadId) || 0) + 1);
  }

  function getStamp(threadId) {
    const list = queues.get(threadId);
    const len = list ? list.length : 0;
    const rev = stamps.get(threadId) || 0;
    return len || rev ? `${len}:${rev}` : '';
  }

  function load() {
    if (!storeFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      for (const [tid, arr] of Object.entries(raw)) {
        if (!Array.isArray(arr) || !arr.length) continue;
        queues.set(tid, arr.filter(x => x && typeof x === 'object' && x.id));
        bumpStamp(tid);
      }
    } catch { /* 首次启动无文件忽略 */ }
  }

  function save() {
    if (!storeFile) return;
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      const obj = {};
      for (const [tid, arr] of queues.entries()) {
        if (arr && arr.length) obj[tid] = arr;
      }
      const tmp = `${storeFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, storeFile);
    } catch (e) {
      log(`保存后续消息队列失败：${e.message}`);
    }
  }

  function persistImages(qid, rawImages) {
    const out = [];
    const list = Array.isArray(rawImages) ? rawImages.slice(0, MAX_IMAGES_PER_ITEM) : [];
    for (let i = 0; i < list.length; i++) {
      const img = list[i];
      if (!img || typeof img !== 'object') continue;
      if (img.file && mediaDir) {
        const safeName = path.basename(String(img.file));
        if (fs.existsSync(path.join(mediaDir, safeName))) {
          out.push({ name: String(img.name || `image-${i + 1}`), mime: String(img.mime || 'image/jpeg'), file: safeName });
          continue;
        }
      }
      const parsed = parseDataUrl(img.dataUrl);
      if (!parsed) continue;
      const mime = String(img.mime || parsed.mime || 'image/jpeg');
      const ext = extFromMime(mime);
      if (mediaDir) {
        fs.mkdirSync(mediaDir, { recursive: true });
        const file = `${qid}-${i}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
        fs.writeFileSync(path.join(mediaDir, file), parsed.buf);
        out.push({ name: String(img.name || `image-${i + 1}.${ext}`), mime, file });
      } else {
        out.push({ name: String(img.name || `image-${i + 1}.${ext}`), mime, dataUrl: img.dataUrl });
      }
    }
    return out;
  }

  function cleanupItemMedia(item, keepFiles = new Set()) {
    if (!mediaDir || !item || !Array.isArray(item.images)) return;
    for (const img of item.images) {
      if (!img || !img.file || keepFiles.has(img.file)) continue;
      try { fs.unlinkSync(path.join(mediaDir, path.basename(img.file))); } catch { /* ignore */ }
    }
  }

  function materializeImages(item) {
    if (!item || !Array.isArray(item.images)) return [];
    const out = [];
    for (const img of item.images) {
      if (!img) continue;
      if (img.dataUrl) {
        out.push({ name: img.name || 'image', mime: img.mime || 'image/jpeg', dataUrl: img.dataUrl });
        continue;
      }
      if (img.file && mediaDir) {
        try {
          const buf = fs.readFileSync(path.join(mediaDir, path.basename(img.file)));
          const mime = img.mime || 'image/jpeg';
          out.push({ name: img.name || 'image', mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` });
        } catch { /* ignore */ }
      }
    }
    return out;
  }

  function toPublicItem(threadId, item) {
    const encTid = encodeURIComponent(threadId);
    const encQid = encodeURIComponent(item.id);
    const images = (Array.isArray(item.images) ? item.images : []).map((img, idx) => ({
      name: img.name || `image-${idx + 1}`,
      mime: img.mime || 'image/jpeg',
      url: `/api/v2/threads/${encTid}/queue/${encQid}/image/${idx}`,
    }));
    return {
      id: item.id,
      threadId,
      text: item.text || '',
      images,
      files: Array.isArray(item.files) ? item.files : [],
      textBlocks: Array.isArray(item.textBlocks) ? item.textBlocks : [],
      slashCommand: item.slashCommand || null,
      model: item.model || null,
      effort: item.effort || null,
      permissionMode: item.permissionMode || null,
      createdAt: item.createdAt || 0,
      updatedAt: item.updatedAt || item.createdAt || 0,
      error: item.error || '',
    };
  }

  function listPublic(threadId) {
    const arr = queues.get(threadId);
    if (!arr || !arr.length) return [];
    return arr.map(item => toPublicItem(threadId, item));
  }

  function getImageFile(threadId, qid, idx) {
    const arr = queues.get(threadId) || [];
    const item = arr.find(x => x.id === qid);
    if (!item || !Array.isArray(item.images)) return null;
    const img = item.images[idx];
    if (!img) return null;
    if (img.file && mediaDir) {
      const full = path.join(mediaDir, path.basename(img.file));
      try {
        const buf = fs.readFileSync(full);
        return { buf, mime: img.mime || 'image/jpeg', name: img.name || `image-${idx + 1}` };
      } catch { return null; }
    }
    const parsed = parseDataUrl(img.dataUrl);
    if (!parsed) return null;
    return { buf: parsed.buf, mime: img.mime || parsed.mime, name: img.name || `image-${idx + 1}` };
  }

  function enqueue(threadId, payload = {}) {
    if (!threadId) throw new Error('缺少会话 ID');
    const arr = queues.get(threadId) || [];
    if (arr.length >= MAX_QUEUE_PER_THREAD) {
      throw new Error(`该会话最多排队 ${MAX_QUEUE_PER_THREAD} 条后续消息`);
    }
    const qid = `qm_${crypto.randomBytes(6).toString('hex')}`;
    const text = String(payload.text == null ? '' : payload.text).trim();
    const images = persistImages(qid, payload.images);
    const files = Array.isArray(payload.files) ? payload.files : [];
    const textBlocks = Array.isArray(payload.textBlocks) ? payload.textBlocks : [];
    if (!text && !images.length && !files.length && !textBlocks.length) {
      throw new Error('消息内容为空');
    }
    const ts = nowFn();
    const item = {
      id: qid,
      threadId,
      text,
      images,
      files,
      textBlocks,
      slashCommand: payload.slashCommand && typeof payload.slashCommand === 'object' ? payload.slashCommand : null,
      model: payload.model || null,
      effort: payload.effort || null,
      permissionMode: payload.permissionMode || null,
      createdAt: ts,
      updatedAt: ts,
      retryCount: 0,
      retryAfter: 0,
      error: '',
    };
    arr.push(item);
    queues.set(threadId, arr);
    bumpStamp(threadId);
    save();
    return { item: toPublicItem(threadId, item), items: listPublic(threadId) };
  }

  function update(threadId, qid, patch = {}) {
    const arr = queues.get(threadId);
    if (!arr || !arr.length) return null;
    const idx = arr.findIndex(x => x.id === qid);
    if (idx < 0) return null;
    const prev = arr[idx];
    const nextText = patch.text !== undefined ? String(patch.text == null ? '' : patch.text).trim() : prev.text;
    let nextImages = prev.images;
    if (Array.isArray(patch.images)) {
      nextImages = persistImages(qid, patch.images);
    }
    const nextFiles = Array.isArray(patch.files) ? patch.files : (Array.isArray(prev.files) ? prev.files : []);
    const nextTextBlocks = Array.isArray(patch.textBlocks) ? patch.textBlocks : prev.textBlocks;
    if (!nextText && !nextImages.length && !nextFiles.length && !nextTextBlocks.length) {
      throw new Error('消息内容不能为空');
    }
    if (Array.isArray(patch.images)) {
      const keep = new Set(nextImages.map(x => x.file).filter(Boolean));
      cleanupItemMedia(prev, keep);
    }
    const updated = {
      ...prev,
      text: nextText,
      images: nextImages,
      files: nextFiles,
      textBlocks: nextTextBlocks,
      slashCommand: patch.slashCommand !== undefined ? (patch.slashCommand || null) : prev.slashCommand,
      model: patch.model !== undefined ? (patch.model || null) : prev.model,
      effort: patch.effort !== undefined ? (patch.effort || null) : prev.effort,
      permissionMode: patch.permissionMode !== undefined ? (patch.permissionMode || null) : prev.permissionMode,
      updatedAt: nowFn(),
      retryCount: 0,
      retryAfter: 0,
      error: '',
    };
    arr[idx] = updated;
    bumpStamp(threadId);
    save();
    return { item: toPublicItem(threadId, updated), items: listPublic(threadId) };
  }

  function remove(threadId, qid) {
    const arr = queues.get(threadId);
    if (!arr || !arr.length) return null;
    const idx = arr.findIndex(x => x.id === qid);
    if (idx < 0) return null;
    const [removed] = arr.splice(idx, 1);
    if (!arr.length) queues.delete(threadId);
    cleanupItemMedia(removed);
    bumpStamp(threadId);
    save();
    return { removed: toPublicItem(threadId, removed), items: listPublic(threadId) };
  }

  async function dispatchItem(threadId, qid, sendFn, { isAuto = false } = {}) {
    if (dispatching.has(threadId)) {
      throw Object.assign(new Error('该会话正在发送后续消息，请稍候'), { statusCode: 409 });
    }
    const arr = queues.get(threadId);
    if (!arr || !arr.length) return null;
    const idx = qid ? arr.findIndex(x => x.id === qid) : 0;
    if (idx < 0) return null;

    const [item] = arr.splice(idx, 1);
    if (!arr.length) queues.delete(threadId);
    bumpStamp(threadId);
    save();

    dispatching.add(threadId);
    try {
      const images = materializeImages(item);
      const sendRes = await sendFn(threadId, item.text, {
        model: item.model || undefined,
        effort: item.effort || undefined,
        permissionMode: item.permissionMode || undefined,
        images,
        files: Array.isArray(item.files) ? item.files : [],
        textBlocks: item.textBlocks,
        slashCommand: item.slashCommand,
      });
      cleanupItemMedia(item);
      log(`${isAuto ? '自动派发' : '立即发送'}后续消息：会话 ${threadId.slice(0, 8)} (${item.id})`);
      return { sent: sendRes, items: listPublic(threadId) };
    } catch (err) {
      // 发送失败：原位放回队列，绝不丢失用户消息
      const curArr = queues.get(threadId) || [];
      const restored = {
        ...item,
        retryCount: isAuto ? (Number(item.retryCount) || 0) + 1 : 0,
        retryAfter: isAuto ? nowFn() + AUTO_RETRY_BACKOFF_MS : 0,
        error: err && err.message ? String(err.message) : String(err),
      };
      curArr.splice(Math.min(idx, curArr.length), 0, restored);
      queues.set(threadId, curArr);
      bumpStamp(threadId);
      save();
      throw err;
    } finally {
      dispatching.delete(threadId);
    }
  }

  async function tickAutoDispatch(deps) {
    if (tickBusy || queues.size === 0) return;
    tickBusy = true;
    try {
      const now = nowFn();
      const threadIds = [...queues.keys()];
      for (const tid of threadIds) {
        if (dispatching.has(tid)) continue;
        const arr = queues.get(tid);
        if (!arr || !arr.length) continue;
        const head = arr[0];
        if (!head) continue;
        if (now - (head.createdAt || 0) < graceMs) continue;
        if (head.retryCount >= MAX_AUTO_RETRIES) continue;
        if (head.retryAfter && now < head.retryAfter) continue;

        let ready = false;
        try {
          ready = await deps.isThreadReadyForFollowup(tid);
        } catch {
          ready = false;
        }
        if (!ready) continue;

        try {
          await dispatchItem(tid, head.id, deps.sendFn, { isAuto: true });
        } catch (e) {
          log(`自动派发后续消息失败（${tid.slice(0, 8)}）：${e.message}`);
        }
      }
    } finally {
      tickBusy = false;
    }
  }

  function startDispatcher(deps) {
    load();
    if (timer) return;
    timer = setInterval(() => {
      tickAutoDispatch(deps).catch(() => {});
    }, dispatchIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stopDispatcher() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    load,
    save,
    getStamp,
    listPublic,
    getImageFile,
    enqueue,
    update,
    remove,
    dispatchItem,
    tickAutoDispatch,
    startDispatcher,
    stopDispatcher,
  };
}

module.exports = {
  MAX_QUEUE_PER_THREAD,
  createQueuedMessageStore,
};
