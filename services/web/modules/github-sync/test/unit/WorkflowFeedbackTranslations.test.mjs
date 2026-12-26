// @ts-check
import { describe, expect, it } from 'vitest'
import translationsLoader from '../../../../frontend/translations-loader.js'

/**
 * @param {string} locale
 * @returns {Promise<Record<string, string>>}
 */
function loadTranslations(locale) {
  return new Promise((resolve, reject) => {
    /**
     * @param {Error | null} error
     * @param {string} result
     */
    function receive(error, result) {
      if (error) reject(error)
      else resolve(JSON.parse(result))
    }
    translationsLoader.call({
      resourcePath: `/locales/${locale}.json`,
      addDependency() {},
      async: () => receive,
    })
  })
}

describe('OverLOPE workflow feedback translations', function () {
  it('includes import recovery, sync recovery and compile timing in the production locale bundle', async function () {
    for (const locale of ['en', 'de']) {
      const bundle = await loadTranslations(locale)
      expect(bundle).to.include({
        github_import_check_projects: 'Check project list',
        github_import_reload_repositories: 'Reload repositories',
        github_import_repositories_unavailable:
          'Could not load your GitHub repositories.',
        github_import_unconfirmed:
          'The import could not be confirmed. Check your project list before trying again.',
        github_sync_check_status: 'Check sync status',
        compile_elapsed_duration: 'Compile in progress (__seconds__ s elapsed)',
        download_last_compiled_pdf: 'Download last compiled PDF',
        recompile_to_include_latest_changes:
          'Recompile to include your latest changes in the PDF.',
        showing_last_compiled_pdf:
          'Showing the last compiled PDF while compilation runs.',
      })
      for (const key of [
        'checking_project_github_status',
        'last_compile_duration',
        'import_to_sharelatex',
      ]) {
        expect(bundle[key], `${locale}/${key}`).to.be.a('string').and.not.be
          .empty
      }
    }
  })
})
