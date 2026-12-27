import { posixBasename } from './file-utils.ts'
import type { BookmarkEntry, Side } from './types.ts'

/**
 * A folder path as bookmarks store and compare it: no trailing slash, except for the root. Everything
 * else stays: a folder name may end in a space, and outside Windows in a backslash.
 */
export function normalizeBookmarkPath(path: string): string {
  const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(path)
  if (windows && /^[A-Za-z]:[\\/]$/.test(path)) return path
  return path.replace(windows ? /[\\/]+$/ : /\/+$/, '') || path.slice(0, 1)
}

/**
 * Whether a bookmark belongs to a host: local bookmarks to this computer, remote ones to the host
 * they were made on. A remote bookmark from before 0.6.0 without a host shows on every remote host.
 */
export function isBookmarkOfHost(entry: BookmarkEntry, side: Side, hostId?: string | null): boolean {
  if (entry.side !== side) return false
  if (side === 'local') return true
  return !entry.hostId || entry.hostId === hostId
}

export function bookmarksOfHost(
  list: readonly BookmarkEntry[],
  side: Side,
  hostId?: string | null
): BookmarkEntry[] {
  return list.filter((entry) => isBookmarkOfHost(entry, side, hostId))
}

export function findBookmark(
  list: readonly BookmarkEntry[],
  side: Side,
  hostId: string | null | undefined,
  path: string
): BookmarkEntry | undefined {
  const wanted = normalizeBookmarkPath(path)
  return list.find(
    (entry) => isBookmarkOfHost(entry, side, hostId) && normalizeBookmarkPath(entry.path) === wanted
  )
}

/** Adds a bookmark unless the host already has one for that folder; returns the bookmark either way. */
export function addBookmark(
  list: readonly BookmarkEntry[],
  input: { side: Side; hostId?: string; path: string; label?: string },
  newId: () => string
): { list: BookmarkEntry[]; entry: BookmarkEntry; added: boolean } {
  const path = normalizeBookmarkPath(input.path)
  const hostId = input.side === 'remote' ? input.hostId : undefined
  const existing = list.find(
    (entry) =>
      entry.side === input.side &&
      (entry.hostId || '') === (hostId || '') &&
      normalizeBookmarkPath(entry.path) === path
  )
  if (existing) return { list: [...list], entry: existing, added: false }
  const entry: BookmarkEntry = {
    id: newId(),
    side: input.side,
    ...(hostId ? { hostId } : {}),
    label: input.label?.trim() || posixBasename(path) || path,
    path
  }
  return { list: [...list, entry], entry, added: true }
}

export function removeBookmark(list: readonly BookmarkEntry[], id: string): BookmarkEntry[] {
  return list.filter((entry) => entry.id !== id)
}
