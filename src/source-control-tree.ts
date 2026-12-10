// Builds Orca-style compacted directory trees from flat GitFileChange arrays.
import type { GitFileChange } from './protocol'

export type FolderNode = {
  kind: 'folder'
  key: string
  label: string
  fileCount: number
  children: TreeNode[]
}

export type FileNode = {
  kind: 'file'
  key: string
  name: string
  dir: string
  item: GitFileChange
}

export type TreeNode = FolderNode | FileNode

type MutableDir = {
  name: string
  path: string
  dirs: Map<string, MutableDir>
  files: GitFileChange[]
}

function createDir(name: string, path: string): MutableDir {
  return { name, path, dirs: new Map(), files: [] }
}

function finalizeDir(dir: MutableDir): FolderNode {
  // Compact single-child directory chains (e.g. docs + InventoryConsolidation -> docs/InventoryConsolidation).
  let current = dir
  const labelParts = [dir.name]
  while (current.files.length === 0 && current.dirs.size === 1) {
    const onlyChild = current.dirs.values().next().value as MutableDir
    labelParts.push(onlyChild.name)
    current = onlyChild
  }

  const childFolders = [...current.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    .map(finalizeDir)

  const childFiles: FileNode[] = [...current.files]
    .sort((a, b) => {
      const aName = a.relPath.slice(a.relPath.lastIndexOf('/') + 1)
      const bName = b.relPath.slice(b.relPath.lastIndexOf('/') + 1)
      return aName.localeCompare(bName, undefined, { sensitivity: 'base' })
    })
    .map((item) => {
      const idx = item.relPath.lastIndexOf('/')
      return {
        kind: 'file',
        key: `${item.section}:${item.relPath}`,
        name: idx === -1 ? item.relPath : item.relPath.slice(idx + 1),
        dir: idx === -1 ? '' : item.relPath.slice(0, idx),
        item
      }
    })

  const fileCount =
    childFiles.length + childFolders.reduce((sum, folder) => sum + folder.fileCount, 0)

  return {
    kind: 'folder',
    key: current.path,
    label: labelParts.join('/'),
    fileCount,
    children: [...childFolders, ...childFiles]
  }
}

export function buildCompactFileTree(items: readonly GitFileChange[]): TreeNode[] {
  const root = createDir('', '')

  for (const item of items) {
    const parts = item.relPath.split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push(item)
      continue
    }
    let cursor = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      let next = cursor.dirs.get(seg)
      if (!next) {
        const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg
        next = createDir(seg, nextPath)
        cursor.dirs.set(seg, next)
      }
      cursor = next
    }
    cursor.files.push(item)
  }

  const folders = [...root.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    .map(finalizeDir)

  const rootFiles: FileNode[] = [...root.files]
    .sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' }))
    .map((item) => ({
      kind: 'file',
      key: `${item.section}:${item.relPath}`,
      name: item.relPath,
      dir: '',
      item
    }))

  return [...folders, ...rootFiles]
}

export function formatSignedCount(value: number, sign: '+' | '-'): string {
  return `${sign}${value.toLocaleString('en-US')}`
}
