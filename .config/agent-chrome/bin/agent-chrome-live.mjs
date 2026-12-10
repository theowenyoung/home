#!/usr/bin/env node
/**
 * agent-chrome-live.mjs — Zero-dependency CDP Screencast Live View server
 *
 * Connects to the local dedicated Agent Chrome CDP endpoint (127.0.0.1:9333)
 * and serves a token-protected interactive web viewport so the user can
 * complete logins, 2FA, QR scans, or CAPTCHAs remotely over Tailscale without
 * needing macOS Screen Sharing.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const CDP_HOST = process.env.AGENT_CHROME_HOST || '127.0.0.1';
const CDP_PORT = Number(process.env.AGENT_CHROME_PORT || 9333);
const STATE_FILE = process.env.AGENT_CHROME_LIVE_STATE || '/tmp/agent-chrome-live.json';

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.AGENT_CHROME_LIVE_PORT || 9334),
    bind: process.env.AGENT_CHROME_LIVE_BIND || '0.0.0.0',
    ttl: Number(process.env.AGENT_CHROME_LIVE_TTL || 1800), // 30 min idle timeout
    quality: 82,
    maxWidth: 1600,
    maxHeight: 1200,
    url: null,
    targetId: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--bind' && argv[i + 1]) opts.bind = argv[++i];
    else if (a === '--ttl' && argv[i + 1]) opts.ttl = Number(argv[++i]);
    else if (a === '--quality' && argv[i + 1]) opts.quality = Number(argv[++i]);
    else if (a === '--max-width' && argv[i + 1]) opts.maxWidth = Number(argv[++i]);
    else if (a === '--max-height' && argv[i + 1]) opts.maxHeight = Number(argv[++i]);
    else if (a === '--target' && argv[i + 1]) opts.targetId = argv[++i];
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (!a.startsWith('-') && !opts.url) opts.url = a;
  }
  return opts;
}

function getTailscaleIp() {
  const candidates = [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    'tailscale',
  ];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['ip', '-4'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && /^\d+\.\d+\.\d+\.\d+$/.test(first)) return first;
    } catch {
      // try next
    }
  }
  return '127.0.0.1';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Minimal zero-dependency RFC 6455 WebSocket server connection               */
/* -------------------------------------------------------------------------- */
class WsConn {
  constructor(socket, head) {
    this.socket = socket;
    this.closed = false;
    this.buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.onMessage = null;
    this.onClose = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._emitClose());
    socket.on('error', () => this._emitClose());
  }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch {}
    if (this.onClose) this.onClose();
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > 16n * 1024n * 1024n) {
          this.close(1009);
          return;
        }
        len = Number(big);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode !== 0x0) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      } else {
        this.fragChunks.push(payload);
      }

      if (fin) {
        const full = this.fragChunks.length === 1 ? this.fragChunks[0] : Buffer.concat(this.fragChunks);
        const op = this.fragOpcode;
        this.fragChunks = [];
        this.fragOpcode = 0;
        if (op === 0x1 && this.onMessage) {
          this.onMessage(full.toString('utf8'));
        }
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (this.closed || this.socket.destroyed) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payloadBuf]));
    } catch {
      this._emitClose();
    }
  }

  sendJson(obj) {
    this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  ping() {
    this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000) {
    if (this.closed) return;
    const buf = Buffer.allocUnsafe(2);
    buf.writeUInt16BE(code, 0);
    this._sendFrame(0x8, buf);
    this._emitClose();
  }
}

function upgradeToWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  return new WsConn(socket, head);
}

/* -------------------------------------------------------------------------- */
/* Chrome CDP Browser-level Bridge                                            */
/* -------------------------------------------------------------------------- */
class CdpBridge {
  constructor(opts, broadcastFn) {
    this.opts = opts;
    this.broadcast = broadcastFn;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.targets = new Map(); // targetId -> TargetInfo
    this.activeTargetId = null;
    this.activeSessionId = null;
    this.screencastRunning = false;
    this.lastFrame = null;
    this.fallbackTimer = null;
    this.connected = false;
  }

  async connect() {
    const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/version`);
    if (!res.ok) {
      throw new Error(`Cannot reach Agent Chrome CDP at http://${CDP_HOST}:${CDP_PORT} (HTTP ${res.status})`);
    }
    const info = await res.json();
    if (!info.webSocketDebuggerUrl) {
      throw new Error('CDP /json/version did not return webSocketDebuggerUrl');
    }

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(info.webSocketDebuggerUrl);
      this.ws = ws;
      let settled = false;
      ws.addEventListener('open', () => {
        settled = true;
        this.connected = true;
        resolve();
      });
      ws.addEventListener('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
        }
      });
      ws.addEventListener('close', () => {
        this.connected = false;
        this.screencastRunning = false;
        for (const [, p] of this.pending) {
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        this.broadcast({ type: 'status', state: 'cdp_disconnected', message: '与本机 Chrome CDP 断开连接' });
      });
      ws.addEventListener('message', (ev) => {
        this._handleMessage(String(ev.data));
      });
    });

    await this.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await this.send('Target.getTargets');
    for (const t of targetInfos) {
      if (t.type === 'page') this.targets.set(t.targetId, t);
    }

    if (this.opts.url) {
      const { targetId } = await this.send('Target.createTarget', { url: this.opts.url });
      await this.selectTarget(targetId);
    } else if (this.opts.targetId && this.targets.has(this.opts.targetId)) {
      await this.selectTarget(this.opts.targetId);
    } else {
      const initial = this._pickDefaultTarget();
      if (initial) {
        await this.selectTarget(initial.targetId);
      } else {
        const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
        await this.selectTarget(targetId);
      }
    }
  }

  _pickDefaultTarget() {
    const pages = this.getPages();
    if (!pages.length) return null;
    // Prefer a real web page over chrome://newtab
    const nonBlank = pages.find((p) => p.url && !p.url.startsWith('chrome://') && p.url !== 'about:blank');
    return nonBlank || pages[0];
  }

  getPages() {
    return Array.from(this.targets.values()).filter((t) => t.type === 'page');
  }

  send(method, params = {}, sessionId = undefined) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket not open'));
    }
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout for ${method}`));
      }, 10000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
      }
      return;
    }

    const { method, params, sessionId } = msg;

    if (method === 'Target.targetCreated') {
      const info = params.targetInfo;
      if (info && info.type === 'page') {
        this.targets.set(info.targetId, info);
        this.broadcastTabs();
        // Auto-follow popups opened by the currently viewed tab (e.g. OAuth login popup)
        if (info.openerId && info.openerId === this.activeTargetId) {
          this.selectTarget(info.targetId).catch(() => {});
        }
      }
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo;
      if (info && info.type === 'page') {
        this.targets.set(info.targetId, info);
        this.broadcastTabs();
      }
      return;
    }

    if (method === 'Target.targetDestroyed') {
      const { targetId } = params;
      const prev = this.targets.get(targetId);
      if (prev) {
        this.targets.delete(targetId);
        if (this.activeTargetId === targetId) {
          this.activeTargetId = null;
          this.activeSessionId = null;
          this.screencastRunning = false;
          const next = (prev.openerId && this.targets.has(prev.openerId))
            ? this.targets.get(prev.openerId)
            : this._pickDefaultTarget();
          if (next) {
            this.selectTarget(next.targetId).catch(() => {});
          }
        }
        this.broadcastTabs();
      }
      return;
    }

    if (method === 'Page.screencastFrame' && sessionId === this.activeSessionId) {
      if (this.fallbackTimer) {
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
      }
      this.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      const frameMsg = {
        type: 'frame',
        data: params.data,
        meta: {
          deviceWidth: params.metadata?.deviceWidth || 1280,
          deviceHeight: params.metadata?.deviceHeight || 800,
          pageScaleFactor: params.metadata?.pageScaleFactor || 1,
        },
      };
      this.lastFrame = frameMsg;
      this.broadcast(frameMsg);
    }
  }

  broadcastTabs() {
    this.broadcast({
      type: 'tabs',
      activeTargetId: this.activeTargetId,
      tabs: this.getPages().map((t) => ({
        targetId: t.targetId,
        title: t.title || t.url || 'New Tab',
        url: t.url || '',
      })),
    });
  }

  async selectTarget(targetId) {
    if (!targetId) return;
    if (this.activeSessionId) {
      const oldSession = this.activeSessionId;
      this.activeSessionId = null;
      this.screencastRunning = false;
      try { await this.send('Page.stopScreencast', {}, oldSession); } catch {}
      try { await this.send('Target.detachFromTarget', { sessionId: oldSession }); } catch {}
    }

    this.activeTargetId = targetId;
    this.lastFrame = null;

    try { await this.send('Target.activateTarget', { targetId }); } catch {}
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.activeSessionId = sessionId;

    await this.send('Page.enable', {}, sessionId);
    try { await this.send('Page.bringToFront', {}, sessionId); } catch {}
    this.broadcastTabs();
    await this.ensureScreencast();
  }

  async ensureScreencast() {
    if (!this.activeSessionId || this.screencastRunning) return;
    const sessionId = this.activeSessionId;
    this.screencastRunning = true;
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.opts.quality,
      maxWidth: this.opts.maxWidth,
      maxHeight: this.opts.maxHeight,
      everyNthFrame: 1,
    }, sessionId);

    // Fallback snapshot in case the tab is completely static and hasn't emitted a frame yet
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = setTimeout(async () => {
      this.fallbackTimer = null;
      if (!this.activeSessionId || this.activeSessionId !== sessionId || this.lastFrame) return;
      try {
        const [layout, shot] = await Promise.all([
          this.send('Page.getLayoutMetrics', {}, sessionId),
          this.send('Page.captureScreenshot', { format: 'jpeg', quality: this.opts.quality }, sessionId),
        ]);
        const vw = layout?.cssVisualViewport?.clientWidth || layout?.layoutViewport?.clientWidth || 1280;
        const vh = layout?.cssVisualViewport?.clientHeight || layout?.layoutViewport?.clientHeight || 800;
        const frameMsg = {
          type: 'frame',
          data: shot.data,
          meta: { deviceWidth: vw, deviceHeight: vh, pageScaleFactor: 1 },
        };
        this.lastFrame = frameMsg;
        this.broadcast(frameMsg);
      } catch {
        // ignore fallback errors
      }
    }, 600);
  }

  async stopScreencast() {
    if (!this.activeSessionId || !this.screencastRunning) return;
    this.screencastRunning = false;
    try {
      await this.send('Page.stopScreencast', {}, this.activeSessionId);
    } catch {}
  }

  async handleClientAction(msg) {
    const sid = this.activeSessionId;
    switch (msg.type) {
      case 'mouse': {
        if (!sid) return;
        const params = {
          type: msg.eventType,
          x: Math.round(msg.x || 0),
          y: Math.round(msg.y || 0),
          modifiers: msg.modifiers || 0,
        };
        if (msg.eventType === 'mousePressed' || msg.eventType === 'mouseReleased') {
          params.button = msg.button || 'left';
          params.clickCount = msg.clickCount || 1;
        } else if (msg.eventType === 'mouseMoved') {
          params.button = msg.button || 'none';
          params.buttons = msg.buttons || 0;
        } else if (msg.eventType === 'mouseWheel') {
          params.deltaX = msg.deltaX || 0;
          params.deltaY = msg.deltaY || 0;
        }
        await this.send('Input.dispatchMouseEvent', params, sid);
        return;
      }

      case 'key': {
        if (!sid) return;
        const params = {
          type: msg.eventType,
          modifiers: msg.modifiers || 0,
          key: msg.key || '',
          code: msg.code || '',
          windowsVirtualKeyCode: msg.keyCode || 0,
          nativeVirtualKeyCode: msg.keyCode || 0,
        };
        if (msg.text) {
          params.text = msg.text;
          params.unmodifiedText = msg.text;
        }
        if (Array.isArray(msg.commands) && msg.commands.length) {
          params.commands = msg.commands;
        }
        await this.send('Input.dispatchKeyEvent', params, sid);
        return;
      }

      case 'insertText': {
        if (!sid || typeof msg.text !== 'string' || !msg.text.length) return;
        await this.send('Input.insertText', { text: msg.text }, sid);
        if (msg.pressEnter) {
          await this.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r',
          }, sid);
          await this.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          }, sid);
        }
        return;
      }

      case 'navigate': {
        if (!sid || typeof msg.url !== 'string') return;
        let u = msg.url.trim();
        if (!u) return;
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) {
          u = 'https://' + u;
        }
        await this.send('Page.navigate', { url: u }, sid);
        return;
      }

      case 'reload': {
        if (!sid) return;
        await this.send('Page.reload', {}, sid);
        return;
      }

      case 'history': {
        if (!sid) return;
        const hist = await this.send('Page.getNavigationHistory', {}, sid);
        const targetIdx = hist.currentIndex + (msg.delta > 0 ? 1 : -1);
        if (targetIdx >= 0 && targetIdx < hist.entries.length) {
          await this.send('Page.navigateToHistoryEntry', { entryId: hist.entries[targetIdx].id }, sid);
        }
        return;
      }

      case 'selectTab': {
        if (msg.targetId && this.targets.has(msg.targetId)) {
          await this.selectTarget(msg.targetId);
        }
        return;
      }

      case 'newTab': {
        const u = (typeof msg.url === 'string' && msg.url.trim()) ? msg.url.trim() : 'about:blank';
        const { targetId } = await this.send('Target.createTarget', { url: u });
        await this.selectTarget(targetId);
        return;
      }

      case 'closeTab': {
        if (msg.targetId && this.targets.has(msg.targetId)) {
          await this.send('Target.closeTarget', { targetId: msg.targetId });
        }
        return;
      }

      case 'refreshFrame': {
        if (!sid) return;
        const [layout, shot] = await Promise.all([
          this.send('Page.getLayoutMetrics', {}, sid),
          this.send('Page.captureScreenshot', { format: 'jpeg', quality: this.opts.quality }, sid),
        ]);
        const vw = layout?.cssVisualViewport?.clientWidth || layout?.layoutViewport?.clientWidth || 1280;
        const vh = layout?.cssVisualViewport?.clientHeight || layout?.layoutViewport?.clientHeight || 800;
        const frameMsg = {
          type: 'frame',
          data: shot.data,
          meta: { deviceWidth: vw, deviceHeight: vh, pageScaleFactor: 1 },
        };
        this.lastFrame = frameMsg;
        this.broadcast(frameMsg);
        return;
      }
    }
  }

  async close() {
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    await this.stopScreencast();
    if (this.activeSessionId) {
      try { await this.send('Target.detachFromTarget', { sessionId: this.activeSessionId }); } catch {}
    }
    try { this.ws?.close(); } catch {}
  }
}

/* -------------------------------------------------------------------------- */
/* Embedded Client HTML (minimal, dark, responsive desktop + mobile)          */
/* -------------------------------------------------------------------------- */
const CLIENT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<title>Agent Chrome Live</title>
<style>
  :root {
    --bg: #111214;
    --panel: #1a1c20;
    --panel-2: #24272d;
    --border: #2f333b;
    --text: #eceef2;
    --muted: #939aa6;
    --accent: #3b82f6;
    --green: #16a34a;
    --green-h: #15803d;
    --danger: #dc2626;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; width: 100%;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    overflow: hidden;
    -webkit-user-select: none; user-select: none;
  }
  .app {
    display: flex; flex-direction: column;
    height: 100dvh; width: 100vw;
  }
  .tabs {
    display: flex; align-items: center; gap: 4px;
    padding: 6px 8px 4px;
    background: #141619;
    border-bottom: 1px solid var(--border);
    overflow-x: auto; scrollbar-width: none;
    flex-shrink: 0;
  }
  .tabs::-webkit-scrollbar { display: none; }
  .tab {
    display: inline-flex; align-items: center; gap: 6px;
    max-width: 200px; min-width: 72px; height: 28px;
    padding: 0 8px 0 10px;
    border-radius: 7px;
    background: transparent; color: var(--muted);
    font-size: 12px; cursor: pointer; flex-shrink: 0;
    border: 1px solid transparent;
  }
  .tab.active {
    background: var(--panel-2); color: var(--text);
    border-color: var(--border);
  }
  .tab-title {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;
  }
  .tab-close {
    border: none; background: transparent; color: var(--muted);
    cursor: pointer; font-size: 14px; line-height: 1; padding: 2px 3px;
    border-radius: 4px;
  }
  .tab-close:hover { background: rgba(255,255,255,0.1); color: var(--text); }
  .toolbar {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 8px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .btn {
    height: 32px; min-width: 32px; padding: 0 9px;
    border-radius: 7px; border: 1px solid var(--border);
    background: var(--panel-2); color: var(--text);
    font-size: 13px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    white-space: nowrap; flex-shrink: 0;
  }
  .btn:hover { background: #2e323a; }
  .btn.active { border-color: var(--accent); color: #93c5fd; background: rgba(59,130,246,0.16); }
  .btn-done {
    background: var(--green); border-color: transparent; color: #fff; font-weight: 600;
  }
  .btn-done:hover { background: var(--green-h); }
  .url-form { flex: 1; min-width: 90px; display: flex; }
  .url-input {
    width: 100%; height: 32px; padding: 0 10px;
    border-radius: 7px; border: 1px solid var(--border);
    background: #121417; color: var(--text);
    font-size: 13px; outline: none;
    -webkit-user-select: text; user-select: text;
  }
  .url-input:focus { border-color: var(--accent); }
  .stage {
    flex: 1; min-height: 0; position: relative;
    display: flex; align-items: center; justify-content: center;
    background: #0c0d0f; overflow: hidden;
    touch-action: none;
  }
  canvas#screen {
    max-width: 100%; max-height: 100%;
    width: auto; height: auto;
    display: block; outline: none;
    background: #fff;
    box-shadow: 0 8px 32px rgba(0,0,0,0.55);
    cursor: default;
  }
  .status-pill {
    position: absolute; bottom: 10px; right: 12px;
    padding: 4px 9px; border-radius: 999px;
    background: rgba(17,18,20,0.78);
    border: 1px solid rgba(255,255,255,0.1);
    color: var(--muted); font-size: 11px;
    pointer-events: none;
    display: flex; align-items: center; gap: 6px;
  }
  .dot {
    width: 7px; height: 7px; border-radius: 50%; background: #22c55e;
  }
  .dot.off { background: #ef4444; }
  .kbd-bar {
    display: none;
    flex-direction: column; gap: 6px;
    padding: 8px;
    background: var(--panel);
    border-top: 1px solid var(--border);
    flex-shrink: 0;
  }
  .kbd-bar.open { display: flex; }
  .kbd-row { display: flex; gap: 6px; align-items: center; }
  .kbd-input {
    flex: 1; height: 36px; padding: 0 10px;
    border-radius: 7px; border: 1px solid var(--border);
    background: #121417; color: var(--text); font-size: 15px;
    outline: none; -webkit-user-select: text; user-select: text;
  }
  .kbd-input:focus { border-color: var(--accent); }
  .overlay {
    position: fixed; inset: 0; background: rgba(12,13,15,0.92);
    display: none; align-items: center; justify-content: center;
    flex-direction: column; gap: 12px; text-align: center; padding: 24px;
    z-index: 99;
  }
  .overlay.show { display: flex; }
  .overlay h2 { margin: 0; font-size: 20px; }
  .overlay p { margin: 0; color: var(--muted); font-size: 14px; max-width: 340px; line-height: 1.5; }
  @media (max-width: 640px) {
    .hide-sm { display: none; }
    .btn { padding: 0 7px; font-size: 12px; }
  }
</style>
</head>
<body>
<div class="app">
  <div class="tabs" id="tabs"></div>
  <div class="toolbar">
    <button class="btn" id="btnBack" title="后退">←</button>
    <button class="btn hide-sm" id="btnFwd" title="前进">→</button>
    <button class="btn" id="btnReload" title="刷新">↻</button>
    <form class="url-form" id="urlForm">
      <input class="url-input" id="urlInput" type="text" inputmode="url" placeholder="输入网址…" autocomplete="off" spellcheck="false" />
    </form>
    <button class="btn" id="btnKbd" title="输入/粘贴文本">⌨</button>
    <button class="btn" id="btnDrag" title="触屏拖拽模式（用于滑块验证）">✋</button>
    <button class="btn hide-sm" id="btnShot" title="保存当前画面截图">📷</button>
    <button class="btn btn-done" id="btnDone">完成并关闭</button>
  </div>
  <div class="stage" id="stage">
    <canvas id="screen" tabindex="0"></canvas>
    <div class="status-pill"><span class="dot" id="dot"></span><span id="statusText">连接中…</span></div>
  </div>
  <div class="kbd-bar" id="kbdBar">
    <div class="kbd-row">
      <input class="kbd-input" id="kbdInput" type="text" placeholder="输入或粘贴账号、密码、验证码…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
      <button class="btn" id="btnMask" title="隐藏/显示输入">👁</button>
      <button class="btn" id="btnSend">发送</button>
      <button class="btn btn-done" id="btnSendEnter">发送↵</button>
    </div>
    <div class="kbd-row">
      <button class="btn" data-key="Backspace" data-code="Backspace" data-kc="8">⌫ 退格</button>
      <button class="btn" data-key="Tab" data-code="Tab" data-kc="9">⇥ Tab</button>
      <button class="btn" data-key="Enter" data-code="Enter" data-kc="13">↵ 回车</button>
      <button class="btn" data-key="Escape" data-code="Escape" data-kc="27">Esc</button>
      <button class="btn" id="btnSelectAll">全选</button>
      <button class="btn" id="btnShotMobile">📷 存图</button>
    </div>
  </div>
</div>
<div class="overlay" id="overlay">
  <h2 id="ovTitle">已完成登录</h2>
  <p id="ovDesc">Agent Chrome Live 服务已安全关闭，请回到对话告诉 Agent 继续执行。</p>
</div>
<script>
(() => {
  const canvas = document.getElementById('screen');
  const ctx = canvas.getContext('2d');
  const tabsEl = document.getElementById('tabs');
  const urlForm = document.getElementById('urlForm');
  const urlInput = document.getElementById('urlInput');
  const dot = document.getElementById('dot');
  const statusText = document.getElementById('statusText');
  const kbdBar = document.getElementById('kbdBar');
  const kbdInput = document.getElementById('kbdInput');
  const btnKbd = document.getElementById('btnKbd');
  const btnDrag = document.getElementById('btnDrag');
  const overlay = document.getElementById('overlay');

  let ws = null;
  let frameMeta = { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 };
  let isDragMode = false;
  let closedByUser = false;
  let isComposing = false;
  let decoding = false;
  let pendingFrame = null;

  // Auto-open quick input bar on touch devices? Keep closed until needed so viewport is large.
  const isTouch = matchMedia('(pointer: coarse)').matches;

  function setStatus(ok, text) {
    dot.classList.toggle('off', !ok);
    statusText.textContent = text;
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function renderFrame(msg) {
    if (decoding) {
      pendingFrame = msg;
      return;
    }
    decoding = true;
    const img = new Image();
    img.onload = () => {
      if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
      }
      ctx.drawImage(img, 0, 0);
      frameMeta = msg.meta || frameMeta;
      decoding = false;
      if (pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        renderFrame(next);
      }
    };
    img.onerror = () => { decoding = false; };
    img.src = 'data:image/jpeg;base64,' + msg.data;
  }

  function renderTabs(tabs, activeId) {
    tabsEl.innerHTML = '';
    for (const t of tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (t.targetId === activeId ? ' active' : '');
      el.title = t.url || t.title;
      const span = document.createElement('span');
      span.className = 'tab-title';
      span.textContent = t.title || t.url || 'New Tab';
      el.appendChild(span);

      if (tabs.length > 1) {
        const x = document.createElement('button');
        x.className = 'tab-close';
        x.textContent = '×';
        x.onclick = (e) => {
          e.stopPropagation();
          send({ type: 'closeTab', targetId: t.targetId });
        };
        el.appendChild(x);
      }
      el.onclick = () => send({ type: 'selectTab', targetId: t.targetId });
      tabsEl.appendChild(el);

      if (t.targetId === activeId && document.activeElement !== urlInput) {
        urlInput.value = t.url || '';
      }
    }
    const addBtn = document.createElement('button');
    addBtn.className = 'btn';
    addBtn.style.height = '28px';
    addBtn.style.minWidth = '28px';
    addBtn.textContent = '+';
    addBtn.title = '新建标签页';
    addBtn.onclick = () => send({ type: 'newTab', url: 'about:blank' });
    tabsEl.appendChild(addBtn);
  }

  function connect() {
    if (closedByUser) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = location.search || '';
    ws = new WebSocket(proto + '//' + location.host + '/ws' + qs);

    ws.onopen = () => {
      setStatus(true, '已连接');
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'frame') {
        renderFrame(msg);
      } else if (msg.type === 'tabs') {
        renderTabs(msg.tabs || [], msg.activeTargetId);
      } else if (msg.type === 'shutdown') {
        closedByUser = true;
        overlay.classList.add('show');
      } else if (msg.type === 'status') {
        setStatus(false, msg.message || '断开');
      }
    };
    ws.onclose = () => {
      if (closedByUser) return;
      setStatus(false, '连接断开，重连中…');
      setTimeout(connect, 1500);
    };
  }

  function toPageCoords(clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0 };
    const x = Math.max(0, Math.min(frameMeta.deviceWidth, ((clientX - r.left) / r.width) * frameMeta.deviceWidth));
    const y = Math.max(0, Math.min(frameMeta.deviceHeight, ((clientY - r.top) / r.height) * frameMeta.deviceHeight));
    return { x, y };
  }

  function getModifiers(e) {
    return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  }

  function mapButton(b) {
    if (b === 1) return 'middle';
    if (b === 2) return 'right';
    return 'left';
  }

  /* Mouse events (Desktop) */
  let mouseDown = false;
  let lastMoveTs = 0;

  canvas.addEventListener('mousedown', (e) => {
    if (isTouch) return;
    e.preventDefault();
    canvas.focus();
    mouseDown = true;
    const { x, y } = toPageCoords(e.clientX, e.clientY);
    send({ type: 'mouse', eventType: 'mouseMoved', x, y, modifiers: getModifiers(e), button: 'none', buttons: 0 });
    send({ type: 'mouse', eventType: 'mousePressed', x, y, modifiers: getModifiers(e), button: mapButton(e.button), clickCount: e.detail || 1 });
  });

  window.addEventListener('mousemove', (e) => {
    if (isTouch) return;
    if (!mouseDown && e.target !== canvas) return;
    const now = performance.now();
    if (now - lastMoveTs < 24) return;
    lastMoveTs = now;
    const { x, y } = toPageCoords(e.clientX, e.clientY);
    send({ type: 'mouse', eventType: 'mouseMoved', x, y, modifiers: getModifiers(e), button: mouseDown ? 'left' : 'none', buttons: e.buttons || 0 });
  });

  window.addEventListener('mouseup', (e) => {
    if (isTouch || !mouseDown) return;
    mouseDown = false;
    const { x, y } = toPageCoords(e.clientX, e.clientY);
    send({ type: 'mouse', eventType: 'mouseReleased', x, y, modifiers: getModifiers(e), button: mapButton(e.button), clickCount: 1 });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x, y } = toPageCoords(e.clientX, e.clientY);
    send({ type: 'mouse', eventType: 'mouseWheel', x, y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: getModifiers(e) });
  }, { passive: false });

  /* Touch events (Mobile: tap=click, swipe=scroll, optional drag mode) */
  let touchStart = null;
  let touchMoved = false;

  canvas.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    e.preventDefault();
    const t = e.touches[0];
    const p = toPageCoords(t.clientX, t.clientY);
    touchStart = { clientX: t.clientX, clientY: t.clientY, lastY: t.clientY, lastX: t.clientX, x: p.x, y: p.y };
    touchMoved = false;
    if (isDragMode) {
      send({ type: 'mouse', eventType: 'mouseMoved', x: p.x, y: p.y });
      send({ type: 'mouse', eventType: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    if (!touchStart || e.touches.length !== 1) return;
    e.preventDefault();
    const t = e.touches[0];
    const dxTotal = t.clientX - touchStart.clientX;
    const dyTotal = t.clientY - touchStart.clientY;
    if (Math.hypot(dxTotal, dyTotal) > 10) touchMoved = true;

    const p = toPageCoords(t.clientX, t.clientY);
    if (isDragMode) {
      send({ type: 'mouse', eventType: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 });
    } else if (touchMoved) {
      const dy = (touchStart.lastY - t.clientY) * 1.8;
      const dx = (touchStart.lastX - t.clientX) * 1.8;
      touchStart.lastY = t.clientY;
      touchStart.lastX = t.clientX;
      send({ type: 'mouse', eventType: 'mouseWheel', x: p.x, y: p.y, deltaX: dx, deltaY: dy });
    }
  }, { passive: false });

  canvas.addEventListener('touchend', (e) => {
    if (!touchStart) return;
    e.preventDefault();
    const t = e.changedTouches[0];
    const p = toPageCoords(t.clientX, t.clientY);
    if (isDragMode) {
      send({ type: 'mouse', eventType: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    } else if (!touchMoved) {
      send({ type: 'mouse', eventType: 'mouseMoved', x: p.x, y: p.y });
      send({ type: 'mouse', eventType: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      send({ type: 'mouse', eventType: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    }
    touchStart = null;
  }, { passive: false });

  /* Keyboard events on desktop canvas */
  const SPECIAL_KEYS = new Set([
    'Backspace', 'Tab', 'Enter', 'Escape', 'Delete',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Home', 'End', 'PageUp', 'PageDown', 'Space'
  ]);

  canvas.addEventListener('compositionstart', () => { isComposing = true; });
  canvas.addEventListener('compositionend', (e) => {
    isComposing = false;
    if (e.data) send({ type: 'insertText', text: e.data });
  });

  canvas.addEventListener('keydown', (e) => {
    if (isComposing || e.key === 'Process') return;
    const mod = getModifiers(e);
    const isMetaOrCtrl = e.metaKey || e.ctrlKey;

    // Allow remote paste event to handle Cmd/Ctrl+V cleanly
    if (isMetaOrCtrl && e.key.toLowerCase() === 'v') {
      return;
    }

    // Cmd/Ctrl+A -> selectAll on remote macOS Chrome
    if (isMetaOrCtrl && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      send({ type: 'key', eventType: 'rawKeyDown', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4, commands: ['selectAll'] });
      send({ type: 'key', eventType: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4 });
      return;
    }

    if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') return;

    e.preventDefault();
    if (e.key.length === 1 && !isMetaOrCtrl && !e.altKey) {
      if (e.key.charCodeAt(0) > 127) {
        send({ type: 'insertText', text: e.key });
      } else {
        send({ type: 'key', eventType: 'keyDown', key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mod, text: e.key });
        send({ type: 'key', eventType: 'keyUp', key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mod });
      }
    } else {
      const text = e.key === 'Enter' ? '\\r' : undefined;
      send({ type: 'key', eventType: 'rawKeyDown', key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mod, text });
      send({ type: 'key', eventType: 'keyUp', key: e.key, code: e.code, keyCode: e.keyCode, modifiers: mod });
    }
  });

  window.addEventListener('paste', (e) => {
    if (document.activeElement === urlInput || document.activeElement === kbdInput) return;
    const txt = e.clipboardData?.getData('text/plain');
    if (txt) {
      e.preventDefault();
      send({ type: 'insertText', text: txt });
    }
  });

  /* Toolbar handlers */
  document.getElementById('btnBack').onclick = () => send({ type: 'history', delta: -1 });
  document.getElementById('btnFwd').onclick = () => send({ type: 'history', delta: 1 });
  document.getElementById('btnReload').onclick = () => send({ type: 'reload' });

  urlForm.onsubmit = (e) => {
    e.preventDefault();
    send({ type: 'navigate', url: urlInput.value });
    urlInput.blur();
    canvas.focus();
  };

  btnKbd.onclick = () => {
    const open = kbdBar.classList.toggle('open');
    btnKbd.classList.toggle('active', open);
    if (open) kbdInput.focus();
  };

  btnDrag.onclick = () => {
    isDragMode = !isDragMode;
    btnDrag.classList.toggle('active', isDragMode);
    setStatus(true, isDragMode ? '拖拽模式（划滑块）' : '点击/滚动模式');
  };

  function downloadShot() {
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = 'agent-chrome-' + Date.now() + '.png';
    a.click();
  }
  document.getElementById('btnShot').onclick = downloadShot;
  document.getElementById('btnShotMobile').onclick = downloadShot;

  document.getElementById('btnMask').onclick = () => {
    kbdInput.type = kbdInput.type === 'password' ? 'text' : 'password';
  };

  function sendKbdText(pressEnter) {
    const val = kbdInput.value;
    if (val) {
      send({ type: 'insertText', text: val, pressEnter });
      kbdInput.value = '';
    } else if (pressEnter) {
      send({ type: 'key', eventType: 'rawKeyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\\r' });
      send({ type: 'key', eventType: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13 });
    }
  }
  document.getElementById('btnSend').onclick = () => sendKbdText(false);
  document.getElementById('btnSendEnter').onclick = () => sendKbdText(true);
  kbdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendKbdText(true);
    }
  });

  document.querySelectorAll('[data-key]').forEach((b) => {
    b.onclick = () => {
      const key = b.dataset.key;
      const code = b.dataset.code;
      const keyCode = Number(b.dataset.kc);
      const text = key === 'Enter' ? '\\r' : undefined;
      send({ type: 'key', eventType: 'rawKeyDown', key, code, keyCode, text });
      send({ type: 'key', eventType: 'keyUp', key, code, keyCode });
    };
  });

  document.getElementById('btnSelectAll').onclick = () => {
    send({ type: 'key', eventType: 'rawKeyDown', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4, commands: ['selectAll'] });
    send({ type: 'key', eventType: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 4 });
  };

  document.getElementById('btnDone').onclick = async () => {
    closedByUser = true;
    try {
      await fetch('/api/done' + (location.search || ''), { method: 'POST' });
    } catch {}
    overlay.classList.add('show');
  };

  connect();
})();
</script>
</body>
</html>`;

/* -------------------------------------------------------------------------- */
/* Main server lifecycle                                                      */
/* -------------------------------------------------------------------------- */
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = crypto.randomBytes(18).toString('base64url');
  const clients = new Set();

  let idleTimer = null;
  let shuttingDown = false;

  const broadcast = (msg) => {
    for (const c of clients) c.sendJson(msg);
  };

  const bridge = new CdpBridge(opts, broadcast);
  await bridge.connect();

  const cleanupState = () => {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (st.pid === process.pid) fs.unlinkSync(STATE_FILE);
      }
    } catch {}
  };

  const shutdown = async (reason = 'done') => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    broadcast({ type: 'shutdown', reason });
    for (const c of clients) {
      try { c.close(1000); } catch {}
    }
    clients.clear();
    await bridge.close();
    cleanupState();
    try { server.close(); } catch {}
    setTimeout(() => process.exit(0), 150).unref();
  };

  const touchActivity = () => {
    if (!opts.ttl || opts.ttl <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      console.error(`[agent-chrome-live] idle timeout (${opts.ttl}s), shutting down`);
      shutdown('timeout');
    }, opts.ttl * 1000);
    idleTimer.unref();
  };

  const isAuthorized = (req) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const qt = u.searchParams.get('t');
    if (qt && safeEqual(qt, token)) return true;
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.acl_token && safeEqual(cookies.acl_token, token)) return true;
    return false;
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const remote = req.socket?.remoteAddress || '-';

    if (!isAuthorized(req)) {
      console.error(`[agent-chrome-live] ${remote} ${req.method} ${u.pathname} -> 401`);
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Unauthorized');
      return;
    }

    touchActivity();

    // If token came via query param on GET /, set HttpOnly cookie and redirect to clean /
    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/' && u.searchParams.has('t')) {
      console.error(`[agent-chrome-live] ${remote} ${req.method} /?t=*** -> 302 (set cookie)`);
      res.writeHead(302, {
        'Set-Cookie': `acl_token=${token}; HttpOnly; SameSite=Lax; Path=/`,
        'Location': '/',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/') {
      console.error(`[agent-chrome-live] ${remote} ${req.method} / -> 200`);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
      });
      res.end(req.method === 'HEAD' ? undefined : CLIENT_HTML);
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/done') {
      console.error(`[agent-chrome-live] ${remote} POST /api/done -> 200 (shutting down)`);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => shutdown('user_done'), 120);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const remote = req.socket?.remoteAddress || '-';
    if (u.pathname !== '/ws' || !isAuthorized(req)) {
      console.error(`[agent-chrome-live] ${remote} WS ${u.pathname} -> 401`);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    console.error(`[agent-chrome-live] ${remote} WS /ws -> 101`);
    const conn = upgradeToWebSocket(req, socket, head);
    if (!conn) return;

    clients.add(conn);
    touchActivity();

    conn.onMessage = (raw) => {
      touchActivity();
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      bridge.handleClientAction(msg).catch((err) => {
        console.error('[agent-chrome-live] action error:', err.message);
      });
    };

    conn.onClose = () => {
      clients.delete(conn);
    };

    // Push initial state immediately
    conn.sendJson({
      type: 'tabs',
      activeTargetId: bridge.activeTargetId,
      tabs: bridge.getPages().map((t) => ({
        targetId: t.targetId,
        title: t.title || t.url || 'New Tab',
        url: t.url || '',
      })),
    });
    if (bridge.lastFrame) {
      conn.sendJson(bridge.lastFrame);
    } else {
      bridge.ensureScreencast().catch(() => {});
    }
  });

  // Periodic keepalive ping
  const pingInterval = setInterval(() => {
    for (const c of clients) c.ping();
  }, 25000);
  pingInterval.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.bind, () => resolve());
  });

  const addr = server.address();
  const listenPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const displayHost = getTailscaleIp();
  const liveUrl = `http://${displayHost}:${listenPort}/?t=${token}`;

  const state = {
    pid: process.pid,
    port: listenPort,
    bind: opts.bind,
    host: displayHost,
    url: liveUrl,
    ttl: opts.ttl,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });

  touchActivity();

  console.log(liveUrl);

  process.on('SIGINT', () => shutdown('sigint'));
  process.on('SIGTERM', () => shutdown('sigterm'));
}

main().catch((err) => {
  console.error(`[agent-chrome-live] fatal: ${err.message}`);
  process.exit(1);
});
