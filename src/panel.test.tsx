import { assert, mockHost, mount, test } from 'orca/testing'
import * as explorerPanel from './explorer-panel'
import * as sourceControlPanel from './source-control-panel'

const SAMPLE_WS = {
  workspaceId: 'ws-1',
  name: 'neworegon',
  branch: 'main',
  path: '/tmp/neworegon',
  isLocal: true,
  nvimRunning: true,
  terminalId: 'term-1',
  socketPath: '/tmp/orca-nvim-abc.sock'
}

test('Explorer panel lists workspace files and opens clicked file in Neovim', async () => {
  const opened: string[] = []
  const host = mockHost({
    requests: {
      'fs.listDir': ({ relPath }) => ({
        workspace: SAMPLE_WS,
        relPath: relPath ?? '',
        entries:
          relPath === 'src'
            ? [{ key: 'src/trail.bas', name: 'trail.bas', relPath: 'src/trail.bas', isDir: false, hasChildren: false }]
            : [
                { key: 'src', name: 'src', relPath: 'src', isDir: true, hasChildren: true },
                { key: 'README.md', name: 'README.md', relPath: 'README.md', isDir: false, hasChildren: false }
              ]
      }),
      'workspace.info': () => ({ workspace: SAMPLE_WS }),
      'nvim.openFile': ({ relPath }) => {
        opened.push(relPath)
        return { ok: true, relPath, spawned: false, focused: true, mode: 'open' }
      }
    }
  })

  const view = await mount(explorerPanel, { host })
  await view.selectItem({ type: 'Tree' }, 'README.md')
  assert.deepEqual(opened, ['README.md'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Source Control panel opens gitsigns diff, stages files, and opens Orca AI Commit / PR', async () => {
  const diffs: Array<{ relPath: string; section: string }> = []
  const staged: Array<{ relPath?: string; all?: boolean }> = []
  let openedOrcaSc = false

  const host = mockHost({
    requests: {
      'git.status': () => ({
        workspace: SAMPLE_WS,
        isGitRepo: true,
        branch: 'main',
        ahead: 1,
        behind: 0,
        staged: [{ relPath: 'README.md', status: 'M', section: 'staged' }],
        unstaged: [{ relPath: 'src/trail.bas', status: 'M', section: 'unstaged' }],
        untracked: [{ relPath: 'notes.txt', status: 'U', section: 'untracked' }]
      }),
      'nvim.openDiff': (input) => {
        diffs.push(input)
        return { ok: true, relPath: input.relPath, spawned: false, focused: true, mode: 'diff' }
      },
      'git.stage': (input) => {
        staged.push(input)
        return { ok: true }
      },
      'orca.openSourceControl': () => {
        openedOrcaSc = true
        return { ok: true }
      }
    }
  })

  const view = await mount(sourceControlPanel, { host })

  await view.press({ text: 'trail.bas — src' })
  assert.deepEqual(diffs, [{ relPath: 'src/trail.bas', section: 'unstaged' }])

  await view.press({ label: 'Stage src/trail.bas' })
  assert.deepEqual(staged, [{ relPath: 'src/trail.bas' }])

  await view.press({ text: 'AI Commit / PR' })
  assert.equal(openedOrcaSc, true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Source Control panel renders Tempo alert with Open Jira, Retry In Review, and Dismiss actions', async () => {
  const openedUrls: string[] = []
  const retriedKeys: string[] = []
  const dismissedKeys: string[] = []

  const host = mockHost({
    requests: {
      'git.status': () => ({
        workspace: SAMPLE_WS,
        isGitRepo: true,
        branch: 'feat/ENG-188-auth',
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: [],
        committed: [],
        totalAdditions: 0,
        totalDeletions: 0
      }),
      'jira.alerts': () => ({
        alerts: [
          {
            jiraKey: 'ENG-188',
            jiraUrl: 'https://example.atlassian.net/browse/ENG-188',
            prUrl: 'https://github.com/acme/repo/pull/301',
            prNumber: 301,
            worktreeId: 'ws-1',
            targetStatus: 'In Review',
            kind: 'tempo_time_required',
            summary: 'ENG-188 cannot move to "In Review" until Tempo time entries are logged.',
            detail: 'Tempo: At least one time entry is required.',
            createdAt: 1000
          }
        ],
        activeJiraKey: 'ENG-188',
        activeJiraUrl: 'https://example.atlassian.net/browse/ENG-188'
      }),
      'jira.openTicket': (input) => {
        openedUrls.push(input.url)
        return { ok: true }
      },
      'jira.moveInReview': (input) => {
        if (input?.jiraKey) retriedKeys.push(input.jiraKey)
        return { ok: true, jiraKey: 'ENG-188', status: 'In Review', message: 'Moved ENG-188 to In Review.' }
      },
      'jira.dismissAlert': (input) => {
        dismissedKeys.push(input.jiraKey)
        return { ok: true }
      }
    }
  })

  const view = await mount(sourceControlPanel, { host })

  await view.press({ text: 'Open Jira' })
  assert.deepEqual(openedUrls, ['https://example.atlassian.net/browse/ENG-188'])

  await view.press({ text: 'Retry In Review' })
  assert.deepEqual(retriedKeys, ['ENG-188'])

  await view.press({ text: 'Dismiss' })
  assert.deepEqual(dismissedKeys, ['ENG-188'])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Source Control panel renders new-project .worktrees reminder with Apply and Dismiss', async () => {
  const applied: string[] = []
  const dismissed: string[] = []

  const host = mockHost({
    requests: {
      'git.status': () => ({
        workspace: SAMPLE_WS,
        isGitRepo: true,
        branch: 'main',
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: []
      }),
      'projects.reminders': () => ({
        reminders: [
          {
            setupId: 'setup-9',
            repoId: 'repo-9',
            displayName: 'fresh-service',
            repoPath: '/tmp/fresh-service',
            suggestedBasePath: '/tmp/fresh-service.worktrees',
            detectedAt: 2000
          }
        ]
      }),
      'projects.applyWorktreeBasePath': (input) => {
        if (input?.setupId) applied.push(input.setupId)
        return { ok: true, applied: ['fresh-service'], message: 'Configured fresh-service.worktrees.' }
      },
      'projects.dismissReminder': (input) => {
        dismissed.push(input.setupId)
        return { ok: true }
      }
    }
  })

  const view = await mount(sourceControlPanel, { host })
  await view.press({ text: 'Apply .worktrees' })
  assert.deepEqual(applied, ['setup-9'])

  await view.press({ text: 'Dismiss' })
  assert.deepEqual(dismissed, ['setup-9'])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
