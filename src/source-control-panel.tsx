// Source Control (Nvim) right-sidebar panel: git changes that open gitsigns diffs or files in Neovim,
// while staying synced with Orca's native Source Control for AI commit/PR generation.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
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
  type PanelContext,
  type Tone
} from 'orca'
import type {
  GitFileChange,
  GitStatusSnapshot,
  JiraTransitionAlert,
  NewProjectWorktreeReminder
} from './protocol'

const snapshot = atom<GitStatusSnapshot | null>(null)
const jiraAlerts = atom<JiraTransitionAlert[]>([])
const projectReminders = atom<NewProjectWorktreeReminder[]>([])
const activeJiraKey = atom<string | null>(null)
const loading = atom(true)
const busy = atom(false)
const jiraBusy = atom(false)
const projectBusy = atom(false)
const errorMsg = atom<string | null>(null)
const statusMsg = atom<string | null>(null)

function toneForStatus(code: string): Tone {
  if (code === 'A' || code === 'U') return 'success'
  if (code === 'D') return 'danger'
  if (code === 'M' || code === 'R' || code === 'C') return 'warning'
  return 'neutral'
}

function splitPath(relPath: string): { name: string; dir: string } {
  const idx = relPath.lastIndexOf('/')
  if (idx === -1) return { name: relPath, dir: '' }
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) }
}

async function refreshJiraAlerts(): Promise<void> {
  try {
    const res = await plugin.request('jira.alerts')
    set(jiraAlerts, res.alerts)
    set(activeJiraKey, res.activeJiraKey)
  } catch {
    // Ignore when mocked in tests without Jira handlers.
  }
}

async function refreshProjectReminders(): Promise<void> {
  try {
    const res = await plugin.request('projects.reminders')
    set(projectReminders, res.reminders)
  } catch {
    // Ignore when mocked in tests without project reminder handlers.
  }
}

async function applyProjectWorktreeReminder(setupId: string, displayName: string): Promise<void> {
  set(projectBusy, true)
  set(errorMsg, null)
  set(statusMsg, `Configuring ${displayName}.worktrees…`)
  try {
    const res = await plugin.request('projects.applyWorktreeBasePath', { setupId })
    if (!res.ok) set(errorMsg, res.message)
    else set(statusMsg, res.message)
    await refreshProjectReminders()
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to configure sibling .worktrees.')
    set(statusMsg, null)
  } finally {
    set(projectBusy, false)
  }
}

async function dismissProjectWorktreeReminder(setupId: string): Promise<void> {
  try {
    await plugin.request('projects.dismissReminder', { setupId })
    await refreshProjectReminders()
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to dismiss reminder.')
  }
}

async function moveJiraToInReview(jiraKey?: string): Promise<void> {
  set(jiraBusy, true)
  set(errorMsg, null)
  set(statusMsg, jiraKey ? `Moving ${jiraKey} to In Review…` : 'Moving Jira ticket to In Review…')
  try {
    const res = await plugin.request('jira.moveInReview', jiraKey ? { jiraKey } : {})
    set(statusMsg, res.message)
    await refreshJiraAlerts()
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to update Jira status.')
    set(statusMsg, null)
  } finally {
    set(jiraBusy, false)
  }
}

async function dismissJiraAlert(jiraKey: string): Promise<void> {
  try {
    await plugin.request('jira.dismissAlert', { jiraKey })
    await refreshJiraAlerts()
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to dismiss alert.')
  }
}

async function openJiraTicket(alert: JiraTransitionAlert): Promise<void> {
  try {
    const res = await plugin.request('jira.openTicket', {
      url: alert.jiraUrl,
      worktreeId: alert.worktreeId || undefined
    })
    if (!res.ok) set(errorMsg, res.error ?? 'Could not open Jira ticket.')
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Could not open Jira ticket.')
  }
}

async function refresh(silent = false): Promise<void> {
  if (!silent) set(loading, true)
  try {
    const res = await plugin.request('git.status')
    set(snapshot, res)
    set(errorMsg, res.error ?? null)
    await refreshJiraAlerts()
    await refreshProjectReminders()
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to load git status.')
  } finally {
    if (!silent) set(loading, false)
  }
}

async function openDiff(item: GitFileChange): Promise<void> {
  set(errorMsg, null)
  set(
    statusMsg,
    item.section === 'untracked'
      ? `Opening ${item.relPath} in Neovim…`
      : `Opening gitsigns diff for ${item.relPath}…`
  )
  try {
    const res =
      item.section === 'untracked'
        ? await plugin.request('nvim.openFile', { relPath: item.relPath })
        : await plugin.request('nvim.openDiff', {
            relPath: item.relPath,
            section: item.section
          })
    if (!res.ok) {
      set(errorMsg, res.error ?? 'Failed to open diff in Neovim.')
      set(statusMsg, null)
    } else {
      set(
        statusMsg,
        item.section === 'untracked'
          ? `Opened in Neovim: ${item.relPath}`
          : `Diff in Neovim: ${item.relPath}`
      )
      await refresh(true)
    }
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to open diff in Neovim.')
    set(statusMsg, null)
  }
}

async function openFile(item: GitFileChange): Promise<void> {
  set(errorMsg, null)
  set(statusMsg, `Opening ${item.relPath} in Neovim…`)
  try {
    const res = await plugin.request('nvim.openFile', { relPath: item.relPath })
    if (!res.ok) {
      set(errorMsg, res.error ?? 'Failed to open file in Neovim.')
      set(statusMsg, null)
    } else {
      set(statusMsg, `Opened in Neovim: ${item.relPath}`)
      await refresh(true)
    }
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : 'Failed to open file in Neovim.')
    set(statusMsg, null)
  }
}

async function stageFile(relPath?: string): Promise<void> {
  set(busy, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request(
      'git.stage',
      relPath ? { relPath } : { all: true }
    )
    if (!res.ok) set(errorMsg, res.error ?? 'Stage failed.')
    await refresh(true)
  } finally {
    set(busy, false)
  }
}

async function unstageFile(relPath?: string): Promise<void> {
  set(busy, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request(
      'git.unstage',
      relPath ? { relPath } : { all: true }
    )
    if (!res.ok) set(errorMsg, res.error ?? 'Unstage failed.')
    await refresh(true)
  } finally {
    set(busy, false)
  }
}

async function discardFile(item: GitFileChange): Promise<void> {
  set(busy, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request('git.discard', {
      relPath: item.relPath,
      untracked: item.section === 'untracked'
    })
    if (!res.ok) set(errorMsg, res.error ?? 'Discard failed.')
    await refresh(true)
  } finally {
    set(busy, false)
  }
}

async function openOrcaSourceControl(): Promise<void> {
  const res = await plugin.request('orca.openSourceControl')
  if (!res.ok) set(errorMsg, res.error ?? 'Could not open Orca Source Control.')
}

async function ensureNvim(): Promise<void> {
  set(errorMsg, null)
  const res = await plugin.request('nvim.ensure', { focus: true })
  if (!res.ok) {
    set(errorMsg, res.error ?? 'Could not open Neovim.')
  } else {
    set(statusMsg, res.spawned ? 'Launched Neovim pane.' : 'Focused Neovim pane.')
    await refresh(true)
  }
}

function ChangeRow({ item, disabled }: { item: GitFileChange; disabled: boolean }) {
  const { name, dir } = splitPath(item.relPath)
  const isUntracked = item.section === 'untracked'
  const isStaged = item.section === 'staged'

  return (
    <Row justify="between" align="center" gap="xs">
      <Box grow minWidth={0}>
        <Button
          variant="ghost"
          size="xs"
          tooltip={
            isUntracked
              ? `Open ${item.relPath} in Neovim`
              : `Open gitsigns diff for ${item.relPath} in Neovim`
          }
          onPress={() => openDiff(item)}
        >
          {dir ? `${name} — ${dir}` : name}
        </Button>
      </Box>
      <Row gap="xs" align="center">
        <Badge tone={toneForStatus(item.status)}>{item.status}</Badge>
        {!isUntracked ? (
          <IconButton
            icon="file-text"
            label={`Open ${item.relPath} in Neovim`}
            variant="ghost"
            size="xs"
            onPress={() => openFile(item)}
          />
        ) : null}
        {isStaged ? (
          <IconButton
            icon="remove"
            label={`Unstage ${item.relPath}`}
            variant="ghost"
            size="xs"
            disabled={disabled}
            onPress={() => unstageFile(item.relPath)}
          />
        ) : (
          <IconButton
            icon="add"
            label={`Stage ${item.relPath}`}
            variant="ghost"
            size="xs"
            disabled={disabled}
            onPress={() => stageFile(item.relPath)}
          />
        )}
        {!isStaged ? (
          <IconButton
            icon="delete"
            label={`Discard ${item.relPath}`}
            variant="ghost"
            tone="danger"
            size="xs"
            disabled={disabled}
            onPress={() => discardFile(item)}
          />
        ) : null}
      </Row>
    </Row>
  )
}

export function setup(ctx: PanelContext): void {
  const timer = setInterval(() => {
    if (read(ctx.visible)) {
      void refresh(true)
    }
  }, 3000)

  ctx.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    plugin.on('workspace.refresh', () => void refresh(false)),
    plugin.on('jira.alerts.changed', (payload) => {
      if (payload && Array.isArray(payload.alerts)) set(jiraAlerts, payload.alerts)
    }),
    plugin.on('projects.reminders.changed', (payload) => {
      if (payload && Array.isArray(payload.reminders)) set(projectReminders, payload.reminders)
    }),
    on('workspace.changed', () => void refresh(false))
  )
  void refresh(false)
}

export default function SourceControlPanel() {
  const data = read(snapshot)
  const alerts = read(jiraAlerts)
  const reminders = read(projectReminders)
  const currentJiraKey = read(activeJiraKey)
  const isLoading = read(loading)
  const isBusy = read(busy)
  const isJiraBusy = read(jiraBusy)
  const isProjectBusy = read(projectBusy)
  const err = read(errorMsg)
  const status = read(statusMsg)

  const ws = data?.workspace ?? null
  const staged = data?.staged ?? []
  const unstaged = data?.unstaged ?? []
  const untracked = data?.untracked ?? []
  const totalChanges = staged.length + unstaged.length + untracked.length

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={3}>Source Control</Heading>
          {ws ? (
            <Badge tone={ws.nvimRunning ? 'success' : 'neutral'}>
              {ws.nvimRunning ? 'nvim' : 'idle'}
            </Badge>
          ) : null}
        </Row>
        <Toolbar label="Source control actions" gap="xs">
          <IconButton
            icon="terminal"
            label="Focus or launch Neovim"
            variant="ghost"
            size="xs"
            onPress={ensureNvim}
          />
          <IconButton
            icon="refresh"
            label="Refresh git status"
            variant="ghost"
            size="xs"
            onPress={() => refresh(false)}
          />
        </Toolbar>
      </Row>

      {data && data.isGitRepo ? (
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center">
            <Badge tone="accent">{data.branch || 'detached'}</Badge>
            {data.ahead > 0 ? <Badge tone="success">↑{data.ahead}</Badge> : null}
            {data.behind > 0 ? <Badge tone="warning">↓{data.behind}</Badge> : null}
          </Row>
          <Row gap="xs" align="center">
            {currentJiraKey ? (
              <Button
                variant="ghost"
                size="xs"
                icon="check"
                disabled={isJiraBusy}
                tooltip={`Transition ${currentJiraKey} to In Review in Jira`}
                onPress={() => moveJiraToInReview(currentJiraKey)}
              >
                {`${currentJiraKey} → In Review`}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="xs"
              icon="bot"
              tooltip="Open Orca's native Source Control tab for AI commit messages, commit, push, and PR creation"
              onPress={openOrcaSourceControl}
            >
              AI Commit / PR
            </Button>
          </Row>
        </Row>
      ) : null}

      {alerts.map((alert) => (
        <Callout
          key={alert.jiraKey}
          tone="warning"
          title={
            alert.kind === 'tempo_time_required'
              ? `${alert.jiraKey}: Log Tempo time for In Review`
              : `${alert.jiraKey}: In Review transition blocked`
          }
        >
          <Stack gap="xs">
            <Text size="xs">{alert.summary}</Text>
            {alert.detail ? (
              <Text muted size="xs">
                {alert.detail}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                variant="outline"
                size="xs"
                icon="open-external"
                onPress={() => openJiraTicket(alert)}
              >
                Open Jira
              </Button>
              <Button
                variant="solid"
                size="xs"
                icon="refresh"
                disabled={isJiraBusy}
                onPress={() => moveJiraToInReview(alert.jiraKey)}
              >
                Retry In Review
              </Button>
              <Button
                variant="ghost"
                size="xs"
                icon="close"
                onPress={() => dismissJiraAlert(alert.jiraKey)}
              >
                Dismiss
              </Button>
            </Row>
          </Stack>
        </Callout>
      ))}

      {reminders.map((rem) => (
        <Callout
          key={rem.setupId}
          tone="info"
          title={`New project: ${rem.displayName}`}
        >
          <Stack gap="xs">
            <Text size="xs">
              Configure sibling worktree folder ({rem.displayName}.worktrees) and show external worktrees?
            </Text>
            <Text muted size="xs" truncate>
              {rem.suggestedBasePath}
            </Text>
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                size="xs"
                icon="folder"
                disabled={isProjectBusy}
                onPress={() => applyProjectWorktreeReminder(rem.setupId, rem.displayName)}
              >
                {`Apply .worktrees`}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                icon="close"
                onPress={() => dismissProjectWorktreeReminder(rem.setupId)}
              >
                Dismiss
              </Button>
            </Row>
          </Stack>
        </Callout>
      ))}

      {err ? <Callout tone="danger">{err}</Callout> : null}

      {isLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading git status" />
          <Text muted size="xs">
            Scanning worktree…
          </Text>
        </Row>
      ) : !ws ? (
        <EmptyState
          icon="branch"
          title="No active workspace"
          description="Select a local Git worktree to review diffs in Neovim."
        />
      ) : !data?.isGitRepo ? (
        <EmptyState
          icon="branch"
          title="Not a Git repository"
          description="This workspace does not have a Git repository."
        />
      ) : totalChanges === 0 ? (
        <EmptyState
          icon="check"
          title="Working tree clean"
          description="No staged, modified, or untracked files."
        />
      ) : (
        <Stack gap="sm">
          {staged.length > 0 ? (
            <Collapsible title={`Staged Changes (${staged.length})`} defaultOpen>
              <Stack gap="xs">
                <Row justify="end">
                  <Button
                    variant="ghost"
                    size="xs"
                    icon="remove"
                    disabled={isBusy}
                    onPress={() => unstageFile()}
                  >
                    Unstage all
                  </Button>
                </Row>
                {staged.map((item) => (
                  <ChangeRow key={`s:${item.relPath}`} item={item} disabled={isBusy} />
                ))}
              </Stack>
            </Collapsible>
          ) : null}

          {unstaged.length > 0 ? (
            <Collapsible title={`Changes (${unstaged.length})`} defaultOpen>
              <Stack gap="xs">
                <Row justify="end">
                  <Button
                    variant="ghost"
                    size="xs"
                    icon="add"
                    disabled={isBusy}
                    onPress={() => stageFile()}
                  >
                    Stage all
                  </Button>
                </Row>
                {unstaged.map((item) => (
                  <ChangeRow key={`u:${item.relPath}`} item={item} disabled={isBusy} />
                ))}
              </Stack>
            </Collapsible>
          ) : null}

          {untracked.length > 0 ? (
            <Collapsible title={`Untracked (${untracked.length})`} defaultOpen>
              <Stack gap="xs">
                {untracked.map((item) => (
                  <ChangeRow key={`n:${item.relPath}`} item={item} disabled={isBusy} />
                ))}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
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
