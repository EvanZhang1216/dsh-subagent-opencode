/**
 * Browser-side Cordis plugin entry (`dsh-subagent-opencode/client`).
 *
 * Registers an "OpenCode Monitor" tab in DeepSeek Harness's native right sidebar
 * (`ctx.sidebarRightTabs` + `ctx.slots`), embedding the local Live Monitor
 * dashboard with automatic Light/Dark theme synchronization.
 *
 * Uses named exports only (no default export) to satisfy DSH's client loader.
 */

import * as React from 'react'

export const name = 'subagent-opencode-client'
export const inject = ['slots', 'sidebarRightTabs'] as const

const TAB_ID = 'dsh-subagent-opencode/monitor'
const TAB_KIND = 'opencode-monitor'
const DEFAULT_MONITOR_URL = 'http://127.0.0.1:4099'

interface ClientContext {
  readonly sidebarRightTabs: {
    register(definition: Record<string, unknown>): () => void
  }
  readonly slots: {
    register(
      target: { readonly name: string; readonly key: string },
      component: React.ComponentType<unknown>,
    ): () => void
  }
  effect?(cb: () => (() => void) | void, label?: string): () => void
}

function detectHostTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  const root = document.documentElement
  const attr = root.getAttribute('data-theme') ?? root.getAttribute('data-color-mode') ?? ''
  if (attr.toLowerCase().includes('dark') || root.classList.contains('dark')) return 'dark'
  if (attr.toLowerCase().includes('light') || root.classList.contains('light')) return 'light'
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark'
  }
  return 'light'
}

function OpenCodeGuideIcon(): React.ReactElement {
  return React.createElement(
    'svg',
    {
      width: 28,
      height: 28,
      viewBox: '0 0 64 64',
      fill: 'none',
      xmlns: 'http://www.w3.org/2000/svg',
    },
    React.createElement('rect', { width: 64, height: 64, rx: 14, fill: '#2563EB' }),
    React.createElement('path', {
      d: 'M23 22L14 32L23 42',
      stroke: '#FFFFFF',
      strokeWidth: 4.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    React.createElement('path', {
      d: 'M41 22L50 32L41 42',
      stroke: '#FFFFFF',
      strokeWidth: 4.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    React.createElement('path', {
      d: 'M35 18L29 46',
      stroke: '#BFDBFE',
      strokeWidth: 4,
      strokeLinecap: 'round',
    }),
  )
}

function OpenCodeMonitorPane(): React.ReactElement {
  const [theme, setTheme] = React.useState<'light' | 'dark'>(detectHostTheme)
  const [monitorBase, setMonitorBase] = React.useState<string>(() => {
    try {
      return localStorage.getItem('dsh-subagent-opencode.monitorUrl') || DEFAULT_MONITOR_URL
    } catch {
      return DEFAULT_MONITOR_URL
    }
  })

  React.useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(() => setTheme(detectHostTheme()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-mode'],
    })
    return () => observer.disconnect()
  }, [])

  const iframeSrc = `${monitorBase.replace(/\/+$/, '')}/?embedded=1&theme=${theme}`

  return React.createElement(
    'div',
    {
      style: {
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      },
    },
    React.createElement('iframe', {
      src: iframeSrc,
      title: 'OpenCode Live Monitor',
      onError: () => setMonitorBase(DEFAULT_MONITOR_URL),
      style: {
        width: '100%',
        height: '100%',
        border: 'none',
        flex: '1 1 auto',
      },
    }),
  )
}

export function apply(ctx: ClientContext): void {
  const registerType = () =>
    ctx.sidebarRightTabs.register({
      id: TAB_ID,
      kind: TAB_KIND,
      multiple: false,
      priority: 'extension',
      keepMounted: true,
      title: () => 'OpenCode',
      guide: [
        {
          id: 'open',
          order: 55,
          title: () => 'OpenCode Monitor',
          description: () => '实时查看 OpenCode 编码任务、工具时间线与 LSP 诊断',
          icon: OpenCodeGuideIcon,
        },
      ],
    })

  const registerBody = () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: TAB_ID },
      OpenCodeMonitorPane,
    )

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerType, 'dsh-subagent-opencode: sidebar tab type')
    ctx.effect(registerBody, 'dsh-subagent-opencode: sidebar tab body')
  } else {
    registerType()
    registerBody()
  }
}
