import { beforeEach, describe, expect, it } from 'vitest'
import {
  getInitialOverlopeAppearance,
  getOverallThemeOptions,
} from '../../../../shared/overall-themes.mjs'
const modulePath = '../../../../app/src/Features/Project/UserSettingsHelper.mjs'

describe('UserSettingsHelper', function () {
  beforeEach(async function (ctx) {
    ctx.req = { query: {} }
    ctx.res = {}
    ctx.UserSettingsHelper = (await import(modulePath)).default
  })

  describe('editor font family', function () {
    it('defaults an unset preference to Source Code Pro', async function (ctx) {
      const user = { ace: {}, signUpDate: new Date('2026-03-16T00:00:00Z') }
      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.fontFamily).toBe('sourcecodepro')
    })

    for (const fontFamily of [
      'lucida',
      'monaco',
      'opendyslexicmono',
      'sourcecodepro',
    ]) {
      it(`preserves the explicitly selected ${fontFamily} preference`, async function (ctx) {
        const user = {
          ace: { fontFamily },
          signUpDate: new Date('2022-01-01'),
        }
        const settings = await ctx.UserSettingsHelper.buildUserSettings(
          ctx.req,
          ctx.res,
          user
        )

        expect(settings.fontFamily).toBe(fontFamily)
      })
    }
  })

  describe('overall theme', function () {
    it('should return the overall theme if set', async function (ctx) {
      const user = {
        ace: {
          overallTheme: 'light',
        },
        signUpDate: new Date('2022-01-01'),
      }

      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.overallTheme).toBe('light')
    })

    it('should return system for new users with no overall theme set', async function (ctx) {
      const user = {
        ace: {},
        signUpDate: new Date('2026-03-16T00:00:00Z'),
      }

      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.overallTheme).toBe('system')
    })

    it('should return dark for old users with no overall theme set', async function (ctx) {
      const user = {
        ace: {},
        signUpDate: new Date('2025-02-15T00:00:00Z'),
      }

      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.overallTheme).toBe('')
    })
  })

  describe('OverLOPE appearance', function () {
    it('offers all 11 palettes and a system preference', function () {
      expect(getOverallThemeOptions(true).map(option => option.name)).toEqual([
        'LOPE Light',
        'LOPE Dark',
        'Warm Paper',
        'High Contrast',
        'Dracula',
        'Catppuccin Latte',
        'Catppuccin Frappé',
        'Catppuccin Macchiato',
        'Catppuccin Mocha',
        'Nord',
        'Gruvbox Dark',
        'System',
      ])
      expect(getOverallThemeOptions(false).map(option => option.val)).toEqual([
        '',
        'light-',
        'system',
      ])
    })

    it.each([
      [undefined, 'light-', 'light'],
      ['', '', 'dark'],
      ['light-', 'light-', 'light'],
      ['system', 'system', 'system'],
      ['catppuccin-latte', 'catppuccin-latte', 'light'],
      ['dracula', 'dracula', 'dark'],
      ['constructor', 'light-', 'light'],
    ])(
      'uses saved preference %s as %s',
      async function (preference, expected, scheme) {
        const { default: helper } = await import(modulePath)
        const { overallTheme } = await helper.buildUserSettings(
          {},
          { locals: { isOverlope: true } },
          { ace: { overallTheme: preference } }
        )
        expect(overallTheme).toBe(expected)
        expect(helper.getInitialTheme(overallTheme)).toBe(scheme)
        expect(getInitialOverlopeAppearance(overallTheme).scheme).toBe(scheme)
      }
    )

    it('provides both system palettes to the server-rendered page', function () {
      const { style } = getInitialOverlopeAppearance('system')
      expect(style['--overlope-base-paper']).toBe('#f8f8f7')
      expect(style['--overlope-system-dark-paper']).toBe('#212121')
    })
  })

  describe('reference provider settings', function () {
    it('should drop the _id from group entries', async function (ctx) {
      const user = {
        ace: {
          zotero: {
            enabled: true,
            disablePersonalLibrary: false,
            groups: [{ _id: 'abc123', id: '123' }],
          },
        },
        signUpDate: new Date('2022-01-01'),
      }

      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.zotero).toEqual({
        enabled: true,
        disablePersonalLibrary: false,
        groups: [{ id: '123' }],
      })
    })

    it('should leave unset providers undefined', async function (ctx) {
      const user = { ace: {}, signUpDate: new Date('2022-01-01') }

      const settings = await ctx.UserSettingsHelper.buildUserSettings(
        ctx.req,
        ctx.res,
        user
      )

      expect(settings.zotero).toBeUndefined()
    })
  })
})
