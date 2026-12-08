import { screen, within, render } from '@testing-library/react'
import { expect } from 'chai'
import fetchMock from 'fetch-mock'
import { SettingsModalProvider } from '@/features/ide-settings/context/settings-modal-context'
import { EditorProviders } from '../../../helpers/editor-providers'
import FontFamilySetting from '@/features/ide-settings/components/appearance-settings/font-family-setting'
import userEvent from '@testing-library/user-event'
import { fontFamilies } from '@/shared/utils/styles'

const options = [
  {
    label: 'Source Code Pro',
    value: 'sourcecodepro',
  },
  {
    label: 'Monaco / Menlo / Consolas',
    value: 'monaco',
  },
  {
    label: 'Lucida / Source Code Pro',
    value: 'lucida',
  },
  {
    label: 'OpenDyslexic Mono',
    value: 'opendyslexicmono',
  },
]

describe('<FontFamilySetting />', function () {
  afterEach(function () {
    fetchMock.removeRoutes().clearHistory()
  })

  it('uses the bundled font first without changing existing preferences', function () {
    expect(fontFamilies).to.have.property('sourcecodepro')
    const stack = Object.entries(fontFamilies).find(
      ([name]) => name === 'sourcecodepro'
    )?.[1]
    expect(stack?.[0]).to.equal('Source Code Pro')
    expect(stack).to.include('Noto Sans Mono CJK TC')
    expect(stack?.at(-1)).to.equal('monospace')
    expect(fontFamilies.lucida).to.deep.equal([
      'Lucida Console',
      'Source Code Pro',
      'monospace',
    ])
    expect(fontFamilies.monaco).to.deep.equal([
      'Monaco',
      'Menlo',
      'Ubuntu Mono',
      'Consolas',
      'monospace',
    ])
    expect(fontFamilies.opendyslexicmono).to.deep.equal([
      'OpenDyslexic Mono',
      'monospace',
    ])
  })

  it('each option is shown and can be selected', async function () {
    render(
      <EditorProviders>
        <SettingsModalProvider>
          <FontFamilySetting />
        </SettingsModalProvider>
      </EditorProviders>
    )

    const saveSettingsMock = fetchMock.post(
      'express:/user/settings',
      {
        status: 200,
      },
      { delay: 0 }
    )

    const select =
      screen.getByLabelText<HTMLSelectElement>('Editor font family')
    expect(select.value).to.equal('sourcecodepro')

    // Reverse order so we test changing to each option
    for (const option of options.reverse()) {
      const optionElement = within(select).getByText(option.label)
      expect(optionElement.getAttribute('value')).to.equal(option.value)
      await userEvent.selectOptions(select, [optionElement])

      expect(
        saveSettingsMock.callHistory.called('/user/settings', {
          body: { fontFamily: option.value },
        })
      ).to.be.true
    }
  })
})
