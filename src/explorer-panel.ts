// Explorer (Nvim) HTML panel — matches Orca's native Explorer layout, Geist typography,
// Names/Contents search tabs, and crisp file tree while opening files (and search match lines) in Neovim.
import type { ContentSearchFile, DirEntryItem, WorkspaceSummary } from './protocol'

type SearchMode = 'names' | 'contents'

type State = {
  workspace: WorkspaceSummary | null
  dirCache: Record<string, DirEntryItem[]>
  expandedDirs: Set<string>
  selectedKey: string | null
  showHidden: boolean
  mode: SearchMode
  query: string
  caseSensitive: boolean
  regex: boolean
  nameResults: DirEntryItem[]
  nameTruncated: boolean
  contentFiles: ContentSearchFile[]
  contentTotal: number
  contentTruncated: boolean
  collapsedSearchFiles: Set<string>
  loading: boolean
  searching: boolean
  errorMsg: string | null
}

const state: State = {
  workspace: null,
  dirCache: {},
  expandedDirs: new Set(),
  selectedKey: null,
  showHidden: true,
  mode: 'names',
  query: '',
  caseSensitive: false,
  regex: false,
  nameResults: [],
  nameTruncated: false,
  contentFiles: [],
  contentTotal: 0,
  contentTruncated: false,
  collapsedSearchFiles: new Set(),
  loading: true,
  searching: false,
  errorMsg: null
}

let searchSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
let lastOpenedKey = ''
let lastOpenedAt = 0

const ICONS = {
  chevronRight: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
  chevronDown: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
  folder: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
  file: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>`,
  filterLines: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M7 12h10"/><path d="M10 18h4"/></svg>`,
  search: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  refresh: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  collapseAll: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/></svg>`,
  terminal: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  close: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function workspaceTitle(ws: WorkspaceSummary | null): string {
  if (!ws) return 'Explorer'
  const base = ws.path.split(/[\\/]/).filter(Boolean).pop()
  return base || ws.name || 'Explorer'
}

async function loadDirectory(relPath: string): Promise<void> {
  const res = await orca.plugin.request('fs.listDir', {
    relPath,
    showHidden: state.showHidden
  })
  state.workspace = res.workspace
  if (res.error) {
    state.errorMsg = res.error
  } else {
    state.errorMsg = null
    state.dirCache[relPath] = res.entries
  }
  render()
}

async function reloadRoot(): Promise<void> {
  state.loading = true
  state.errorMsg = null
  render()
  try {
    const expanded = [...state.expandedDirs]
    const res = await orca.plugin.request('fs.listDir', {
      relPath: '',
      showHidden: state.showHidden
    })
    state.workspace = res.workspace
    if (res.error) {
      state.errorMsg = res.error
      state.dirCache = {}
    } else {
      state.dirCache = { '': res.entries }
      for (const dir of expanded) {
        void loadDirectory(dir)
      }
    }
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to load files.'
  } finally {
    state.loading = false
    render()
  }
}

async function openFileInNvim(relPath: string, line?: number, col?: number): Promise<void> {
  const key = `${relPath}:${line ?? ''}`
  const now = Date.now()
  if (key === lastOpenedKey && now - lastOpenedAt < 250) return
  lastOpenedKey = key
  lastOpenedAt = now

  state.selectedKey = relPath
  state.errorMsg = null
  render()
  try {
    const res = await orca.plugin.request('nvim.openFile', {
      relPath,
      ...(line ? { line, col: col ?? 0 } : {})
    })
    if (!res.ok) {
      state.errorMsg = res.error ?? 'Failed to open file in Neovim.'
      render()
    }
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to open file in Neovim.'
    render()
  }
}

async function runSearch(): Promise<void> {
  const q = state.query.trim()
  if (!q) {
    state.searching = false
    state.nameResults = []
    state.nameTruncated = false
    state.contentFiles = []
    state.contentTotal = 0
    state.contentTruncated = false
    state.errorMsg = null
    render()
    return
  }

  const seq = ++searchSeq
  state.searching = true
  state.errorMsg = null
  render()

  try {
    if (state.mode === 'names') {
      const res = await orca.plugin.request('fs.search', {
        query: q,
        showHidden: state.showHidden
      })
      if (seq !== searchSeq) return
      state.workspace = res.workspace
      state.nameResults = res.entries
      state.nameTruncated = res.truncated
      state.errorMsg = res.error ?? null
    } else {
      const res = await orca.plugin.request('fs.searchContents', {
        query: q,
        caseSensitive: state.caseSensitive,
        regex: state.regex
      })
      if (seq !== searchSeq) return
      state.workspace = res.workspace
      state.contentFiles = res.files
      state.contentTotal = res.totalMatches
      state.contentTruncated = res.truncated
      state.errorMsg = res.error ?? null
    }
  } catch (err) {
    if (seq !== searchSeq) return
    state.errorMsg = err instanceof Error ? err.message : 'Search failed.'
  } finally {
    if (seq === searchSeq) {
      state.searching = false
      render()
    }
  }
}

function scheduleSearch(delayMs = 150): void {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    void runSearch()
  }, delayMs)
}

function highlightMatch(lineText: string, query: string): string {
  const trimmed = lineText.trimStart()
  if (!query) return escapeHtml(trimmed)
  try {
    const flags = state.caseSensitive ? 'g' : 'gi'
    const pattern = state.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(pattern, flags)
    let out = ''
    let last = 0
    let count = 0
    for (const m of trimmed.matchAll(re)) {
      if (m.index === undefined || m[0].length === 0) break
      out += escapeHtml(trimmed.slice(last, m.index))
      out += `<span class="match-hl">${escapeHtml(m[0])}</span>`
      last = m.index + m[0].length
      count++
      if (count >= 12) break
    }
    out += escapeHtml(trimmed.slice(last))
    return out
  } catch {
    return escapeHtml(trimmed)
  }
}

function renderDirTree(relDir: string, depth: number): string {
  const entries = state.dirCache[relDir] ?? []
  let html = ''
  for (const entry of entries) {
    if (entry.isDir) {
      const expanded = state.expandedDirs.has(entry.relPath)
      html += `
        <div
          class="tree-row folder-row"
          style="--depth:${depth}"
          data-action="toggle-dir"
          data-path="${encodeURIComponent(entry.relPath)}"
          title="${escapeHtml(entry.relPath)}"
        >
          <span class="row-chevron">${expanded ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span class="row-icon">${ICONS.folder}</span>
          <span class="row-name">${escapeHtml(entry.name)}</span>
        </div>
      `
      if (expanded) {
        html += renderDirTree(entry.relPath, depth + 1)
      }
    } else {
      const selected = state.selectedKey === entry.relPath
      html += `
        <div
          class="tree-row file-row${selected ? ' selected' : ''}"
          style="--depth:${depth}"
          data-action="open-file"
          data-path="${encodeURIComponent(entry.relPath)}"
          title="${escapeHtml(entry.relPath)}"
        >
          <span class="row-icon">${ICONS.file}</span>
          <span class="row-name">${escapeHtml(entry.name)}</span>
        </div>
      `
    }
  }
  return html
}

function renderBody(): string {
  if (state.loading && !state.workspace) {
    return `<div class="empty-state"><div class="empty-title">Loading files…</div></div>`
  }
  if (!state.workspace) {
    return `<div class="empty-state"><div class="empty-title">No active workspace</div><div>Select a local worktree or folder to browse files in Neovim.</div></div>`
  }

  const q = state.query.trim()

  if (state.mode === 'contents') {
    if (!q) {
      return `<div class="empty-state"><div class="empty-title">Search file contents</div><div>Type to search text across this worktree and jump straight to the matching line in Neovim.</div></div>`
    }
    if (state.searching && state.contentFiles.length === 0) {
      return `<div class="hint-note">Searching contents…</div>`
    }
    if (state.contentFiles.length === 0) {
      return `<div class="empty-state"><div class="empty-title">No matches</div><div>No files contained "${escapeHtml(q)}".</div></div>`
    }
    let html = ''
    for (const file of state.contentFiles) {
      const collapsed = state.collapsedSearchFiles.has(file.relPath)
      const idx = file.relPath.lastIndexOf('/')
      const name = idx === -1 ? file.relPath : file.relPath.slice(idx + 1)
      const dir = idx === -1 ? '' : file.relPath.slice(0, idx)
      html += `
        <div
          class="tree-row folder-row"
          style="--depth:0"
          data-action="toggle-search-file"
          data-path="${encodeURIComponent(file.relPath)}"
          title="${escapeHtml(file.relPath)}"
        >
          <span class="row-chevron">${collapsed ? ICONS.chevronRight : ICONS.chevronDown}</span>
          <span class="row-icon">${ICONS.file}</span>
          <span class="row-name">${escapeHtml(name)}${dir ? `<span class="row-dir">${escapeHtml(dir)}</span>` : ''}</span>
          <span class="match-count">${file.matches.length}</span>
        </div>
      `
      if (!collapsed) {
        for (const m of file.matches) {
          html += `
            <div
              class="content-match-row"
              data-action="open-file-line"
              data-path="${encodeURIComponent(file.relPath)}"
              data-line="${m.line}"
              data-col="${m.col}"
              title="${escapeHtml(`${file.relPath}:${m.line}`)}"
            >
              <span class="match-line-no">${m.line}</span>
              <span class="match-text">${highlightMatch(m.text, q)}</span>
            </div>
          `
        }
      }
    }
    if (state.contentTruncated) {
      html += `<div class="hint-note">Showing first ${state.contentTotal} matches. Refine your query to narrow down.</div>`
    }
    return html
  }

  // Names mode
  if (q) {
    if (state.searching && state.nameResults.length === 0) {
      return `<div class="hint-note">Filtering files…</div>`
    }
    if (state.nameResults.length === 0) {
      return `<div class="empty-state"><div class="empty-title">No matching files</div><div>No files matched "${escapeHtml(q)}".</div></div>`
    }
    let html = state.nameResults
      .map((item) => {
        const idx = item.relPath.lastIndexOf('/')
        const dir = idx === -1 ? '' : item.relPath.slice(0, idx)
        const selected = state.selectedKey === item.relPath
        return `
          <div
            class="tree-row file-row flat${selected ? ' selected' : ''}"
            data-action="open-file"
            data-path="${encodeURIComponent(item.relPath)}"
            title="${escapeHtml(item.relPath)}"
          >
            <span class="row-icon">${ICONS.file}</span>
            <span class="row-name">${escapeHtml(item.name)}${dir ? `<span class="row-dir">${escapeHtml(dir)}</span>` : ''}</span>
          </div>
        `
      })
      .join('')
    if (state.nameTruncated) {
      html += `<div class="hint-note">Showing first 150 matches. Refine your filter to narrow down.</div>`
    }
    return html
  }

  const rootEntries = state.dirCache[''] ?? []
  if (rootEntries.length === 0) {
    return `<div class="empty-state"><div class="empty-title">Empty folder</div><div>No visible files in this workspace.</div></div>`
  }
  return renderDirTree('', 0)
}

function render(): void {
  const root = document.getElementById('app')
  if (!root) return

  const activeEl = document.activeElement as HTMLInputElement | null
  const keepFocus = activeEl?.id === 'explorer-filter-input'
  const selStart = keepFocus ? activeEl.selectionStart : null
  const selEnd = keepFocus ? activeEl.selectionEnd : null

  const title = workspaceTitle(state.workspace)
  const fullPath = state.workspace?.path ?? ''
  const placeholder = state.mode === 'names' ? 'Find files' : 'Search contents'
  const filterIcon = state.mode === 'names' ? ICONS.filterLines : ICONS.search

  root.innerHTML = `
    <div class="workspace-header">
      <span class="workspace-title" title="${escapeHtml(fullPath || title)}">${escapeHtml(title)}</span>
      <div class="header-actions">
        <button class="icon-btn" data-action="ensure-nvim" title="Focus or launch Neovim">${ICONS.terminal}</button>
        <button class="icon-btn" data-action="collapse-all" title="Collapse all folders">${ICONS.collapseAll}</button>
        <button class="icon-btn" data-action="refresh" title="Refresh files">${ICONS.refresh}</button>
      </div>
    </div>

    <div class="mode-bar" role="tablist">
      <button class="mode-btn${state.mode === 'names' ? ' active' : ''}" data-action="set-mode" data-mode="names" role="tab" aria-selected="${state.mode === 'names'}">Names</button>
      <button class="mode-btn${state.mode === 'contents' ? ' active' : ''}" data-action="set-mode" data-mode="contents" role="tab" aria-selected="${state.mode === 'contents'}">Contents</button>
    </div>

    <div class="filter-row">
      <span class="filter-icon">${filterIcon}</span>
      <input
        id="explorer-filter-input"
        class="filter-input"
        type="text"
        placeholder="${placeholder}"
        value="${escapeHtml(state.query)}"
        aria-label="${placeholder}"
      />
      <div class="filter-toggles">
        ${
          state.mode === 'contents'
            ? `
              <button class="toggle-pill${state.caseSensitive ? ' active' : ''}" data-action="toggle-case" title="Match case">Aa</button>
              <button class="toggle-pill${state.regex ? ' active' : ''}" data-action="toggle-regex" title="Use regular expression">.*</button>
            `
            : ''
        }
        ${
          state.query
            ? `<button class="icon-btn" data-action="clear-query" title="Clear">${ICONS.close}</button>`
            : ''
        }
      </div>
    </div>

    <div class="scroll-body">
      ${state.errorMsg ? `<div class="callout-danger">${escapeHtml(state.errorMsg)}</div>` : ''}
      ${renderBody()}
    </div>
  `

  if (keepFocus) {
    const nextInput = document.getElementById('explorer-filter-input') as HTMLInputElement | null
    if (nextInput) {
      nextInput.focus()
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd)
        } catch {
          // Ignore.
        }
      }
    }
  }
}

document.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]')
  if (!target) return
  const action = target.dataset.action

  switch (action) {
    case 'set-mode': {
      const nextMode = target.dataset.mode as SearchMode
      if (nextMode && nextMode !== state.mode) {
        state.mode = nextMode
        render()
        if (state.query.trim()) void runSearch()
        ;(document.getElementById('explorer-filter-input') as HTMLInputElement | null)?.focus()
      }
      return
    }
    case 'toggle-case':
      state.caseSensitive = !state.caseSensitive
      render()
      if (state.query.trim()) void runSearch()
      return
    case 'toggle-regex':
      state.regex = !state.regex
      render()
      if (state.query.trim()) void runSearch()
      return
    case 'clear-query':
      state.query = ''
      void runSearch()
      ;(document.getElementById('explorer-filter-input') as HTMLInputElement | null)?.focus()
      return
    case 'refresh':
      void reloadRoot()
      return
    case 'collapse-all':
      state.expandedDirs.clear()
      state.collapsedSearchFiles.clear()
      render()
      return
    case 'ensure-nvim':
      void orca.plugin.request('nvim.ensure', { focus: true })
      return
    case 'toggle-dir': {
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (!relPath) return
      if (state.expandedDirs.has(relPath)) {
        state.expandedDirs.delete(relPath)
        render()
      } else {
        state.expandedDirs.add(relPath)
        if (!Object.prototype.hasOwnProperty.call(state.dirCache, relPath)) {
          void loadDirectory(relPath)
        } else {
          render()
        }
      }
      return
    }
    case 'open-file': {
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (relPath) void openFileInNvim(relPath)
      return
    }
    case 'toggle-search-file': {
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (!relPath) return
      if (state.collapsedSearchFiles.has(relPath)) state.collapsedSearchFiles.delete(relPath)
      else state.collapsedSearchFiles.add(relPath)
      render()
      return
    }
    case 'open-file-line': {
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      const line = Number(target.dataset.line) || 1
      const col = Number(target.dataset.col) || 0
      if (relPath) void openFileInNvim(relPath, line, col)
      return
    }
  }
})

document.addEventListener('input', (event) => {
  const el = event.target as HTMLElement | null
  if (el?.id === 'explorer-filter-input') {
    state.query = (el as HTMLInputElement).value
    render()
    scheduleSearch(state.mode === 'contents' ? 200 : 100)
  }
})

orca.plugin.on('workspace.refresh', () => {
  state.expandedDirs.clear()
  state.selectedKey = null
  void reloadRoot()
})

orca.on('workspace.changed', () => {
  state.expandedDirs.clear()
  state.selectedKey = null
  void reloadRoot()
  if (state.query.trim()) void runSearch()
})

orca.on('theme', () => render())

void reloadRoot()
