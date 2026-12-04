import { fileURLToPath } from 'node:url'
import pug from 'pug'
import { expect, it } from 'vitest'
import expressLocals from '../../../../app/src/infrastructure/ExpressLocals.mjs'

const languagePicker = fileURLToPath(
  new URL('../../../../app/views/layout/language-picker.pug', import.meta.url)
)
const languageOrigin = 'https://language.example'

it('keeps provider callback credentials out of language-picker links', async function () {
  const middleware = []
  const webRouter = { use: handler => middleware.push(handler) }
  const apiRouter = { use() {} }
  await expressLocals(webRouter, apiRouter, apiRouter)

  for (const [path, query, expectedQuery] of [
    ['/USER/GITHUB-SYNC/OAUTH2/CALLBACK/', '?code=SYNTHETIC_CODE', ''],
    ['/user/zotero/oauth/callback', '?oauth_verifier=SYNTHETIC_VERIFIER', ''],
    ['/project', '?filter=archived', '?filter=archived'],
  ]) {
    const req = {
      originalUrl: path + query,
      headers: { host: 'web.example' },
      session: {},
      i18n: { translate: key => key },
    }
    const res = { locals: {} }
    for (const handler of middleware) {
      handler(req, res, error => {
        if (error) throw error
      })
      if (res.locals.currentUrlWithQueryParams) break
    }
    const html = pug.renderFile(languagePicker, {
      ...res.locals,
      currentLngCode: 'en',
      settings: {
        translatedLanguages: { en: 'English' },
        i18n: { subdomainLang: { en: { lngCode: 'en', url: languageOrigin } } },
      },
    })
    expect(html).toContain(`href="${languageOrigin}${path}${expectedQuery}"`)
    if (!expectedQuery) expect(html).not.toContain('SYNTHETIC_')
  }
})
