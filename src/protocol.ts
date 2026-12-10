// Shared panel <-> worker contract for Neovim Bridge.
export {}

export type WorkspaceSummary = {
  workspaceId: string
  name: string
  branch: string
  path: string
  isLocal: boolean
  nvimRunning: boolean
  terminalId: string | null
  socketPath: string | null
}

export type DirEntryItem = {
  key: string
  name: string
  relPath: string
  isDir: boolean
  hasChildren: boolean
}

export type ContentSearchMatch = {
  line: number
  col: number
  text: string
}

export type ContentSearchFile = {
  relPath: string
  matches: ContentSearchMatch[]
}

export type GitFileChange = {
  relPath: string
  origPath?: string
  status: string
  section: 'staged' | 'unstaged' | 'untracked' | 'committed'
  additions?: number
  deletions?: number
}

export type GitStatusSnapshot = {
  workspace: WorkspaceSummary | null
  isGitRepo: boolean
  branch: string
  ahead: number
  behind: number
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  untracked: GitFileChange[]
  committed: GitFileChange[]
  baseRef?: string
  totalAdditions: number
  totalDeletions: number
  error?: string
}

export type OpenResult = {
  ok: boolean
  relPath: string
  spawned: boolean
  focused: boolean
  mode: 'open' | 'diff'
  error?: string
}

export type JiraTransitionAlert = {
  jiraKey: string
  jiraUrl: string
  prUrl: string | null
  prNumber: number | null
  worktreeId: string
  targetStatus: string
  kind: 'tempo_time_required' | 'transition_blocked'
  summary: string
  detail: string
  createdAt: number
}

export type JiraTransitionResult = {
  ok: boolean
  jiraKey: string | null
  status?: string
  alert?: JiraTransitionAlert
  message: string
}

export type NewProjectWorktreeReminder = {
  setupId: string
  repoId: string
  displayName: string
  repoPath: string
  suggestedBasePath: string
  detectedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'workspace.info': {
      output: { workspace: WorkspaceSummary | null; error?: string }
    }
    'nvim.ensure': {
      input?: { focus?: boolean }
      output: { ok: boolean; spawned: boolean; focused: boolean; terminalId: string | null; error?: string }
    }
    'fs.listDir': {
      input: { relPath?: string; showHidden?: boolean }
      output: { workspace: WorkspaceSummary | null; relPath: string; entries: DirEntryItem[]; error?: string }
    }
    'fs.search': {
      input: { query: string; showHidden?: boolean }
      output: { workspace: WorkspaceSummary | null; entries: DirEntryItem[]; truncated: boolean; error?: string }
    }
    'fs.searchContents': {
      input: { query: string; caseSensitive?: boolean; regex?: boolean }
      output: {
        workspace: WorkspaceSummary | null
        files: ContentSearchFile[]
        totalMatches: number
        truncated: boolean
        error?: string
      }
    }
    'git.status': {
      output: GitStatusSnapshot
    }
    'git.stage': {
      input: { relPath?: string; all?: boolean }
      output: { ok: boolean; error?: string }
    }
    'git.unstage': {
      input: { relPath?: string; all?: boolean }
      output: { ok: boolean; error?: string }
    }
    'git.discard': {
      input: { relPath: string; untracked?: boolean }
      output: { ok: boolean; error?: string }
    }
    'git.discardAll': {
      output: { ok: boolean; error?: string }
    }
    'git.commit': {
      input: { message: string; push?: boolean }
      output: { ok: boolean; error?: string }
    }
    'nvim.openFile': {
      input: { relPath: string; line?: number; col?: number }
      output: OpenResult
    }
    'nvim.openDiff': {
      input: { relPath: string; section: 'staged' | 'unstaged' | 'untracked' | 'committed'; baseRef?: string }
      output: OpenResult
    }
    'orca.openSourceControl': {
      output: { ok: boolean; error?: string }
    }
    'jira.alerts': {
      output: { alerts: JiraTransitionAlert[]; activeJiraKey: string | null; activeJiraUrl: string | null }
    }
    'jira.moveInReview': {
      input?: { jiraKey?: string }
      output: JiraTransitionResult
    }
    'jira.dismissAlert': {
      input: { jiraKey: string }
      output: { ok: boolean }
    }
    'jira.openTicket': {
      input: { url: string; worktreeId?: string }
      output: { ok: boolean; error?: string }
    }
    'projects.reminders': {
      output: { reminders: NewProjectWorktreeReminder[] }
    }
    'projects.applyWorktreeBasePath': {
      input?: { setupId?: string }
      output: { ok: boolean; applied: string[]; message: string }
    }
    'projects.dismissReminder': {
      input: { setupId: string }
      output: { ok: boolean }
    }
  }

  interface PluginPanelEvents {
    'workspace.refresh': { workspaceId: string | null }
    'jira.alerts.changed': { alerts: JiraTransitionAlert[] }
    'projects.reminders.changed': { reminders: NewProjectWorktreeReminder[] }
  }
}
