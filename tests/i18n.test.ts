import { assert, test } from 'orca/testing'
import { CATALOGS, createTranslator, resolveLocale, SUPPORTED_LOCALES } from '../src/shared/i18n/index.ts'
import enApp from '../src/shared/i18n/locales/en/app.ts'
import enDialogs from '../src/shared/i18n/locales/en/dialogs.ts'
import enHandoff from '../src/shared/i18n/locales/en/handoff.ts'
import enLink from '../src/shared/i18n/locales/en/link.ts'
import enPanes from '../src/shared/i18n/locales/en/panes.ts'
import enSync from '../src/shared/i18n/locales/en/sync.ts'
import enWorker from '../src/shared/i18n/locales/en/worker.ts'

const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

test('resolveLocale maps Orca UI languages to supported locales', () => {
  assert.equal(resolveLocale('de'), 'de')
  assert.equal(resolveLocale('de-AT'), 'de')
  assert.equal(resolveLocale('es-419'), 'es')
  assert.equal(resolveLocale('pt-BR'), 'pt-BR')
  assert.equal(resolveLocale('pt'), 'pt-BR')
  assert.equal(resolveLocale('pt_PT'), 'pt-BR')
  assert.equal(resolveLocale('en-US'), 'en')
  assert.equal(resolveLocale('fr'), 'en')
  assert.equal(resolveLocale(''), 'en')
  assert.equal(resolveLocale(undefined), 'en')
})

test('every English key lives in its own namespace, so namespaces cannot overwrite each other', () => {
  const namespaces: Record<string, Record<string, string>> = {
    app: enApp,
    dialogs: enDialogs,
    handoff: enHandoff,
    link: enLink,
    panes: enPanes,
    sync: enSync,
    worker: enWorker
  }
  let total = 0
  for (const [ns, messages] of Object.entries(namespaces)) {
    for (const key of Object.keys(messages)) {
      assert.ok(key.startsWith(`${ns}.`), `key "${key}" must start with "${ns}."`)
    }
    total += Object.keys(messages).length
  }
  assert.equal(Object.keys(CATALOGS.en).length, total)
})

test('every locale has exactly the English keys, non-empty, with the same placeholders', () => {
  const enKeys = Object.keys(CATALOGS.en).sort()
  assert.ok(enKeys.length > 0)
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = CATALOGS[locale] as Record<string, string>
    assert.deepEqual(Object.keys(catalog).sort(), enKeys, `${locale}: key set differs from en`)
    for (const key of enKeys) {
      const value = catalog[key]
      assert.ok(typeof value === 'string' && value.trim().length > 0, `${locale}: "${key}" is empty`)
      assert.deepEqual(
        placeholders(value),
        placeholders((CATALOGS.en as Record<string, string>)[key]),
        `${locale}: placeholders of "${key}" differ from en`
      )
    }
  }
})

test('the English catalog contains no Portuguese leftovers', () => {
  for (const [key, value] of Object.entries(CATALOGS.en as Record<string, string>)) {
    assert.ok(!/[ãõçáéíóúâêô]/i.test(value), `en: "${key}" looks non-English: ${value}`)
  }
})

test('translator interpolates params, selects plural forms and falls back to the key', () => {
  const plural = Object.keys(CATALOGS.en).find((k) => k.endsWith('_other'))
  assert.ok(plural, 'expected at least one plural message')
  const base = plural!.slice(0, -'_other'.length)
  for (const locale of SUPPORTED_LOCALES) {
    const t = createTranslator(locale)
    const catalog = CATALOGS[locale] as Record<string, string>
    const one = catalog[`${base}_one`]
    if (one) {
      assert.equal(t(base as never, { count: 1 }), one.replace(/\{(\w+)\}/g, (_m, n) => (n === 'count' ? '1' : `{${n}}`)))
    }
    const many = t(base as never, { count: 7 })
    assert.ok(many.includes('7'), `${locale}: plural "${base}" with count 7 should show the count: ${many}`)
  }
  assert.equal(createTranslator('de')('no.such.key' as never), 'no.such.key')
})
