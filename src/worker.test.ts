import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  createWorker,
  deactivate,
  parseGitNameStatusZ,
  parseGitNumstatZ,
  parseGitStatusPorcelainZ,
  parseRgJsonLines,
  pickDefaultFile,
  resolveSafePath,
  socketPathForWorkspace
} from './worker'
import { buildCompactFileTree } from './source-control-tree'
import {
  extractErrorMessage,
  extractJiraKey,
  isTempoTimeEntryError,
  parseOrcaWorktrees,
  toolInputMentionsPrCreate
} from './jira-pr'
import { parseLocalGitSetups, siblingWorktreeBasePath } from './project-worktree-reminder'

test('parses git status --porcelain=v1 -b -uall -z output accurately', () => {
  const raw = [
    '## feat/nvim...origin/feat/nvim [ahead 2, behind 1]',
    'M  src/staged.ts',
    ' M src/unstaged.ts',
    'MM src/both.ts',
    'R  src/renamed.ts',
    'src/old.ts',
    '?? notes/todo.md',
    ''
  ].join('\0')

  const parsed = parseGitStatusPorcelainZ(raw)
  assert.equal(parsed.branch, 'feat/nvim')
  assert.equal(parsed.ahead, 2)
  assert.equal(parsed.behind, 1)
  assert.deepEqual(
    parsed.staged.map((f) => [f.status, f.relPath, f.origPath]),
    [
      ['M', 'src/staged.ts', undefined],
      ['M', 'src/both.ts', undefined],
      ['R', 'src/renamed.ts', 'src/old.ts']
    ]
  )
  assert.deepEqual(
    parsed.unstaged.map((f) => [f.status, f.relPath]),
    [
      ['M', 'src/unstaged.ts'],
      ['M', 'src/both.ts']
    ]
  )
  assert.deepEqual(
    parsed.untracked.map((f) => f.relPath),
    ['notes/todo.md']
  )
})

test('resolveSafePath blocks directory traversal outside workspace', () => {
  assert.equal(resolveSafePath('/tmp/ws', 'src/index.ts'), path.resolve('/tmp/ws/src/index.ts'))
  assert.throws(() => resolveSafePath('/tmp/ws', '../secret.txt'), /escapes workspace root/)
})

test('workspace.created spawns Neovim pane on README.md in the new worktree', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-nvim-ws-'))
  try {
    await fs.writeFile(path.join(tmpDir, 'README.md'), '# Hello\n')
    assert.equal(await pickDefaultFile(tmpDir), 'README.md')

    const createdCommands: unknown[] = []
    const host = mockHost({
      results: {
        'terminal.create': (params: unknown) => {
          createdCommands.push(params)
          return { terminalId: 'term-nvim-1' }
        }
      }
    })

    const worker = await mountWorker(
      {
        default: createWorker({
          prPollMs: 0,
          execCmd: async () => {
            throw new Error('socket not running yet')
          }
        })
      },
      { host }
    )

    await worker.emit('workspace.created', {
      workspaceId: 'wt-1',
      workspaceListId: 'wt-list-1',
      kind: 'worktree',
      path: tmpDir,
      branch: 'feat/test'
    })

    assert.equal(createdCommands.length, 1)
    const call = createdCommands[0] as { workspaceId: string; title: string; command: string }
    assert.equal(call.workspaceId, 'wt-list-1')
    assert.equal(call.title, 'Neovim')
    assert.match(call.command, /nvim --listen/)
    assert.match(call.command, /README\.md/)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('nvim.openFile and nvim.openDiff send RPC commands to active Neovim and focus its pane', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-nvim-rpc-'))
  try {
    await fs.writeFile(path.join(tmpDir, 'game.bas'), '10 PRINT "HI"\n')
    const sock = socketPathForWorkspace(tmpDir)
    const calls: { cmd: string; args: string[] }[] = []

    const host = mockHost({
      storage: {
        'nvim.sessions': {
          [path.resolve(tmpDir)]: {
            terminalId: 'term-nvim-9',
            socketPath: sock,
            workspaceId: 'ws-9'
          }
        }
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-9',
          branch: 'main',
          displayName: 'neworegon',
          terminals: [{ id: 'term-nvim-9', title: 'Neovim' }]
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-9',
              kind: 'worktree',
              name: 'neworegon',
              path: tmpDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'terminal.focus': { focused: true },
        'commands.run': { ran: true }
      }
    })

    const worker = await mountWorker(
      {
        default: createWorker({
          prPollMs: 0,
          execCmd: async (cmd, args) => {
            calls.push({ cmd, args })
            if (cmd === 'nvim' && args.includes('1')) return { stdout: '1\n', stderr: '' }
            return { stdout: '', stderr: '' }
          }
        })
      },
      { host }
    )

    const openRes = await worker.request('nvim.openFile', { relPath: 'game.bas' })
    assert.equal(openRes.ok, true)
    assert.equal(openRes.spawned, false)
    assert.equal(openRes.focused, true)

    const diffRes = await worker.request('nvim.openDiff', {
      relPath: 'game.bas',
      section: 'staged'
    })
    assert.equal(diffRes.ok, true)
    assert.equal(diffRes.mode, 'diff')

    // Verify Lua payload for staged diff includes HEAD
    const rpcCall = calls.filter((c) => c.cmd === 'nvim' && c.args[3]?.startsWith('luaeval'))
    assert.equal(rpcCall.length, 2)
    const b64Match = rpcCall[1].args[3].match(/"([A-Za-z0-9+/=]+)"/)
    assert.ok(b64Match)
    const decodedLua = Buffer.from(b64Match[1], 'base64').toString('utf8')
    assert.match(decodedLua, /HEAD/)
    assert.match(decodedLua, /gitsigns/)

    const scRes = await worker.request('orca.openSourceControl')
    assert.deepEqual(scRes, { ok: true })
    assert.deepEqual(host.callsOf('commands.run'), [{ action: 'sidebar.sourceControl.toggle' }])
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('extractJiraKey ignores PR-NNN and non-Jira tokens, and detects Tempo errors', () => {
  assert.equal(extractJiraKey('alice/ENG-162-PR-108-producer-queues'), 'ENG-162')
  assert.equal(extractJiraKey('PR-108-fix-utf-8'), null)
  assert.equal(isTempoTimeEntryError('Transition failed: Tempo requires time entries to be logged before In Review'), true)
  assert.equal(isTempoTimeEntryError('You must log work (worklog) before moving to In Review'), true)
  assert.equal(isTempoTimeEntryError('No time spent recorded on issue'), true)
  assert.equal(isTempoTimeEntryError('Permission denied'), false)
  assert.equal(toolInputMentionsPrCreate({ command: 'gh pr create --fill' }), true)
  assert.equal(toolInputMentionsPrCreate({ command: 'git status' }), false)
  assert.equal(
    extractErrorMessage({
      stdout: JSON.stringify({
        ok: false,
        error: {
          code: 'jira_write_failed',
          message: 'Tempo worklog required before In Review. Jira did not confirm the change. Verify in Jira before retrying.'
        }
      })
    }),
    'Tempo worklog required before In Review.'
  )
})

test('PR post-process transitions Jira to In Review when a new PR links to a worktree', async () => {
  const worktreesBefore = JSON.stringify({
    ok: true,
    result: {
      worktrees: [
        {
          id: 'wt-1',
          path: '/tmp/wt-1',
          displayName: 'eng-144-publish',
          branch: 'refs/heads/alice/ENG-144-publish',
          isArchived: false,
          linkedPR: null,
          linkedItems: [
            {
              provider: 'jira',
              type: 'issue',
              identifier: 'ENG-144',
              jiraIdentifier: 'ENG-144',
              url: 'https://example.atlassian.net/browse/ENG-144'
            }
          ]
        }
      ]
    }
  })
  const worktreesAfter = JSON.stringify({
    ok: true,
    result: {
      worktrees: [
        {
          id: 'wt-1',
          path: '/tmp/wt-1',
          displayName: 'eng-144-publish',
          branch: 'refs/heads/alice/ENG-144-publish',
          isArchived: false,
          linkedPR: 205,
          linkedItems: [
            {
              provider: 'jira',
              type: 'issue',
              identifier: 'ENG-144',
              jiraIdentifier: 'ENG-144',
              url: 'https://example.atlassian.net/browse/ENG-144'
            },
            {
              provider: 'github',
              type: 'pr',
              number: 205,
              url: 'https://github.com/acme/repo/pull/205'
            }
          ]
        }
      ]
    }
  })

  assert.equal(parseOrcaWorktrees(worktreesAfter)[0]?.prNumber, 205)

  let prLinked = false
  const calls: string[][] = []
  const host = mockHost({
    capabilities: ['storage:own', 'workspace:read', 'workspace:write', 'terminal:send', 'notifications:show'],
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        prPollMs: 60_000,
        execCmd: async (_cmd, args) => {
          calls.push(args)
          if (args[0] === 'worktree' && args[1] === 'list') {
            return { stdout: prLinked ? worktreesAfter : worktreesBefore, stderr: '' }
          }
          if (args[0] === 'jira' && args[1] === 'issue') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  url: 'https://example.atlassian.net/browse/ENG-144',
                  status: { name: 'In Progress', categoryKey: 'indeterminate' }
                }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'jira' && args[1] === 'status' && args[2] === 'set') {
            return { stdout: JSON.stringify({ ok: true, result: { ok: true } }), stderr: '' }
          }
          return { stdout: '', stderr: '' }
        }
      }),
      deactivate
    },
    { host }
  )

  // Wait for initial seed poll to finish.
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls.some((a) => a[0] === 'jira' && a[1] === 'status'), false)

  // Now link PR #205 and trigger a workspace.changed poll.
  prLinked = true
  await worker.emit('workspace.changed', { context: null })
  await new Promise((r) => setTimeout(r, 30))

  const statusSet = calls.find((a) => a[0] === 'jira' && a[1] === 'status' && a[2] === 'set')
  assert.deepEqual(statusSet, ['jira', 'status', 'set', 'ENG-144', '--to', 'In Review', '--json'])
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('PR post-process alerts cleanly instead of throwing when Tempo blocks In Review, and clears on retry', async () => {
  let tempoLogged = false
  const worktreesWithPr = JSON.stringify({
    ok: true,
    result: {
      worktrees: [
        {
          id: 'wt-2',
          path: '/tmp/wt-2',
          displayName: 'eng-188-auth',
          branch: 'refs/heads/feat/ENG-188-auth',
          isArchived: false,
          linkedPR: 301,
          linkedItems: [
            {
              provider: 'jira',
              type: 'issue',
              identifier: 'ENG-188',
              jiraIdentifier: 'ENG-188',
              url: 'https://example.atlassian.net/browse/ENG-188'
            },
            {
              provider: 'github',
              type: 'pr',
              number: 301,
              url: 'https://github.com/acme/repo/pull/301'
            }
          ]
        }
      ]
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'workspace:read', 'workspace:write', 'terminal:send', 'notifications:show'],
    storage: {
      'jira.prSeen': { __seeded: '1' }
    },
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        prPollMs: 60_000,
        now: () => 1000,
        execCmd: async (_cmd, args) => {
          if (args[0] === 'worktree' && args[1] === 'list') {
            return { stdout: worktreesWithPr, stderr: '' }
          }
          if (args[0] === 'jira' && args[1] === 'issue') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  url: 'https://example.atlassian.net/browse/ENG-188',
                  status: { name: 'In Progress', categoryKey: 'indeterminate' }
                }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'jira' && args[1] === 'status' && args[2] === 'set') {
            if (!tempoLogged) {
              const err = new Error('Command failed') as Error & { stdout?: string }
              err.stdout = JSON.stringify({
                ok: false,
                error: {
                  code: 'jira_write_failed',
                  message: 'Tempo: At least one time entry is required before moving to In Review. Jira did not confirm the change. Verify in Jira before retrying.'
                }
              })
              throw err
            }
            return { stdout: JSON.stringify({ ok: true, result: { ok: true } }), stderr: '' }
          }
          return { stdout: '', stderr: '' }
        }
      }),
      deactivate
    },
    { host }
  )

  await new Promise((r) => setTimeout(r, 30))

  // Alert should be recorded, notified, and pushed to status bar.
  const alertsRes = await worker.request('jira.alerts')
  assert.equal(alertsRes.alerts.length, 1)
  assert.equal(alertsRes.alerts[0]?.jiraKey, 'ENG-188')
  assert.equal(alertsRes.alerts[0]?.kind, 'tempo_time_required')

  const notifications = host.callsOf('notifications.show') as Array<{ title: string; body?: string }>
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].title, /Log Tempo time/)

  const statusUpdates = host.callsOf('statusBar.update') as Array<{ visible?: boolean; text?: string }>
  assert.ok(statusUpdates.some((u) => u.visible === true && u.text?.includes('ENG-188: Log Tempo')))

  // After user logs Tempo time, retrying succeeds and clears the alert + hides status bar.
  tempoLogged = true
  const retryRes = await worker.request('jira.moveInReview', { jiraKey: 'ENG-188' })
  assert.equal(retryRes.ok, true)
  assert.equal(retryRes.status, 'In Review')

  const afterAlerts = await worker.request('jira.alerts')
  assert.equal(afterAlerts.alerts.length, 0)
  const latestStatusUpdates = host.callsOf('statusBar.update') as Array<{ visible?: boolean; text?: string }>
  assert.equal(latestStatusUpdates[latestStatusUpdates.length - 1]?.visible, false)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('new local git project without worktreeBasePath triggers agent-independent reminder and 1-click apply', async () => {
  assert.equal(siblingWorktreeBasePath('/tmp/my-repo/'), '/tmp/my-repo.worktrees')

  const setupsBefore = JSON.stringify({
    ok: true,
    result: {
      setups: [
        {
          id: 'setup-1',
          repoId: 'repo-1',
          hostId: 'local',
          kind: 'git',
          displayName: 'existing-repo',
          path: '/tmp/existing-repo',
          worktreeBasePath: '/tmp/existing-repo.worktrees'
        }
      ]
    }
  })

  const setupsAfter = JSON.stringify({
    ok: true,
    result: {
      setups: [
        {
          id: 'setup-1',
          repoId: 'repo-1',
          hostId: 'local',
          kind: 'git',
          displayName: 'existing-repo',
          path: '/tmp/existing-repo',
          worktreeBasePath: '/tmp/existing-repo.worktrees'
        },
        {
          id: 'setup-2',
          repoId: 'repo-2',
          hostId: 'local',
          kind: 'git',
          displayName: 'brand-new-repo',
          path: '/tmp/brand-new-repo'
        },
        {
          id: 'folder-1',
          repoId: 'folder-1',
          hostId: 'local',
          kind: 'folder',
          displayName: 'notes',
          path: '/tmp/notes'
        }
      ]
    }
  })

  assert.equal(parseLocalGitSetups(setupsAfter).length, 2)

  let addedNewProject = false
  const cliCalls: string[][] = []
  const host = mockHost({
    capabilities: ['storage:own', 'workspace:read', 'workspace:write', 'terminal:send', 'notifications:show'],
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        prPollMs: 60_000,
        now: () => 2000,
        execCmd: async (_cmd, args) => {
          cliCalls.push(args)
          if (args[0] === 'project' && args[1] === 'setups') {
            return { stdout: addedNewProject ? setupsAfter : setupsBefore, stderr: '' }
          }
          if (args[0] === 'repo' && args[1] === 'set') {
            return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
          }
          if (args[0] === 'project' && args[1] === 'setup-update') {
            return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
          }
          return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
        }
      }),
      deactivate
    },
    { host }
  )

  // Initial seed should not create any reminders.
  await new Promise((r) => setTimeout(r, 25))
  assert.deepEqual((await worker.request('projects.reminders')).reminders, [])

  // Add brand-new-repo and trigger poll via workspace.changed.
  addedNewProject = true
  await worker.emit('workspace.changed', { context: null })
  await new Promise((r) => setTimeout(r, 30))

  const { reminders } = await worker.request('projects.reminders')
  assert.equal(reminders.length, 1)
  assert.equal(reminders[0]?.displayName, 'brand-new-repo')
  assert.equal(reminders[0]?.suggestedBasePath, '/tmp/brand-new-repo.worktrees')

  const notifications = host.callsOf('notifications.show') as Array<{ title: string }>
  assert.ok(notifications.some((n) => n.title.includes('brand-new-repo')))

  const statusUpdates = host.callsOf('statusBar.update') as Array<{ id: string; visible?: boolean; text?: string }>
  assert.ok(
    statusUpdates.some(
      (u) => u.id === 'project-worktree-reminder' && u.visible === true && u.text?.includes('brand-new-repo')
    )
  )

  // Apply via panel request -> configures visibility + sibling .worktrees and clears reminder.
  const applyRes = await worker.request('projects.applyWorktreeBasePath', { setupId: 'setup-2' })
  assert.equal(applyRes.ok, true)
  assert.deepEqual(applyRes.applied, ['brand-new-repo'])
  assert.ok(
    cliCalls.some(
      (a) => a[0] === 'repo' && a[1] === 'set' && a.includes('id:repo-2') && a.includes('show')
    )
  )
  assert.ok(
    cliCalls.some(
      (a) =>
        a[0] === 'project' &&
        a[1] === 'setup-update' &&
        a.includes('setup-2') &&
        a.includes('/tmp/brand-new-repo.worktrees')
    )
  )
  assert.deepEqual((await worker.request('projects.reminders')).reminders, [])
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('parseGitNumstatZ, parseGitNameStatusZ, and buildCompactFileTree match Orca Source Control grouping', () => {
  const numstat = [
    '6\t0\tdocs/specs/ASSUMPTIONS.md',
    '11\t9\tdocs/specs/REQUIREMENTS.md',
    '-\t-\tdocs/specs/REQUIREMENTS.pdf',
    ''
  ].join('\0')
  assert.deepEqual(parseGitNumstatZ(numstat), {
    'docs/specs/ASSUMPTIONS.md': { additions: 6, deletions: 0 },
    'docs/specs/REQUIREMENTS.md': { additions: 11, deletions: 9 },
    'docs/specs/REQUIREMENTS.pdf': { additions: 0, deletions: 0 }
  })

  const nameStatus = [
    'A',
    'docs/references/best-practices.md',
    'M',
    'docs/specs/a.md',
    ''
  ].join('\0')
  const committed = parseGitNameStatusZ(nameStatus)
  assert.equal(committed.length, 2)
  assert.equal(committed[0]?.status, 'A')
  assert.equal(committed[0]?.section, 'committed')

  // Single-child directory chain compacts to docs/specs (count 2).
  const compact = buildCompactFileTree([
    { relPath: 'docs/specs/b.md', status: 'M', section: 'unstaged', additions: 11, deletions: 9 },
    { relPath: 'docs/specs/a.docx', status: 'U', section: 'untracked' }
  ])
  assert.equal(compact.length, 1)
  assert.equal(compact[0]?.kind, 'folder')
  if (compact[0]?.kind === 'folder') {
    assert.equal(compact[0].label, 'docs/specs')
    assert.equal(compact[0].fileCount, 2)
    assert.equal(compact[0].children[0]?.kind === 'file' ? compact[0].children[0].name : '', 'a.docx')
  }

  // Branching directory stays uncompacted: docs (2) -> InventoryConsolidation (1) + references (1).
  const branched = buildCompactFileTree(committed)
  assert.equal(branched.length, 1)
  if (branched[0]?.kind === 'folder') {
    assert.equal(branched[0].label, 'docs')
    assert.equal(branched[0].fileCount, 2)
    assert.equal(branched[0].children.length, 2)
  }
})

test('parseRgJsonLines groups content matches by file with line and column', () => {
  const raw = [
    JSON.stringify({
      type: 'match',
      data: {
        path: { text: './src/worker.ts' },
        lines: { text: '  const foo = 42\n' },
        line_number: 18,
        submatches: [{ start: 8, end: 11 }]
      }
    }),
    JSON.stringify({
      type: 'match',
      data: {
        path: { text: './src/worker.ts' },
        lines: { text: '  return foo\n' },
        line_number: 25,
        submatches: [{ start: 9, end: 12 }]
      }
    }),
    JSON.stringify({ type: 'end', data: {} })
  ].join('\n')

  const parsed = parseRgJsonLines(raw)
  assert.equal(parsed.totalMatches, 2)
  assert.equal(parsed.truncated, false)
  assert.deepEqual(parsed.files, [
    {
      relPath: 'src/worker.ts',
      matches: [
        { line: 18, col: 8, text: '  const foo = 42' },
        { line: 25, col: 9, text: '  return foo' }
      ]
    }
  ])
})
