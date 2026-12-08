/**
 * dsh-archived-cleaner — Client half.
 *
 * One icon button at the sidebar foot: "clean archived sessions". It asks the
 * Host for an inventory, lists every archived session with the project it
 * belongs to, and can delete them one by one or all at once. After any deletion
 * it refreshes the session list so the rows disappear without a page reload.
 *
 * The button carries the archived count in its badge, so the column shows at a
 * glance whether there is anything to clean.
 */
window.__ModuleLoader__.load({
  id: 'dsh-archived-cleaner',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }

    /** Locale namespace owned by this plugin. */
    const LOCALE_NS = 'dsh-archived-cleaner'

    /** Route prefix, mirrored from the Host half. */
    const ROUTE_PREFIX = 'archived-cleaner/api'

    /** Stable empty values: hooks must not allocate a new identity per render. */
    const NO_SUMMARIES = {}
    const NO_IDS = []

    const zh = {
      'meta.title': '归档清理',
      'meta.description': '一键永久删除已归档的会话，并立即刷新工作区列表。',
      'action.label': '清理已归档会话',
      'action.labelCount': '清理已归档会话（{count}）',
      'action.refresh': '刷新工作区',
      'action.refreshing': '正在刷新…',
      'dialog.title': '清理已归档会话',
      'dialog.summary': '共 {count} 个已归档会话，合计 {size}。',
      'dialog.confirmEmpty': '当前没有已归档的会话。',
      'dialog.loading': '正在读取已归档会话…',
      'dialog.retry': '重试',
      'dialog.loadFailed': '读取已归档会话失败。',
      'dialog.live': '其中 {count} 个会话正在运行，删除时会先将其停止。',
      'dialog.unlocated': '其中 {count} 个会话已经没有本地文件，删除只会把它们移出归档列表。',
      'dialog.blocked': '其中 {count} 个会话的文件位置无法确认，为免误删会保持归档状态。',
      'dialog.delete': '删除全部可删会话',
      'dialog.cancel': '取消',
      'dialog.running': '正在删除…',
      'dialog.done': '已删除 {count} 个会话，释放 {size}。',
      'dialog.doneEmpty': '没有可删除的会话。',
      'dialog.failed': '有 {count} 个会话删除失败：{detail}',
      'dialog.remaining': '还剩 {count} 个已归档会话。',
      'dialog.close': '关闭',
      'row.delete': '删除此会话',
      'row.busy': '删除中…',
      'row.live': '运行中',
      'row.liveHint': '删除时会先停止该会话的运行。',
      'row.stillRunning': '该会话仍在运行，未能停止，已保留。',
      'row.keptUnknown': '无法确认该会话的文件位置，已保留。',
      'row.noFile': '无本地文件',
      'row.ungrouped': '未分组',
      'error.network': '无法连接到本地服务：{message}',
      'error.generic': '操作失败：{message}',
    }

    const en = {
      'meta.title': 'Archived cleanup',
      'meta.description': 'Permanently delete archived sessions and refresh the workspace right away.',
      'action.label': 'Clean archived sessions',
      'action.labelCount': 'Clean archived sessions ({count})',
      'action.refresh': 'Refresh workspace',
      'action.refreshing': 'Refreshing…',
      'dialog.title': 'Clean archived sessions',
      'dialog.summary': '{count} archived session(s), {size} in total.',
      'dialog.confirmEmpty': 'There are no archived sessions right now.',
      'dialog.loading': 'Reading the archived sessions…',
      'dialog.retry': 'Retry',
      'dialog.loadFailed': 'Could not read the archived sessions.',
      'dialog.live': '{count} of them are still running; deleting stops them first.',
      'dialog.unlocated': '{count} of them have no local file left; deleting only removes them from the archive list.',
      'dialog.blocked': '{count} of them cannot be located on disk, so they are kept archived to avoid deleting the wrong thing.',
      'dialog.delete': 'Delete all removable',
      'dialog.cancel': 'Cancel',
      'dialog.running': 'Deleting…',
      'dialog.done': 'Deleted {count} session(s), freeing {size}.',
      'dialog.doneEmpty': 'Nothing was deleted.',
      'dialog.failed': '{count} session(s) could not be deleted: {detail}',
      'dialog.remaining': '{count} archived session(s) left.',
      'dialog.close': 'Close',
      'row.delete': 'Delete this session',
      'row.busy': 'Deleting…',
      'row.live': 'running',
      'row.liveHint': 'Deleting stops this session before removing it.',
      'row.stillRunning': 'This session is still running and could not be stopped, so it was kept.',
      'row.keptUnknown': 'Its files could not be located, so it was kept.',
      'row.noFile': 'no local file',
      'row.ungrouped': 'Ungrouped',
      'error.network': 'Cannot reach the local service: {message}',
      'error.generic': 'The operation failed: {message}',
    }

    /**
     * Base for the plugin's own HTTP routes: the page's own directory.
     *
     * The desktop shell serves the GUI from `dsh-app://app/` and forwards every
     * non-static path to the Host same-origin, while the Host's plugin routes
     * answer no CORS headers — so the request must stay on the page's base
     * rather than the injected transport origin. Resolving a relative path also
     * keeps a reverse-proxy directory prefix.
     * @returns a directory base URL usable as the `new URL` base argument.
     */
    function pageBase() {
      const raw = typeof document !== 'undefined' && typeof document.baseURI === 'string'
        ? document.baseURI
        : ''
      const url = new URL(raw === '' ? 'http://dsh.internal/' : raw, 'http://dsh.internal/')
      url.search = ''
      url.hash = ''
      if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
      return url.href
    }

    /**
     * Resolve one of this plugin's routes against the page base.
     * @param route - route tail, without a leading slash.
     * @returns the absolute request URL.
     */
    function routeUrl(route) {
      return new URL(`${ROUTE_PREFIX}/${route}`, pageBase()).href
    }

    /**
     * Call one Host route and unwrap the `{ ok, value | error }` envelope.
     * @param route - route tail.
     * @param init - fetch options.
     * @returns the route's `value`.
     */
    async function call(route, init) {
      const response = await fetch(routeUrl(route), {
        credentials: 'same-origin',
        cache: 'no-store',
        ...init,
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (payload === null || typeof payload !== 'object') {
        throw new Error(`unexpected response (${response.status})`)
      }
      if (payload.ok !== true) {
        const message = payload?.error?.message ?? `HTTP ${response.status}`
        throw new Error(message)
      }
      return payload.value
    }

    /**
     * Human-readable byte size.
     * @param bytes - size in bytes.
     * @returns a short label such as `12.4 MB`.
     */
    function formatSize(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
      if (value < 1024) return `${value} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let scaled = value / 1024
      let index = 0
      while (scaled >= 1024 && index < units.length - 1) {
        scaled /= 1024
        index += 1
      }
      return `${scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[index]}`
    }

    /**
     * Last segment of a project path — the name the sidebar shows.
     *
     * Works for both Windows and POSIX paths, and tolerates a trailing
     * separator, which a workspace root sometimes carries.
     * @param path - an absolute path, or undefined/null.
     * @returns the final segment, or an empty string when there is none.
     */
    function projectOf(path) {
      if (typeof path !== 'string') return ''
      const trimmed = path.replace(/[\\/]+$/, '')
      if (trimmed === '') return ''
      const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
      return cut === -1 ? trimmed : trimmed.slice(cut + 1)
    }

    /** Stylesheet, injected once per document. */
    const CSS = [
      '.dac-trigger{box-sizing:border-box;display:grid;place-items:center;position:relative;width:36px;height:36px;padding:0;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.dac-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dac-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dac-trigger:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}',
      '.dac-refresh{box-sizing:border-box;display:grid;place-items:center;flex:none;width:36px;height:36px;padding:0;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.dac-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dac-refresh:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dac-refresh:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}',
      '.dac-refresh[data-spinning="true"] svg{animation:dac-spin .8s linear infinite}',
      '@keyframes dac-spin{to{transform:rotate(360deg)}}',
      '.dac-badge{position:absolute;top:-2px;right:-2px;min-width:14px;height:14px;padding:0 3px;box-sizing:border-box;border-radius:7px;background:var(--dsw-alias-state-business-primary,#247bbf);color:#fff;font:600 9px/14px var(--dsw-font-family,system-ui);text-align:center}',
      '.dac-scrim{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.42)}',
      '.dac-dialog{box-sizing:border-box;display:flex;flex-direction:column;width:min(520px,100%);max-height:min(84dvh,560px);padding:20px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary);box-shadow:0 18px 48px rgba(0,0,0,.32);font-family:var(--dsw-font-family,system-ui)}',
      '.dac-title{margin:0 0 6px;font-size:15px;font-weight:600;line-height:22px;flex:none}',
      '.dac-text{margin:0 0 8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.dac-note{margin:0 0 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dac-error{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d64545)}',
      '.dac-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}',
      '.dac-inventory{display:flex;flex-direction:column;min-height:0;flex:1 1 auto}',
      '.dac-list{flex:1 1 auto;min-height:0;overflow:auto;margin:10px -6px 0;padding:0 6px}',
      '.dac-group{position:sticky;top:0;z-index:1;padding:6px 8px 4px;background:var(--dsw-alias-bg-layer-1,#fff);font-size:11px;font-weight:600;line-height:16px;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dac-row{display:flex;align-items:center;gap:10px;padding:6px 8px;border-radius:8px}',
      '.dac-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dac-row-main{flex:1 1 auto;min-width:0}',
      '.dac-row-title{font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dac-row-meta{display:flex;gap:6px;align-items:center;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dac-row-flag{padding:0 5px;border-radius:5px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:15px}',
      '.dac-row-delete{flex:none;box-sizing:border-box;height:24px;padding:0 9px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-state-error-primary,#d64545);font:500 11px var(--dsw-font-family,system-ui);cursor:pointer}',
      '.dac-row-delete:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary,#d64545)}',
      '.dac-row-delete:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.dac-row-delete:disabled{opacity:.5;cursor:default;filter:none}',
      '.dac-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;flex:none}',
      '.dac-button{box-sizing:border-box;height:30px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:500 13px var(--dsw-font-family,system-ui);cursor:pointer}',
      '.dac-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dac-button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dac-button:disabled{opacity:.55;cursor:default}',
      '.dac-button[data-tone="danger"]{border-color:transparent;background:var(--dsw-alias-state-error-primary,#d64545);color:#fff}',
      '.dac-button[data-tone="danger"]:hover:not(:disabled){filter:brightness(1.06);background:var(--dsw-alias-state-error-primary,#d64545)}',
    ].join('')

    const STYLE_ID = 'dsh-archived-cleaner/cleaner.css'

    /** Inject the stylesheet once for the current document. */
    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-archived-cleaner'
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** Trash-can-with-archive-box glyph, drawn inline so no icon package is needed. */
    function CleanIcon() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, [
        h('path', { key: 'lid', d: 'M2.8 4.2h10.4' }),
        h('path', { key: 'neck', d: 'M6.4 4.2V3.1c0-.5.4-.9.9-.9h1.4c.5 0 .9.4.9.9v1.1' }),
        h('path', { key: 'body', d: 'M4.2 4.2l.6 8.4c0 .6.5 1 1.1 1h4.2c.6 0 1.1-.4 1.1-1l.6-8.4' }),
        h('path', { key: 'slat-a', d: 'M6.7 6.6v4.4' }),
        h('path', { key: 'slat-b', d: 'M9.3 6.6v4.4' }),
      ])
    }

    /** Circular-arrow glyph for the workspace refresh button. */
    function RefreshIcon() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, [
        h('path', { key: 'arc', d: 'M13.2 7.2A5.3 5.3 0 1 0 12 11.6' }),
        h('path', { key: 'head', d: 'M12.3 4.4v2.9H9.4' }),
      ])
    }

    /**
     * Title a session row shows: the Host's folded title, else the client's own
     * summary, else the raw id.
     * @param summaries - the client's session summaries by id.
     * @param entry - one archived inventory row.
     * @returns display text.
     */
    function titleOf(summaries, entry) {
      if (typeof entry.title === 'string' && entry.title.trim() !== '') return entry.title
      const summary = summaries === null || summaries === undefined ? undefined : summaries[entry.sessionId]
      const title = summary?.displayTitle ?? summary?.title
      if (typeof title === 'string' && title.trim() !== '') return title
      return entry.sessionId
    }

    /**
     * Order archived rows by project, then by creation time (newest first).
     *
     * Rows with no project path at all form the "ungrouped" bucket, which sorts
     * after every real project: a named group is always the more useful thing to
     * see first, and the tail is where leftovers belong.
     * @param sessions - archived inventory rows.
     * @returns a sorted copy.
     */
    function sortSessions(sessions) {
      return [...sessions].sort((a, b) => {
        const left = projectOf(a.cwd).toLowerCase()
        const right = projectOf(b.cwd).toLowerCase()
        if (left === '' || right === '') {
          if (left !== right) return left === '' ? 1 : -1
        } else if (left !== right) {
          return left < right ? -1 : 1
        }
        return (b.createdAt ?? 0) - (a.createdAt ?? 0)
      })
    }

    /**
     * One archived session: its title, the project it belongs to (last path
     * segment), its size, and a single-click delete button.
     *
     * A running session is deletable too — the Host stops it first — so the
     * button only waits while its own request is in flight.
     * @param props - row data and callbacks.
     * @returns the row element.
     */
    function SessionRow(props) {
      const { entry, title, busy, t, onRowClick } = props
      // `removable === false` means the Host could not prove where the log is;
      // it refuses those rather than unarchiving a session it never touched.
      const blocked = entry.removable === false
      const meta = []
      if (entry.bytes > 0) meta.push(h('span', { key: 'size' }, formatSize(entry.bytes)))
      if (entry.live) meta.push(h('span', { key: 'live', className: 'dac-row-flag' }, t('row.live')))
      else if (blocked) meta.push(h('span', { key: 'kept', className: 'dac-row-flag' }, t('row.keptUnknown')))
      else if (!entry.located) meta.push(h('span', { key: 'nofile', className: 'dac-row-flag' }, t('row.noFile')))

      // A blocked row keeps its reason as the visible label instead of offering
      // a dead "删除此会话" button that can never be clicked.
      const hint = blocked ? t('row.keptUnknown') : busy ? t('row.busy') : t('row.delete')
      return h('div', {
        className: 'dac-row',
        'data-session': entry.sessionId,
        title: typeof entry.cwd === 'string' && entry.cwd !== '' ? entry.cwd : entry.sessionId,
      }, [
        h('div', { key: 'main', className: 'dac-row-main' }, [
          h('div', { key: 'title', className: 'dac-row-title' }, title),
          meta.length === 0 ? null : h('div', { key: 'meta', className: 'dac-row-meta' }, meta),
        ]),
        blocked
          ? h('span', { key: 'kept', className: 'dac-row-flag', title: hint }, hint)
          : h('button', {
            key: 'delete',
            type: 'button',
            className: 'dac-row-delete',
            disabled: busy,
            title: entry.live ? t('row.liveHint') : hint,
            'aria-label': hint,
            onClick: () => onRowClick(entry.sessionId),
          }, busy ? t('row.busy') : t('row.delete')),
      ])
    }

    /**
     * The inventory, grouped by project with a heading per group.
     *
     * Rows are already sorted by project, so a heading is emitted whenever the
     * project changes. Each heading names the project by its last path segment
     * only, and carries the full path as a tooltip; sessions with no project path
     * gather under a single "ungrouped" heading at the end.
     * @param props - the sorted rows and per-row rendering inputs.
     * @returns the list element.
     */
    function SessionList(props) {
      const { sessions, summaries, busyIds, t, onRowClick } = props
      const children = []
      let previous = null
      for (const entry of sessions) {
        const project = projectOf(entry.cwd)
        if (project !== previous) {
          children.push(h('div', {
            key: `group-${project.toLowerCase()}`,
            className: 'dac-group',
            title: typeof entry.cwd === 'string' ? entry.cwd : '',
          }, project === '' ? t('row.ungrouped') : project))
          previous = project
        }
        children.push(h(SessionRow, {
          key: entry.sessionId,
          entry,
          title: titleOf(summaries, entry),
          busy: busyIds.includes(entry.sessionId),
          t,
          onRowClick,
        }))
      }
      return h('div', { className: 'dac-list' }, children)
    }

    /**
     * The cleanup dialog: the archived inventory with per-row deletion, plus a
     * footer that removes everything that is left.
     * @param props - dialog state and callbacks.
     * @returns the overlay element, or null when closed.
     */
    function CleanupDialog(props) {
      const {
        open, phase, snapshot, loadFailed, result, error, busyIds, summaries, t,
        onCancel, onClose, onRowClick, onDeleteAll, onRetry,
      } = props
      const dialogRef = useRef(null)
      const primaryRef = useRef(null)
      const triggerRef = useRef(null)

      // Restore focus to the button that opened the dialog once it closes.
      useEffect(() => {
        if (!open) return undefined
        triggerRef.current = typeof document !== 'undefined' ? document.activeElement : null
        return () => {
          const trigger = triggerRef.current
          if (trigger !== null && typeof trigger?.focus === 'function') trigger.focus()
        }
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && phase !== 'running') {
            event.preventDefault()
            if (phase === 'done') onClose()
            else onCancel()
            return
          }
          if (event.key !== 'Tab') return
          // Keep Tab inside the dialog while it is open.
          const focusable = dialogRef.current?.querySelectorAll(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          )
          if (focusable === undefined || focusable.length === 0) {
            event.preventDefault()
            dialogRef.current?.focus?.()
            return
          }
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [open, phase, onCancel, onClose])

      useEffect(() => {
        if (!open) return undefined
        const timer = setTimeout(() => {
          // Prefer the primary action when it is interactive; otherwise focus
          // the first enabled control (e.g. the retry button) or the dialog.
          const primary = primaryRef.current
          if (primary !== null && primary !== undefined && !primary.disabled) {
            primary.focus()
            return
          }
          const first = dialogRef.current?.querySelector?.(
            'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
          )
          ;(first ?? dialogRef.current)?.focus?.()
        }, 0)
        return () => clearTimeout(timer)
      }, [open, phase, loadFailed])

      const sessions = useMemo(
        () => sortSessions(snapshot === null || !Array.isArray(snapshot.sessions) ? [] : snapshot.sessions),
        [snapshot],
      )

      const body = useMemo(() => {
        if (phase === 'running') return h('p', { className: 'dac-text' }, t('dialog.running'))
        if (phase === 'done') {
          const text = result !== null && result.deleted.length > 0
            ? t('dialog.done', { count: result.deleted.length, size: formatSize(result.freedBytes) })
            : t('dialog.doneEmpty')
          const failedText = result !== null && result.failed.length > 0
            ? t('dialog.failed', { count: result.failed.length, detail: result.failed[0].reason })
            : null
          const kept = result !== null
            ? (result.skipped ?? []).filter((entry) => entry.reason === 'unknown-artifact').length
            : 0
          return h('div', null, [
            h('p', { key: 'ok', className: 'dac-text' }, text),
            failedText === null ? null : h('p', { key: 'fail', className: 'dac-error' }, failedText),
            kept > 0
              ? h('p', { key: 'kept', className: 'dac-error' }, t('row.keptUnknown'))
              : null,
            result !== null && result.archivedRemaining > 0
              ? h('p', { key: 'left', className: 'dac-note' }, t('dialog.remaining', { count: result.archivedRemaining }))
              : null,
          ])
        }
        if (loadFailed) {
          return h('div', null, [
            h('p', { key: 'fail', className: 'dac-error' }, t('dialog.loadFailed')),
            h('button', {
              key: 'retry', type: 'button', className: 'dac-button', onClick: onRetry,
            }, t('dialog.retry')),
          ])
        }
        if (snapshot === null) {
          return h('p', { className: 'dac-text' }, t('dialog.loading'))
        }
        if (sessions.length === 0) {
          return h('p', { className: 'dac-text' }, t('dialog.confirmEmpty'))
        }
        const unlocated = sessions.filter((entry) => !entry.located).length
        const blocked = sessions.filter((entry) => entry.removable === false).length
        return h('div', { className: 'dac-inventory' }, [
          h('p', { key: 'sum', className: 'dac-text' }, t('dialog.summary', {
            count: snapshot.archivedCount,
            size: formatSize(snapshot.totalBytes),
          })),
          snapshot.liveCount > 0
            ? h('p', { key: 'live', className: 'dac-note' }, t('dialog.live', { count: snapshot.liveCount }))
            : null,
          unlocated > blocked
            ? h('p', { key: 'unlocated', className: 'dac-note' }, t('dialog.unlocated', { count: unlocated - blocked }))
            : null,
          blocked > 0
            ? h('p', { key: 'blocked', className: 'dac-note' }, t('dialog.blocked', { count: blocked }))
            : null,
          h(SessionList, {
            key: 'list',
            sessions,
            summaries,
            busyIds,
            t,
            onRowClick,
          }),
        ])
      }, [phase, result, snapshot, loadFailed, sessions, summaries, busyIds, t, onRowClick, onRetry])

      if (!open) return null

      const buttons = []
      if (phase === 'confirm') {
        buttons.push(h('button', {
          key: 'cancel',
          type: 'button',
          className: 'dac-button',
          onClick: onCancel,
        }, t('dialog.cancel')))
        const removable = sessions.filter((entry) => entry.removable !== false).length
        buttons.push(h('button', {
          key: 'delete',
          type: 'button',
          ref: primaryRef,
          className: 'dac-button',
          'data-tone': 'danger',
          disabled: removable === 0 || busyIds.length > 0,
          onClick: onDeleteAll,
        }, t('dialog.delete')))
      } else if (phase === 'done') {
        buttons.push(h('button', {
          key: 'close',
          type: 'button',
          ref: primaryRef,
          className: 'dac-button',
          onClick: onClose,
        }, t('dialog.close')))
      }

      const dialog = h('div', {
        ref: dialogRef,
        className: 'dac-dialog',
        role: 'dialog',
        tabIndex: -1,
        'aria-modal': 'true',
        'aria-label': t('dialog.title'),
        onClick: (event) => event.stopPropagation(),
      }, [
        h('h2', { key: 'title', className: 'dac-title' }, t('dialog.title')),
        h('div', { key: 'body', className: 'dac-body' }, body),
        error === null ? null : h('p', { key: 'error', className: 'dac-error' }, error),
        buttons.length === 0 ? null : h('div', { key: 'footer', className: 'dac-footer' }, buttons),
      ])

      const scrim = h('div', {
        className: 'dac-scrim',
        onMouseDown: (event) => {
          if (event.target !== event.currentTarget || phase === 'running') return
          if (phase === 'done') onClose()
          else onCancel()
        },
      }, dialog)

      if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined') {
        return ReactDOM.createPortal(scrim, document.body)
      }
      return scrim
    }

    /**
     * Selector for the archived-session count, tolerant of a missing snapshot.
     *
     * Ids removed during this client session are excluded. A live session whose
     * log was deleted must stay archived in the Host (otherwise it resurfaces as
     * an Ungrouped row), so the archive snapshot keeps its id — but it must stop
     * counting as something left to clean from the user's point of view.
     * @param snapshot - the workspace snapshot.
     * @param hidden - ids already deleted in this client session.
     * @returns the visible archived count.
     */
    function archivedCount(snapshot, hidden) {
      if (snapshot === undefined || snapshot === null || !Array.isArray(snapshot.archivedSessionIds)) return 0
      const ids = new Set(snapshot.archivedSessionIds)
      if (Array.isArray(hidden)) for (const id of hidden) ids.delete(id)
      return ids.size
    }

    /** Selector for the session summaries used as row titles. */
    function selectSummaries(state) {
      return state === undefined || state === null || state.byId === undefined ? NO_SUMMARIES : state.byId
    }

    /** Stable empty workspace snapshot, so the selector never changes identity. */
    const NO_WORKSPACES = { archivedSessionIds: [] }

    /**
     * Bind a Host snapshot source to React without relying on slot owners to
     * pass a hook down: the sidebar only supplies `wide`, so the plugin builds
     * its own hooks from the services it injected itself.
     * @param source - an object exposing `subscribe` and `getSnapshot`.
     * @param fallback - snapshot used when the source is unavailable.
     * @returns the current snapshot.
     */
    function useSource(source, fallback) {
      const subscribe = useCallback(
        (listener) => typeof source?.subscribe === 'function' ? source.subscribe(listener) : () => {},
        [source],
      )
      const getSnapshot = useCallback(
        () => typeof source?.getSnapshot === 'function' ? source.getSnapshot() : fallback,
        [source, fallback],
      )
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    /**
     * The sidebar-foot trigger plus its dialog.
     * @param props - `wide` from the slot owner, the rest injected below.
     * @returns the trigger element.
     */
    function FooterAction(props) {
      const { wide, service, t, workspaces, sessions } = props
      const workspaceSnapshot = useSource(workspaces, NO_WORKSPACES)
      const sessionSnapshot = useSource(sessions, undefined)

      // Live sessions cannot be evicted from DSH's in-memory session store, so
      // the Host keeps their id archived when their log is deleted. Track those
      // deletions here so the badge and dialog stop showing them immediately.
      const [hiddenIds, setHiddenIds] = useState(NO_IDS)
      const count = archivedCount(workspaceSnapshot, hiddenIds)
      const summaries = selectSummaries(sessionSnapshot)

      const [open, setOpen] = useState(false)
      const [phase, setPhase] = useState('confirm')
      const [snapshot, setSnapshot] = useState(null)
      const [loadFailed, setLoadFailed] = useState(false)
      const [result, setResult] = useState(null)
      const [error, setError] = useState(null)
      const [busyIds, setBusyIds] = useState(NO_IDS)
      const [refreshing, setRefreshing] = useState(false)

      useEffect(() => {
        ensureStyle()
      }, [])

      const label = count > 0 ? t('action.labelCount', { count }) : t('action.label')

      /**
       * Filter a Host inventory through the ids deleted in this client session.
       * The Host intentionally keeps live sessions archived after deleting their
       * log, so without this filter they would still be listed and counted.
       */
      const filterInventory = useCallback((value, extra) => {
        if (value === null || value === undefined) return value
        const ignored = new Set([...(hiddenIds ?? []), ...(extra ?? [])])
        // The Host `describe` snapshot has no `archivedSessionIds` field — its
        // authoritative data is the `sessions` array. Derive every count from
        // the filtered rows, otherwise the header count is overwritten with 0.
        const sessions = (value.sessions ?? []).filter((entry) => !ignored.has(entry.sessionId))
        return {
          ...value,
          sessions,
          archivedCount: sessions.length,
          liveCount: sessions.filter((entry) => entry.live).length,
          missingCount: sessions.filter((entry) => !entry.located).length,
          removableCount: sessions.filter((entry) => entry.removable !== false).length,
          totalBytes: sessions.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
        }
      }, [hiddenIds])

      const loadInventory = useCallback(() => {
        setLoadFailed(false)
        setError(null)
        setSnapshot(null)
        call('describe', { method: 'GET' }).then((value) => {
          setSnapshot(filterInventory(value))
          setLoadFailed(false)
        }).catch((cause) => {
          setLoadFailed(true)
          setError(t('error.network', { message: cause instanceof Error ? cause.message : String(cause) }))
        })
      }, [t, filterInventory])

      const openDialog = useCallback(() => {
        setPhase('confirm')
        setResult(null)
        setError(null)
        setBusyIds(NO_IDS)
        setOpen(true)
        loadInventory()
      }, [loadInventory])

      const closeDialog = useCallback(() => {
        setOpen(false)
      }, [])

      const cancelDialog = useCallback(() => {
        setOpen(false)
      }, [])

      /**
       * Purge a set of archived sessions, then re-read the inventory.
       * @param ids - ids to delete; empty for "everything archived".
       * @param all - whether this call removes the whole archived set.
       */
      const runPurge = useCallback(async (ids, all) => {
        setError(null)
        if (all) setPhase('running')
        else setBusyIds((previous) => [...previous, ...ids])
        try {
          const value = await call('purge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(all ? {} : { sessionIds: ids }),
          })
          setResult(value)
          // Hide every id the Host reported as removed. This covers live
          // sessions, which stay archived in the snapshot on purpose so the
          // workspace UI keeps them hidden; without this the badge and dialog
          // would still count them.
          const goneIds = [
            ...(value.deleted ?? []).map((entry) => entry.sessionId),
            ...(value.skipped ?? []).filter((entry) => entry.reason === 'no-artifact').map((entry) => entry.sessionId),
          ]
          if (goneIds.length > 0) {
            setHiddenIds((previous) => [...new Set([...previous, ...goneIds])])
          }
          try {
            await service.refreshSessions()
          } catch {
            /* the list refreshes on the next poll anyway */
          }
          if (all) {
            setPhase('done')
          } else {
            // Drop the deleted rows locally first, so a failed refetch cannot
            // bring back a session the Host has already removed.
            const gone = new Set(goneIds)
            setSnapshot((previous) => {
              if (previous === null) return previous
              const sessions = Array.isArray(previous.sessions)
                ? previous.sessions.filter((entry) => !gone.has(entry.sessionId))
                : previous.sessions
              return {
                ...previous,
                sessions,
                archivedCount: sessions.length,
                liveCount: sessions.filter((entry) => entry.live).length,
                missingCount: sessions.filter((entry) => !entry.located).length,
                removableCount: sessions.filter((entry) => entry.removable !== false).length,
                totalBytes: sessions.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
              }
            })
            try {
              const next = await call('describe', { method: 'GET' })
              // Include this call's ids: `hiddenIds` in this closure is the value
              // from before the deletion, so pass the new ones explicitly.
              setSnapshot(filterInventory(next, goneIds))
            } catch {
              /* optimistic removal already reflects the local state */
            }
            // A per-row delete has no result panel, so anything that stayed put
            // is reported inline: a session whose turn refused to stop, a log
            // the Host could not locate, or a filesystem error.
            const stuck = (value.skipped ?? []).filter((entry) => entry.reason === 'running')
            const kept = (value.skipped ?? []).filter((entry) => entry.reason === 'unknown-artifact')
            const broken = value.failed ?? []
            if (stuck.length > 0) setError(t('row.stillRunning'))
            else if (kept.length > 0) setError(t('row.keptUnknown'))
            else if (broken.length > 0) setError(t('error.generic', { message: broken[0].reason }))
          }
        } catch (cause) {
          if (all) setPhase('confirm')
          setError(t('error.generic', { message: cause instanceof Error ? cause.message : String(cause) }))
        } finally {
          setBusyIds((previous) => previous.filter((id) => !ids.includes(id)))
        }
      }, [service, t, filterInventory])

      const deleteAll = useCallback(() => {
        runPurge([], true)
      }, [runPurge])

      /**
       * Delete one row on a single click.
       *
       * The button is already the destructive colour, so one click is the whole
       * gesture; a running session is stopped by the Host on the way.
       * @param sessionId - the row that was clicked.
       */
      const onRowClick = useCallback((sessionId) => {
        runPurge([sessionId], false)
      }, [runPurge])

      /**
       * Refresh the workspace data on demand: re-read the session list from the
       * Host and re-read the archived inventory behind the dialog.
       */
      const refreshWorkspace = useCallback(async () => {
        setRefreshing(true)
        setError(null)
        try {
          await service.refreshSessions()
          const next = await call('describe', { method: 'GET' })
          setSnapshot(filterInventory(next))
        } catch (cause) {
          setError(t('error.generic', { message: cause instanceof Error ? cause.message : String(cause) }))
        } finally {
          setRefreshing(false)
        }
      }, [service, t, filterInventory])

      return h(React.Fragment, null, [
        h('button', {
          key: 'trigger',
          type: 'button',
          className: 'dac-trigger',
          title: label,
          'aria-label': label,
          'data-wide': wide === true ? 'true' : 'false',
          onClick: openDialog,
        }, [
          h(CleanIcon, { key: 'icon' }),
          count > 0 ? h('span', { key: 'badge', className: 'dac-badge' }, String(count)) : null,
        ]),
        h('button', {
          key: 'refresh',
          type: 'button',
          className: 'dac-refresh',
          title: refreshing ? t('action.refreshing') : t('action.refresh'),
          'aria-label': refreshing ? t('action.refreshing') : t('action.refresh'),
          'data-wide': wide === true ? 'true' : 'false',
          'data-spinning': refreshing ? 'true' : 'false',
          disabled: refreshing,
          onClick: refreshWorkspace,
        }, h(RefreshIcon, { key: 'icon' })),
        h(CleanupDialog, {
          key: 'dialog',
          open,
          phase,
          snapshot,
          loadFailed,
          result,
          error,
          busyIds,
          summaries,
          t,
          onCancel: cancelDialog,
          onClose: closeDialog,
          onRowClick,
          onDeleteAll: deleteAll,
          onRetry: loadInventory,
        }),
      ])
    }

    /** Services the button needs; resolved once per activation. */
    const inject = ['slots', 'locale', 'sessions', 'workspaces']

    /**
     * Client plugin body.
     * @param ctx - the client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'dsh-archived-cleaner: dictionaries')

      const t = ctx.locale.bind(LOCALE_NS)
      const service = {
        refreshSessions: () => ctx.sessions.refresh(),
      }

      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'archived-cleaner',
        order: 5,
        registrant: 'dsh-archived-cleaner',
        inject: () => ({ service, t, workspaces: ctx.workspaces.list, sessions: ctx.sessions.list }),
      }, FooterAction))
    }

    exports.FooterAction = FooterAction
    exports.CleanupDialog = CleanupDialog
    exports.SessionList = SessionList
    exports.SessionRow = SessionRow
    exports.projectOf = projectOf
    exports.formatSize = formatSize
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
