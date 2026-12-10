import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ContentSearchFile,
  DirEntryItem,
  GitFileChange,
  GitStatusSnapshot,
  JiraTransitionAlert,
  JiraTransitionResult,
  NewProjectWorktreeReminder,
  OpenResult,
  WorkspaceSummary
} from './protocol'
import {
  extractErrorMessage,
  extractJiraKey,
  isTempoTimeEntryError,
  JIRA_IN_REVIEW_STATUS,
  parseJiraBrowseBase,
  parseJiraIssueStatus,
  parseOrcaWorktrees,
  toolInputMentionsPrCreate,
  type TrackedWorktree
} from './jira-pr'
import { parseLocalGitSetups, siblingWorktreeBasePath } from './project-worktree-reminder'

const execFileAsync = promisify(execFile)

const SESSIONS_KEY = 'nvim.sessions'
const PR_SEEN_KEY = 'jira.prSeen'
const JIRA_ALERTS_KEY = 'jira.alerts'
const PR_SEEN_SEEDED_KEY = '__seeded'
const PROJECTS_SEEN_KEY = 'worktree.projectsSeen'
const PROJECT_REMINDERS_KEY = 'worktree.projectReminders'
const STATUS_BAR_ALERT_ID = 'jira-pr-alert'
const STATUS_BAR_PROJECT_REMINDER_ID = 'project-worktree-reminder'
const DEFAULT_PR_POLL_MS = 15_000
const NVIM_TITLE = 'Neovim'
const JIRA_KEY_PATTERN = /[A-Z][A-Z0-9]+-\d+/i
const DEFAULT_FILE_PRIORITY = [
  'README.md',
  'README.MD',
  'readme.md',
  'README.txt',
  'README',
  'CLAUDE.md',
  'AGENTS.md',
  'package.json',
  'pyproject.toml',
  'Gemfile',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'go.mod',
  'Makefile'
]
const PREFERRED_EXTS = new Set([
  '.bas',
  '.rb',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.java',
  '.go',
  '.rs',
  '.md'
])
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.DS_Store'])

type SessionRecord = {
  terminalId: string
  socketPath: string
  workspaceId: string
}

type SessionMap = Record<string, SessionRecord>

type ExecResult = { stdout: string; stderr: string }

export type WorkerDeps = {
  execCmd?: (
    cmd: string,
    args: string[],
    options?: { cwd?: string; timeout?: number }
  ) => Promise<ExecResult>
  waitMs?: (ms: number) => Promise<void>
  prPollMs?: number
  now?: () => number
}

const activeTimers = new Set<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>>()

export function deactivate(): void {
  for (const timer of activeTimers) {
    clearInterval(timer as ReturnType<typeof setInterval>)
    clearTimeout(timer as ReturnType<typeof setTimeout>)
  }
  activeTimers.clear()
}

const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

function buildEnv(): NodeJS.ProcessEnv {
  const current = process.env.PATH ?? ''
  const parts = current.split(':').filter(Boolean)
  for (const extra of EXTRA_PATHS) {
    if (!parts.includes(extra)) parts.unshift(extra)
  }
  return { ...process.env, PATH: parts.join(':') }
}

async function defaultExecCmd(
  cmd: string,
  args: string[],
  options?: { cwd?: string; timeout?: number }
): Promise<ExecResult> {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd: options?.cwd,
    timeout: options?.timeout ?? 15000,
    maxBuffer: 8 * 1024 * 1024,
    env: buildEnv()
  })
  return { stdout: String(stdout), stderr: String(stderr) }
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function socketPathForWorkspace(workspacePath: string): string {
  const normalized = path.resolve(workspacePath)
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  // Keep path short for macOS/Unix 104-byte sockaddr_un limit.
  const tmpDir = os.platform() === 'darwin' ? '/tmp' : os.tmpdir()
  return path.join(tmpDir, `orca-nvim-${hash}.sock`)
}

export function resolveSafePath(workspacePath: string, relPath: string): string {
  const root = path.resolve(workspacePath)
  const resolved = path.resolve(root, relPath)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Path escapes workspace root')
  }
  return resolved
}

export async function pickDefaultFile(workspacePath: string): Promise<string | null> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(workspacePath, { withFileTypes: true })
  } catch {
    return null
  }
  const files = entries.filter((e) => e.isFile()).map((e) => e.name)
  const fileSet = new Set(files)

  for (const candidate of DEFAULT_FILE_PRIORITY) {
    if (fileSet.has(candidate)) return candidate
  }

  const visible = files.filter((name) => !name.startsWith('.')).sort((a, b) => a.localeCompare(b))
  const preferred = visible.find((name) => PREFERRED_EXTS.has(path.extname(name).toLowerCase()))
  return preferred ?? visible[0] ?? null
}

// Panel replies must be JSON, which has no `undefined`: leave the key out instead.
function renamedFrom(origPath: string | undefined): { origPath?: string } {
  return origPath ? { origPath } : {}
}

export function parseGitStatusPorcelainZ(raw: string): {
  branch: string
  ahead: number
  behind: number
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  untracked: GitFileChange[]
} {
  const tokens = raw.split('\0')
  let branch = ''
  let ahead = 0
  let behind = 0
  const staged: GitFileChange[] = []
  const unstaged: GitFileChange[] = []
  const untracked: GitFileChange[] = []

  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    i += 1
    if (!token) continue

    if (token.startsWith('## ')) {
      const header = token.slice(3)
      const bracketMatch = header.match(/\[([^\]]+)\]$/)
      if (bracketMatch) {
        const meta = bracketMatch[1]
        const aheadMatch = meta.match(/ahead (\d+)/)
        const behindMatch = meta.match(/behind (\d+)/)
        if (aheadMatch) ahead = Number(aheadMatch[1])
        if (behindMatch) behind = Number(behindMatch[1])
      }
      const noBracket = header.replace(/\s*\[[^\]]+\]$/, '')
      const noInitial = noBracket.replace(/^No commits yet on /, '')
      branch = noInitial.split('...')[0]?.trim() ?? ''
      continue
    }

    if (token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const relPath = token.slice(3)
    let origPath: string | undefined

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[i] || undefined
      i += 1
    }

    if (x === '?' && y === '?') {
      untracked.push({ relPath, status: 'U', section: 'untracked' })
      continue
    }

    if (x !== ' ' && x !== '?') {
      staged.push({ relPath, ...renamedFrom(origPath), status: x, section: 'staged' })
    }
    if (y !== ' ' && y !== '?') {
      unstaged.push({ relPath, ...renamedFrom(origPath), status: y, section: 'unstaged' })
    }
  }

  return { branch, ahead, behind, staged, unstaged, untracked }
}

export function parseGitNumstatZ(raw: string): Record<string, { additions: number; deletions: number }> {
  const stats: Record<string, { additions: number; deletions: number }> = {}
  const tokens = raw.split('\0')
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    i += 1
    if (!token) continue
    const parts = token.split('\t')
    if (parts.length < 3) continue
    const addRaw = parts[0]
    const delRaw = parts[1]
    let relPath = parts[2]
    // Rename entries in `git diff --numstat -z` have empty third field followed by old\0new\0.
    if (relPath === '' && i + 1 < tokens.length) {
      i += 1 // skip old path
      relPath = tokens[i] ?? ''
      i += 1
    }
    if (!relPath) continue
    const additions = addRaw === '-' ? 0 : Number(addRaw) || 0
    const deletions = delRaw === '-' ? 0 : Number(delRaw) || 0
    stats[relPath] = { additions, deletions }
  }
  return stats
}

export function parseGitNameStatusZ(raw: string): GitFileChange[] {
  const out: GitFileChange[] = []
  const tokens = raw.split('\0')
  let i = 0
  while (i < tokens.length) {
    const code = tokens[i]
    i += 1
    if (!code) continue
    const status = code[0] ?? 'M'
    if (status === 'R' || status === 'C') {
      const origPath = tokens[i] || undefined
      const relPath = tokens[i + 1] || ''
      i += 2
      if (relPath) out.push({ relPath, ...renamedFrom(origPath), status, section: 'committed' })
    } else {
      const relPath = tokens[i] || ''
      i += 1
      if (relPath) out.push({ relPath, status, section: 'committed' })
    }
  }
  return out
}

function buildOpenAndDiffLua(
  absPath: string,
  diffTarget: string,
  line?: number,
  col?: number
): string {
  const pathJson = JSON.stringify(absPath)
  const targetJson = JSON.stringify(diffTarget)
  const lineNum = typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : 0
  const colNum = typeof col === 'number' && Number.isInteger(col) && col >= 0 ? col : 0
  return [
    `local p = vim.json.decode(${JSON.stringify(pathJson)})`,
    `local t = vim.json.decode(${JSON.stringify(targetJson)})`,
    `local ln = ${lineNum}`,
    `local cl = ${colNum}`,
    `pcall(vim.cmd, 'stopinsert')`,
    `for _, w in ipairs(vim.api.nvim_list_wins()) do`,
    `  local b = vim.api.nvim_win_get_buf(w)`,
    `  local n = vim.api.nvim_buf_get_name(b)`,
    `  if n:match('^gitsigns://') then pcall(vim.api.nvim_win_close, w, true) end`,
    `end`,
    `pcall(vim.cmd, 'diffoff!')`,
    `vim.cmd('edit ' .. vim.fn.fnameescape(p))`,
    `if ln > 0 then`,
    `  pcall(vim.api.nvim_win_set_cursor, 0, { ln, cl })`,
    `  pcall(vim.cmd, 'normal! zz')`,
    `end`,
    `if t ~= '' then`,
    `  local tries = 0`,
    `  local function run_diff()`,
    `    tries = tries + 1`,
    `    local ok = pcall(function()`,
    `      local gs = require('gitsigns')`,
    `      if t == 'INDEX' then gs.diffthis() else gs.diffthis(t) end`,
    `    end)`,
    `    if not ok and tries < 10 then vim.defer_fn(run_diff, 150) end`,
    `  end`,
    `  vim.defer_fn(run_diff, 120)`,
    `end`
  ].join('\n')
}

export function parseRgJsonLines(raw: string, maxMatches = 200): {
  files: ContentSearchFile[]
  totalMatches: number
  truncated: boolean
} {
  const byFile = new Map<string, ContentSearchFile>()
  let totalMatches = 0
  let truncated = false

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let parsed: {
      type?: string
      data?: {
        path?: { text?: string }
        lines?: { text?: string }
        line_number?: number
        submatches?: { start?: number }[]
      }
    }
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed.type !== 'match' || !parsed.data?.path?.text) continue
    if (totalMatches >= maxMatches) {
      truncated = true
      break
    }
    const relPath = parsed.data.path.text.replace(/^\.\//, '')
    const lineNo = parsed.data.line_number ?? 1
    const col = parsed.data.submatches?.[0]?.start ?? 0
    const text = (parsed.data.lines?.text ?? '').replace(/\r?\n$/, '')
    let entry = byFile.get(relPath)
    if (!entry) {
      entry = { relPath, matches: [] }
      byFile.set(relPath, entry)
    }
    entry.matches.push({ line: lineNo, col, text })
    totalMatches += 1
  }

  return { files: [...byFile.values()], totalMatches, truncated }
}

export function createWorker(deps: WorkerDeps = {}) {
  const execCmd = deps.execCmd ?? defaultExecCmd
  const waitMs = deps.waitMs ?? defaultWait
  const prPollMs = deps.prPollMs ?? DEFAULT_PR_POLL_MS
  const now = deps.now ?? Date.now

  return function activate(orca: OrcaWorkerApi): void {
    type AlertMap = Record<string, JiraTransitionAlert>
    type ReminderMap = Record<string, NewProjectWorktreeReminder>

    let cachedJiraBrowseBase: string | null | undefined

    async function resolveJiraBrowseBase(): Promise<string | null> {
      if (cachedJiraBrowseBase !== undefined) return cachedJiraBrowseBase
      try {
        const { stdout } = await execCmd('orca', ['jira', 'connection', '--json'], { timeout: 5000 })
        cachedJiraBrowseBase = parseJiraBrowseBase(stdout)
      } catch {
        cachedJiraBrowseBase = null
      }
      return cachedJiraBrowseBase
    }

    async function jiraBrowseUrl(jiraKey: string): Promise<string> {
      const base = await resolveJiraBrowseBase()
      return base ? `${base}${jiraKey}` : ''
    }

    async function loadProjectsSeen(): Promise<Record<string, string>> {
      const raw = await orca.storage.get(PROJECTS_SEEN_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, string>
      }
      return {}
    }

    async function saveProjectsSeen(seen: Record<string, string>): Promise<void> {
      await orca.storage.set(PROJECTS_SEEN_KEY, seen)
    }

    async function loadProjectReminders(): Promise<ReminderMap> {
      const raw = await orca.storage.get(PROJECT_REMINDERS_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as unknown as ReminderMap
      }
      return {}
    }

    async function saveProjectReminders(reminders: ReminderMap): Promise<void> {
      await orca.storage.set(
        PROJECT_REMINDERS_KEY,
        reminders as unknown as Record<string, Record<string, string | number>>
      )
    }

    function sortedReminders(reminders: ReminderMap): NewProjectWorktreeReminder[] {
      return Object.values(reminders).sort((a, b) => b.detectedAt - a.detectedAt)
    }

    async function syncProjectReminderStatusBar(reminders: NewProjectWorktreeReminder[]): Promise<void> {
      if (!orca.host.has('statusBar.update')) return
      try {
        if (reminders.length === 0) {
          await orca.host.call('statusBar.update', { id: STATUS_BAR_PROJECT_REMINDER_ID, visible: false })
          return
        }
        const first = reminders[0]
        const extra = reminders.length > 1 ? ` (+${reminders.length - 1})` : ''
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_PROJECT_REMINDER_ID,
          visible: true,
          icon: 'folder',
          tone: 'accent',
          text: `Set .worktrees: ${first.displayName}${extra}`,
          tooltip: `New git project "${first.displayName}" has no sibling worktree base path.\nClick to set ${first.suggestedBasePath} and show external worktrees.`
        })
      } catch (err) {
        orca.log(`statusBar.update (project reminder) failed: ${String(err)}`)
      }
    }

    function postProjectReminders(reminders: NewProjectWorktreeReminder[]): void {
      try {
        orca.panels.post('projects.reminders.changed', { reminders })
      } catch (err) {
        orca.log(`projects.reminders.changed post failed: ${String(err)}`)
      }
    }

    async function dismissProjectReminder(setupId: string): Promise<void> {
      const reminders = await loadProjectReminders()
      if (!reminders[setupId]) return
      delete reminders[setupId]
      await saveProjectReminders(reminders)
      const list = sortedReminders(reminders)
      await syncProjectReminderStatusBar(list)
      postProjectReminders(list)
    }

    async function applyWorktreeConfigForReminders(
      setupId?: string
    ): Promise<{ ok: boolean; applied: string[]; message: string }> {
      const reminders = await loadProjectReminders()
      const targets = setupId
        ? reminders[setupId]
          ? [reminders[setupId]]
          : []
        : sortedReminders(reminders)

      if (targets.length === 0) {
        return { ok: true, applied: [], message: 'No pending new-project .worktrees reminders.' }
      }

      const applied: string[] = []
      const failures: string[] = []

      for (const item of targets) {
        try {
          await execCmd(
            'orca',
            ['repo', 'set', '--repo', `id:${item.repoId}`, '--external-worktree-visibility', 'show', '--json'],
            { timeout: 15000 }
          )
          await execCmd(
            'orca',
            ['project', 'setup-update', '--setup', item.setupId, '--worktree-base-path', item.suggestedBasePath, '--json'],
            { timeout: 15000 }
          )
          delete reminders[item.setupId]
          applied.push(item.displayName)
          orca.log(`Configured sibling .worktrees for ${item.displayName} -> ${item.suggestedBasePath}`)
        } catch (err) {
          const reason = extractErrorMessage(err)
          failures.push(`${item.displayName}: ${reason}`)
          orca.log(`Failed configuring sibling .worktrees for ${item.displayName}: ${reason}`)
        }
      }

      await saveProjectReminders(reminders)
      const remaining = sortedReminders(reminders)
      await syncProjectReminderStatusBar(remaining)
      postProjectReminders(remaining)

      if (applied.length > 0 && failures.length === 0) {
        const msg = `Configured sibling .worktrees + external worktree visibility for: ${applied.join(', ')}.`
        await notifySafe('Sibling .worktrees configured', msg)
        return { ok: true, applied, message: msg }
      }
      if (applied.length > 0) {
        return {
          ok: false,
          applied,
          message: `Configured ${applied.join(', ')}, but failed for: ${failures.join('; ')}`
        }
      }
      return { ok: false, applied: [], message: `Failed to configure .worktrees: ${failures.join('; ')}` }
    }

    let projectPollInFlight = false

    async function pollNewProjectSetups(): Promise<void> {
      if (projectPollInFlight) return
      projectPollInFlight = true
      try {
        const { stdout } = await execCmd('orca', ['project', 'setups', '--json'], { timeout: 15000 })
        const setups = parseLocalGitSetups(stdout)
        if (setups.length === 0) return

        const seen = await loadProjectsSeen()
        const isFirstRun = seen[PR_SEEN_SEEDED_KEY] !== '1'
        let seenDirty = false

        if (isFirstRun) {
          seen[PR_SEEN_SEEDED_KEY] = '1'
          seenDirty = true
        }

        const reminders = await loadProjectReminders()
        let remindersDirty = false
        const newlyReminded: NewProjectWorktreeReminder[] = []
        const bySetupId = new Map(setups.map((s) => [s.setupId, s]))

        // Auto-clear reminders for projects that were removed or already configured manually.
        for (const [id] of Object.entries(reminders)) {
          const live = bySetupId.get(id)
          if (!live || live.worktreeBasePath) {
            delete reminders[id]
            remindersDirty = true
          }
        }

        for (const setup of setups) {
          if (seen[setup.setupId] === '1') continue
          seen[setup.setupId] = '1'
          seenDirty = true

          if (!isFirstRun && !setup.worktreeBasePath) {
            const reminder: NewProjectWorktreeReminder = {
              setupId: setup.setupId,
              repoId: setup.repoId,
              displayName: setup.displayName,
              repoPath: setup.path,
              suggestedBasePath: siblingWorktreeBasePath(setup.path),
              detectedAt: now()
            }
            reminders[setup.setupId] = reminder
            remindersDirty = true
            newlyReminded.push(reminder)
          }
        }

        if (seenDirty) await saveProjectsSeen(seen)
        if (remindersDirty) {
          await saveProjectReminders(reminders)
          const list = sortedReminders(reminders)
          await syncProjectReminderStatusBar(list)
          postProjectReminders(list)
        }

        for (const item of newlyReminded) {
          orca.log(`New Orca git project detected without sibling .worktrees: ${item.displayName} (${item.repoPath})`)
          await notifySafe(
            `New Orca project: ${item.displayName}`,
            `Reminder: set worktree base path to ${item.suggestedBasePath} and show external worktrees. Click the status bar item or Source Control (Nvim) to apply.`
          )
        }
      } catch (err) {
        orca.log(`New project worktree poll skipped: ${extractErrorMessage(err)}`)
      } finally {
        projectPollInFlight = false
      }
    }

    async function loadPrSeen(): Promise<Record<string, string>> {
      const raw = await orca.storage.get(PR_SEEN_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, string>
      }
      return {}
    }

    async function savePrSeen(seen: Record<string, string>): Promise<void> {
      await orca.storage.set(PR_SEEN_KEY, seen)
    }

    async function loadJiraAlerts(): Promise<AlertMap> {
      const raw = await orca.storage.get(JIRA_ALERTS_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as unknown as AlertMap
      }
      return {}
    }

    async function saveJiraAlerts(alerts: AlertMap): Promise<void> {
      await orca.storage.set(
        JIRA_ALERTS_KEY,
        alerts as unknown as Record<string, Record<string, string | number | null>>
      )
    }

    function sortedAlerts(alerts: AlertMap): JiraTransitionAlert[] {
      return Object.values(alerts).sort((a, b) => b.createdAt - a.createdAt)
    }

    async function syncStatusBar(alerts: JiraTransitionAlert[]): Promise<void> {
      if (!orca.host.has('statusBar.update')) return
      try {
        if (alerts.length === 0) {
          await orca.host.call('statusBar.update', { id: STATUS_BAR_ALERT_ID, visible: false })
          return
        }
        const first = alerts[0]
        const extra = alerts.length > 1 ? ` (+${alerts.length - 1})` : ''
        const label =
          first.kind === 'tempo_time_required'
            ? `${first.jiraKey}: Log Tempo → In Review${extra}`
            : `${first.jiraKey}: In Review blocked${extra}`
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ALERT_ID,
          visible: true,
          icon: 'warning',
          tone: 'warning',
          text: label,
          tooltip: `${first.summary}\n${first.detail}\nClick to retry or open Jira.`
        })
      } catch (err) {
        orca.log(`statusBar.update failed: ${String(err)}`)
      }
    }

    async function notifySafe(title: string, body: string): Promise<void> {
      if (!orca.host.has('notifications.show')) return
      try {
        await orca.host.call('notifications.show', { title, body })
      } catch (err) {
        orca.log(`notifications.show failed: ${String(err)}`)
      }
    }

    function postAlerts(alerts: JiraTransitionAlert[]): void {
      try {
        orca.panels.post('jira.alerts.changed', { alerts })
      } catch (err) {
        orca.log(`jira.alerts.changed post failed: ${String(err)}`)
      }
    }

    async function clearJiraAlert(jiraKey: string): Promise<void> {
      const alerts = await loadJiraAlerts()
      if (!alerts[jiraKey]) return
      delete alerts[jiraKey]
      await saveJiraAlerts(alerts)
      const list = sortedAlerts(alerts)
      await syncStatusBar(list)
      postAlerts(list)
    }

    async function openUrlInOrcaBrowser(url: string, _worktreeId?: string): Promise<void> {
      // Open in the currently focused worktree so the tab appears right in front of the user
      // even when clicking an alert for a different background worktree.
      try {
        await execCmd('orca', ['tab', 'create', '--url', url, '--worktree', 'active', '--focus', '--json'], {
          timeout: 15000
        })
      } catch {
        await execCmd('orca', ['tab', 'create', '--url', url, '--focus', '--json'], { timeout: 15000 })
      }
    }

    async function transitionJiraToInReview(params: {
      jiraKey: string
      jiraUrl: string
      worktreeId: string
      prUrl: string | null
      prNumber: number | null
      notifyOnSuccess: boolean
    }): Promise<JiraTransitionResult> {
      const jiraKey = params.jiraKey.trim().toUpperCase()
      let jiraUrl = params.jiraUrl || (await jiraBrowseUrl(jiraKey))

      // Inspect current status first so we don't touch tickets already In Review or Done.
      try {
        const { stdout } = await execCmd('orca', ['jira', 'issue', jiraKey, '--json'], { timeout: 15000 })
        const current = parseJiraIssueStatus(stdout)
        if (current) {
          if (current.url) jiraUrl = current.url
          if (current.statusName.toLowerCase() === JIRA_IN_REVIEW_STATUS.toLowerCase()) {
            await clearJiraAlert(jiraKey)
            return { ok: true, jiraKey, status: current.statusName, message: `${jiraKey} is already In Review.` }
          }
          if (current.categoryKey === 'done') {
            await clearJiraAlert(jiraKey)
            return {
              ok: true,
              jiraKey,
              status: current.statusName,
              message: `${jiraKey} is already ${current.statusName}; left unchanged.`
            }
          }
        }
      } catch (err) {
        orca.log(`jira issue lookup before In Review skipped for ${jiraKey}: ${extractErrorMessage(err)}`)
      }

      try {
        const { stdout } = await execCmd(
          'orca',
          ['jira', 'status', 'set', jiraKey, '--to', JIRA_IN_REVIEW_STATUS, '--json'],
          { timeout: 15000 }
        )
        const parsedError = extractErrorMessage({ stdout })
        if (stdout.includes('"ok":false') || stdout.includes('"ok": false')) {
          throw new Error(parsedError || `Failed to move ${jiraKey} to ${JIRA_IN_REVIEW_STATUS}.`)
        }
        await clearJiraAlert(jiraKey)
        const prLabel = params.prNumber ? ` (PR #${params.prNumber})` : ''
        const message = `Moved ${jiraKey} to ${JIRA_IN_REVIEW_STATUS}${prLabel}.`
        orca.log(message)
        if (params.notifyOnSuccess) {
          await notifySafe(`Jira → ${JIRA_IN_REVIEW_STATUS}`, message)
        }
        return { ok: true, jiraKey, status: JIRA_IN_REVIEW_STATUS, message }
      } catch (err) {
        const detail = extractErrorMessage(err)
        const tempoBlocked = isTempoTimeEntryError(detail)
        const kind: JiraTransitionAlert['kind'] = tempoBlocked ? 'tempo_time_required' : 'transition_blocked'
        const summary = tempoBlocked
          ? `${jiraKey} cannot move to "${JIRA_IN_REVIEW_STATUS}" until Tempo time entries are logged.`
          : `Couldn't move ${jiraKey} to "${JIRA_IN_REVIEW_STATUS}".`
        const alert: JiraTransitionAlert = {
          jiraKey,
          jiraUrl,
          prUrl: params.prUrl,
          prNumber: params.prNumber,
          worktreeId: params.worktreeId,
          targetStatus: JIRA_IN_REVIEW_STATUS,
          kind,
          summary,
          detail,
          createdAt: now()
        }

        const alerts = await loadJiraAlerts()
        alerts[jiraKey] = alert
        await saveJiraAlerts(alerts)
        const list = sortedAlerts(alerts)
        await syncStatusBar(list)
        postAlerts(list)

        orca.log(`PR post-process Jira transition alert (${kind}) for ${jiraKey}: ${detail}`)
        await notifySafe(
          tempoBlocked ? `${jiraKey}: Log Tempo time for In Review` : `${jiraKey}: In Review blocked`,
          tempoBlocked
            ? `PR created, but Tempo requires logged time before moving ${jiraKey} to In Review. Log time in Jira/Tempo, then click Retry in Source Control (Nvim) or the status bar.`
            : `${summary} ${detail}`
        )

        return { ok: false, jiraKey, alert, message: summary }
      }
    }

    let prPollInFlight = false

    async function pollWorktreePrs(): Promise<void> {
      if (prPollInFlight) return
      prPollInFlight = true
      try {
        const [{ stdout }, jiraBase] = await Promise.all([
          execCmd('orca', ['worktree', 'list', '--json'], { timeout: 15000 }),
          resolveJiraBrowseBase()
        ])
        const worktrees = parseOrcaWorktrees(stdout, jiraBase)
        if (worktrees.length === 0) return

        const seen = await loadPrSeen()
        const isFirstRun = seen[PR_SEEN_SEEDED_KEY] !== '1'
        let dirty = false
        const newlyLinked: TrackedWorktree[] = []

        if (isFirstRun) {
          seen[PR_SEEN_SEEDED_KEY] = '1'
          dirty = true
        }

        for (const wt of worktrees) {
          if (wt.isArchived || !wt.prKey) continue
          if (seen[wt.id] === wt.prKey) continue
          seen[wt.id] = wt.prKey
          dirty = true
          if (!isFirstRun && wt.jiraKey) {
            newlyLinked.push(wt)
          }
        }

        if (dirty) await savePrSeen(seen)

        for (const wt of newlyLinked) {
          if (!wt.jiraKey) continue
          await transitionJiraToInReview({
            jiraKey: wt.jiraKey,
            jiraUrl: wt.jiraUrl ?? (await jiraBrowseUrl(wt.jiraKey)),
            worktreeId: wt.id,
            prUrl: wt.prUrl,
            prNumber: wt.prNumber,
            notifyOnSuccess: true
          })
        }
      } catch (err) {
        orca.log(`PR post-process poll skipped: ${extractErrorMessage(err)}`)
      } finally {
        prPollInFlight = false
      }
    }

    async function resolveActiveJiraTarget(): Promise<{
      jiraKey: string
      jiraUrl: string
      worktreeId: string
      prUrl: string | null
      prNumber: number | null
    } | null> {
      const ws = await resolveActiveWorkspace()
      if (!ws) return null
      const jiraBase = await resolveJiraBrowseBase()
      try {
        const { stdout } = await execCmd('orca', ['worktree', 'list', '--json'], { timeout: 10000 })
        const worktrees = parseOrcaWorktrees(stdout, jiraBase)
        const match =
          worktrees.find((w) => w.id === ws.workspaceId) ??
          worktrees.find((w) => path.resolve(w.path) === ws.path)
        if (match?.jiraKey) {
          return {
            jiraKey: match.jiraKey,
            jiraUrl: match.jiraUrl ?? (jiraBase ? `${jiraBase}${match.jiraKey}` : ''),
            worktreeId: match.id,
            prUrl: match.prUrl,
            prNumber: match.prNumber
          }
        }
      } catch {
        // Fall through to branch/name extraction.
      }
      const key = extractJiraKey(ws.branch) ?? extractJiraKey(ws.name)
      if (!key) return null
      return {
        jiraKey: key,
        jiraUrl: jiraBase ? `${jiraBase}${key}` : '',
        worktreeId: ws.workspaceId,
        prUrl: null,
        prNumber: null
      }
    }
    async function loadSessions(): Promise<SessionMap> {
      const raw = await orca.storage.get(SESSIONS_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as unknown as SessionMap
      }
      return {}
    }

    async function saveSessions(sessions: SessionMap): Promise<void> {
      await orca.storage.set(SESSIONS_KEY, sessions as unknown as Record<string, Record<string, string>>)
    }

    async function isNvimAlive(socketPath: string): Promise<boolean> {
      try {
        const res = await execCmd('nvim', ['--server', socketPath, '--remote-expr', '1'], {
          timeout: 1500
        })
        return res.stdout.trim() === '1'
      } catch {
        return false
      }
    }

    async function waitForNvimSocket(socketPath: string, timeoutMs = 4500): Promise<boolean> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await isNvimAlive(socketPath)) return true
        await waitMs(150)
      }
      return false
    }

    async function sendNvimAction(
      socketPath: string,
      absPath: string,
      diffTarget: string,
      line?: number,
      col?: number
    ): Promise<void> {
      const luaCode = buildOpenAndDiffLua(absPath, diffTarget, line, col)
      const b64 = Buffer.from(luaCode, 'utf8').toString('base64')
      const expr = `luaeval("load(vim.base64.decode(_A))()", "${b64}")`
      await execCmd('nvim', ['--server', socketPath, '--remote-expr', expr], { timeout: 5000 })
    }

    async function resolveActiveWorkspace(): Promise<WorkspaceSummary | null> {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx) return null

      const list = await orca.host.call('workspace.list')
      const match =
        list.workspaces.find((w) => ctx.workspaceId && w.id === ctx.workspaceId) ??
        list.workspaces.find(
          (w) => w.name === ctx.displayName && (w.branch ?? '') === (ctx.branch ?? '')
        ) ??
        list.workspaces.find((w) => w.name === ctx.displayName)

      if (!match) return null

      const isLocal = !match.hostId || match.hostId === 'local'
      const normalizedPath = path.resolve(match.path)
      const socketPath = isLocal ? socketPathForWorkspace(normalizedPath) : null
      const sessions = await loadSessions()
      const saved = sessions[normalizedPath]

      const liveTerminalIds = new Set(ctx.terminals.map((t) => t.id))
      let terminalId: string | null =
        saved && liveTerminalIds.has(saved.terminalId) ? saved.terminalId : null
      if (!terminalId) {
        const byTitle = ctx.terminals.find((t) => t.title === NVIM_TITLE)
        if (byTitle) terminalId = byTitle.id
      }

      const nvimRunning = socketPath ? await isNvimAlive(socketPath) : false

      return {
        workspaceId: match.id,
        name: match.name,
        branch: match.branch ?? ctx.branch ?? '',
        path: normalizedPath,
        isLocal,
        nvimRunning,
        terminalId,
        socketPath
      }
    }

    async function listHostTerminalIds(workspaceId: string): Promise<Set<string>> {
      const list = await orca.host.call('terminal.list', { workspaceId })
      return new Set(list.terminals.map((t) => t.id))
    }

    async function firstCliTerminalHandle(workspacePath: string): Promise<string | null> {
      const { stdout } = await execCmd(
        'orca',
        ['terminal', 'list', '--worktree', `path:${workspacePath}`, '--json'],
        { timeout: 10000 }
      )
      const parsed = JSON.parse(stdout) as {
        result?: { terminals?: { handle: string; title?: string }[] }
      }
      const existing = (parsed.result?.terminals ?? []).find((t) => t.title !== NVIM_TITLE)
      return existing?.handle ?? null
    }

    async function newHostTerminalId(workspaceId: string, before: Set<string>): Promise<string | null> {
      for (let attempt = 0; attempt < 10; attempt++) {
        const after = await listHostTerminalIds(workspaceId)
        const added = [...after].find((id) => !before.has(id))
        if (added) return added
        await waitMs(200)
      }
      return null
    }

    // Opens Neovim as a split beside an existing pane instead of a new tab.
    // Returns the new terminal id, or null when no pane could be split (caller opens a tab).
    async function splitNextToExistingPane(
      workspaceId: string,
      workspacePath: string,
      command: string
    ): Promise<string | null> {
      try {
        const handle = await firstCliTerminalHandle(workspacePath)
        if (!handle) return null
        const before = await listHostTerminalIds(workspaceId)
        await execCmd(
          'orca',
          [
            'terminal', 'split',
            '--terminal', handle,
            '--direction', 'vertical',
            '--command', command,
            '--keep-open',
            '--json'
          ],
          { timeout: 20000 }
        )
        return await newHostTerminalId(workspaceId, before)
      } catch (err) {
        orca.log(`split failed, opening a tab instead: ${String(err)}`)
        return null
      }
    }

    async function currentBranch(workspacePath: string): Promise<string> {
      const { stdout } = await execCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: workspacePath
      })
      return stdout.trim()
    }

    async function jiraUrlForBranch(workspacePath: string): Promise<string | null> {
      const key = (await currentBranch(workspacePath)).match(JIRA_KEY_PATTERN)?.[0]?.toUpperCase()
      if (!key) return null
      const url = await jiraBrowseUrl(key)
      return url || null
    }

    async function pullRequestUrl(workspacePath: string): Promise<string | null> {
      try {
        const { stdout } = await execCmd('gh', ['pr', 'view', '--json', 'url', '-q', '.url'], {
          cwd: workspacePath
        })
        return stdout.trim() || null
      } catch {
        return null // no PR for this branch yet
      }
    }

    // Opens the Jira issue and PR as browser tabs in a new tab group to the right of the
    // active one (the first tab splits the group and takes focus; the second joins it).
    // Returns how many tabs opened; the active group is then the new one.
    async function openReferenceTabs(workspacePath: string): Promise<number> {
      const urls = [await jiraUrlForBranch(workspacePath), await pullRequestUrl(workspacePath)]
      let opened = 0
      for (const url of urls) {
        if (!url) continue
        const args = ['tab', 'create', '--url', url, '--worktree', `path:${workspacePath}`, '--focus']
        if (opened === 0) args.push('--split', 'right')
        await execCmd('orca', args, { timeout: 15000 })
        opened++
      }
      return opened
    }

    async function spawnNvimPane(
      workspaceId: string,
      workspacePath: string,
      initialRelFile?: string | null,
      preferSplit = true
    ): Promise<{ terminalId: string; socketPath: string }> {
      const normalizedPath = path.resolve(workspacePath)
      const socketPath = socketPathForWorkspace(normalizedPath)
      const targetFile =
        initialRelFile !== undefined ? initialRelFile : await pickDefaultFile(normalizedPath)

      const fileArg = targetFile ? ` ${shellQuote(targetFile)}` : ' .'
      const command = `rm -f ${shellQuote(socketPath)} && nvim --listen ${shellQuote(socketPath)}${fileArg}`

      const terminalId =
        (preferSplit
          ? await splitNextToExistingPane(workspaceId, normalizedPath, command)
          : null) ??
        (
          await orca.host.call('terminal.create', {
            workspaceId,
            title: NVIM_TITLE,
            command
          })
        ).terminalId

      const sessions = await loadSessions()
      sessions[normalizedPath] = { terminalId, socketPath, workspaceId }
      await saveSessions(sessions)

      return { terminalId, socketPath }
    }

    async function ensureNvimSession(
      ws: WorkspaceSummary,
      initialRelFile?: string | null
    ): Promise<{ terminalId: string; socketPath: string; spawned: boolean }> {
      if (!ws.isLocal || !ws.socketPath) {
        throw new Error('Neovim Bridge only supports local workspaces.')
      }

      if (await isNvimAlive(ws.socketPath)) {
        let terminalId = ws.terminalId
        if (!terminalId) {
          const termList = await orca.host.call('terminal.list', { workspaceId: ws.workspaceId })
          terminalId = termList.terminals.find((t) => t.title === NVIM_TITLE)?.id ?? ''
        }
        return { terminalId, socketPath: ws.socketPath, spawned: false }
      }

      const created = await spawnNvimPane(ws.workspaceId, ws.path, initialRelFile)
      return { ...created, spawned: true }
    }

    async function focusTerminalSafe(terminalId: string): Promise<boolean> {
      if (!terminalId) return false
      try {
        const res = await orca.host.call('terminal.focus', { terminalId })
        return res.focused
      } catch {
        return false
      }
    }

    async function openInNvim(
      relPath: string,
      mode: 'open' | 'diff',
      section?: 'staged' | 'unstaged' | 'untracked' | 'committed',
      baseRef?: string,
      line?: number,
      col?: number
    ): Promise<OpenResult> {
      const ws = await resolveActiveWorkspace()
      if (!ws) {
        return { ok: false, relPath, spawned: false, focused: false, mode, error: 'No active workspace.' }
      }
      if (!ws.isLocal || !ws.socketPath) {
        return {
          ok: false,
          relPath,
          spawned: false,
          focused: false,
          mode,
          error: 'Neovim Bridge only supports local workspaces.'
        }
      }

      let absPath: string
      try {
        absPath = resolveSafePath(ws.path, relPath)
      } catch (err) {
        return {
          ok: false,
          relPath,
          spawned: false,
          focused: false,
          mode,
          error: err instanceof Error ? err.message : 'Invalid path.'
        }
      }

      const diffTarget: string =
        mode === 'diff'
          ? section === 'staged'
            ? 'HEAD'
            : section === 'committed'
              ? baseRef || 'HEAD~1'
              : section === 'untracked'
                ? ''
                : 'INDEX'
          : ''

      try {
        const session = await ensureNvimSession(ws, relPath)
        if (session.spawned) {
          if (diffTarget || (line && line > 0)) {
            const ready = await waitForNvimSocket(session.socketPath)
            if (ready) {
              await sendNvimAction(session.socketPath, absPath, diffTarget, line, col)
            }
          }
        } else {
          await sendNvimAction(session.socketPath, absPath, diffTarget, line, col)
        }
        const focused = await focusTerminalSafe(session.terminalId)
        return { ok: true, relPath, spawned: session.spawned, focused, mode }
      } catch (err) {
        orca.log(`nvim open failed for ${relPath}: ${String(err)}`)
        return {
          ok: false,
          relPath,
          spawned: false,
          focused: false,
          mode,
          error: err instanceof Error ? err.message : 'Failed to send file to Neovim.'
        }
      }
    }

    // Auto-launch Neovim pane on every newly created local worktree/workspace.
    orca.events.on('workspace.created', async (payload) => {
      try {
        const wsId = payload.workspaceListId ?? payload.workspaceId
        if (!payload.path) return
        const normalizedPath = path.resolve(payload.path)
        const socketPath = socketPathForWorkspace(normalizedPath)
        if (await isNvimAlive(socketPath)) return

        // Browser tabs first: they open a right-hand tab group, and Neovim's tab joins it.
        const referenceTabs = await openReferenceTabs(normalizedPath).catch((err) => {
          orca.log(`reference tabs failed: ${String(err)}`)
          return 0
        })
        const created = await spawnNvimPane(wsId, normalizedPath, undefined, referenceTabs === 0)
        await focusTerminalSafe(created.terminalId)
        orca.log(
          `Auto-started Neovim pane (${created.terminalId}) for ${normalizedPath} on ${created.socketPath}`
        )
        orca.panels.post('workspace.refresh', { workspaceId: wsId })
      } catch (err) {
        orca.log(`workspace.created handler error: ${String(err)}`)
      }
    })

    orca.events.on('workspace.removed', async (payload) => {
      try {
        if (!payload.path) return
        const normalizedPath = path.resolve(payload.path)
        const sessions = await loadSessions()
        const entry = sessions[normalizedPath]
        if (entry) {
          delete sessions[normalizedPath]
          await saveSessions(sessions)
          await fs.rm(entry.socketPath, { force: true }).catch(() => {})
        }
      } catch (err) {
        orca.log(`workspace.removed cleanup error: ${String(err)}`)
      }
    })

    orca.events.on('workspace.changed', (payload) => {
      orca.panels.post('workspace.refresh', {
        workspaceId: payload.context?.workspaceId ?? null
      })
      if (prPollMs > 0) {
        void pollWorktreePrs()
        void pollNewProjectSetups()
      }
    })

    orca.hooks.on('agent.tool.after', (event) => {
      if (!toolInputMentionsPrCreate(event.input)) return
      const timer = setTimeout(() => {
        activeTimers.delete(timer)
        void pollWorktreePrs()
      }, 1500)
      timer.unref?.()
      activeTimers.add(timer)
    })

    // Sync persisted alerts and reminders to the status bar on startup, then watch in background.
    void loadJiraAlerts()
      .then((alerts) => syncStatusBar(sortedAlerts(alerts)))
      .catch(() => {})
    void loadProjectReminders()
      .then((reminders) => syncProjectReminderStatusBar(sortedReminders(reminders)))
      .catch(() => {})

    if (prPollMs > 0) {
      void pollWorktreePrs()
      void pollNewProjectSetups()
      const pollTimer = setInterval(() => {
        void pollWorktreePrs()
        void pollNewProjectSetups()
      }, prPollMs)
      pollTimer.unref?.()
      activeTimers.add(pollTimer)
    }

    orca.commands.register('ensure-nvim', async () => {
      const ws = await resolveActiveWorkspace()
      if (!ws) return 'No focused workspace.'
      const session = await ensureNvimSession(ws)
      await focusTerminalSafe(session.terminalId)
      return session.spawned ? `Started Neovim in ${ws.name}` : `Focused Neovim in ${ws.name}`
    })

    orca.commands.register('jira-retry-in-review', async () => {
      const alerts = sortedAlerts(await loadJiraAlerts())
      if (alerts.length === 0) return 'No blocked Jira transitions to retry.'
      const target = alerts[0]
      const res = await transitionJiraToInReview({
        jiraKey: target.jiraKey,
        jiraUrl: target.jiraUrl,
        worktreeId: target.worktreeId,
        prUrl: target.prUrl,
        prNumber: target.prNumber,
        notifyOnSuccess: true
      })
      if (!res.ok && res.alert?.kind === 'tempo_time_required') {
        await openUrlInOrcaBrowser(target.jiraUrl, target.worktreeId).catch(() => {})
      }
      return res.message
    })

    orca.commands.register('jira-move-in-review', async () => {
      const target = await resolveActiveJiraTarget()
      if (!target) return 'No Jira ticket found for the active worktree.'
      const res = await transitionJiraToInReview({ ...target, notifyOnSuccess: true })
      return res.message
    })

    orca.commands.register('configure-new-project-worktrees', async () => {
      const res = await applyWorktreeConfigForReminders()
      return res.message
    })

    // Panel request handlers
    orca.panels.handle('workspace.info', async () => {
      try {
        const workspace = await resolveActiveWorkspace()
        return { workspace }
      } catch (err) {
        return {
          workspace: null,
          error: err instanceof Error ? err.message : 'Failed to read workspace.'
        }
      }
    })

    orca.panels.handle('nvim.ensure', async (input) => {
      const ws = await resolveActiveWorkspace()
      if (!ws) {
        return {
          ok: false,
          spawned: false,
          focused: false,
          terminalId: null,
          error: 'No active workspace.'
        }
      }
      try {
        const session = await ensureNvimSession(ws)
        const focused =
          input?.focus === false ? false : await focusTerminalSafe(session.terminalId)
        return {
          ok: true,
          spawned: session.spawned,
          focused,
          terminalId: session.terminalId || null
        }
      } catch (err) {
        return {
          ok: false,
          spawned: false,
          focused: false,
          terminalId: null,
          error: err instanceof Error ? err.message : 'Could not launch Neovim.'
        }
      }
    })

    orca.panels.handle('fs.listDir', async (input) => {
      const relPath = input?.relPath ?? ''
      const showHidden = Boolean(input?.showHidden)
      const ws = await resolveActiveWorkspace()
      if (!ws) return { workspace: null, relPath, entries: [] }
      if (!ws.isLocal) {
        return {
          workspace: ws,
          relPath,
          entries: [],
          error: 'Explorer (Nvim) only supports local workspaces.'
        }
      }

      try {
        const targetDir = resolveSafePath(ws.path, relPath)
        const dirents = await fs.readdir(targetDir, { withFileTypes: true })
        const filtered = dirents.filter((d) => {
          if (IGNORED_DIRS.has(d.name)) return false
          if (!showHidden && d.name.startsWith('.')) return false
          return true
        })

        filtered.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return a.name.localeCompare(b.name)
        })

        const entries: DirEntryItem[] = filtered.map((d) => {
          const itemRel = relPath ? `${relPath}/${d.name}` : d.name
          const isDir = d.isDirectory()
          return {
            key: itemRel,
            name: d.name,
            relPath: itemRel,
            isDir,
            hasChildren: isDir
          }
        })

        return { workspace: ws, relPath, entries }
      } catch (err) {
        return {
          workspace: ws,
          relPath,
          entries: [],
          error: err instanceof Error ? err.message : 'Failed to list directory.'
        }
      }
    })

    orca.panels.handle('fs.search', async (input) => {
      const query = (input?.query ?? '').trim().toLowerCase()
      const showHidden = Boolean(input?.showHidden)
      const ws = await resolveActiveWorkspace()
      if (!ws) return { workspace: null, entries: [], truncated: false }
      if (!ws.isLocal) {
        return {
          workspace: ws,
          entries: [],
          truncated: false,
          error: 'Explorer (Nvim) only supports local workspaces.'
        }
      }
      if (!query) return { workspace: ws, entries: [], truncated: false }

      try {
        let allPaths: string[] = []
        try {
          const { stdout } = await execCmd(
            'git',
            ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
            { cwd: ws.path }
          )
          allPaths = stdout.split('\0').filter(Boolean)
        } catch {
          // Non-git folder fallback: shallow walk up to 2000 files.
          const walk = async (dir: string, prefix: string): Promise<void> => {
            if (allPaths.length >= 2000) return
            const items = await fs.readdir(dir, { withFileTypes: true })
            for (const item of items) {
              if (IGNORED_DIRS.has(item.name)) continue
              if (!showHidden && item.name.startsWith('.')) continue
              const rel = prefix ? `${prefix}/${item.name}` : item.name
              if (item.isDirectory()) {
                await walk(path.join(dir, item.name), rel)
              } else if (item.isFile()) {
                allPaths.push(rel)
                if (allPaths.length >= 2000) return
              }
            }
          }
          await walk(ws.path, '')
        }

        const matched = allPaths.filter((p) => {
          if (!showHidden && p.split('/').some((seg) => seg.startsWith('.'))) return false
          return p.toLowerCase().includes(query)
        })

        const limit = 150
        const entries: DirEntryItem[] = matched.slice(0, limit).map((rel) => ({
          key: rel,
          name: path.basename(rel),
          relPath: rel,
          isDir: false,
          hasChildren: false
        }))

        return { workspace: ws, entries, truncated: matched.length > limit }
      } catch (err) {
        return {
          workspace: ws,
          entries: [],
          truncated: false,
          error: err instanceof Error ? err.message : 'Search failed.'
        }
      }
    })

    orca.panels.handle('fs.searchContents', async (input) => {
      const query = (input?.query ?? '').trim()
      const caseSensitive = Boolean(input?.caseSensitive)
      const regex = Boolean(input?.regex)
      const ws = await resolveActiveWorkspace()
      if (!ws) return { workspace: null, files: [], totalMatches: 0, truncated: false }
      if (!ws.isLocal) {
        return {
          workspace: ws,
          files: [],
          totalMatches: 0,
          truncated: false,
          error: 'Explorer (Nvim) only supports local workspaces.'
        }
      }
      if (!query) return { workspace: ws, files: [], totalMatches: 0, truncated: false }

      const rgArgs = [
        '--json',
        '--hidden',
        '--glob',
        '!.git/**',
        '--glob',
        '!node_modules/**',
        '--max-count',
        '50',
        '--max-filesize',
        '2M'
      ]
      if (!caseSensitive) rgArgs.push('--ignore-case')
      if (!regex) rgArgs.push('--fixed-strings')
      rgArgs.push('--', query, '.')

      try {
        const { stdout } = await execCmd('rg', rgArgs, { cwd: ws.path, timeout: 10000 })
        const parsed = parseRgJsonLines(stdout, 200)
        return { workspace: ws, ...parsed }
      } catch (err) {
        // rg exits with code 1 when there are zero matches.
        const rec = err as { code?: number; stdout?: string; stderr?: string }
        if (rec?.code === 1) {
          return { workspace: ws, files: [], totalMatches: 0, truncated: false }
        }
        // Fallback to git grep if rg is unavailable.
        try {
          const grepArgs = ['grep', '-n', '--column', '-I']
          if (!caseSensitive) grepArgs.push('-i')
          if (!regex) grepArgs.push('-F')
          grepArgs.push('--', query)
          const { stdout } = await execCmd('git', grepArgs, { cwd: ws.path, timeout: 10000 })
          const byFile = new Map<string, ContentSearchFile>()
          let totalMatches = 0
          let truncated = false
          for (const rawLine of stdout.split(/\r?\n/)) {
            if (!rawLine) continue
            const m = rawLine.match(/^([^:]+):(\d+):(\d+):(.*)$/)
            if (!m) continue
            if (totalMatches >= 200) {
              truncated = true
              break
            }
            const [, relPath, ln, cl, text] = m
            let entry = byFile.get(relPath)
            if (!entry) {
              entry = { relPath, matches: [] }
              byFile.set(relPath, entry)
            }
            entry.matches.push({ line: Number(ln) || 1, col: Math.max(0, (Number(cl) || 1) - 1), text })
            totalMatches += 1
          }
          return { workspace: ws, files: [...byFile.values()], totalMatches, truncated }
        } catch (grepErr) {
          const gRec = grepErr as { code?: number }
          if (gRec?.code === 1) {
            return { workspace: ws, files: [], totalMatches: 0, truncated: false }
          }
          return {
            workspace: ws,
            files: [],
            totalMatches: 0,
            truncated: false,
            error: extractErrorMessage(err)
          }
        }
      }
    })

    async function detectBranchBase(
      workspacePath: string,
      branch: string
    ): Promise<{ ref: string; mergeBase: string } | null> {
      // Find the remote default branch first, then fall back to common base refs.
      const candidates: string[] = []
      try {
        const { stdout } = await execCmd('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
          cwd: workspacePath,
          timeout: 3000
        })
        const ref = stdout.trim()
        if (ref) candidates.push(ref)
      } catch {
        // Ignore when origin/HEAD is unset.
      }
      for (const ref of ['origin/develop', 'origin/main', 'origin/master', 'develop', 'main', 'master']) {
        if (!candidates.includes(ref)) candidates.push(ref)
      }
      for (const ref of candidates) {
        const short = ref.replace(/^origin\//, '')
        if (short === branch) continue
        try {
          const { stdout } = await execCmd('git', ['merge-base', 'HEAD', ref], {
            cwd: workspacePath,
            timeout: 3000
          })
          const mergeBase = stdout.trim()
          if (mergeBase) return { ref, mergeBase }
        } catch {
          // Try next base candidate.
        }
      }
      return null
    }

    function attachDiffStats(
      items: GitFileChange[],
      stats: Record<string, { additions: number; deletions: number }>
    ): GitFileChange[] {
      return items.map((item) => {
        const s = stats[item.relPath]
        return s ? { ...item, additions: s.additions, deletions: s.deletions } : item
      })
    }

    orca.panels.handle('git.status', async (): Promise<GitStatusSnapshot> => {
      const ws = await resolveActiveWorkspace()
      if (!ws) {
        return {
          workspace: null,
          isGitRepo: false,
          branch: '',
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
          committed: [],
          totalAdditions: 0,
          totalDeletions: 0
        }
      }
      if (!ws.isLocal) {
        return {
          workspace: ws,
          isGitRepo: false,
          branch: ws.branch,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
          committed: [],
          totalAdditions: 0,
          totalDeletions: 0,
          error: 'Source Control (Nvim) only supports local workspaces.'
        }
      }

      try {
        const [statusRes, unstagedStatRes, stagedStatRes] = await Promise.all([
          execCmd('git', ['status', '--porcelain=v1', '-b', '-uall', '-z'], { cwd: ws.path }),
          execCmd('git', ['diff', '--numstat', '-z'], { cwd: ws.path }).catch(() => ({ stdout: '', stderr: '' })),
          execCmd('git', ['diff', '--cached', '--numstat', '-z'], { cwd: ws.path }).catch(() => ({ stdout: '', stderr: '' }))
        ])

        const parsed = parseGitStatusPorcelainZ(statusRes.stdout)
        const branch = parsed.branch || ws.branch
        const unstagedStats = parseGitNumstatZ(unstagedStatRes.stdout)
        const stagedStats = parseGitNumstatZ(stagedStatRes.stdout)

        const staged = attachDiffStats(parsed.staged, stagedStats)
        const unstaged = attachDiffStats(parsed.unstaged, unstagedStats)
        const untracked = parsed.untracked

        let ahead = parsed.ahead
        let behind = parsed.behind
        let committed: GitFileChange[] = []
        let baseRef: string | undefined
        const branchBase = await detectBranchBase(ws.path, branch)
        if (branchBase) {
          baseRef = branchBase.mergeBase
          const [nameStatusRes, committedStatRes, countsRes] = await Promise.all([
            execCmd('git', ['diff', '--name-status', '-z', `${branchBase.mergeBase}...HEAD`], { cwd: ws.path }).catch(() => ({
              stdout: '',
              stderr: ''
            })),
            execCmd('git', ['diff', '--numstat', '-z', `${branchBase.mergeBase}...HEAD`], { cwd: ws.path }).catch(() => ({
              stdout: '',
              stderr: ''
            })),
            ahead === 0 && behind === 0
              ? execCmd('git', ['rev-list', '--left-right', '--count', `${branchBase.ref}...HEAD`], {
                  cwd: ws.path,
                  timeout: 3000
                }).catch(() => ({ stdout: '', stderr: '' }))
              : Promise.resolve({ stdout: '', stderr: '' })
          ])
          committed = attachDiffStats(parseGitNameStatusZ(nameStatusRes.stdout), parseGitNumstatZ(committedStatRes.stdout))
          if (ahead === 0 && behind === 0 && countsRes.stdout.trim()) {
            const parts = countsRes.stdout.trim().split(/\s+/)
            if (parts.length === 2) {
              behind = Number(parts[0]) || 0
              ahead = Number(parts[1]) || 0
            }
          }
        }

        let totalAdditions = 0
        let totalDeletions = 0
        for (const item of [...staged, ...unstaged, ...committed]) {
          totalAdditions += item.additions ?? 0
          totalDeletions += item.deletions ?? 0
        }

        return {
          workspace: ws,
          isGitRepo: true,
          branch,
          ahead,
          behind,
          staged,
          unstaged,
          untracked,
          committed,
          ...(baseRef ? { baseRef } : {}),
          totalAdditions,
          totalDeletions
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const notRepo = msg.includes('not a git repository')
        return {
          workspace: ws,
          isGitRepo: !notRepo,
          branch: ws.branch,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          untracked: [],
          committed: [],
          totalAdditions: 0,
          totalDeletions: 0,
          ...(notRepo ? {} : { error: msg })
        }
      }
    })

    orca.panels.handle('git.stage', async (input) => {
      const ws = await resolveActiveWorkspace()
      if (!ws || !ws.isLocal) return { ok: false, error: 'No active local workspace.' }
      try {
        if (input?.all) {
          await execCmd('git', ['add', '-A'], { cwd: ws.path })
        } else if (input?.relPath) {
          resolveSafePath(ws.path, input.relPath)
          await execCmd('git', ['add', '--', input.relPath], { cwd: ws.path })
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'git add failed.' }
      }
    })

    orca.panels.handle('git.unstage', async (input) => {
      const ws = await resolveActiveWorkspace()
      if (!ws || !ws.isLocal) return { ok: false, error: 'No active local workspace.' }
      try {
        if (input?.all) {
          try {
            await execCmd('git', ['reset', 'HEAD'], { cwd: ws.path })
          } catch {
            await execCmd('git', ['rm', '-r', '--cached', '.'], { cwd: ws.path })
          }
        } else if (input?.relPath) {
          resolveSafePath(ws.path, input.relPath)
          try {
            await execCmd('git', ['reset', 'HEAD', '--', input.relPath], { cwd: ws.path })
          } catch {
            await execCmd('git', ['rm', '--cached', '--', input.relPath], { cwd: ws.path })
          }
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'git reset failed.' }
      }
    })

    orca.panels.handle('git.discard', async (input) => {
      const ws = await resolveActiveWorkspace()
      if (!ws || !ws.isLocal) return { ok: false, error: 'No active local workspace.' }
      try {
        const abs = resolveSafePath(ws.path, input.relPath)
        if (input.untracked) {
          await fs.rm(abs, { force: true })
        } else {
          await execCmd('git', ['checkout', '--', input.relPath], { cwd: ws.path })
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Discard failed.' }
      }
    })

    orca.panels.handle('git.discardAll', async () => {
      const ws = await resolveActiveWorkspace()
      if (!ws || !ws.isLocal) return { ok: false, error: 'No active local workspace.' }
      try {
        await execCmd('git', ['checkout', '--', '.'], { cwd: ws.path })
        await execCmd('git', ['clean', '-fd'], { cwd: ws.path })
        return { ok: true }
      } catch (err) {
        return { ok: false, error: extractErrorMessage(err) }
      }
    })

    orca.panels.handle('git.commit', async (input) => {
      const ws = await resolveActiveWorkspace()
      if (!ws || !ws.isLocal) return { ok: false, error: 'No active local workspace.' }
      const message = (input?.message ?? '').trim()
      if (!message) return { ok: false, error: 'Commit message cannot be empty.' }
      try {
        await execCmd('git', ['commit', '-m', message], { cwd: ws.path })
        if (input?.push) {
          await execCmd('git', ['push'], { cwd: ws.path, timeout: 30000 })
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: extractErrorMessage(err) }
      }
    })

    orca.panels.handle('nvim.openFile', async (input) =>
      openInNvim(input.relPath, 'open', undefined, undefined, input.line, input.col)
    )

    orca.panels.handle('nvim.openDiff', async (input) =>
      openInNvim(input.relPath, 'diff', input.section, input.baseRef)
    )

    orca.panels.handle('orca.openSourceControl', async () => {
      try {
        await orca.host.call('commands.run', { action: 'sidebar.sourceControl.toggle' })
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Could not toggle Orca Source Control.'
        }
      }
    })

    orca.panels.handle('jira.alerts', async () => {
      const alerts = sortedAlerts(await loadJiraAlerts())
      const active = await resolveActiveJiraTarget().catch(() => null)
      return {
        alerts,
        activeJiraKey: active?.jiraKey ?? null,
        activeJiraUrl: active?.jiraUrl ?? null
      }
    })

    orca.panels.handle('jira.moveInReview', async (input) => {
      const requestedKey = input?.jiraKey?.trim().toUpperCase()
      if (requestedKey) {
        const alerts = await loadJiraAlerts()
        const existing = alerts[requestedKey]
        if (existing) {
          return transitionJiraToInReview({
            jiraKey: existing.jiraKey,
            jiraUrl: existing.jiraUrl,
            worktreeId: existing.worktreeId,
            prUrl: existing.prUrl,
            prNumber: existing.prNumber,
            notifyOnSuccess: false
          })
        }
        const active = await resolveActiveJiraTarget().catch(() => null)
        return transitionJiraToInReview({
          jiraKey: requestedKey,
          jiraUrl: active?.jiraKey === requestedKey ? active.jiraUrl : await jiraBrowseUrl(requestedKey),
          worktreeId: active?.worktreeId ?? '',
          prUrl: active?.prUrl ?? null,
          prNumber: active?.prNumber ?? null,
          notifyOnSuccess: false
        })
      }
      const target = await resolveActiveJiraTarget()
      if (!target) {
        return { ok: false, jiraKey: null, message: 'No Jira ticket found for the active worktree.' }
      }
      return transitionJiraToInReview({ ...target, notifyOnSuccess: false })
    })

    orca.panels.handle('jira.dismissAlert', async (input) => {
      await clearJiraAlert(input.jiraKey.trim().toUpperCase())
      return { ok: true }
    })

    orca.panels.handle('jira.openTicket', async (input) => {
      try {
        await openUrlInOrcaBrowser(input.url, input.worktreeId)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: extractErrorMessage(err) }
      }
    })

    orca.panels.handle('projects.reminders', async () => {
      return { reminders: sortedReminders(await loadProjectReminders()) }
    })

    orca.panels.handle('projects.applyWorktreeBasePath', async (input) => {
      return applyWorktreeConfigForReminders(input?.setupId)
    })

    orca.panels.handle('projects.dismissReminder', async (input) => {
      await dismissProjectReminder(input.setupId)
      return { ok: true }
    })
  }
}

export default createWorker()
