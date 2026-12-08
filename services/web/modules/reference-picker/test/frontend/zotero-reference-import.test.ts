import { expect } from 'chai'
import {
  planZoteroAppend,
  parseZoteroEntry,
  selectBibliography,
  zoteroItems,
  waitForImport,
} from '../../frontend/js/utils/zotero-reference-import'
import type { Folder } from '@ol-types/folder'

const entry =
  '@article{Smith2026, title={A result}, author={Smith}, year={2026}}'
const root: Folder = {
  _id: 'root',
  name: 'root',
  docs: [{ _id: 'first', name: 'main.tex' }],
  fileRefs: [],
  folders: [],
}

describe('direct Zotero reference guards', function () {
  it('adds a single complete BibTeX entry only at the end', function () {
    const imported = parseZoteroEntry(entry)
    const source = '@article{Other, title={Original}}\n'
    const append = planZoteroAppend(source, imported)
    expect(append.from).to.equal(source.length)
    expect(append.to).to.equal(source.length)
    expect(append.insert).to.contain('Smith2026')
  })

  it('refuses malformed or multiple imports and duplicate keys', function () {
    expect(() => parseZoteroEntry(entry + '\n' + entry)).to.throw()
    expect(() =>
      parseZoteroEntry('@article{Smith2026, title={missing}')
    ).to.throw()
    expect(() => planZoteroAppend(entry, parseZoteroEntry(entry))).to.throw()
    expect(() =>
      planZoteroAppend(entry.toLowerCase(), parseZoteroEntry(entry))
    ).to.throw()
  })

  it('chooses the configured editable bibliography, not a linked file', function () {
    const file = { _id: 'bib', name: 'refs.bib' }
    const tree = { ...root, docs: [...root.docs, file] }
    expect(selectBibliography(tree, 'bib')).to.deep.equal({
      id: 'bib',
      name: 'refs.bib',
    })
    expect(() => selectBibliography(tree, 'linked')).to.throw()
  })

  it('offers a new root file when no editable bibliography exists', function () {
    expect(selectBibliography(root)).to.deep.equal({
      id: null,
      name: 'references.bib',
    })
  })

  it('rejects a cancelled import even when its writer resolves later', async function () {
    const deferred = Promise.withResolvers<string>()
    const controller = new AbortController()
    const pending = waitForImport(deferred.promise, controller.signal)
    const failure = expect(pending).to.be.rejectedWith('unconfirmed')
    controller.abort()
    deferred.resolve('late-key')
    await failure
  })

  it('bounds and validates the result schema', function () {
    const item = {
      key: 'ABCD1234',
      title: 'A result',
      creators: 'A. Smith',
      date: '2026',
    }
    expect(zoteroItems([item])).to.deep.equal([item])
    expect(() => zoteroItems([{ ...item, key: '../other' }])).to.throw()
    expect(() => zoteroItems(Array.from({ length: 31 }, () => item))).to.throw()
    expect(() => zoteroItems([item, item])).to.throw()
  })
})
