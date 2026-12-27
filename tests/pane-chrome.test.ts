import { assert, test } from 'orca/testing'
import { watchDragEnd } from '../src/panel/drag-watch.ts'
import { pathCrumbs } from '../src/panel/path-crumbs.ts'

const crumbs = (path: string) => pathCrumbs(path).map((c) => [c.label, c.target])

test('the path steps open every parent folder and keep a root of two slashes', () => {
  assert.deepEqual(crumbs('/srv/www'), [['/', '/'], ['srv/', '/srv'], ['www', '/srv/www']])
  assert.deepEqual(crumbs('/'), [['/', '/']])
  assert.deepEqual(crumbs('//server/share/folder'), [
    ['//', '//'],
    ['server/', '//server'],
    ['share/', '//server/share'],
    ['folder', '//server/share/folder']
  ])
  // Three or more slashes mean the ordinary root.
  assert.deepEqual(crumbs('///srv'), [['/', '/'], ['srv', '/srv']])
})

test('a drag that ends outside the pane is noticed, even when only the pointer moves on', () => {
  for (const name of ['dragend', 'drop', 'mousemove']) {
    const view = new EventTarget()
    let ended = 0
    const stop = watchDragEnd(view, () => ended++)
    view.dispatchEvent(new Event('dragover'))
    assert.equal(ended, 0, 'the drag goes on')
    view.dispatchEvent(new Event(name))
    assert.equal(ended, 1, name)
    stop()
    view.dispatchEvent(new Event(name))
    assert.equal(ended, 1, 'no longer watched')
  }
})
