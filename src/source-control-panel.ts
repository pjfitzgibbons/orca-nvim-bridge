// Source Control (Nvim) HTML panel — matches Orca's native Source Control layout, typography,
// and compacted file tree while opening files and gitsigns diffs directly in Neovim.
import type {
  GitFileChange,
  GitStatusSnapshot,
  JiraTransitionAlert,
  NewProjectWorktreeReminder
} from './protocol'
import { buildCompactFileTree, formatSignedCount, type FolderNode, type TreeNode } from './source-control-tree'

type ScopeMode = 'all' | 'working' | 'committed'

type State = {
  snapshot: GitStatusSnapshot | null
  alerts: JiraTransitionAlert[]
  reminders: NewProjectWorktreeReminder[]
  activeJiraKey: string | null
  loading: boolean
  busy: boolean
  message: string
  scope: ScopeMode
  viewMode: 'tree' | 'list'
  searchOpen: boolean
  searchQuery: string
  openMenu: 'split' | 'scope' | 'more' | null
  collapsedSections: Set<string>
  collapsedFolders: Set<string>
  errorMsg: string | null
  statusMsg: string | null
  confirmDiscardAll: boolean
}

const state: State = {
  snapshot: null,
  alerts: [],
  reminders: [],
  activeJiraKey: null,
  loading: true,
  busy: false,
  message: '',
  scope: 'all',
  viewMode: 'tree',
  searchOpen: false,
  searchQuery: '',
  openMenu: null,
  collapsedSections: new Set(),
  collapsedFolders: new Set(),
  errorMsg: null,
  statusMsg: null,
  confirmDiscardAll: false
}

const ICONS = {
  branch: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`,
  chevronDown: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
  chevronRight: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
  sparkles: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>`,
  plus: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>`,
  minus: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/></svg>`,
  check: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
  search: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  listTree: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>`,
  more: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
  undo: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`,
  folder: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
  file: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>`,
  openFile: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function statusClass(code: string): string {
  const ch = (code || 'M').toUpperCase()[0] ?? 'M'
  if (ch === 'U') return 'status-U'
  if (ch === 'A') return 'status-A'
  if (ch === 'D') return 'status-D'
  if (ch === 'R' || ch === 'C') return 'status-R'
  return 'status-M'
}

function filterItems(items: readonly GitFileChange[]): GitFileChange[] {
  const q = state.searchQuery.trim().toLowerCase()
  if (!q) return [...items]
  return items.filter((item) => item.relPath.toLowerCase().includes(q))
}

function workingChanges(data: GitStatusSnapshot): GitFileChange[] {
  // Match Orca's native CHANGES section: unstaged + untracked combined alphabetically.
  return [...data.unstaged, ...data.untracked].sort((a, b) =>
    a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' })
  )
}

function totalUniqueChangesCount(data: GitStatusSnapshot): number {
  const paths = new Set<string>()
  for (const item of [...data.staged, ...data.unstaged, ...data.untracked, ...data.committed]) {
    paths.add(item.relPath)
  }
  return paths.size
}

async function refresh(silent = false): Promise<void> {
  if (!silent) {
    state.loading = true
    render()
  }
  try {
    const [statusRes, alertsRes, remindersRes] = await Promise.all([
      orca.plugin.request('git.status'),
      orca.plugin.request('jira.alerts').catch(() => null),
      orca.plugin.request('projects.reminders').catch(() => null)
    ])
    state.snapshot = statusRes
    state.errorMsg = statusRes.error ?? null
    if (alertsRes) {
      state.alerts = alertsRes.alerts
      state.activeJiraKey = alertsRes.activeJiraKey
    }
    if (remindersRes) {
      state.reminders = remindersRes.reminders
    }
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to load git status.'
  } finally {
    state.loading = false
    render()
  }
}

async function openDiff(item: GitFileChange): Promise<void> {
  state.errorMsg = null
  state.statusMsg =
    item.section === 'untracked'
      ? `Opening ${item.relPath} in Neovim…`
      : `Opening gitsigns diff for ${item.relPath}…`
  render()
  try {
    const res =
      item.section === 'untracked'
        ? await orca.plugin.request('nvim.openFile', { relPath: item.relPath })
        : await orca.plugin.request('nvim.openDiff', {
            relPath: item.relPath,
            section: item.section,
            ...(item.section === 'committed' && state.snapshot?.baseRef
              ? { baseRef: state.snapshot.baseRef }
              : {})
          })
    if (!res.ok) {
      state.errorMsg = res.error ?? 'Failed to open diff in Neovim.'
      state.statusMsg = null
    } else {
      state.statusMsg =
        item.section === 'untracked'
          ? `Opened in Neovim: ${item.relPath}`
          : `Diff in Neovim: ${item.relPath}`
    }
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to open diff in Neovim.'
    state.statusMsg = null
  }
  render()
}

async function openFile(relPath: string): Promise<void> {
  state.errorMsg = null
  state.statusMsg = `Opening ${relPath} in Neovim…`
  render()
  try {
    const res = await orca.plugin.request('nvim.openFile', { relPath })
    if (!res.ok) {
      state.errorMsg = res.error ?? 'Failed to open file in Neovim.'
      state.statusMsg = null
    } else {
      state.statusMsg = `Opened in Neovim: ${relPath}`
    }
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to open file in Neovim.'
    state.statusMsg = null
  }
  render()
}

async function stage(relPath?: string): Promise<void> {
  state.busy = true
  state.errorMsg = null
  render()
  try {
    const res = await orca.plugin.request('git.stage', relPath ? { relPath } : { all: true })
    if (!res.ok) state.errorMsg = res.error ?? 'Stage failed.'
    await refresh(true)
  } finally {
    state.busy = false
    render()
  }
}

async function unstage(relPath?: string): Promise<void> {
  state.busy = true
  state.errorMsg = null
  render()
  try {
    const res = await orca.plugin.request('git.unstage', relPath ? { relPath } : { all: true })
    if (!res.ok) state.errorMsg = res.error ?? 'Unstage failed.'
    await refresh(true)
  } finally {
    state.busy = false
    render()
  }
}

async function discardFile(item: GitFileChange): Promise<void> {
  state.busy = true
  state.errorMsg = null
  render()
  try {
    const res = await orca.plugin.request('git.discard', {
      relPath: item.relPath,
      untracked: item.section === 'untracked'
    })
    if (!res.ok) state.errorMsg = res.error ?? 'Discard failed.'
    await refresh(true)
  } finally {
    state.busy = false
    render()
  }
}

async function discardAll(): Promise<void> {
  if (!state.confirmDiscardAll) {
    state.confirmDiscardAll = true
    state.statusMsg = 'Click discard again to discard all working tree changes.'
    render()
    return
  }
  state.confirmDiscardAll = false
  state.busy = true
  state.errorMsg = null
  render()
  try {
    const res = await orca.plugin.request('git.discardAll')
    if (!res.ok) state.errorMsg = res.error ?? 'Discard all failed.'
    else state.statusMsg = 'Discarded all working tree changes.'
    await refresh(true)
  } finally {
    state.busy = false
    render()
  }
}

async function commitChanges(push = false): Promise<void> {
  const msg = state.message.trim()
  if (!msg) {
    state.errorMsg = 'Enter a commit message first, or click the sparkle icon for AI commit.'
    render()
    return
  }
  state.busy = true
  state.errorMsg = null
  state.statusMsg = push ? 'Committing & pushing…' : 'Committing…'
  render()
  try {
    const res = await orca.plugin.request('git.commit', { message: msg, push })
    if (!res.ok) {
      state.errorMsg = res.error ?? 'Commit failed.'
      state.statusMsg = null
    } else {
      state.message = ''
      state.statusMsg = push ? 'Committed & pushed.' : 'Committed staged changes.'
    }
    await refresh(true)
  } finally {
    state.busy = false
    render()
  }
}

async function openOrcaSourceControl(): Promise<void> {
  const res = await orca.plugin.request('orca.openSourceControl')
  if (!res.ok) {
    state.errorMsg = res.error ?? 'Could not open Orca Source Control.'
    render()
  }
}

async function ensureNvim(): Promise<void> {
  const res = await orca.plugin.request('nvim.ensure', { focus: true })
  if (!res.ok) state.errorMsg = res.error ?? 'Could not open Neovim.'
  else state.statusMsg = res.spawned ? 'Launched Neovim pane.' : 'Focused Neovim pane.'
  await refresh(true)
}

async function moveJiraToInReview(jiraKey?: string): Promise<void> {
  state.busy = true
  state.errorMsg = null
  state.statusMsg = jiraKey ? `Moving ${jiraKey} to In Review…` : 'Moving Jira ticket to In Review…'
  render()
  try {
    const res = await orca.plugin.request('jira.moveInReview', jiraKey ? { jiraKey } : {})
    state.statusMsg = res.message
    await refresh(true)
  } catch (err) {
    state.errorMsg = err instanceof Error ? err.message : 'Failed to update Jira status.'
    state.statusMsg = null
  } finally {
    state.busy = false
    render()
  }
}

function renderFileRow(
  item: GitFileChange,
  displayName: string,
  dirHint: string,
  depth: number,
  flat: boolean,
  sectionId: string
): string {
  const cls = statusClass(item.status)
  const addHtml =
    typeof item.additions === 'number' && item.additions > 0
      ? `<span class="row-stat stat-add">${formatSignedCount(item.additions, '+')}</span>`
      : ''
  const delHtml =
    typeof item.deletions === 'number' && item.deletions > 0
      ? `<span class="row-stat stat-del">${formatSignedCount(item.deletions, '-')}</span>`
      : ''

  const encodedPath = encodeURIComponent(item.relPath)
  const actions: string[] = []
  if (item.section !== 'untracked') {
    actions.push(
      `<button class="row-action-btn" data-action="open-file" data-path="${encodedPath}" title="Open file in Neovim">${ICONS.openFile}</button>`
    )
  }
  if (item.section === 'staged') {
    actions.push(
      `<button class="row-action-btn" data-action="unstage-file" data-path="${encodedPath}" title="Unstage">${ICONS.minus}</button>`
    )
  } else if (item.section === 'unstaged' || item.section === 'untracked') {
    actions.push(
      `<button class="row-action-btn" data-action="stage-file" data-path="${encodedPath}" title="Stage">${ICONS.plus}</button>`,
      `<button class="row-action-btn" data-action="discard-file" data-path="${encodedPath}" data-section="${item.section}" title="Discard">${ICONS.undo}</button>`
    )
  }

  return `
    <div
      class="tree-row file-row${flat ? ' flat' : ''}"
      style="--depth:${depth}"
      data-action="open-diff"
      data-path="${encodedPath}"
      data-section="${item.section}"
      data-section-id="${sectionId}"
      title="${escapeHtml(item.relPath)}"
    >
      <span class="row-icon ${cls}">${ICONS.file}</span>
      <span class="row-name">${escapeHtml(displayName)}${
        flat && dirHint ? `<span class="row-dir-hint">${escapeHtml(dirHint)}</span>` : ''
      }</span>
      <span class="row-hover-actions">${actions.join('')}</span>
      <span class="row-right">
        ${addHtml}
        ${delHtml}
        <span class="row-status-letter ${cls}">${escapeHtml(item.status)}</span>
      </span>
    </div>
  `
}

function renderTreeNodes(nodes: TreeNode[], depth: number, sectionId: string): string {
  let html = ''
  for (const node of nodes) {
    if (node.kind === 'folder') {
      const folderStateKey = `${sectionId}:${node.key}`
      const collapsed = state.collapsedFolders.has(folderStateKey)
      html += `
        <div
          class="tree-row folder-row"
          style="--depth:${depth}"
          data-action="toggle-folder"
          data-folder-key="${escapeHtml(folderStateKey)}"
          title="${escapeHtml(node.key)}"
        >
          <span class="row-chevron">${collapsed ? ICONS.chevronRight : ICONS.chevronDown}</span>
          <span class="row-icon folder-icon">${ICONS.folder}</span>
          <span class="row-name">${escapeHtml(node.label)}</span>
          <span class="folder-count">${node.fileCount}</span>
        </div>
      `
      if (!collapsed) {
        html += renderTreeNodes(node.children, depth + 1, sectionId)
      }
    } else {
      html += renderFileRow(node.item, node.name, node.dir, depth, false, sectionId)
    }
  }
  return html
}

function renderSection(
  sectionId: 'staged' | 'changes' | 'committed',
  title: string,
  items: GitFileChange[],
  totalCount: number
): string {
  const collapsed = state.collapsedSections.has(sectionId)
  const rightButtons: string[] = []
  if (sectionId === 'changes') {
    rightButtons.push(
      `<button class="icon-btn" data-action="discard-all" title="${
        state.confirmDiscardAll ? 'Click again to confirm discard all' : 'Discard all changes'
      }">${ICONS.undo}</button>`,
      `<button class="icon-btn" data-action="stage-all" title="Stage all changes">${ICONS.plus}</button>`
    )
  } else if (sectionId === 'staged') {
    rightButtons.push(
      `<button class="icon-btn" data-action="unstage-all" title="Unstage all changes">${ICONS.minus}</button>`
    )
  }
  rightButtons.push(
    `<button class="view-all-btn" data-action="view-all" data-section-id="${sectionId}" title="Open first file diff in Neovim">View all</button>`
  )

  let bodyHtml = ''
  if (!collapsed) {
    if (state.viewMode === 'tree') {
      const tree = buildCompactFileTree(items)
      bodyHtml = renderTreeNodes(tree, 0, sectionId)
    } else {
      bodyHtml = items
        .map((item) => {
          const idx = item.relPath.lastIndexOf('/')
          const name = idx === -1 ? item.relPath : item.relPath.slice(idx + 1)
          const dir = idx === -1 ? '' : item.relPath.slice(0, idx)
          return renderFileRow(item, name, dir, 0, true, sectionId)
        })
        .join('')
    }
  }

  return `
    <section class="section">
      <div class="section-header" data-action="toggle-section" data-section-id="${sectionId}">
        <div class="section-title-group">
          <span class="row-chevron">${collapsed ? ICONS.chevronRight : ICONS.chevronDown}</span>
          <span class="section-title">${escapeHtml(title)}</span>
          <span class="section-count">${totalCount}</span>
        </div>
        <div class="section-actions">${rightButtons.join('')}</div>
      </div>
      ${bodyHtml}
    </section>
  `
}

function renderAlertsAndReminders(): string {
  const blocks: string[] = []
  const activeWsId = state.snapshot?.workspace?.workspaceId ?? null
  const scopedAlerts = state.alerts.filter(
    (alert) =>
      (activeWsId !== null && alert.worktreeId === activeWsId) ||
      (state.activeJiraKey !== null && alert.jiraKey === state.activeJiraKey)
  )
  for (const alert of scopedAlerts) {
    const title =
      alert.kind === 'tempo_time_required'
        ? `${alert.jiraKey}: Log Tempo time for In Review`
        : `${alert.jiraKey}: In Review transition blocked`
    blocks.push(`
      <div class="callout warning">
        <div class="callout-title">${escapeHtml(title)}</div>
        <div>${escapeHtml(alert.summary)}</div>
        ${alert.detail ? `<div class="callout-detail">${escapeHtml(alert.detail)}</div>` : ''}
        <div class="callout-actions">
          <button class="mini-btn" data-action="open-jira" data-url="${encodeURIComponent(alert.jiraUrl)}" data-wt="${escapeHtml(alert.worktreeId)}">Open Jira</button>
          <button class="mini-btn solid" data-action="retry-jira" data-key="${escapeHtml(alert.jiraKey)}" ${state.busy ? 'disabled' : ''}>Retry In Review</button>
          <button class="mini-btn ghost" data-action="dismiss-jira" data-key="${escapeHtml(alert.jiraKey)}">Dismiss</button>
        </div>
      </div>
    `)
  }
  for (const rem of state.reminders) {
    blocks.push(`
      <div class="callout info">
        <div class="callout-title">New project: ${escapeHtml(rem.displayName)}</div>
        <div>Configure sibling worktree folder (${escapeHtml(rem.displayName)}.worktrees) and show external worktrees?</div>
        <div class="callout-detail">${escapeHtml(rem.suggestedBasePath)}</div>
        <div class="callout-actions">
          <button class="mini-btn solid" data-action="apply-reminder" data-setup="${escapeHtml(rem.setupId)}" ${state.busy ? 'disabled' : ''}>Apply .worktrees</button>
          <button class="mini-btn ghost" data-action="dismiss-reminder" data-setup="${escapeHtml(rem.setupId)}">Dismiss</button>
        </div>
      </div>
    `)
  }
  if (state.errorMsg) {
    blocks.push(`<div class="callout danger">${escapeHtml(state.errorMsg)}</div>`)
  }
  return blocks.length > 0 ? `<div class="alerts-stack">${blocks.join('')}</div>` : ''
}

function render(): void {
  const root = document.getElementById('app')
  if (!root) return

  // Preserve active input focus and caret across re-renders.
  const activeEl = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null
  const activeId = activeEl?.id ?? null
  const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null
  const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null

  const data = state.snapshot
  const ws = data?.workspace ?? null

  if (state.loading && !data) {
    root.innerHTML = `<div class="empty-state"><div class="empty-title">Scanning worktree…</div></div>`
    return
  }

  if (!ws) {
    root.innerHTML = `<div class="empty-state"><div class="empty-title">No active workspace</div><div>Select a local Git worktree to review diffs in Neovim.</div></div>`
    return
  }

  if (!data?.isGitRepo) {
    root.innerHTML = `<div class="empty-state"><div class="empty-title">Not a Git repository</div><div>This workspace does not have a Git repository.</div></div>`
    return
  }

  const changesAll = workingChanges(data)
  const stagedFiltered = filterItems(data.staged)
  const changesFiltered = filterItems(changesAll)
  const committedFiltered = filterItems(data.committed)

  const showStaged = state.scope !== 'committed' && stagedFiltered.length > 0
  const showChanges = state.scope !== 'committed' && changesFiltered.length > 0
  const showCommitted = state.scope !== 'working' && committedFiltered.length > 0

  const allCount = totalUniqueChangesCount(data)
  const scopeLabel =
    state.scope === 'all' ? 'All changes' : state.scope === 'working' ? 'Working tree' : 'Committed'

  const hasStaged = data.staged.length > 0
  const hasMessage = state.message.trim().length > 0
  const primaryLabel = hasStaged ? `Commit${hasStaged ? ` (${data.staged.length})` : ''}` : 'Stage All'
  const primaryIcon = hasStaged ? ICONS.check : ICONS.plus
  const primaryAction = hasStaged ? 'commit' : 'stage-all'
  const primaryDisabled = state.busy || (!hasStaged && changesAll.length === 0)

  const totalAddHtml =
    data.totalAdditions > 0
      ? `<span class="stat-add">${formatSignedCount(data.totalAdditions, '+')}</span>`
      : ''
  const totalDelHtml =
    data.totalDeletions > 0
      ? `<span class="stat-del">${formatSignedCount(data.totalDeletions, '-')}</span>`
      : ''

  const abItems: string[] = []
  if (data.ahead > 0) abItems.push(`<span class="ab-item">↑${data.ahead}</span>`)
  if (data.behind > 0) abItems.push(`<span class="ab-item">↓${data.behind}</span>`)

  const splitMenuHtml =
    state.openMenu === 'split'
      ? `
        <div class="dropdown-menu">
          <button class="menu-item" data-action="stage-all">Stage All</button>
          <button class="menu-item" data-action="unstage-all" ${hasStaged ? '' : 'disabled'}>Unstage All</button>
          <div class="menu-sep"></div>
          <button class="menu-item" data-action="commit" ${hasStaged && hasMessage ? '' : 'disabled'}>Commit Staged</button>
          <button class="menu-item" data-action="commit-push" ${hasStaged && hasMessage ? '' : 'disabled'}>Commit &amp; Push</button>
          <div class="menu-sep"></div>
          <button class="menu-item" data-action="open-orca-sc">Open Orca AI Commit / PR</button>
          <button class="menu-item" data-action="ensure-nvim">Focus / Launch Neovim</button>
          ${
            state.activeJiraKey
              ? `<button class="menu-item" data-action="move-jira" data-key="${escapeHtml(state.activeJiraKey)}">Move ${escapeHtml(state.activeJiraKey)} → In Review</button>`
              : ''
          }
        </div>
      `
      : ''

  const scopeMenuHtml =
    state.openMenu === 'scope'
      ? `
        <div class="dropdown-menu left">
          <button class="menu-item" data-action="set-scope" data-scope="all"><span>All changes</span><span>${allCount}</span></button>
          <button class="menu-item" data-action="set-scope" data-scope="working"><span>Working tree</span><span>${data.staged.length + changesAll.length}</span></button>
          <button class="menu-item" data-action="set-scope" data-scope="committed"><span>Committed on branch</span><span>${data.committed.length}</span></button>
        </div>
      `
      : ''

  const moreMenuHtml =
    state.openMenu === 'more'
      ? `
        <div class="dropdown-menu">
          <button class="menu-item" data-action="refresh">Refresh Git Status</button>
          <button class="menu-item" data-action="ensure-nvim">Focus / Launch Neovim</button>
          <button class="menu-item" data-action="open-orca-sc">Open Orca Source Control</button>
          ${
            state.activeJiraKey
              ? `<div class="menu-sep"></div><button class="menu-item" data-action="move-jira" data-key="${escapeHtml(state.activeJiraKey)}">Move ${escapeHtml(state.activeJiraKey)} → In Review</button>`
              : ''
          }
        </div>
      `
      : ''

  const sectionsHtml = [
    showStaged ? renderSection('staged', 'Staged Changes', stagedFiltered, data.staged.length) : '',
    showChanges ? renderSection('changes', 'Changes', changesFiltered, changesAll.length) : '',
    showCommitted
      ? renderSection('committed', 'Committed on Branch', committedFiltered, data.committed.length)
      : ''
  ].join('')

  const emptySections =
    !showStaged && !showChanges && !showCommitted
      ? `<div class="empty-state"><div class="empty-title">${
          state.searchQuery.trim() ? 'No matching files' : 'Working tree clean'
        }</div><div>${
          state.searchQuery.trim()
            ? `No changed files matched "${escapeHtml(state.searchQuery.trim())}".`
            : 'No staged, modified, untracked, or branch-committed files.'
        }</div></div>`
      : ''

  root.innerHTML = `
    <div class="top-area">
      <div class="branch-row">
        <button class="branch-btn" data-action="refresh" title="Refresh ${escapeHtml(data.branch || 'detached')}">
          ${ICONS.branch}
          <span class="branch-name">${escapeHtml(data.branch || 'detached')}</span>
          ${ICONS.chevronDown}
        </button>
        <button class="create-pr-btn" data-action="open-orca-sc" title="Open Orca Source Control to create PR">Create PR</button>
      </div>

      <div class="stats-row">
        <span class="ahead-behind">${abItems.join('')}</span>
        <span class="total-diffstat">${totalAddHtml}${totalDelHtml}</span>
      </div>

      <div class="composer-wrap">
        <textarea
          id="commit-message-input"
          class="composer-input"
          placeholder="Message"
          aria-label="Commit message"
        >${escapeHtml(state.message)}</textarea>
        <button class="sparkle-btn" data-action="open-orca-sc" title="AI commit message (opens Orca Source Control)">${ICONS.sparkles}</button>
      </div>

      <div class="split-wrap">
        <div class="split-btn">
          <button class="split-main" data-action="${primaryAction}" ${primaryDisabled ? 'disabled' : ''}>
            ${primaryIcon}
            <span>${escapeHtml(primaryLabel)}</span>
          </button>
          <button class="split-caret" data-action="toggle-menu" data-menu="split" aria-label="More commit actions">
            ${ICONS.chevronDown}
          </button>
        </div>
        ${splitMenuHtml}
      </div>
    </div>

    <div class="scroll-body">
      ${renderAlertsAndReminders()}

      <div class="toolbar-row">
        <div style="position:relative">
          <button class="scope-btn" data-action="toggle-menu" data-menu="scope">
            <span>${escapeHtml(scopeLabel)}</span>
            ${ICONS.chevronDown}
            <span class="scope-count">${allCount}</span>
          </button>
          ${scopeMenuHtml}
        </div>
        <div class="toolbar-icons">
          <button class="icon-btn${state.searchOpen ? ' active' : ''}" data-action="toggle-search" title="Filter changed files">${ICONS.search}</button>
          <button class="icon-btn${state.viewMode === 'list' ? ' active' : ''}" data-action="toggle-view" title="${
            state.viewMode === 'tree' ? 'Switch to flat list' : 'Switch to folder tree'
          }">${ICONS.listTree}</button>
          <button class="icon-btn" data-action="toggle-menu" data-menu="more" title="More actions">${ICONS.more}</button>
          ${moreMenuHtml}
        </div>
      </div>

      ${
        state.searchOpen
          ? `<div class="search-bar"><input id="filter-files-input" class="search-input" type="search" placeholder="Filter changed files…" value="${escapeHtml(state.searchQuery)}" /></div>`
          : ''
      }

      ${sectionsHtml}
      ${emptySections}
    </div>

    ${
      state.statusMsg
        ? `<div class="status-footer">
            <span>${escapeHtml(state.statusMsg)}</span>
            <button class="nvim-dot${ws.nvimRunning ? ' alive' : ''}" data-action="ensure-nvim" title="Focus or launch Neovim">
              <span class="dot"></span>
              <span>${ws.nvimRunning ? 'nvim' : 'idle'}</span>
            </button>
          </div>`
        : ''
    }
  `

  if (activeId) {
    const nextEl = document.getElementById(activeId) as HTMLTextAreaElement | HTMLInputElement | null
    if (nextEl) {
      nextEl.focus()
      if (selStart !== null && selEnd !== null) {
        try {
          nextEl.setSelectionRange(selStart, selEnd)
        } catch {
          // Ignore inputs that don't support selection ranges.
        }
      }
    }
  }
}

function findItem(section: string, relPath: string): GitFileChange | null {
  const data = state.snapshot
  if (!data) return null
  if (section === 'staged') return data.staged.find((i) => i.relPath === relPath) ?? null
  if (section === 'unstaged') return data.unstaged.find((i) => i.relPath === relPath) ?? null
  if (section === 'untracked') return data.untracked.find((i) => i.relPath === relPath) ?? null
  if (section === 'committed') return data.committed.find((i) => i.relPath === relPath) ?? null
  return null
}

function handleClick(event: MouseEvent): void {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]')
  if (!target) {
    if (state.openMenu !== null) {
      state.openMenu = null
      render()
    }
    return
  }

  const action = target.dataset.action
  if (!action) return

  if (action !== 'discard-all') state.confirmDiscardAll = false

  // Close menus unless toggling one.
  if (action !== 'toggle-menu') state.openMenu = null

  switch (action) {
    case 'toggle-menu': {
      event.stopPropagation()
      const menu = target.dataset.menu as State['openMenu']
      state.openMenu = state.openMenu === menu ? null : menu
      render()
      return
    }
    case 'refresh':
      void refresh(false)
      return
    case 'open-orca-sc':
      void openOrcaSourceControl()
      return
    case 'ensure-nvim':
      void ensureNvim()
      return
    case 'stage-all':
      event.stopPropagation()
      void stage()
      return
    case 'unstage-all':
      event.stopPropagation()
      void unstage()
      return
    case 'discard-all':
      event.stopPropagation()
      void discardAll()
      return
    case 'commit':
      void commitChanges(false)
      return
    case 'commit-push':
      void commitChanges(true)
      return
    case 'set-scope': {
      const scope = target.dataset.scope as ScopeMode
      if (scope) state.scope = scope
      render()
      return
    }
    case 'toggle-search':
      state.searchOpen = !state.searchOpen
      if (!state.searchOpen) state.searchQuery = ''
      render()
      if (state.searchOpen) {
        ;(document.getElementById('filter-files-input') as HTMLInputElement | null)?.focus()
      }
      return
    case 'toggle-view':
      state.viewMode = state.viewMode === 'tree' ? 'list' : 'tree'
      render()
      return
    case 'toggle-section': {
      const id = target.dataset.sectionId
      if (!id) return
      if (state.collapsedSections.has(id)) state.collapsedSections.delete(id)
      else state.collapsedSections.add(id)
      render()
      return
    }
    case 'toggle-folder': {
      const key = target.dataset.folderKey
      if (!key) return
      if (state.collapsedFolders.has(key)) state.collapsedFolders.delete(key)
      else state.collapsedFolders.add(key)
      render()
      return
    }
    case 'open-diff': {
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      const section = target.dataset.section ?? ''
      const item = findItem(section, relPath)
      if (item) void openDiff(item)
      return
    }
    case 'open-file': {
      event.stopPropagation()
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (relPath) void openFile(relPath)
      return
    }
    case 'stage-file': {
      event.stopPropagation()
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (relPath) void stage(relPath)
      return
    }
    case 'unstage-file': {
      event.stopPropagation()
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      if (relPath) void unstage(relPath)
      return
    }
    case 'discard-file': {
      event.stopPropagation()
      const relPath = decodeURIComponent(target.dataset.path ?? '')
      const section = target.dataset.section ?? ''
      const item = findItem(section, relPath)
      if (item) void discardFile(item)
      return
    }
    case 'view-all': {
      event.stopPropagation()
      const sectionId = target.dataset.sectionId
      const data = state.snapshot
      if (!data) return
      const list =
        sectionId === 'staged'
          ? data.staged
          : sectionId === 'committed'
            ? data.committed
            : workingChanges(data)
      if (list[0]) void openDiff(list[0])
      return
    }
    case 'open-jira': {
      const url = decodeURIComponent(target.dataset.url ?? '')
      if (url) {
        state.errorMsg = null
        state.statusMsg = `Opening ${url}…`
        render()
        void orca.plugin
          .request('jira.openTicket', { url })
          .then((res) => {
            if (!res.ok) {
              state.errorMsg = res.error ?? 'Could not open Jira ticket.'
              state.statusMsg = null
            } else {
              state.statusMsg = `Opened ${url}`
            }
            render()
          })
          .catch((err) => {
            state.errorMsg = err instanceof Error ? err.message : 'Could not open Jira ticket.'
            state.statusMsg = null
            render()
          })
      }
      return
    }
    case 'retry-jira':
    case 'move-jira': {
      const key = target.dataset.key
      void moveJiraToInReview(key)
      return
    }
    case 'dismiss-jira': {
      const key = target.dataset.key
      if (key) {
        void orca.plugin.request('jira.dismissAlert', { jiraKey: key }).then(() => refresh(true))
      }
      return
    }
    case 'apply-reminder': {
      const setupId = target.dataset.setup
      if (setupId) {
        state.busy = true
        render()
        void orca.plugin
          .request('projects.applyWorktreeBasePath', { setupId })
          .then((res) => {
            if (!res.ok) state.errorMsg = res.message
            else state.statusMsg = res.message
            return refresh(true)
          })
          .finally(() => {
            state.busy = false
            render()
          })
      }
      return
    }
    case 'dismiss-reminder': {
      const setupId = target.dataset.setup
      if (setupId) {
        void orca.plugin.request('projects.dismissReminder', { setupId }).then(() => refresh(true))
      }
      return
    }
  }
}

document.addEventListener('click', handleClick)

document.addEventListener('input', (event) => {
  const el = event.target as HTMLElement | null
  if (!el) return
  if (el.id === 'commit-message-input') {
    state.message = (el as HTMLTextAreaElement).value
  } else if (el.id === 'filter-files-input') {
    state.searchQuery = (el as HTMLInputElement).value
    render()
  }
})

document.addEventListener('keydown', (event) => {
  const el = event.target as HTMLElement | null
  if (el?.id === 'commit-message-input' && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void commitChanges(false)
  } else if (event.key === 'Escape' && state.openMenu !== null) {
    state.openMenu = null
    render()
  }
})

orca.plugin.on('workspace.refresh', () => void refresh(false))
orca.plugin.on('jira.alerts.changed', (payload) => {
  if (payload && Array.isArray(payload.alerts)) {
    state.alerts = payload.alerts
    render()
  }
})
orca.plugin.on('projects.reminders.changed', (payload) => {
  if (payload && Array.isArray(payload.reminders)) {
    state.reminders = payload.reminders
    render()
  }
})
orca.on('workspace.changed', () => void refresh(false))
orca.on('theme', () => render())

setInterval(() => {
  if (document.visibilityState === 'visible' && !state.openMenu) {
    void refresh(true)
  }
}, 4000)

void refresh(false)
