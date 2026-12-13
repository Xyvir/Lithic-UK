# Plugin Library

Lithic's plugins are also published as a TiddlyWiki plugin library.

1. Drag [plugin-store-carrier-wiki.html](https://lithic.uk/library/plugin-store-carrier-wiki.html) into your wiki.
2. Open Control Panel, then Plugins, then Get more plugins.
3. Install any plugin you want.

The full library is at [lithic.uk/library](https://lithic.uk/library/).

* **It is built from the same sources as the wiki.** `npm run build:library` writes `library/` from `wiki/local-plugins/`. The release run rebuilds it on every production build, so it arrives in the same review pull request as the wiki.
* **Only Lithic's own plugins are listed.** Third-party plugins are fetched from their own hosts at build time, so they are not bundled into the library.

## Optional plugins

A plugin can live in the library without being part of the shipped wiki. The build already
supports this: `build-library.mjs` publishes every folder in `wiki/local-plugins/`, and it carries
a local plugin that no `*-tiddlywiki.info` lists. So an optional plugin is a normal local plugin
whose name is simply absent from `dev-`, `pre-` and `prod-tiddlywiki.info`.

Optional plugins that ship a whole application are baked by their own manifest, `store.yml`, and
`scripts/vendor-store-plugin.mjs`:

* `npm run vendor:store` fetches each entry's release asset, expands the archive, checks it, and
  writes one `.tid` holding every file as JSON.
* `npm run vendor:store:check` is the offline gate: a hand-edited or stale `.tid` fails there.
* An archive that loads from another host, or that splits its JavaScript into chunks a frame
  cannot fetch, is refused at that step, because it could not work offline.

Two rules govern what goes in `store.yml`:

1. **The archive must be self-contained.** No CDN links, no code-split chunks. The plugin inlines
   every script, stylesheet, font and image into one document, so the app runs over `file://`.
2. **The licence travels with it.** An entry may name a licence file, which is fetched from the
   same tag and published as its own tiddler.

A heavy plugin can also set `"carrier": false` in its `plugin.info`. It still reaches the library
table, but the store's carrier page no longer installs it, so the page a reader drags into their
wiki stays small.
