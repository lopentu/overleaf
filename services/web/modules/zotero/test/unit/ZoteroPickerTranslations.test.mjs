// @ts-check
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const translationsLoader = require('../../../../frontend/translations-loader.js')

/** @param {'en' | 'fr'} locale */
function bundleLocale(locale) {
  return /** @type {Promise<Record<string, string>>} */ (
    new Promise((resolve, reject) => {
      translationsLoader.call({
        resourcePath: fileURLToPath(
          new URL(`../../../../locales/${locale}.json`, import.meta.url)
        ),
        addDependency() {},
        async:
          () =>
          (
            /** @type {Error | null} */ error,
            /** @type {string} */ translations
          ) => {
            if (error) {
              reject(error)
            } else {
              resolve(JSON.parse(translations))
            }
          },
      })
    })
  )
}

it('emits the Zotero picker labels in English and as a locale fallback', async () => {
  const expected = {
    zotero_picker_project_references: 'Search project references',
    zotero_picker_search: 'Search Zotero',
    zotero_picker_add_reference: 'Add to bibliography and select',
  }
  for (const locale of /** @type {const} */ (['en', 'fr'])) {
    const translations = await bundleLocale(locale)
    for (const [key, label] of Object.entries(expected)) {
      expect(translations[key], `${locale}:${key}`).toBe(label)
    }
  }
})
