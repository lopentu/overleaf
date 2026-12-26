import type { overlopePalettes } from '@shared/overlope-palettes.mjs'

type OverlopeTheme = Exclude<keyof typeof overlopePalettes, 'light' | 'dark'>

export type OverallTheme = '' | 'light-' | 'system' | OverlopeTheme

export const fontFamilies = {
  sourcecodepro: [
    'Source Code Pro',
    'Menlo',
    'Consolas',
    'Liberation Mono',
    'Noto Sans Mono CJK TC',
    'Noto Sans Mono CJK SC',
    'Noto Sans Mono CJK JP',
    'Sarasa Mono TC',
    'PingFang TC',
    'Microsoft JhengHei',
    'monospace',
  ],
  monaco: ['Monaco', 'Menlo', 'Ubuntu Mono', 'Consolas', 'monospace'],
  lucida: ['Lucida Console', 'Source Code Pro', 'monospace'],
  opendyslexicmono: ['OpenDyslexic Mono', 'monospace'],
}

export type FontFamily = keyof typeof fontFamilies

export const defaultFontFamily: FontFamily = 'sourcecodepro'

export const lineHeights = {
  compact: 1.33,
  normal: 1.6,
  wide: 2,
}

export type LineHeight = keyof typeof lineHeights

type Options = {
  fontFamily: FontFamily
  fontSize: number
  lineHeight: LineHeight
}

export const userStyles = ({ fontFamily, fontSize, lineHeight }: Options) => ({
  fontFamily: fontFamilies[fontFamily]?.join(','),
  fontSize: `${fontSize}px`,
  lineHeight: lineHeights[lineHeight],
})
