//! The Linux answers to `platform`'s capabilities.
//!
//! All plain `std`, and compiled on every platform on purpose (see the module doc in
//! `mod.rs`): a process spawn, a text file, and one `chmod`.
//!
//! The launch entry is the half worth explaining. Windows writes a shell link and a set
//! of registry keys; the equivalent here is a single freedesktop desktop entry, and it
//! is *also* what registers the file types, because a `.desktop` file declares the MIME
//! types it opens in its own `MimeType=` line. The other half is that no desktop resolves
//! this project's own `application/x-lith` without a `shared-mime-info` definition, because
//! no distribution ships one: `register_file_associations` writes that definition under the
//! user's data home and refreshes the MIME database, which is what makes a `.lith` a type a
//! file manager can offer the entry for. The shim's own install writes the same file (see
//! `shim/src/install.rs`), so the two distributions register the type identically.
//!
//! Where an entry points matters and is the reason `install_launch_entry` takes the
//! *installed* program rather than the running one: an AppImage launched from
//! `~/Downloads` runs from a temporary mount that is gone after a reboot, so an entry
//! aimed at it would be a menu item that stops working. It aims at the installed copy.

// This module is compiled on every platform so the local gate (which runs on Windows)
// type-checks and lints it, and only *called* on Linux, which on Windows reads as code
// that is never used. Same situation and same answer as the mirror image in
// `instance_search`, where the protocol reading is Windows-only and the lint needs
// quieting the other way round.
#![cfg_attr(windows, allow(dead_code))]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::associations;

/// The Linux identity: login name and host name, with no domain suffix.
pub fn machine_identity() -> Option<String> {
    super::unix_identity()
}

/// The `shared-mime-info` file for this project's own type, under `$XDG_DATA_HOME/mime/packages`.
const MIME_FILE: &str = "lithic.xml";

/// The `shared-mime-info` definition of `application/x-lith`, as text.
///
/// The glob is what maps the extension to the type; the comment is what a file manager shows.
/// Kept pure so the definition can be read and asserted without installing anything, which is
/// the only way to check it on a machine that is not running the desktop it describes.
fn mime_xml() -> String {
    String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <mime-info xmlns=\"http://www.freedesktop.org/standards/shared-mime-info\">\n\
         \x20 <mime-type type=\"application/x-lith\">\n\
         \x20   <comment>Lithic wiki</comment>\n\
         \x20   <glob pattern=\"*.lith\"/>\n\
         \x20 </mime-type>\n\
         </mime-info>\n",
    )
}

/// The names a Chromium browser is installed under, most preferred first.
///
/// The two Chrome names are the same browser under the names its own package uses (`-stable` is
/// what the `.deb` and `.rpm` provide on several distributions), and the two Chromium names are
/// the same pair for it, `chromium-browser` being Debian's. Edge is last because a Linux desktop
/// is the one place it is genuinely unlikely.
const FLASH_BROWSER_NAMES: [&str; 5] = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
];

/// The first of those the desktop's `PATH` resolves.
///
/// The names are what a package installs, and a package installs into a `PATH` folder, so the
/// search is the shell's own rather than a list of guessed locations. A browser installed as a
/// flatpak or a snap is reachable only if its wrapper is on `PATH`, which for a snap it is and
/// for a flatpak it is not: a flatpak nothing has exported is a copy this app cannot find and
/// says nothing about.
pub fn flash_browser() -> Option<PathBuf> {
    super::first_existing(&browser_candidates(&path_dirs()))
}

/// Every `PATH` folder, in the order the shell would search them.
fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|path| {
            std::env::split_paths(&path)
                .filter(|dir| !dir.as_os_str().is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Names outer, folders inner: a Chrome anywhere beats a Chromium in a folder searched sooner,
/// which is the preference the list states rather than a fact about the filesystem.
fn browser_candidates(dirs: &[PathBuf]) -> Vec<PathBuf> {
    FLASH_BROWSER_NAMES
        .iter()
        .flat_map(|name| dirs.iter().map(move |dir| dir.join(name)))
        .collect()
}

/// Open an address in whatever the desktop has registered as its browser.
pub fn open_in_browser(url: &str) -> Result<(), String> {
    let opened = Command::new("xdg-open")
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    match opened {
        Ok(_) => Ok(()),
        Err(error) => Err(format!("xdg-open could not open {}: {}", url, error)),
    }
}

/// Open a network path or folder in the desktop's file manager.
pub fn open_path(path: &str) -> Result<(), String> {
    let opened = Command::new("xdg-open")
        .arg(path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    match opened {
        Ok(_) => Ok(()),
        Err(error) => Err(format!("xdg-open could not open {}: {}", path, error)),
    }
}

/// Show a file in the file manager.
///
/// The parent folder, because the freedesktop file managers have no portable "and select
/// this one" argument: `xdg-open` on a directory opens it, and Nautilus, Dolphin and
/// Thunar each spell selection differently. Opening the folder the file is in is the
/// portable half of the gesture.
pub fn reveal(path: &Path) -> Result<(), String> {
    let Some(folder) = path.parent() else {
        return Err("the file has no folder to open".to_string());
    };
    open_folder(folder)
}

fn open_folder(folder: &Path) -> Result<(), String> {
    let opened = Command::new("xdg-open")
        .arg(folder)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    match opened {
        Ok(_) => Ok(()),
        Err(error) => Err(format!("xdg-open could not open {}: {}", folder.display(), error)),
    }
}

/// Write the application menu entry for the installed copy, returning its path.
pub fn install_launch_entry(program: &Path) -> Result<Option<PathBuf>, String> {
    let applications = applications_dir()
        .ok_or_else(|| "Could not resolve the application menu folder".to_string())?;
    fs::create_dir_all(&applications).map_err(|error| error.to_string())?;
    let icon = install_icon();
    let entry = desktop_entry(program, icon.as_deref());
    let file = applications.join("lithic.desktop");
    fs::write(&file, entry).map_err(|error| error.to_string())?;
    // Best effort: the file above is the registration, and this only refreshes the
    // desktop database caches that some desktops read instead of the folder. Absent on a
    // minimal system, which is not a failed install.
    let _ = Command::new("update-desktop-database")
        .arg(&applications)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    Ok(Some(file))
}

/// Write the `shared-mime-info` definition for this project's own type.
///
/// The types themselves are declared in the entry `install_launch_entry` writes, so a
/// standard one like `text/markdown` is associated by that line alone. `application/x-lith`
/// is different: it is this project's own type, and a desktop only offers an entry for a
/// file whose type it can resolve. Without this definition a `.lith` resolves to nothing and
/// the entry, however it declares the type, is never offered for one. The write is the whole
/// job; the database refresh behind it is best effort, like every other cache this module
/// pokes, since a minimal system has no `update-mime-database` and is not a failed install.
pub fn register_file_associations(_program: &Path) -> Result<(), String> {
    let data = data_home().ok_or_else(|| "Could not resolve the data folder".to_string())?;
    let packages = data.join("mime").join("packages");
    fs::create_dir_all(&packages).map_err(|error| error.to_string())?;
    fs::write(packages.join(MIME_FILE), mime_xml()).map_err(|error| error.to_string())?;
    let _ = Command::new("update-mime-database")
        .arg(data.join("mime"))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    Ok(())
}

/// Mark a copied program as something the kernel will run.
///
/// An AppImage copied out of `~/Downloads` keeps its executable bit through
/// `fs::copy`, but a bare binary fetched from a release archive may not have one, and a
/// copy without it is a file the launcher cannot start.
pub fn make_launchable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(path).map_err(|error| error.to_string())?.permissions();
        let mut mode = mode;
        mode.set_mode(0o755);
        fs::set_permissions(path, mode).map_err(|error| error.to_string())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err("this is not a unix platform".to_string())
    }
}

/// Where an application menu entry belongs, and where its icon belongs beside it.
///
/// `$XDG_DATA_HOME` is the platform's own answer and the home folder is its documented
/// default, so this is the same rule the rest of the desktop follows rather than a path
/// this app invented.
fn data_home() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| dirs::home_dir().map(|home| home.join(".local").join("share")))
}

fn applications_dir() -> Option<PathBuf> {
    data_home().map(|data| data.join("applications"))
}

/// The icon the AppImage carries, copied to where an icon theme looks for it.
///
/// The name handed back is the theme name (`Icon=lithic`), never the AppImage's own
/// mount path: that path is a temporary mount and would leave the menu entry with a
/// broken icon a reboot later.
fn install_icon() -> Option<String> {
    let data = data_home()?;
    let source = find_icon(&appdir()?)?;
    let folder = data.join("icons").join("hicolor").join("256x256").join("apps");
    fs::create_dir_all(&folder).ok()?;
    fs::copy(&source, folder.join("lithic.png")).ok()?;
    Some("lithic".to_string())
}

/// The root the AppImage runtime unpacks into, set for the process it starts.
fn appdir() -> Option<PathBuf> {
    std::env::var_os("APPDIR")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

/// The first icon in the packed app, preferring the largest.
///
/// The fixed list is tried first because it is what the bundler is known to write; the
/// scan behind it is for a build whose icon set differs, and it sorts by the size folder
/// so a menu still gets a sharp icon rather than whichever file the directory happened to
/// list first.
fn find_icon(appdir: &Path) -> Option<PathBuf> {
    let hicolor = appdir.join("usr").join("share").join("icons").join("hicolor");
    let named = ["256x256", "128x128", "64x64", "32x32"]
        .iter()
        .map(|size| hicolor.join(size).join("apps").join("lithic.png"))
        .find(|candidate| candidate.is_file());
    if named.is_some() {
        return named;
    }
    let mut scanned: Vec<PathBuf> = fs::read_dir(&hicolor)
        .ok()?
        .flatten()
        .map(|entry| entry.path().join("apps"))
        .filter_map(|apps| fs::read_dir(apps).ok())
        .flatten()
        .flatten()
        .map(|file| file.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "png"))
        .collect();
    scanned.sort();
    // Largest size folder last in a plain sort, and every size folder holds the same
    // icon, so the last one is the sharpest.
    scanned.pop()
}

/// The desktop entry, as text.
///
/// Pure so it can be read and asserted without installing anything, which is the only
/// way to check this on a machine that is not running the desktop it describes.
fn desktop_entry(program: &Path, icon: Option<&str>) -> String {
    let mut entry = String::from("[Desktop Entry]\n");
    entry.push_str("Type=Application\n");
    entry.push_str("Name=Lithic\n");
    entry.push_str("Comment=Notes, documents and diagrams in one file\n");
    entry.push_str(&format!("Exec={} %F\n", exec_path(program)));
    if let Some(icon) = icon {
        entry.push_str(&format!("Icon={}\n", icon));
    }
    entry.push_str("Terminal=false\n");
    entry.push_str("Categories=Office;Utility;\n");
    // The one line that is this platform's whole file-association registration, read off the
    // shared table (`associations.rs`): `application/x-lith` is this project's own type, which
    // no distribution ships and `register_file_associations` below defines; the rest are
    // standard, so "Open With Lithic" works for them as soon as this entry is installed, with
    // no default association stolen.
    entry.push_str(&format!("MimeType={}\n", associations::mime_types()));
    entry
}

/// A program path as the `Exec=` line has to spell it.
///
/// The desktop entry format is not a shell, and its own rule is that an argument
/// containing a space is wrapped in double quotes with `"`, `` ` ``, `$` and `\` escaped
/// by a backslash. An AppImage very often sits in a folder with a space in its name, and
/// an unquoted path there makes the menu entry silently do nothing at all.
fn exec_path(program: &Path) -> String {
    let text = program.to_string_lossy();
    if !text.contains(' ') && !text.contains('\t') && !text.contains('"') {
        return text.into_owned();
    }
    let mut quoted = String::with_capacity(text.len() + 2);
    quoted.push('"');
    for character in text.chars() {
        if matches!(character, '"' | '`' | '$' | '\\') {
            quoted.push('\\');
        }
        quoted.push(character);
    }
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The entry has to name the installed copy, declare every type this app edits, and
    /// be a file the desktop can read on its own.
    #[test]
    fn the_entry_points_at_the_installed_copy_and_declares_the_types() {
        let entry = desktop_entry(Path::new("/home/u/Documents/Lithic/Lithic.AppImage"), Some("lithic"));
        assert!(entry.starts_with("[Desktop Entry]\n"), "a desktop entry has to open with its group header");
        assert!(entry.contains("\nExec=/home/u/Documents/Lithic/Lithic.AppImage %F\n"));
        assert!(entry.contains("\nIcon=lithic\n"));
        assert!(entry.contains("\nTerminal=false\n"));
        assert!(entry.contains("\nName=Lithic\n"));
        for mime in [
            "application/x-lith",
            "text/markdown",
            "text/plain",
            "text/vnd.tiddlywiki",
            "application/json",
            "application/x-ipynb+json",
            "text/html",
            "application/pdf",
            "application/epub+zip",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "message/rfc822",
            "image/png",
            "image/jpeg",
            "image/bmp",
            "image/webp",
        ] {
            assert!(entry.contains(mime), "{mime} is a type this app opens and the entry has to say so");
        }
        // `%F` rather than `%U`: these are files off a file manager, and the app reads a
        // path from its own arguments.
        assert!(entry.contains(" %F\n"), "the entry passes file paths, not URLs");
    }

    /// The `MimeType=` line is the shared table (`associations.rs`) spelled once, in the table's
    /// own order: a type added there reaches a Linux desktop with no second edit, and this
    /// assertion is what makes adding or reordering one a visible decision rather than a silent
    /// difference between two lists that used to be written by hand.
    #[test]
    fn the_entry_declares_exactly_the_types_in_the_shared_table() {
        assert_eq!(
            associations::mime_types(),
            "application/x-lith;text/markdown;text/plain;text/vnd.tiddlywiki;application/json;\
             application/x-ipynb+json;text/html;application/pdf;application/epub+zip;\
             application/vnd.openxmlformats-officedocument.wordprocessingml.document;\
             message/rfc822;\
             image/png;image/jpeg;image/bmp;image/webp;"
        );
        // And it is what the entry carries, rather than a list this test and the entry each
        // know separately.
        assert!(desktop_entry(Path::new("/apps/Lithic"), None)
            .contains(&format!("MimeType={}\n", associations::mime_types())));
    }

    /// The MIME definition is what makes a `.lith` resolve to this app's own type.
    #[test]
    fn the_mime_definition_names_the_lith_type_and_its_extension() {
        let xml = mime_xml();
        assert!(xml.contains("<mime-type type=\"application/x-lith\">"), "{xml}");
        assert!(xml.contains("<glob pattern=\"*.lith\"/>"), "{xml}");
        assert!(xml.contains("shared-mime-info"), "{xml}");
    }

    /// An icon that could not be copied leaves the line out rather than naming a path
    /// inside a temporary mount.
    #[test]
    fn no_icon_means_no_icon_line() {
        let entry = desktop_entry(Path::new("/apps/Lithic"), None);
        assert!(!entry.contains("Icon="), "a missing icon must not become a broken one");
    }

    /// The quoting rule, which is the difference between a menu entry that opens the app
    /// and one that does nothing.
    #[test]
    fn a_path_with_a_space_is_quoted_the_way_the_format_requires() {
        assert_eq!(exec_path(Path::new("/usr/bin/lithic")), "/usr/bin/lithic");
        assert_eq!(exec_path(Path::new("/home/u/My Apps/Lithic.AppImage")), "\"/home/u/My Apps/Lithic.AppImage\"");
        // The four characters the format reserves are escaped inside the quotes, and a
        // path is allowed to contain every one of them.
        assert_eq!(exec_path(Path::new("/home/u/a $b/`c`/\"d\" e")), "\"/home/u/a \\$b/\\`c\\`/\\\"d\\\" e\"");
    }

    /// Chrome before Chromium, and every folder searched before the next name: the order the
    /// list states is the order the search runs in.
    #[test]
    fn the_flash_browser_search_prefers_chrome_and_walks_every_folder() {
        let dirs = vec![PathBuf::from("/usr/local/bin"), PathBuf::from("/usr/bin")];
        let candidates = browser_candidates(&dirs);
        assert_eq!(candidates[0], PathBuf::from("/usr/local/bin/google-chrome"));
        assert_eq!(candidates[1], PathBuf::from("/usr/bin/google-chrome"));
        assert_eq!(candidates[2], PathBuf::from("/usr/local/bin/google-chrome-stable"));
        assert_eq!(
            candidates.len(),
            FLASH_BROWSER_NAMES.len() * dirs.len(),
            "every name is looked for in every folder"
        );
        assert_eq!(
            candidates.last(),
            Some(&PathBuf::from("/usr/bin/microsoft-edge")),
            "Edge is the last resort, not the first"
        );
        assert!(candidates.contains(&PathBuf::from("/usr/bin/chromium")));
    }

    /// The icon search prefers a real size folder, and falls back to whatever the bundle
    /// shipped rather than reporting no icon at all.
    #[test]
    fn the_icon_search_prefers_the_largest_named_size_then_scans() {
        let root = std::env::temp_dir().join(format!("lithic-icon-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let icons = root.join("usr").join("share").join("icons").join("hicolor");
        fs::create_dir_all(icons.join("32x32").join("apps")).unwrap();
        fs::write(icons.join("32x32").join("apps").join("lithic.png"), b"small").unwrap();
        assert_eq!(
            find_icon(&root),
            Some(icons.join("32x32").join("apps").join("lithic.png")),
            "the only icon the bundle has is the one to use"
        );

        fs::create_dir_all(icons.join("256x256").join("apps")).unwrap();
        fs::write(icons.join("256x256").join("apps").join("lithic.png"), b"large").unwrap();
        assert_eq!(
            find_icon(&root).and_then(|path| path.parent().and_then(|parent| parent.parent()).map(|parent| parent.to_path_buf())),
            Some(icons.join("256x256")),
            "the sharper icon wins once there is a choice"
        );

        let _ = fs::remove_dir_all(&root);
        assert_eq!(find_icon(&root), None, "an app with no icons reports none rather than a guess");
    }
}
