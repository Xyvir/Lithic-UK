# Test fixtures

`pdf-import-smoke.pdf` is the small three-page article that `scripts/test-pdf-import-artifact.mjs` drops on a built wiki.

`crawl/` holds a small pinned set of dummy files for the folder-crawl and importer unit tests. Every file is **CC0 1.0** and has its source URL, licence and SHA-256 recorded in `crawl-manifest.json`; the tests check those hashes.

- `loremfile-*` come from [loremfile.dev](https://loremfile.dev/), a synthetic CC0 sample-file catalogue. They cover PDF, DOCX, XLSX, PPTX, RTF, EPUB, EML (plain and with attachments), HTML (including inline CSS and JS), IPYNB, ICS, VCF, Markdown, text, CSV, JSON, XML, SVG, PNG, JPEG and WebP.
- `openpreserve-libreoffice-*` are the CC0 LibreOffice 7 ODF examples from [openpreserve/format-corpus](https://github.com/openpreserve/format-corpus), pinned to commit `76f8bf33f3806b6e161b805a83304d494b70b938`. They cover ODT, ODS and ODP.
- `exceltool-macro-extension.xlsm` is the CC0, macro-free `.xlsm` fixture from [exceltool.io](https://exceltool.io/sample-excel-files), generated from its [manifest](https://exceltool.io/fixtures/manifest.json).

`libredwg/` holds four `Text.dwg` samples from [LibreDWG](https://github.com/LibreDWG/libredwg), pinned to commit `19a639134bc7cacfcf490bdba9b15ce079b96d68`. LibreDWG is licensed GPL-3.0-or-later, and the drawings are used only to test the best-effort DWG plaintext crawl for R2004 and R2010+ formats. Their bytes, hashes and source URLs are recorded under `dwgFixtures` in `crawl-manifest.json`.

`plant3d/` holds two synthetic CC0 1.0 fixtures generated for the Plant 3D crawl tests: `plant3d-sample.dcf` is a small SQLite project database with project, tag, spec and settings tables, a WITHOUT ROWID table and an overflow-page note; `plant3d-sample.pcf` is a plain-text piping component file. Their hashes and byte lengths are recorded under `plant3dFixtures` in `crawl-manifest.json`.

To update or add a fixture, replace the file, update its entry in `crawl-manifest.json`, and run `node --test scripts/test-folder-crawl.mjs` and `node --test scripts/test-pdf-import.mjs`. The Node tests read the real DOCX and EPUB bytes through `scripts/xml-dom-stub.mjs`, a minimal DOMParser stand-in because Node has no browser DOM.
