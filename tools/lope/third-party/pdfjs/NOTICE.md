# PDF.js third-party notices

LOPE distributes Mozilla PDF.js 7.0.0 from Mozilla commit
`6e0c4dd108483cdd0c3d5e41a7f2b35054cad1de`. The archive retains the Mozilla
copyright and license texts, including the notices shipped beside the
bundled fonts, color profiles, CMaps and WebAssembly components.

- [PDF.js corresponding source](https://github.com/mozilla/pdf.js/tree/6e0c4dd108483cdd0c3d5e41a7f2b35054cad1de)
- [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)
- [Hellbox corresponding source, Mozilla Public License 2.0](https://github.com/mozilla/hellbox/tree/3285724f617d0cccde8342a6b0a3161c3f582fdf)
- [Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/)

LOPE modifies `src/core/text_extraction.js` to keep the logical order
of adjacent anonymous RTL ActualText spans. The modern and legacy PDF
worker builds contain that change. The archive also adds a legacy
TypeScript declaration that re-exports the package declarations. The
modified worker files and the declaration carry a LOPE notice.

The [LOPE patch](rtl-actual-text-order.patch) applies to the pinned PDF.js
source. Build the generic modern and legacy distributions using the
upstream lockfile and `gulp generic generic-legacy`. Assemble them with
the upstream types, CMaps, ICC profiles, fonts, WebAssembly and associated
license files. Add the following legacy declaration to the archive.

```ts
/** Modified by LOPE. Expose the upstream types from the legacy build. */
export * from '../../types/src/pdf.js'
```

The committed tar is the canonical LOPE build input. Upstream's Gulp
outputs can vary across builds. When updating it, review the upstream
and LOPE changes, recompute the manifest size and SHA-256, and regenerate
Yarn's checksum. Keep the browser checks on the resulting worker bytes.

The copy served with the editor links to the
[LOPE corresponding source and patch](https://github.com/lopentu/overleaf/tree/ext-ce/tools/lope/third-party/pdfjs).
