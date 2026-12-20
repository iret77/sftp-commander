import { assert, test } from 'orca/testing'
import { copyText } from '../src/panel/clipboard.ts'

/** A document just big enough for copyText: records what execCommand('copy') would have copied. */
function fakeDocument(execResult: boolean | 'throw') {
  const children: unknown[] = []
  const copied: string[] = []
  let selected: { value: string } | null = null
  const doc = {
    activeElement: null,
    body: {
      appendChild: (node: unknown) => children.push(node)
    },
    createElement: () => {
      const area = {
        value: '',
        style: { cssText: '' },
        setAttribute: () => {},
        select: () => {
          selected = area
        },
        remove: () => {
          children.splice(children.indexOf(area), 1)
        }
      }
      return area
    },
    execCommand: (command: string) => {
      if (execResult === 'throw') throw new Error('not supported')
      if (command === 'copy' && execResult && selected) copied.push(selected.value)
      return execResult
    }
  }
  return { doc: doc as unknown as Document, copied, children }
}

function fakeClipboard(fails: boolean) {
  const written: string[] = []
  const clipboard = {
    writeText: async (text: string) => {
      if (fails) throw new Error('NotAllowedError: Write permission denied.')
      written.push(text)
    }
  }
  return { clipboard: clipboard as unknown as Clipboard, written }
}

test('copies through execCommand inside the click, without asking the Clipboard API', async () => {
  const { doc, copied, children } = fakeDocument(true)
  const { clipboard, written } = fakeClipboard(true)
  assert.equal(await copyText('/srv/app/config.yml', doc, clipboard), true)
  assert.deepEqual(copied, ['/srv/app/config.yml'])
  assert.deepEqual(written, [])
  assert.equal(children.length, 0)
})

test('falls back to the Clipboard API when execCommand copies nothing', async () => {
  for (const execResult of [false, 'throw'] as const) {
    const { doc, children } = fakeDocument(execResult)
    const { clipboard, written } = fakeClipboard(false)
    assert.equal(await copyText('/home/me/notes.txt', doc, clipboard), true)
    assert.deepEqual(written, ['/home/me/notes.txt'])
    assert.equal(children.length, 0)
  }
})

test('reports failure when neither way reaches the clipboard', async () => {
  const { doc } = fakeDocument(false)
  const { clipboard } = fakeClipboard(true)
  assert.equal(await copyText('/tmp/x', doc, clipboard), false)
  assert.equal(await copyText('/tmp/x', doc, undefined), false)
})
