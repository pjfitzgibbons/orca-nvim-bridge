// Pure helpers for detecting newly added local git projects in Orca and suggesting sibling `.worktrees` paths.

export type LocalGitSetup = {
  setupId: string
  repoId: string
  displayName: string
  path: string
  worktreeBasePath: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

export function siblingWorktreeBasePath(repoPath: string): string {
  const trimmed = repoPath.trim().replace(/[\\/]+$/, '')
  return `${trimmed}.worktrees`
}

export function parseLocalGitSetups(stdout: string): LocalGitSetup[] {
  const trimmed = stdout.trim()
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
  } catch {
    return []
  }

  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return []
  const setups = parsed.result.setups
  if (!Array.isArray(setups)) return []

  const results: LocalGitSetup[] = []
  for (const row of setups) {
    if (!isRecord(row)) continue
    if (row.kind !== 'git' || row.hostId !== 'local') continue
    if (!nonEmptyString(row.id) || !nonEmptyString(row.path)) continue
    const setupId = row.id.trim()
    const repoId = nonEmptyString(row.repoId) ? row.repoId.trim() : setupId
    const repoPath = row.path.trim()
    const displayName = nonEmptyString(row.displayName)
      ? row.displayName.trim()
      : repoPath.split(/[\\/]/).filter(Boolean).pop() ?? setupId
    const worktreeBasePath = nonEmptyString(row.worktreeBasePath) ? row.worktreeBasePath.trim() : null

    results.push({
      setupId,
      repoId,
      displayName,
      path: repoPath,
      worktreeBasePath
    })
  }
  return results
}
