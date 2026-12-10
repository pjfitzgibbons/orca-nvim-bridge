// Explorer (Nvim) right-sidebar panel: file tree + filter that opens files in the worktree's Neovim pane.
import {
  atom,
  Badge,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Toolbar,
  Tree,
  update,
  type IconName,
  type PanelContext,
  type TreeItem
} from 'orca'
import type { DirEntryItem, WorkspaceSummary } from './protocol'

const workspace = atom<WorkspaceSummary | null>(null)
const dirCache = atom<Record<string, DirEntryItem[]>>({})
const expandedDirs = atom<string[]>([])
const selectedKey = atom<string | undefined>(undefined)
const showHidden = atom('explorer.showHidden', false, { persist: 'plugin' })
const query = atom('')
const searchResults = atom<DirEntryItem[]>([])
const searchTruncated = atom(false)
const loading = atom(true)
const errorMsg = atom<string | null>(null)
const statusMsg = atom<string | null>(null)

let lastOpenedKey = ''
let lastOpenedAt = 0
let searchSeq = 0

function iconForEntry(entry: DirEntryItem): IconName {
  if (entry.isDir) return 'folder'
  const lower = entry.name.toLowerCase()
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.py') ||
    lower.endsWith('.rb') ||
    lower.endsWith('.java') ||
    lower.endsWith('.bas') ||
    lower.endsWith('.go') ||
    lower.endsWith('.rs')
  ) {
    return 'code'
  }
  return 'file-text'
}

function buildTreeItems(
  relDir: string,
  cache: Record<string, DirEntryItem[]>,
  expandedSet: Set<string>
): TreeItem[] {
  const entries = cache[relDir] ?? []
  return entries.map((entry) => {
    if (!entry.isDir) {
      return {
        key: entry.key,
        label: entry.name,
        icon: iconForEntry(entry)
      }
    }
    const childrenLoaded = Object.prototype.hasOwnProperty.call(cache, entry.relPath)
    const isExpanded = expandedSet.has(entry.relPath)
    return {
      key: entry.key,
      label: entry.name,
      icon: 'folder',
      hasChildren: !childrenLoaded,
      children:
        childrenLoaded && isExpanded
          ? buildTreeItems(entry.relPath, cache, expandedSet)
          : childrenLoaded
            ? buildTreeItems(entry.relPath, cache, expandedSet)
            : undefined
    }
  })
}

function findEntryInCache(key: string): DirEntryItem | undefined {
  const cache = read(dirCache)
  for (const list of Object.values(cache)) {
    const found = list.find((item) => item.key === key)
    if (found) return found
  }
  return undefined
}

async function loadDirectory(relPath: string): Promise<void> {
  const res = await plugin.request('fs.listDir', {
    relPath,
    showHidden: read(showHidden)
  })
  set(workspace, res.workspace)
  if (res.error) {
    set(errorMsg, res.error)
    return
  }
  set(errorMsg, null)
  update(dirCache, (prev) => ({ ...prev, [relPath]: res.entries }))
}

async function reloadRoot(): Promise<void> {
  set(loading, true)
  set(errorMsg, null)
  try {
    const prevExpanded = read(expandedDirs)
    const res = await plugin.request('fs.listDir', {
      relPath: '',
      showHidden: read(showHidden)
    })
    set(workspace, res.workspace)
    if (res.error) {
      set(errorMsg, res.error)
      set(dirCache, {})
    } else {
      set(dirCache, { '': res.entries })
      // Refresh already-expanded subdirectories in background
      for (const dir of prevExpanded) {
        void loadDirectory(dir)
      }
    }
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to load files.')
  } finally {
    set(loading, false)
  }
}

async function openFileInNvim(relPath: string): Promise<void> {
  const now = Date.now()
  if (relPath === lastOpenedKey && now - lastOpenedAt < 250) return
  lastOpenedKey = relPath
  lastOpenedAt = now

  set(selectedKey, relPath)
  set(errorMsg, null)
  set(statusMsg, `Opening ${relPath} in Neovim…`)
  try {
    const res = await plugin.request('nvim.openFile', { relPath })
    if (!res.ok) {
      set(errorMsg, res.error ?? 'Failed to open file in Neovim.')
      set(statusMsg, null)
    } else {
      set(statusMsg, res.spawned ? `Launched Neovim: ${relPath}` : `Opened: ${relPath}`)
      const info = await plugin.request('workspace.info')
      if (info.workspace) set(workspace, info.workspace)
    }
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to open file in Neovim.')
    set(statusMsg, null)
  }
}

async function handleToggle(item: { key: string; expanded: boolean }): Promise<void> {
  if (item.expanded) {
    update(expandedDirs, (prev) => (prev.includes(item.key) ? prev : [...prev, item.key]))
    if (!Object.prototype.hasOwnProperty.call(read(dirCache), item.key)) {
      await loadDirectory(item.key)
    }
  } else {
    update(expandedDirs, (prev) => prev.filter((k) => k !== item.key))
  }
}

async function handleTreeSelect(item: { key: string }): Promise<void> {
  const entry = findEntryInCache(item.key)
  if (!entry) return
  if (entry.isDir) {
    const isExpanded = read(expandedDirs).includes(entry.key)
    await handleToggle({ key: entry.key, expanded: !isExpanded })
    return
  }
  await openFileInNvim(entry.relPath)
}

async function handleSearchChange(value: string): Promise<void> {
  set(query, value)
  const trimmed = value.trim()
  if (!trimmed) {
    set(searchResults, [])
    set(searchTruncated, false)
    return
  }
  const seq = ++searchSeq
  try {
    const res = await plugin.request('fs.search', {
      query: trimmed,
      showHidden: read(showHidden)
    })
    if (seq !== searchSeq) return
    set(workspace, res.workspace)
    set(searchResults, res.entries)
    set(searchTruncated, res.truncated)
    set(errorMsg, res.error ?? null)
  } catch (err) {
    if (seq !== searchSeq) return
    set(errorMsg, err instanceof Error ? err.message : 'Search failed.')
  }
}

async function toggleHidden(): Promise<void> {
  update(showHidden, (v) => !v)
  await reloadRoot()
  const q = read(query)
  if (q.trim()) await handleSearchChange(q)
}

async function ensureNvim(): Promise<void> {
  set(errorMsg, null)
  const res = await plugin.request('nvim.ensure', { focus: true })
  if (!res.ok) {
    set(errorMsg, res.error ?? 'Could not open Neovim.')
  } else {
    set(statusMsg, res.spawned ? 'Launched Neovim pane.' : 'Focused Neovim pane.')
    const info = await plugin.request('workspace.info')
    if (info.workspace) set(workspace, info.workspace)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('workspace.refresh', () => {
      set(expandedDirs, [])
      set(selectedKey, undefined)
      void reloadRoot()
    }),
    on('workspace.changed', () => {
      set(expandedDirs, [])
      set(selectedKey, undefined)
      void reloadRoot()
    })
  )
  void reloadRoot()
}

export default function ExplorerPanel() {
  const ws = read(workspace)
  const isLoading = read(loading)
  const err = read(errorMsg)
  const status = read(statusMsg)
  const q = read(query)
  const hidden = read(showHidden)
  const cache = read(dirCache)
  const expanded = read(expandedDirs)
  const selected = read(selectedKey)
  const matches = read(searchResults)
  const truncated = read(searchTruncated)

  const treeItems = buildTreeItems('', cache, new Set(expanded))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={3}>Explorer</Heading>
          {ws ? (
            <Badge tone={ws.nvimRunning ? 'success' : 'neutral'}>
              {ws.nvimRunning ? 'nvim' : 'idle'}
            </Badge>
          ) : null}
        </Row>
        <Toolbar label="Explorer actions" gap="xs">
          <IconButton
            icon="terminal"
            label="Focus or launch Neovim"
            variant="ghost"
            size="xs"
            onPress={ensureNvim}
          />
          <IconButton
            icon="filter"
            label={hidden ? 'Hide dotfiles' : 'Show dotfiles'}
            variant={hidden ? 'outline' : 'ghost'}
            size="xs"
            onPress={toggleHidden}
          />
          <IconButton
            icon="refresh"
            label="Refresh files"
            variant="ghost"
            size="xs"
            onPress={reloadRoot}
          />
        </Toolbar>
      </Row>

      {ws ? (
        <Text muted size="xs" truncate>
          {ws.name}
          {ws.branch ? ` (${ws.branch})` : ''}
        </Text>
      ) : null}

      <Input
        label="Filter files"
        labelHidden
        type="search"
        placeholder="Filter files by name…"
        value={q}
        onChange={handleSearchChange}
      />

      {err ? <Callout tone="danger">{err}</Callout> : null}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading workspace files" />
          <Text muted size="xs">
            Loading files…
          </Text>
        </Row>
      ) : !ws ? (
        <EmptyState
          icon="folder"
          title="No active workspace"
          description="Select a local worktree or folder to browse files in Neovim."
        />
      ) : q.trim() ? (
        matches.length === 0 ? (
          <EmptyState
            icon="search"
            title="No matching files"
            description={`No files matched "${q.trim()}".`}
          />
        ) : (
          <Stack gap="xs">
            <List label="Matching files">
              {matches.map((item) => {
                const dir = item.relPath.includes('/')
                  ? item.relPath.slice(0, item.relPath.lastIndexOf('/'))
                  : ''
                return (
                  <ListItem
                    key={item.key}
                    title={item.name}
                    description={dir || undefined}
                    icon={iconForEntry(item)}
                    current={selected === item.key}
                    onPress={() => openFileInNvim(item.relPath)}
                  />
                )
              })}
            </List>
            {truncated ? (
              <Text muted size="xs">
                Showing first 150 matches. Refine your filter to narrow down.
              </Text>
            ) : null}
          </Stack>
        )
      ) : treeItems.length === 0 ? (
        <EmptyState
          icon="folder"
          title="Empty folder"
          description="No visible files in this workspace."
        />
      ) : (
        <Tree
          label="Workspace files"
          items={treeItems}
          selected={selected}
          expanded={expanded}
          onSelect={handleTreeSelect}
          onToggle={handleToggle}
          onAction={handleTreeSelect}
        />
      )}

      {status ? (
        <Stack gap="xs">
          <Separator />
          <Text muted size="xs" truncate>
            {status}
          </Text>
        </Stack>
      ) : null}
    </Stack>
  )
}
