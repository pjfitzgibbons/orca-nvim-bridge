// Pure helpers for PR post-process Jira "In Review" transitions and Tempo time-entry alert detection.

export const JIRA_IN_REVIEW_STATUS = 'In Review'

export function parseJiraBrowseBase(stdout: string): string | null {
  const trimmed = stdout.trim()
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return null
  const sites = Array.isArray(parsed.result.sites) ? parsed.result.sites.filter(isRecord) : []
  if (sites.length === 0) return null
  const preferredId = nonEmptyString(parsed.result.selectedSiteId)
    ? parsed.result.selectedSiteId
    : nonEmptyString(parsed.result.activeSiteId)
      ? parsed.result.activeSiteId
      : null
  const chosen = (preferredId ? sites.find((s) => s.id === preferredId) : null) ?? sites[0]
  const siteUrl = chosen && nonEmptyString(chosen.siteUrl) ? chosen.siteUrl.trim().replace(/\/+$/, '') : null
  return siteUrl ? `${siteUrl}/browse/` : null
}

const JIRA_KEY_GLOBAL = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/gi
const NON_JIRA_PREFIXES = new Set([
  'PR',
  'UTF',
  'ISO',
  'ADR',
  'SHA',
  'HTTP',
  'TLS',
  'SSL',
  'AWS',
  'RFC',
  'CVE',
  'NODE',
  'V'
])

const TEMPO_TIME_PATTERN =
  /tempo|work\s*log|time\s*entr|time\s*spent|time\s*track|timetracking|log\s+(?:your\s+)?(?:time|work)|logged\s+(?:time|hours|work)|(?:no|missing|without|require[ds]?)\s+[^.\n]{0,30}(?:time|worklog|work\s*log|hours|tempo)|hours\s+logged|spent\s+time/i

export type TrackedWorktree = {
  id: string
  path: string
  displayName: string
  branch: string
  isArchived: boolean
  prKey: string | null
  prNumber: number | null
  prUrl: string | null
  jiraKey: string | null
  jiraUrl: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

export function extractJiraKey(input: string): string | null {
  if (!input) return null
  for (const match of input.matchAll(JIRA_KEY_GLOBAL)) {
    const candidate = match[1]?.toUpperCase()
    if (!candidate) continue
    const prefix = candidate.split('-')[0] ?? ''
    if (NON_JIRA_PREFIXES.has(prefix)) continue
    return candidate
  }
  return null
}

export function parseOrcaWorktrees(stdout: string, jiraBrowseBase: string | null = null): TrackedWorktree[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return []
  const list = parsed.result.worktrees
  if (!Array.isArray(list)) return []

  const results: TrackedWorktree[] = []
  for (const row of list) {
    if (!isRecord(row) || !nonEmptyString(row.id)) continue
    const displayName = nonEmptyString(row.displayName) ? row.displayName : ''
    const rawBranch = nonEmptyString(row.branch) ? row.branch : ''
    const branch = rawBranch.replace(/^refs\/heads\//, '')
    const wtPath = nonEmptyString(row.path) ? row.path : ''
    const isArchived = row.isArchived === true
    const items = Array.isArray(row.linkedItems) ? row.linkedItems.filter(isRecord) : []

    // Linked PR: prefer linkedItems PR (has URL & provider), fallback to numeric linkedPR.
    let prKey: string | null = null
    let prNumber: number | null = null
    let prUrl: string | null = null

    const prItem = items.find((item) => item.type === 'pr' || item.type === 'mr')
    if (prItem) {
      const provider = nonEmptyString(prItem.provider) ? prItem.provider : 'pr'
      const num = typeof prItem.number === 'number' && Number.isInteger(prItem.number) && prItem.number > 0 ? prItem.number : null
      const url = nonEmptyString(prItem.url) ? prItem.url : null
      prNumber = num
      prUrl = url
      prKey = url ?? (num !== null ? `${provider}:${num}` : null)
    } else if (typeof row.linkedPR === 'number' && Number.isInteger(row.linkedPR) && row.linkedPR > 0) {
      prNumber = row.linkedPR
      prKey = `pr:${row.linkedPR}`
    }

    // Linked Jira issue: prefer linkedItems Jira entry, fallback to branch / displayName.
    let jiraKey: string | null = null
    let jiraUrl: string | null = null

    const jiraItem = items.find((item) => item.provider === 'jira' || nonEmptyString(item.jiraIdentifier))
    if (jiraItem) {
      const rawKey = nonEmptyString(jiraItem.jiraIdentifier)
        ? jiraItem.jiraIdentifier
        : nonEmptyString(jiraItem.identifier)
          ? jiraItem.identifier
          : null
      if (rawKey) {
        jiraKey = rawKey.trim().toUpperCase()
        jiraUrl = nonEmptyString(jiraItem.url)
          ? jiraItem.url
          : jiraBrowseBase
            ? `${jiraBrowseBase}${jiraKey}`
            : null
      }
    }

    if (!jiraKey) {
      jiraKey = extractJiraKey(branch) ?? extractJiraKey(displayName)
      if (jiraKey && jiraBrowseBase) jiraUrl = `${jiraBrowseBase}${jiraKey}`
    }

    results.push({
      id: row.id,
      path: wtPath,
      displayName,
      branch,
      isArchived,
      prKey,
      prNumber,
      prUrl,
      jiraKey,
      jiraUrl
    })
  }

  return results
}

export function parseJiraIssueStatus(
  stdout: string
): { statusName: string; categoryKey: string; url: string | null } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return null
  const status = parsed.result.status
  if (!isRecord(status) || !nonEmptyString(status.name)) return null
  return {
    statusName: status.name.trim(),
    categoryKey: nonEmptyString(status.categoryKey) ? status.categoryKey.trim().toLowerCase() : '',
    url: nonEmptyString(parsed.result.url) ? parsed.result.url : null
  }
}

export function parseOrcaJsonError(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Orca CLI may prefix stderr/stdout lines before JSON; locate the JSON object.
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  try {
    const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
    if (isRecord(parsed) && parsed.ok === false) {
      if (isRecord(parsed.error) && nonEmptyString(parsed.error.message)) {
        return cleanJiraErrorMessage(parsed.error.message)
      }
      if (nonEmptyString(parsed.error)) {
        return cleanJiraErrorMessage(parsed.error)
      }
      if (nonEmptyString(parsed.message)) {
        return cleanJiraErrorMessage(parsed.message)
      }
    }
  } catch {
    return null
  }
  return null
}

function cleanJiraErrorMessage(message: string): string {
  return message
    .replace(/\s*Jira did not confirm the change\. Verify in Jira before retrying\.?\s*$/i, '')
    .trim()
}

export function extractErrorMessage(err: unknown): string {
  if (isRecord(err)) {
    for (const field of ['stdout', 'stderr'] as const) {
      const text = typeof err[field] === 'string' ? err[field] : ''
      const jsonErr = parseOrcaJsonError(text)
      if (jsonErr) return jsonErr
    }
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    if (stderr) {
      const lines = stderr
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.includes('Operation not permitted'))
      if (lines[0]) return cleanJiraErrorMessage(lines[0])
    }
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : ''
    if (stdout) return cleanJiraErrorMessage(stdout.split(/\r?\n/)[0] ?? stdout)
  }
  const raw = err instanceof Error ? err.message : String(err)
  const jsonErr = parseOrcaJsonError(raw)
  if (jsonErr) return jsonErr
  return cleanJiraErrorMessage(raw)
}

export function isTempoTimeEntryError(message: string): boolean {
  return TEMPO_TIME_PATTERN.test(message)
}

export function toolInputMentionsPrCreate(input: unknown): boolean {
  if (!input) return false
  const text = typeof input === 'string' ? input : JSON.stringify(input)
  return /\bgh\s+pr\s+create\b/i.test(text)
}
