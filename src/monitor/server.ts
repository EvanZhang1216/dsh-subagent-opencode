/**
 * Zero-dependency local HTTP + SSE Live Monitor Dashboard for `dsh-subagent-opencode`.
 *
 * Designed to blend seamlessly into DeepSeek Harness (both standalone browser
 * view and embedded inside DSH's native right sidebar via `?embedded=1`),
 * with adaptive Light/Dark themes, vertical tool timelines, LSP status pills,
 * live elapsed timers, and one-click Stop.
 */

import http from 'node:http'
import type { DshLogger } from '../dsh-adapter/index.js'
import type { OpenCodeSessionManager, SessionStatusSnapshot } from '../opencode/index.js'

export interface LiveMonitorOptions {
  readonly hostname: string
  /** Preferred port (default: 4099). Automatically falls back to an ephemeral port if occupied. */
  readonly port: number
}

export class OpenCodeLiveMonitor {
  private server: http.Server | undefined
  private readonly sseClients = new Set<http.ServerResponse>()
  private unsubscribeManager: (() => void) | undefined
  private listeningUrl: string | undefined
  private startPromise: Promise<string | undefined> | undefined

  constructor(
    private readonly manager: OpenCodeSessionManager,
    private readonly logger: DshLogger,
    private readonly options: LiveMonitorOptions,
  ) {}

  get url(): string | undefined {
    return this.listeningUrl
  }

  async start(): Promise<string | undefined> {
    if (this.listeningUrl) return this.listeningUrl
    if (!this.startPromise) {
      this.startPromise = this.startInternal().finally(() => {
        this.startPromise = undefined
      })
    }
    return this.startPromise
  }

  async dispose(): Promise<void> {
    this.unsubscribeManager?.()
    this.unsubscribeManager = undefined
    for (const res of this.sseClients) {
      try {
        res.end()
      } catch {
        // Ignore already-closed client.
      }
    }
    this.sseClients.clear()

    const srv = this.server
    this.server = undefined
    this.listeningUrl = undefined
    if (srv) {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  }

  private async startInternal(): Promise<string | undefined> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(err => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        }
      })
    })

    const boundPort = await this.listenWithFallback(server, this.options.hostname, this.options.port)
    if (boundPort === undefined) return undefined

    this.server = server
    this.listeningUrl = `http://${this.options.hostname}:${boundPort}`
    this.unsubscribeManager = this.manager.subscribe(snapshot => {
      this.broadcast('update', snapshot)
    })
    return this.listeningUrl
  }

  private async listenWithFallback(
    server: http.Server,
    hostname: string,
    preferredPort: number,
  ): Promise<number | undefined> {
    const tryListen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.off('error', onError)
          const addr = server.address()
          if (addr && typeof addr !== 'string') resolve(addr.port)
          else reject(new Error('Monitor server failed to bind'))
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, hostname)
      })

    try {
      return await tryListen(preferredPort)
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EADDRINUSE' && preferredPort !== 0) {
        try {
          return await tryListen(0)
        } catch (fallbackErr: unknown) {
          this.logger.warn('dsh-subagent-opencode: failed to start live monitor: %o', fallbackErr)
          return undefined
        }
      }
      this.logger.warn('dsh-subagent-opencode: failed to start live monitor: %o', err)
      return undefined
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(DASHBOARD_HTML)
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const sessions = await this.manager.listSessions()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ sessions, slots: this.manager.slotStats(), serverTime: Date.now() }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const sessions = await this.manager.listSessions()
      res.write(`event: snapshot\ndata: ${JSON.stringify({ sessions, slots: this.manager.slotStats(), serverTime: Date.now() })}\n\n`)
      this.sseClients.add(res)

      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          clearInterval(heartbeat)
          this.sseClients.delete(res)
        }
      }, 15_000)
      heartbeat.unref?.()

      req.on('close', () => {
        clearInterval(heartbeat)
        this.sseClients.delete(res)
      })
      return
    }

    const stopMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/)
    if (req.method === 'POST' && stopMatch) {
      const sessionId = decodeURIComponent(stopMatch[1]!)
      await this.manager.stop(sessionId)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ stopped: true, sessionId }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  }

  private broadcast(event: string, payload: SessionStatusSnapshot): void {
    if (this.sseClients.size === 0) return
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of this.sseClients) {
      try {
        res.write(frame)
      } catch {
        this.sseClients.delete(res)
      }
    }
  }
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>OpenCode Live Monitor</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-subtle: #f1f5f9;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --text: #0f172a;
      --text-2: #475569;
      --muted: #64748b;
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.10);
      --ok: #16a34a;
      --ok-soft: rgba(22, 163, 74, 0.10);
      --warn: #d97706;
      --warn-soft: rgba(217, 119, 6, 0.12);
      --err: #dc2626;
      --err-soft: rgba(220, 38, 38, 0.10);
      --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.03);
      --radius: 12px;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    html[data-theme="dark"] {
      --bg: #0f1117;
      --surface: #161922;
      --surface-subtle: #1e2330;
      --border: #262c3a;
      --border-strong: #363f52;
      --text: #f1f5f9;
      --text-2: #cbd5e1;
      --muted: #8b95a7;
      --accent: #60a5fa;
      --accent-soft: rgba(96, 165, 250, 0.14);
      --ok: #4ade80;
      --ok-soft: rgba(74, 222, 128, 0.13);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.14);
      --shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 13px/1.55 var(--font);
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 13.5px;
      letter-spacing: -0.01em;
    }
    .brand-icon {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      background: linear-gradient(135deg, #2563eb, #6366f1);
      color: #fff;
      display: grid;
      place-items: center;
      font-size: 11px;
      font-weight: 700;
      font-family: var(--mono);
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--ok);
    }
    .status-dot.offline { background: var(--err); }
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      background: var(--surface-subtle);
      color: var(--text-2);
      border: 1px solid var(--border);
    }
    .pill.live { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .icon-btn {
      width: 28px;
      height: 28px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-2);
      cursor: pointer;
      display: grid;
      place-items: center;
      font-size: 13px;
      transition: background .15s, border-color .15s;
    }
    .icon-btn:hover { background: var(--surface-subtle); border-color: var(--border-strong); }
    main {
      max-width: 960px;
      margin: 0 auto;
      padding: 14px 16px 32px;
      display: grid;
      gap: 12px;
    }
    body.embedded main { max-width: none; padding: 12px 12px 24px; }
    .empty {
      background: var(--surface);
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      padding: 44px 20px;
      text-align: center;
      color: var(--muted);
    }
    .empty strong { display: block; color: var(--text); font-size: 14px; margin-bottom: 4px; }
    .card {
      position: relative;
      overflow: hidden;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 14px 16px;
      display: grid;
      gap: 10px;
    }
    .card.running, .card.steering {
      border-color: var(--accent);
    }
    .progress-bar {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 2.5px;
      background: var(--accent-soft);
      overflow: hidden;
    }
    .progress-bar::after {
      content: "";
      position: absolute;
      inset: 0;
      width: 38%;
      background: linear-gradient(90deg, transparent, var(--accent), transparent);
      animation: slide 1.5s ease-in-out infinite;
    }
    @keyframes slide {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(360%); }
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .card-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 14px;
      min-width: 0;
    }
    .state-tag {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      text-transform: uppercase;
    }
    .state-tag.running { background: var(--accent-soft); color: var(--accent); }
    .state-tag.steering { background: var(--warn-soft); color: var(--warn); }
    .state-tag.idle { background: var(--ok-soft); color: var(--ok); }
    .state-tag.error { background: var(--err-soft); color: var(--err); }
    .pulse-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
      animation: pulse 1.3s ease-in-out infinite;
    }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.3; } }
    .actions { display: flex; align-items: center; gap: 6px; }
    .btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-2);
      border-radius: 7px;
      padding: 3px 9px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      transition: all .15s;
    }
    .btn:hover { background: var(--surface-subtle); color: var(--text); }
    .btn-danger {
      border-color: rgba(220, 38, 38, 0.32);
      background: var(--err-soft);
      color: var(--err);
    }
    .btn-danger:hover { border-color: var(--err); }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 12px;
      font-size: 11.5px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .activity-box {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 11px;
      border-radius: 8px;
      background: var(--surface-subtle);
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text);
    }
    .activity-box.err { background: var(--err-soft); color: var(--err); }
    .section-label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .timeline {
      list-style: none;
      margin: 0;
      padding: 0 0 0 12px;
      border-left: 1.5px solid var(--border);
      display: grid;
      gap: 6px;
      max-height: 190px;
      overflow-y: auto;
    }
    .tl-item {
      position: relative;
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      font-family: var(--mono);
    }
    .tl-item::before {
      content: "";
      position: absolute;
      left: -16px;
      top: 6px;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--ok);
      border: 1.5px solid var(--surface);
    }
    .tl-item.st-running::before { background: var(--accent); }
    .tl-item.st-error::before { background: var(--err); }
    .tl-main { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tl-time { color: var(--muted); font-size: 11px; flex-shrink: 0; }
    .lsp-ok { color: var(--ok); font-size: 11.5px; font-weight: 500; }
    .lsp-bad { color: var(--err); font-size: 11.5px; font-weight: 500; }
    details.output-wrap {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
      background: var(--surface-subtle);
    }
    details.output-wrap summary {
      cursor: pointer;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--text-2);
      user-select: none;
    }
    pre.output {
      margin: 8px 0 2px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 200px;
      overflow: auto;
      font: 12px/1.5 var(--mono);
      color: var(--text);
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-icon">&lt;/&gt;</span>
      <span>OpenCode Monitor</span>
      <span id="connDot" class="status-dot" title="SSE Connected"></span>
    </div>
    <div class="topbar-right">
      <span id="activePill" class="pill">0 运行中</span>
      <span id="totalPill" class="pill">共 0 会话</span>
      <button id="themeBtn" class="icon-btn" title="切换明暗主题">◐</button>
    </div>
  </header>
  <main id="app">
    <div class="empty">
      <strong>等待 OpenCode 任务启动</strong>
      在 DeepSeek Harness 中派发编码任务后，这里会实时展示进度、工具时间线与 LSP 诊断。
    </div>
  </main>
  <script>
    const params = new URLSearchParams(location.search);
    if (params.get('embedded') === '1') document.body.classList.add('embedded');
    const initialTheme = params.get('theme') || localStorage.getItem('dsh-oc-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = initialTheme;

    document.getElementById('themeBtn').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('dsh-oc-theme', next); } catch {}
    });

    const sessions = new Map();
    const app = document.getElementById('app');
    const connDot = document.getElementById('connDot');
    const activePill = document.getElementById('activePill');
    const totalPill = document.getElementById('totalPill');

    function esc(s) {
      return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    }
    function fmtDuration(ms) {
      const sec = Math.max(0, Math.floor(ms / 1000));
      const m = Math.floor(sec / 60), s = sec % 60;
      return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }
    window.stopSession = async function(id) {
      await fetch('/api/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
    };
    window.copyId = async function(id, btn) {
      try {
        await navigator.clipboard.writeText(id);
        const orig = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = orig; }, 1200);
      } catch {}
    };

    function render() {
      const list = [...sessions.values()].sort((a, b) => {
        const rank = s => (s.state === 'running' || s.state === 'steering') ? 0 : 1;
        return rank(a) - rank(b) || (b.updatedAt - a.updatedAt);
      });
      const active = list.filter(s => s.state === 'running' || s.state === 'steering').length;
      activePill.textContent = active + ' 运行中';
      activePill.className = active > 0 ? 'pill live' : 'pill';
      totalPill.textContent = '共 ' + list.length + ' 会话';

      if (list.length === 0) {
        app.innerHTML = '<div class="empty"><strong>一切安静</strong>当前没有正在进行的 OpenCode 任务。</div>';
        return;
      }

      // Superagent 005-panel UX: group strictly by human attention priority:
      // 1) Needs Attention (error or active alerts) -> 2) Working (running / steering) -> 3) Completed (quietly folded)
      const hasAlerts = s => Array.isArray(s.alerts) && s.alerts.length > 0;
      const attention = list.filter(s => s.state === 'error' || hasAlerts(s));
      const working = list.filter(s => (s.state === 'running' || s.state === 'steering') && !hasAlerts(s));
      const completed = list.filter(s => s.state === 'idle' && !hasAlerts(s));

      const renderCard = (s) => {
        const isLive = s.state === 'running' || s.state === 'steering';
        const stateText = s.state === 'running' ? '执行中' : s.state === 'steering' ? '纠偏中' : s.state === 'error' ? '需介入' : '已完成';
        const elapsed = s.activeSince ? fmtDuration(Date.now() - s.activeSince) : new Date(s.updatedAt).toLocaleTimeString();
        const traces = (s.toolTraces || []).slice(-10).reverse();
        const diags = s.lspDiagnostics || [];
        const errCount = diags.filter(d => String(d.severity).toLowerCase() === 'error').length;
        const folderName = String(s.cwd || '').split(/[\\/]/).filter(Boolean).pop() || s.cwd;

        const timelineHtml = traces.length > 0
          ? '<ul class="timeline">' + traces.map(t =>
              '<li class="tl-item st-' + esc(t.status) + '"><span class="tl-main"><strong>' + esc(t.tool) + '</strong>' + (t.summary ? ' · ' + esc(t.summary) : '') + '</span><span class="tl-time">' + new Date(t.timestamp).toLocaleTimeString() + '</span></li>'
            ).join('') + '</ul>'
          : '<div style="color:var(--muted);font-size:12px">等待工具活动...</div>';

        const diagHtml = diags.length > 0
          ? '<ul class="timeline">' + diags.slice(-5).map(d =>
              '<li class="tl-item st-error"><span class="tl-main">' + esc(d.file) + (d.line != null ? ':' + d.line : '') + ' · ' + esc(d.message) + '</span><span class="tl-time">' + esc(d.severity) + '</span></li>'
            ).join('') + '</ul>'
          : '';

        return '<section class="card ' + esc(s.state) + '">'
          + (isLive ? '<div class="progress-bar"></div>' : '')
          + '<div class="card-head">'
            + '<div class="card-title">'
              + '<span class="state-tag ' + esc(s.state) + '">' + (isLive ? '<span class="pulse-dot"></span>' : '') + stateText + '</span>'
              + '<span>' + esc(s.label || folderName) + '</span>'
            + '</div>'
            + '<div class="actions">'
              + '<button class="btn" onclick="copyId(\\'' + esc(s.sessionId) + '\\', this)">复制 ID</button>'
              + (isLive ? '<button class="btn btn-danger" onclick="if(confirm(\\'确认停止该 OpenCode 任务？\\')) stopSession(\\'' + esc(s.sessionId) + '\\')">停止</button>' : '')
            + '</div>'
          + '</div>'
          + '<div class="meta-row">'
            + '<span>' + esc(elapsed) + '</span>'
            + '<span>轮次 #' + (s.turnCount || 0) + '</span>'
            + '<span>' + esc(folderName) + '</span>'
            + (s.worktree && s.worktree.branch ? '<span style="color:var(--accent)">⎇ ' + esc(s.worktree.branch) + '</span>' : '')
            + (errCount > 0 ? '<span class="lsp-bad">LSP ' + errCount + ' 错误</span>' : '')
          + '</div>'
          + (s.currentActivity ? '<div class="activity-box">' + esc(s.currentActivity) + '</div>' : '')
          + (s.lastError ? '<div class="activity-box err">' + esc(s.lastError) + '</div>' : '')
          + ((s.alerts || []).length > 0 ? (s.alerts || []).map(a => '<div class="activity-box err">[' + esc(a.code) + '] ' + esc(a.message) + '</div>').join('') : '')
          + (isLive || traces.length > 0 ? '<div><div class="section-label"><span>工具时间线</span><span>' + traces.length + ' 步</span></div>' + timelineHtml + '</div>' : '')
          + (diagHtml ? '<div><div class="section-label"><span>LSP 诊断</span></div>' + diagHtml + '</div>' : '')
          + '<details class="output-wrap"><summary>详情与输出摘要</summary>'
            + '<div class="meta-row" style="margin-top:6px"><span>ID: ' + esc(s.sessionId) + '</span><span>模型: ' + esc(s.model || 'deepseek/deepseek-flash') + '</span><span>目录: ' + esc(s.cwd) + '</span></div>'
            + (s.lastOutput ? '<pre class="output">' + esc(s.lastOutput.slice(0, 2000)) + '</pre>' : '<div style="color:var(--muted);font-size:12px;margin-top:6px">暂无文本输出</div>')
          + '</details>'
          + '</section>';
      };

      const sections = [];
      if (attention.length > 0) {
        sections.push('<div class="section-label"><span style="color:var(--err)">需要介入</span><span>' + attention.length + '</span></div>' + attention.map(renderCard).join(''));
      }
      if (working.length > 0) {
        sections.push('<div class="section-label"><span>正在执行</span><span>' + working.length + '</span></div>' + working.map(renderCard).join(''));
      }
      if (completed.length > 0) {
        const openAttr = (attention.length === 0 && working.length === 0) ? ' open' : '';
        sections.push('<details class="output-wrap" style="background:transparent;border:none;padding:0"' + openAttr + '><summary class="section-label" style="cursor:pointer;margin-bottom:8px"><span>已完成会话 (' + completed.length + ')</span></summary><div style="display:grid;gap:10px">' + completed.map(renderCard).join('') + '</div></details>');
      }
      app.innerHTML = sections.join('');
    }

    function connect() {
      const es = new EventSource('/api/events');
      es.addEventListener('open', () => connDot.classList.remove('offline'));
      es.addEventListener('error', () => connDot.classList.add('offline'));
      es.addEventListener('snapshot', e => {
        const data = JSON.parse(e.data);
        sessions.clear();
        for (const s of data.sessions || []) sessions.set(s.sessionId, s);
        render();
      });
      es.addEventListener('update', e => {
        const s = JSON.parse(e.data);
        sessions.set(s.sessionId, s);
        render();
      });
    }
    connect();
    setInterval(render, 1000);
  </script>
</body>
</html>
`
