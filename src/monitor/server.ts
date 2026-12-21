/**
 * Zero-dependency local HTTP + SSE Live Monitor Dashboard for `dsh-subagent-opencode`.
 *
 * Gives users real-time visibility into active OpenCode sessions (elapsed time,
 * current tool activity, tool timeline, LSP diagnostics, and one-click Stop)
 * without coupling to DSH's internal web UI slots or adding frontend build deps.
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

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(DASHBOARD_HTML)
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const sessions = await this.manager.listSessions()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ sessions, serverTime: Date.now() }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const sessions = await this.manager.listSessions()
      res.write(`event: snapshot\ndata: ${JSON.stringify({ sessions, serverTime: Date.now() })}\n\n`)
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
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>OpenCode Live Monitor · dsh-subagent-opencode</title>
  <style>
    :root {
      --bg: #0b1120; --surface: #111827; --surface-2: #1e293b; --border: #263248;
      --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8;
      --ok: #22c55e; --warn: #f59e0b; --err: #ef4444; --idle: #64748b;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; border-bottom: 1px solid var(--border); background: rgba(17,24,39,0.9); position: sticky; top: 0; backdrop-filter: blur(8px); z-index: 10; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 8px var(--ok); }
    .dot.offline { background: var(--err); box-shadow: 0 0 8px var(--err); }
    .stats { display: flex; gap: 16px; color: var(--muted); font-size: 13px; }
    main { max-width: 1120px; margin: 20px auto; padding: 0 20px 40px; display: grid; gap: 16px; }
    .empty { text-align: center; padding: 64px 20px; color: var(--muted); background: var(--surface); border: 1px dashed var(--border); border-radius: 12px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; display: grid; gap: 12px; }
    .card.running { border-color: rgba(56,189,248,0.55); box-shadow: 0 0 0 1px rgba(56,189,248,0.15); }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .title { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
    .badge.running { background: rgba(56,189,248,0.18); color: var(--accent); animation: pulse 1.6s infinite; }
    .badge.steering { background: rgba(245,158,11,0.2); color: var(--warn); }
    .badge.idle { background: rgba(100,116,139,0.2); color: var(--muted); }
    .badge.error { background: rgba(239,68,68,0.2); color: var(--err); }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .55; } }
    .meta { color: var(--muted); font-size: 12px; display: flex; gap: 14px; flex-wrap: wrap; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    .activity { background: var(--surface-2); border-radius: 8px; padding: 8px 12px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px; color: #bae6fd; }
    .btn { background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.4); border-radius: 7px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
    .btn:hover { background: rgba(239,68,68,0.28); }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
    .panel { background: rgba(15,23,42,0.7); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
    .panel h4 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    .trace-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; max-height: 180px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
    .trace-item { display: flex; justify-content: space-between; gap: 8px; }
    .st-completed { color: var(--ok); } .st-running { color: var(--accent); } .st-error { color: var(--err); }
    pre.output { margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; color: #cbd5e1; }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span id="connDot" class="dot"></span>OpenCode Live Monitor <span style="color:var(--muted);font-weight:400">· dsh-subagent-opencode</span></div>
    <div class="stats"><span id="activeCount">Active: 0</span><span id="totalCount">Total: 0</span></div>
  </header>
  <main id="app"><div class="empty">Waiting for OpenCode sessions from DeepSeek Harness...</div></main>
  <script>
    const sessions = new Map();
    const app = document.getElementById('app');
    const connDot = document.getElementById('connDot');
    const activeCount = document.getElementById('activeCount');
    const totalCount = document.getElementById('totalCount');

    function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
    function fmtDuration(ms) {
      const sec = Math.max(0, Math.floor(ms / 1000));
      const m = Math.floor(sec / 60), s = sec % 60;
      return m > 0 ? m + 'm ' + s + 's' : s + 's';
    }
    async function stopSession(id) {
      await fetch('/api/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
    }
    window.stopSession = stopSession;

    function render() {
      const list = [...sessions.values()].sort((a, b) => {
        const rank = s => (s.state === 'running' || s.state === 'steering') ? 0 : 1;
        return rank(a) - rank(b) || (b.updatedAt - a.updatedAt);
      });
      const active = list.filter(s => s.state === 'running' || s.state === 'steering').length;
      activeCount.textContent = 'Active: ' + active;
      totalCount.textContent = 'Total: ' + list.length;
      if (list.length === 0) {
        app.innerHTML = '<div class="empty">No OpenCode sessions yet. Start a coding task in DeepSeek Harness to watch live progress here.</div>';
        return;
      }
      app.innerHTML = list.map(s => {
        const elapsed = s.activeSince ? 'Elapsed: ' + fmtDuration(Date.now() - s.activeSince) : 'Updated: ' + new Date(s.updatedAt).toLocaleTimeString();
        const traces = (s.toolTraces || []).slice(-12).reverse().map(t =>
          '<li class="trace-item"><span><strong class="st-' + esc(t.status) + '">[' + esc(t.status) + ']</strong> ' + esc(t.tool) + (t.summary ? ' — ' + esc(t.summary) : '') + '</span><span style="color:var(--muted)">' + new Date(t.timestamp).toLocaleTimeString() + '</span></li>'
        ).join('') || '<li style="color:var(--muted)">No tool events yet</li>';
        const diags = (s.lspDiagnostics || []).slice(-8).map(d =>
          '<li>[' + esc(d.severity) + '] ' + esc(d.file) + (d.line != null ? ':' + d.line : '') + ' — ' + esc(d.message) + '</li>'
        ).join('') || '<li style="color:var(--muted)">0 diagnostics</li>';
        const stopBtn = (s.state === 'running' || s.state === 'steering')
          ? '<button class="btn" onclick="stopSession(\\'' + esc(s.sessionId) + '\\')">Stop</button>' : '';
        return '<section class="card ' + esc(s.state) + '">'
          + '<div class="row"><div class="title"><span class="badge ' + esc(s.state) + '">' + esc(s.state) + '</span>' + esc(s.label || s.sessionId) + '</div>' + stopBtn + '</div>'
          + '<div class="meta"><span>ID: ' + esc(s.sessionId) + '</span><span>Model: ' + esc(s.model || 'default') + '</span><span>Turns: ' + (s.turnCount || 0) + '</span><span>' + esc(elapsed) + '</span><span>CWD: ' + esc(s.cwd) + '</span></div>'
          + (s.currentActivity ? '<div class="activity">' + esc(s.currentActivity) + '</div>' : '')
          + (s.lastError ? '<div class="activity" style="color:#fca5a5">Error: ' + esc(s.lastError) + '</div>' : '')
          + '<div class="grid-2">'
            + '<div class="panel"><h4>Recent Tool Timeline</h4><ul class="trace-list">' + traces + '</ul></div>'
            + '<div class="panel"><h4>LSP Diagnostics</h4><ul class="trace-list">' + diags + '</ul></div>'
          + '</div>'
          + (s.lastOutput ? '<div class="panel"><h4>Latest Output</h4><pre class="output">' + esc(s.lastOutput.slice(0, 2000)) + '</pre></div>' : '')
          + '</section>';
      }).join('');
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
