/** One step of a folder path: its text and the folder it opens. */
export interface PathCrumb {
  label: string
  target: string
}

/**
 * The folder path as steps from the root down. Exactly two leading slashes are a root of their own
 * (POSIX leaves their meaning to the system, e.g. `//server/share`); any other number is `/`.
 */
export function pathCrumbs(path: string): PathCrumb[] {
  const root = /^\/\/(?!\/)/.test(path) ? '//' : path.startsWith('/') ? '/' : ''
  const names = path.split('/').filter(Boolean)
  const crumbs = names.map((name, i) => ({
    label: i === names.length - 1 ? name : `${name}/`,
    target: root + names.slice(0, i + 1).join('/')
  }))
  return root ? [{ label: root, target: root }, ...crumbs] : crumbs
}
