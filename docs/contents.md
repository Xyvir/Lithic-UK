# Lithic Documentation

Start with the [README](../README.md) for what Lithic is. These pages cover how it works.

## Getting Started

* [About Lithic](about.md): what it is, what it is for, and where it came from.
* [Self-hosting](../self-host.md): run Lithic on your own server with Docker, LXC or Railway.

## Your Data

* [Storage modes](storage-modes.md): what owns your data on each platform, and what each mode survives.
* [GitHub sync (desktop app)](github-sync.md): back up your folder to a GitHub repository on every save.
* [Restoring an earlier version](restoring-versions.md): recover a wiki from its per-device version history.
* [Restoring the whole instance](restoring-the-instance.md): roll the backup repository back to an earlier commit.
* [Bring your own sync](bring-your-own-sync.md): keep your folder in step across devices with Syncthing or Appa.

## Platforms

* [Linux](desktop-linux.md): the AppImage shim and the WebKitGTK AppImage.
* [macOS](desktop-macos.md): the disk image, the tarball and the Homebrew cask.
* [Android](android.md): the universal APK and its limits.
* [iPhone and iPad](iphone-ipad.md): the Home Screen web app, and why there is no iOS build.

## Instances and Bookmarks

* [Instances](instances.md): bookmarks, instance backups, icons, and the self-host launcher.

## Extending Lithic

* [Plugin library](plugin-library.md): install Lithic's own TiddlyWiki plugins into any wiki.
* [Language](language.md): how the launcher picks its language, and how to override it.

## Development

* [Testing the launcher by hand](testing.md): the Puppeteer and monkey harnesses.
* [JavaScript UI inventory and nativization log](ui-nativization.md): which wiki UI is built in JavaScript, which parts can move to wikitext, and which must stay.
