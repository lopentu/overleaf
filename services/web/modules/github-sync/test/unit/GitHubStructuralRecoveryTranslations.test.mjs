// @ts-check
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** @param {string} relativePath */
function readTranslations(relativePath) {
  /** @type {Record<string, string>} */
  const translations = JSON.parse(
    readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  )
  return translations
}

describe('structural recovery frontend translations', function () {
  it('exports every English structural recovery key to the webpack locale loader', function () {
    const english = readTranslations('../../../../locales/en.json')
    const extracted = readTranslations(
      '../../../../frontend/extracted-translations.json'
    )
    const keys = Object.keys(english).filter(key =>
      key.startsWith('github_sync_structural_recovery_')
    )
    expect(keys).to.include.members([
      'github_sync_structural_recovery_heading',
      'github_sync_structural_recovery_resume_plural',
      'github_sync_structural_recovery_pending',
      'github_sync_structural_recovery_settled',
      'github_sync_structural_recovery_unavailable',
    ])
    for (const key of keys) {
      expect(english[key], key).to.be.a('string').and.not.be.empty
      expect(Object.hasOwn(extracted, key), key).to.equal(true)
    }
  })
})
