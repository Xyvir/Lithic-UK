use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;

mod credentials;
mod webview_auth;
// The GitHub sync's git half, and the one place in this crate where which module answers
// is decided by the target rather than at runtime. `gitcore` is libgit2, which only the
// desktop builds link (`Cargo.toml`); Android answers the same questions from
// `gitcore_unsupported`, whose doc comment says what it refuses and why.
//
// The unsupported half is compiled for the test build on every platform as well as for
// Android, which is what puts it in front of the local gate: that gate runs on Windows,
// so a module behind `cfg(target_os = "android")` alone is a module `cargo check`,
// `clippy` and `cargo test` on this machine never look at. Same reasoning as the Linux
// and macOS answers in `platform/mod.rs`, which are compiled on Windows for exactly it.
#[cfg(not(target_os = "android"))]
mod gitcore;
#[cfg(any(target_os = "android", test))]
mod gitcore_unsupported;
#[cfg(target_os = "android")]
use gitcore_unsupported as gitcore;
mod instance_search;
mod instance_copy;
// The other Lithic windows on this machine, and the two questions an install asks them:
// which ones may be closed, and which one is holding the copy it is about to write.
mod instances;
mod cdp;
// The page's own `confirm`/`alert`, captured before the dialog plugin replaces them with async
// IPC calls that this app's capability set then refuses. See the module: without it, every
// `$action-confirm` in the wiki (Streams splits and merges) runs its action without asking.
mod native_dialogs;
mod platform;
mod git_sync_contract;
#[path = "../../shared/sync_core.rs"]
mod shared_sync_core;

struct StartupFile(Mutex<Option<String>>);

#[derive(serde::Serialize)]
struct LithFile {
    name: String,
    path: String,
    text: String,
}

#[derive(serde::Serialize)]
struct SavedLithFile {
    name: String,
    path: String,
}

#[tauri::command]
fn get_startup_file(state: tauri::State<StartupFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

#[tauri::command]
fn get_cli_args() -> Vec<String> {
    std::env::args().collect()
}

#[tauri::command]
fn read_lith_path(app: tauri::AppHandle, path: String) -> Result<LithFile, String> {
    // Through the platform table rather than `fs::read_to_string`, because on a phone the string
    // is a granted `content://` reference rather than a path, and reading one means asking the
    // platform's own resolver for a descriptor (`platform::read_document`). The reference is
    // carried back out unchanged: it is what a recents row holds and what a save is aimed at.
    let text = platform::read_document(&app, &path)?;
    Ok(LithFile {
        name: platform::document_name(&app, &path),
        path,
        text,
    })
}

/// When each of these files was last written, in milliseconds since the epoch.
///
/// The recents list draws one of these in a row's hover, and the desktop app is the shape that
/// has the file itself: its own modification time is the true answer, where every other shape
/// falls back to the copy the launcher holds or to a server's listing. Read here rather than in
/// the page because a webview has a path and no way to stat it.
///
/// A path that has gone missing, or one the platform names as a granted reference rather than a
/// file (a phone's `content://`), is absent from the answer rather than zero. The row then keeps
/// the cached copy's stamp, which is the same fallback every other shape uses, and one stale
/// row cannot empty the tooltip of every other row.
#[tauri::command]
fn lith_modified_times(paths: Vec<String>) -> std::collections::HashMap<String, u64> {
    let mut stamps = std::collections::HashMap::new();
    for path in paths {
        let stamp = fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|since| since.as_millis() as u64);
        if let Some(stamp) = stamp {
            stamps.insert(path, stamp);
        }
    }
    stamps
}

/// A cheap change stamp for a mounted local `.lith`: modification time in
/// nanoseconds plus byte length. Polled by the mounted document so hot reload
/// only reads the file again when something wrote it, and works on local disks
/// and network shares where file-change notifications are unreliable.
#[tauri::command]
fn lith_file_stamp(path: String) -> Option<String> {
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?;
    let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("{}:{}", since.as_nanos(), meta.len()))
}

/// A file's bytes, base64-encoded.
///
/// The launcher's half of opening a PDF: this process is the only one that can name the
/// file, and the importer that renders its pages runs inside the mounted document rather
/// than here, so the bytes are read here and handed to the page (`importIntoNewLith` in
/// the launcher). Nothing writes back to the source: a PDF or an image is read once to make a
/// new Lith, and the file it came from is not a document this app edits.
#[tauri::command]
fn read_file_base64(app: tauri::AppHandle, path: String) -> Result<String, String> {
    platform::read_document_base64(&app, &path)
}

/// A target file's path relative to the folder holding a Lith, with forward slashes.
///
/// External PDF pages store this relative path instead of an absolute one, so moving a folder
/// with its `.lith` and PDFs together keeps every board working. Returns an error when the two
/// paths do not share a root (different Windows drives, or a phone's content:// reference).
fn relative_between_lith_and_target(lith_path: &Path, target_path: &Path) -> Option<String> {
    let from_dir = lith_path.parent()?;
    let from = fs::canonicalize(from_dir).unwrap_or_else(|_| from_dir.to_path_buf());
    let target = fs::canonicalize(target_path).unwrap_or_else(|_| target_path.to_path_buf());
    let from_comps: Vec<_> = from.components().collect();
    let target_comps: Vec<_> = target.components().collect();
    if from_comps.is_empty() || target_comps.is_empty() {
        return None;
    }
    let mut common = 0;
    while common < from_comps.len() && common < target_comps.len() {
        let same = match (from_comps[common], target_comps[common]) {
            (std::path::Component::Prefix(a), std::path::Component::Prefix(b)) => a
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy()),
            (std::path::Component::RootDir, std::path::Component::RootDir) => true,
            (std::path::Component::CurDir, std::path::Component::CurDir) => true,
            (std::path::Component::Normal(a), std::path::Component::Normal(b)) => {
                let left = a.to_string_lossy();
                let right = b.to_string_lossy();
                if cfg!(windows) {
                    left.eq_ignore_ascii_case(&right)
                } else {
                    left == right
                }
            }
            _ => false,
        };
        if !same {
            break;
        }
        common += 1;
    }
    let rooted = |component: &std::path::Component| {
        matches!(
            component,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        )
    };
    if (rooted(&from_comps[0]) || rooted(&target_comps[0])) && common == 0 {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in common..from_comps.len() {
        parts.push("..".to_string());
    }
    for component in &target_comps[common..] {
        match component {
            std::path::Component::Normal(name) => parts.push(name.to_string_lossy().into_owned()),
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

#[tauri::command]
fn lith_relative_path(lith_path: String, target_path: String) -> Result<String, String> {
    relative_between_lith_and_target(Path::new(&lith_path), Path::new(&target_path))
        .ok_or_else(|| format!("{} is not on the same filesystem as {}", target_path, lith_path))
}

/// The file of this name sitting beside a Lith, when it has the expected byte length.
///
/// A PDF dropped onto the page carries no absolute path in the browser's File object, so the
/// importer asks whether the dropped file is the Lith's sibling. A name that tries to walk out of
/// the folder, or a file of another size, is refused and the import stays embedded.
#[tauri::command]
fn lith_sibling_path(lith_path: String, name: String, size: u64) -> Option<String> {
    if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return None;
    }
    let dir = Path::new(&lith_path).parent()?;
    let candidate = dir.join(&name);
    let meta = fs::metadata(&candidate).ok()?;
    if !meta.is_file() || meta.len() != size {
        return None;
    }
    Some(candidate.to_string_lossy().into_owned())
}

/// The name a document goes by, for a row that has to show one.
///
/// The launcher's pending panel is what asks: a file another app handed over is a row named after
/// itself before it is opened, and on a phone the granted `content://` reference that names it has
/// no readable last component, so the display name comes from the provider through the platform's
/// own resolver (`platform::document_name`).
#[tauri::command]
fn document_name(app: tauri::AppHandle, path: String) -> String {
    platform::document_name(&app, &path)
}

/// Where a file the app renders or draws on is written, and whether that file is already there.
///
/// The Lith beside the source file: `statement.pdf` becomes `statement_pdf.lith` and
/// `photo.png` becomes `photo_png.lith`, in the same folder, which is the shape an annotation
/// app uses and the reason the source is never a save target. The flag is answered here because
/// it decides the whole gesture: an existing Lith is opened as it stands, since the import is a
/// copy of the source and running it again would replace whatever has been written in that copy
/// since.
///
/// Nothing is created by asking. A file with no Lith beside it opens as a view of that file, and
/// the first save is what writes this path (see `importIntoNewLith` in the launcher).
#[derive(serde::Serialize)]
struct ImportTarget {
    path: String,
    exists: bool,
}

/// The sibling rule, kept pure so it can be pinned without a file on disk.
///
/// The Lith is named for the file *and* for its extension, joined by an underscore. The
/// extension stays in the name because the sibling of a PDF and the sibling of a picture are
/// different documents, and a folder holding `foobar.pdf` beside `foobar.png` is an ordinary
/// folder rather than an unlucky one: replacing the extension there would hand the second file
/// the first file's board.
fn lith_sibling_of(source: &Path) -> Option<(PathBuf, bool)> {
    let stem = source.file_stem()?;
    if stem.is_empty() {
        return None;
    }
    // A path whose extension is already `lith` is not a source file, and answering with itself
    // would point the import's save at the file it is reading.
    let extension = source
        .extension()
        .filter(|extension| !extension.is_empty());
    if extension.is_some_and(|extension| extension.eq_ignore_ascii_case("lith")) {
        return None;
    }
    // The extension is carried through as the file writes it, never folded: `PHOTO.JPG` and
    // `photo.jpg` are one file on Windows and two on Linux, and a fold would name both of them
    // the same Lith. A file with no extension is named for its stem alone rather than trailing
    // an underscore.
    let name = match extension {
        Some(extension) => format!(
            "{}_{}.lith",
            stem.to_string_lossy(),
            extension.to_string_lossy()
        ),
        None => format!("{}.lith", stem.to_string_lossy()),
    };
    let target = source.with_file_name(name);
    let exists = target.is_file();
    Some((target, exists))
}

/// The Lith beside a file this app imports rather than edits: a PDF's pages, or an image drawn
/// on a board.
#[tauri::command]
fn import_lith_target(file: String) -> Result<ImportTarget, String> {
    let (target, exists) = lith_sibling_of(Path::new(&file))
        .ok_or_else(|| format!("{file} has no name to write a Lith beside"))?;
    Ok(ImportTarget {
        path: target.to_string_lossy().into_owned(),
        exists,
    })
}

/// The name the committed launcher artifact calls for the same rule.
///
/// It keeps its own name because that artifact is rebuilt by CI: between this commit and the
/// release that carries the launcher built from it, a PDF opened by association is still the
/// old page asking, and a name that had been renamed would be a broken double-click for the
/// minutes in between. Nothing new should call it.
#[tauri::command]
fn pdf_lith_target(pdf: String) -> Result<ImportTarget, String> {
    import_lith_target(pdf)
}

// The dialog commands are async, and that is load-bearing: a sync command runs
// on the main thread, and Tauri 2's blocking file pickers must not be called
// there. An async command gets a worker thread, so it can park on a channel
// while the dialog's own callback (which fires on the main thread) delivers the
// chosen path. Same modality guarantee as v1's sync command, without the
// deadlock.
//
// Kept even though `open_lith_files` supersedes it on the launcher's side: the
// committed launcher artifact is rebuilt by CI, so the copy in flight still calls
// this name, and a Mount that answered "unknown command" would be a broken button
// for the minutes in between.
#[tauri::command]
async fn open_lith_file(app: tauri::AppHandle) -> Result<Option<LithFile>, String> {
    let Some(pick) = platform::pick_documents(&app, false)?.and_then(|mut picks| picks.pop()) else {
        return Ok(None);
    };
    let path = pick.to_string();
    let text = platform::read_document(&app, &path)?;
    Ok(Some(LithFile {
        name: platform::document_name(&app, &path),
        path,
        text,
    }))
}

/// The dialog's answer to "which files", and nothing more.
///
/// Deliberately not `LithFile`: a multi-select is a list of liths nobody has
/// opened yet, each one a whole wiki, so the bytes are read when something
/// actually needs them — `read_lith_path` for the one that is opened, or for
/// each one that is uploaded.
#[derive(serde::Serialize)]
struct LithPick {
    name: String,
    path: String,
}

/// Multi-select mount: several liths in one trip through the dialog.
#[tauri::command]
async fn open_lith_files(app: tauri::AppHandle) -> Result<Option<Vec<LithPick>>, String> {
    let Some(picks) = platform::pick_documents(&app, true)? else {
        return Ok(None);
    };
    Ok(Some(
        picks
            .into_iter()
            .map(|pick| {
                let path = pick.to_string();
                LithPick {
                    name: platform::document_name(&app, &path),
                    path,
                }
            })
            .collect(),
    ))
}

#[tauri::command]
async fn save_lith_file(
    app: tauri::AppHandle,
    text: String,
    suggested_name: String,
    path: Option<String>,
) -> Result<SavedLithFile, String> {
    // An explicit reference skips the picker entirely (a wiki saving over itself).
    let document = match path {
        Some(path) => path,
        None => {
            let Some(picked) = platform::pick_save_document(&app, &suggested_name)? else {
                return Err("Save cancelled".to_string());
            };
            picked.to_string()
        }
    };
    platform::write_document(&app, &document, &text)?;
    Ok(SavedLithFile {
        name: platform::document_name(&app, &document),
        path: document,
    })
}

/// Write a copy where the platform puts a download, with no dialog in the way.
///
/// The launcher's export buttons used to open `save_lith_file`'s dialog, which turned a copy
/// somebody asked to keep into a question about where to put it. A download is not that
/// question: the same page in a browser writes to its Downloads folder and asks nothing, and this
/// is what makes the app behave that way. The file is created beside whatever is already there
/// under a numbered name rather than over it (`platform::download_document`).
///
/// An error is one of two things, and the launcher tells them apart by retrying the dialog: a
/// platform with no Downloads folder this app may write to (a phone's storage is app-private),
/// or a folder that refused the write. The dialog is a fine answer to both.
#[tauri::command]
async fn save_lith_download(
    app: tauri::AppHandle,
    text: String,
    suggested_name: String,
) -> Result<SavedLithFile, String> {
    let target = platform::download_document(&suggested_name, &text)?;
    let document = target.to_string_lossy().into_owned();
    Ok(SavedLithFile {
        name: platform::document_name(&app, &document),
        path: document,
    })
}

/// Write arbitrary text to an absolute path (fancy-editor in-place saves for
/// the scratch file types: .md/.txt/.tid/.json/.ipynb). Only existing paths may be
/// overwritten — new files go through save_lith_file's dialog.
#[tauri::command]
fn write_text_path(app: tauri::AppHandle, path: String, text: String) -> Result<(), String> {
    // Only where the reference is a path this process can look at. A phone hands over a document
    // the platform has already granted, which is one that exists by definition, and `is_file` on
    // a `content://` reference answers false for every one of them.
    if !platform::references_not_paths() && !Path::new(&path).is_file() {
        return Err(format!("Refusing to overwrite non-file path: {path}"));
    }
    platform::write_document(&app, &path, &text)
}

/// Copy a Lith into a folder that is already backed up.
///
/// What the launcher used to offer instead — set up a second repository for
/// whatever folder that file happens to live in — answered "this file is not
/// backed up" with "now you maintain two backups", and made the user's folder
/// layout decide how many repositories exist. Copying into the covered folder is
/// the local answer: the file lands where saves are already pushed.
///
/// A copy, not a move. The original is the user's and stays where it is, which
/// is also why an existing file of the same name is refused rather than
/// overwritten: the destination may hold a different Lith with that name.
#[tauri::command]
fn copy_lith_to_synced_dir(path: String, folder: String) -> Result<SavedLithFile, String> {
    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err(format!("{} is not a file", source.display()));
    }
    let target_dir = PathBuf::from(&folder);
    if !target_dir.is_dir() {
        return Err(format!("{} is not a folder", target_dir.display()));
    }
    let name = source
        .file_name()
        .ok_or_else(|| "The file has no name".to_string())?
        .to_os_string();
    let target = target_dir.join(&name);
    if target.exists() {
        return Err(format!(
            "{} is already in that folder",
            name.to_string_lossy()
        ));
    }
    fs::copy(&source, &target).map_err(|error| error.to_string())?;
    Ok(SavedLithFile {
        name: name.to_string_lossy().into_owned(),
        path: target.to_string_lossy().into_owned(),
    })
}

// Where the app installs to, and whether this process is that copy, are platform
// questions and live in `platform`: the folder and the file name both differ per
// operating system, and on Linux the answer is the AppImage the user launched rather
// than the executable inside its temporary mount. See `platform::install_dir`,
// `platform::install_target`, `platform::running_image` and
// `platform::launched_from_install`.

/// What an install did, so the launcher can say where the program went and whether it
/// also became launchable from the platform's own launcher.
#[derive(serde::Serialize)]
struct InstallResult {
    path: String,
    /// The launcher entry this install created, when the platform creates one: a Start
    /// Menu shortcut, a desktop entry, or nothing at all where placing the app is the
    /// user's own drag from a disk image.
    entry: Option<String>,
    /// The same value under the name the launcher artifact committed in this repository
    /// asks for. Kept for the one release in which a launcher copy built before this
    /// rename can meet a Rust side built after it: that copy reads `start_menu` and this
    /// field is the only thing it knows to look at. A launcher built from this source
    /// reads `entry`.
    start_menu: Option<String>,
    /// Whether the installed file was shown in the platform's file manager.
    ///
    /// Reported rather than only logged, because what the launcher does next depends on it: a
    /// launcher that has just installed a newer copy of itself closes and leaves the user to
    /// start that copy, and the folder opening in front of them is the whole of the message.
    /// Where there is no folder to open, the launcher stays where it is and keeps the line that
    /// names the file it wrote.
    revealed: bool,
}

// The shell link, the Start Menu entry, the registry registration and the browser
// hand-off used to live here. They now live in `platform`, one implementation per
// operating system, so every step of installing is read side by side for all three
// platforms instead of interleaved with the commands that call them. See the module
// doc in `platform/mod.rs`.

/// Install state for the launcher's PWA-style button: hidden once an
/// installed copy exists and matches the running exe; shown as an update
/// when the installed copy differs (older build).
///
/// `running_from_install` is the third fact the footer needs and the other two
/// cannot give it: this process *is* the installed copy, so a newer download is
/// the only way forward for it (see `install_update_check`).
#[derive(serde::Serialize)]
struct InstallStatus {
    installed: bool,
    up_to_date: bool,
    running_from_install: bool,
    path: String,
}

#[tauri::command]
fn install_status() -> InstallStatus {
    let target = platform::install_target();
    let installed = target.as_ref().map(|path| path.is_file()).unwrap_or(false);
    // Compared against the *running image* rather than `current_exe`, for the same reason
    // the copy in `install_monolith` uses it: where the app is an AppImage, that is the
    // file the user launched and the file an installed copy is a copy of.
    let up_to_date = match (target.as_ref(), platform::running_image()) {
        (Some(target), Some(running)) => match (fs::read(target), fs::read(&running)) {
            (Ok(installed_bytes), Ok(running_bytes)) => installed_bytes == running_bytes,
            _ => false,
        },
        _ => false,
    };
    InstallStatus {
        installed,
        up_to_date,
        running_from_install: platform::launched_from_install(),
        path: target
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

/// What this platform can do, for a launcher that ships to all of them at once.
///
/// The page asks rather than guesses: one bundle serves the Windows app, the AppImage and
/// the Mac bundle, so "is there an Install to offer here, and what does installing
/// create" is a question only the side that knows the platform can answer. The three
/// webview flags are reported from their own implementations (see `platform`), so a
/// capability this platform does not have is never offered.
#[tauri::command]
fn platform_capabilities() -> platform::Capabilities {
    platform::capabilities()
}

/// The desktop machine's identity (`pcname/username`, with `@domain` for a domain account),
/// which the launcher injects as TiddlyWiki's user name at every mount so core writes the
/// `creator` and `modifier` fields. `None` where the platform has no answer (Android), or
/// where the login name cannot be read.
#[tauri::command]
fn machine_identity() -> Option<String> {
    platform::machine_identity()
}

/// The result of one run through a local Ephemeral tray, in the same `stdout` / `stderr`
/// shape the REST runner returns so the plugin's output handling is shared.
#[derive(serde::Serialize)]
struct EphemeralLocalResult {
    stdout: String,
    stderr: String,
    exit_code: i32,
    /// File name of the executable that ran the document ("Ephemeral.exe" or
    /// "Ephemeral-Distributed.exe").
    tray: String,
}

/// Locate an installed Ephemeral tray by exact-path checks only: no network, no port
/// probing and nothing executed. Both the local tray (`Ephemeral.exe`) and the
/// distributed tray (`Ephemeral-Distributed.exe`) are recognised.
fn local_ephemeral_path() -> Option<PathBuf> {
    local_ephemeral_path_in(&local_ephemeral_candidates())
}

/// Returns the first candidate that is already a file. Split out so a test can drive it
/// with paths it made, the way the platform module's own decisions are tested.
fn local_ephemeral_path_in(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|path| path.is_file()).cloned()
}

/// Where a tray may sit, in preference order: beside the program first, so a portable
/// folder of Lithic and its tray travels together, then the per-user folders the local
/// and distributed tray installers use.
fn local_ephemeral_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = platform::program_dir() {
        candidates.push(dir.join("Ephemeral.exe"));
        candidates.push(dir.join("Ephemeral").join("Ephemeral.exe"));
        candidates.push(dir.join("Ephemeral-Distributed.exe"));
        candidates.push(dir.join("Ephemeral-Distributed").join("Ephemeral-Distributed.exe"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        candidates.push(local.join("Ephemeral").join("Ephemeral.exe"));
        candidates.push(local.join("Programs").join("Ephemeral").join("Ephemeral.exe"));
        candidates.push(local.join("Ephemeral-Distributed").join("Ephemeral-Distributed.exe"));
        candidates.push(local.join("Programs").join("Ephemeral-Distributed").join("Ephemeral-Distributed.exe"));
    }
    candidates
}

/// Whether a local Ephemeral tray is installed, as its executable's path, or `None`.
/// The plugin asks once at startup so the run button appears by default only when the
/// desktop app has a local tray to run on.
#[tauri::command]
fn local_ephemeral_status() -> Option<String> {
    local_ephemeral_path().map(|path| path.to_string_lossy().into_owned())
}

/// Run one Markdown document through an installed Ephemeral tray (local `Ephemeral.exe`
/// or distributed `Ephemeral-Distributed.exe`) in its headless CLI mode: the document is
/// piped on stdin and the result is read from stdout, so no network is used and the code
/// never appears on a command line. A missing tray or a failed run returns an error and
/// the plugin falls back to its configured runner.
#[tauri::command]
fn local_ephemeral_run(markdown: String) -> Result<EphemeralLocalResult, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let exe = local_ephemeral_path()
        .ok_or_else(|| "No local Ephemeral tray found (Ephemeral.exe or Ephemeral-Distributed.exe)".to_string())?;
    let tray = exe
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();

    let mut child = Command::new(&exe)
        .args(["--cli", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start {}: {}", tray, error))?;

    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| "Failed to open the stdin pipe".to_string())?;
        stdin
            .write_all(markdown.as_bytes())
            .map_err(|error| format!("Could not send the document to {}: {}", tray, error))?;
    }
    // Stdin is dropped at the end of the block, so the CLI sees EOF and runs.

    let output = child
        .wait_with_output()
        .map_err(|error| format!("Could not read {} output: {}", tray, error))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let exit_code = output.status.code().unwrap_or(-1);
    if exit_code != 0 {
        return Err(format!(
            "{} exited with code {}: {}",
            tray,
            exit_code,
            if stderr.trim().is_empty() { &stdout } else { &stderr }
        ));
    }

    Ok(EphemeralLocalResult {
        stdout,
        stderr,
        exit_code,
        tray,
    })
}

/// The board this app was asked to open, if it was asked, and only once.
///
/// A tap in a board's sign-in window hands this app a `lithic://` address, which the phone's own
/// activity keeps and `platform::take_deep_link` reads. The page asks here at boot and again
/// whenever it is shown, because a tap on a running app brings it forward rather than starting it,
/// and an answer is consumed so that coming back from the board does not send the window there
/// again.
#[tauri::command]
fn take_deep_link(app: tauri::AppHandle) -> Option<String> {
    platform::take_deep_link(&app)
}

/// What another app shared with this one, if anything did, and only once.
///
/// The phone's own share sheet is the way content arrives from outside the app: a link out of a
/// browser, a paragraph out of a reader. The activity keeps the intent's own extras (an intent is
/// a platform object, which a page in a webview cannot read) and `platform::take_shared_text`
/// reads them here. The page asks at boot and again whenever it is shown, because a share into a
/// running app brings it forward rather than starting it, and the answer is consumed so a reload
/// does not queue the same note twice. Every desktop answers `None`, so nothing changes there.
#[tauri::command]
fn take_shared_text(app: tauri::AppHandle) -> Option<platform::SharedText> {
    platform::take_shared_text(&app)
}

/// A file another app asked this one to open, if one did, and only once.
///
/// The phone's answer to "Open with": a file manager hands the app an intent carrying a
/// `content://` reference, the activity keeps it, and `platform::take_open_document` reads it
/// here. The page asks at boot and again whenever it is shown, because opening a file for a
/// running app brings it forward rather than starting it, and the answer is consumed so a reload
/// does not open the same document twice. Every desktop answers `None`: there the OS starts the
/// app with the file as its argument, which `get_startup_file` already answers.
#[tauri::command]
fn take_open_document(app: tauri::AppHandle) -> Option<String> {
    platform::take_open_document(&app)
}

/// This window, as the other Lithic windows on this machine see it.
///
/// The page owns the stage: it is the only side that knows whether the engine has taken the
/// document over, and it is the side that keeps the record fresh (see `instances`). What is
/// held here is the last thing it said, so a beat can write it back out with a new moment.
struct LauncherStage {
    presence: Mutex<instances::Presence>,
}

impl LauncherStage {
    fn new() -> Self {
        LauncherStage {
            presence: Mutex::new(instances::Presence {
                pid: std::process::id(),
                stage: instances::STAGE_LAUNCHER.to_string(),
                wiki: None,
                // The running *image* rather than `current_exe`, for the same reason the copy
                // below uses it: on Linux the AppImage is the file a person launched and the
                // file an install writes over.
                image: platform::running_image()
                    .map(|image| image.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                seen_ms: instances::now_ms(),
            }),
        }
    }
}

/// What a beat hears back: whether an install has asked this window to close, and how long
/// to wait before the next beat.
///
/// The cadence is served back rather than written into the page, because the two numbers are
/// one decision: the page's beat is how an install knows a window is still there, and how
/// long a word is believed is `instances::LIVE_MS`. A page that chose its own interval could
/// drift below that and make a window look gone while it was only slow.
#[derive(serde::Serialize)]
struct StageAnswer {
    close: bool,
    beat_ms: u64,
}

/// Say what this window is doing, and hear whether an install has asked it to close.
///
/// Called every couple of seconds for as long as the launcher runs, including after the
/// engine has taken the document over. That is what keeps a window that is inside a Lith
/// visible to an install about to write over its program, and it is the same beat the
/// install's own wait watches for (see `instances`).
#[tauri::command]
fn launcher_stage(stage: String, wiki: Option<String>, state: tauri::State<LauncherStage>) -> StageAnswer {
    let Some(registry) = instances::Registry::open() else {
        return StageAnswer { close: false, beat_ms: instances::BEAT_MS };
    };
    let Ok(mut presence) = state.presence.lock() else {
        return StageAnswer { close: false, beat_ms: instances::BEAT_MS };
    };
    presence.stage = stage;
    presence.wiki = wiki;
    presence.seen_ms = instances::now_ms();
    let _ = registry.write(&presence);
    // The same predicate the asking side used, so a window can never close on a request that
    // would not have been made of it: a window inside a Lith hears the request and declines.
    let close = instances::may_close(&presence, instances::now_ms()) && registry.quit_requested(presence.pid);
    StageAnswer { close, beat_ms: instances::BEAT_MS }
}

/// What an install learns before it writes over the copy that is already installed.
#[derive(serde::Serialize, Default)]
struct InstallPreflight {
    /// How many other windows were asked to close.
    asked: usize,
    /// Whether the installed copy is still held, which is what makes the copy fail.
    blocked: bool,
    /// The Lith the window holding it has open, when a live one can say. This is the only
    /// reason a window's own Lith name is written down, and it is absent when nothing live
    /// explains the lock.
    holder: Option<String>,
}

/// Ask the other windows to close, and report what an install is walking into.
///
/// Async, and that is load-bearing rather than stylistic: a sync command runs on the main
/// thread, and this one waits (up to `instances::WAIT_MS`) for windows to finish closing *and*
/// for the copy they were holding to come free. The copy itself is separate and unchanged
/// (`install_monolith`): this is the courtesy before it, so the copy is never the thing that
/// has to explain a locked file.
#[tauri::command]
async fn install_preflight() -> InstallPreflight {
    tauri::async_runtime::spawn_blocking(install_preflight_blocking)
        .await
        .unwrap_or_default()
}

fn install_preflight_blocking() -> InstallPreflight {
    let Some(registry) = instances::Registry::open() else {
        return InstallPreflight::default();
    };
    // Only the windows still saying they are on a launcher, which is the rule that keeps this
    // from closing somebody's open Lith: an install may close what it can see is idle, and
    // nothing else.
    let asked = instances::askable(&registry.entries(), instances::now_ms());
    for peer in &asked {
        registry.ask_to_quit(peer.pid);
    }
    // Resolved before the wait rather than after it, because the copy is half of what the wait is
    // waiting on: a window that has stopped saying it is on a launcher has not necessarily let go
    // of the file it was running out of.
    let target = platform::install_target();
    if !asked.is_empty() {
        // The wait is for the close to be *over*, which is two things and not one, so both are
        // asked in one condition (see `instances::still_closing`) and the wait ends the moment the
        // last of them is true: the windows this install asked have to stop saying they are on a
        // launcher, and the installed copy has to be free. Asking only for the first is what cut
        // off a close that was already under way: the copy was still held, so the update was
        // refused, and the window finished closing a moment later. A window inside a Lith is the
        // one hold this cannot end, and it is refused rather than waited on.
        let asked_pids: Vec<u32> = asked.iter().map(|peer| peer.pid).collect();
        let deadline = instances::now_ms() + instances::WAIT_MS;
        while instances::now_ms() < deadline {
            let entries = registry.entries();
            let held = target.as_deref().is_some_and(instances::is_locked);
            if !instances::still_closing(&entries, instances::now_ms(), target.as_deref(), held, &asked_pids) {
                break;
            }
            std::thread::sleep(instances::poll_interval());
        }
        // The request was this side's to make, so taking it back is this side's to do: a
        // window that was inside a Lith for the whole wait must not close the moment its user
        // comes back to a launcher, which is a close nobody asked for by then.
        for peer in &asked {
            registry.recall_quit(peer.pid);
        }
    }
    let entries = registry.entries();
    let now = instances::now_ms();
    let blocked = target.as_deref().is_some_and(instances::is_locked);
    InstallPreflight {
        asked: asked.len(),
        blocked,
        holder: match (blocked, target.as_deref()) {
            (true, Some(target)) => instances::holder(&entries, now, target),
            _ => None,
        },
    }
}

/// What each window's page last said about its unsaved edits.
///
/// Pressing the window's × destroys the webview without running the page's unload path, so the
/// prompt that guards a return to the launcher (TiddlyWiki's own `beforeunload` task, which a
/// browser honours on a navigation) never appears, and a Lith's edits go with the window. Only
/// the document on screen can say what it would lose, so it says (`close_guard_report`), and
/// this is where the answer waits for a close to act on it. What the close then does is hand the
/// question back to that document rather than draw one of its own, so the prompt is the browser's
/// and the wording is the one a return to the launcher already shows.
///
/// The page reports rather than being asked at close time, and that is the whole reason there is
/// nothing here to time: a report that never arrives leaves a window unguarded, which is exactly
/// where this app started. Every way this can go wrong costs a question at the next close rather
/// than a close that should have been questioned.
#[derive(Default)]
struct CloseGuard(Mutex<std::collections::HashMap<String, bool>>);

impl CloseGuard {
    /// Take the page's word for this window.
    fn report(&self, label: &str, unsaved: bool) {
        if let Ok(mut answers) = self.0.lock() {
            answers.insert(label.to_string(), unsaved);
        }
    }

    /// Whether closing this window right now would drop edits no save has written.
    ///
    /// A window whose page never said anything is unguarded, which is right for all three of the
    /// documents that never report: the launcher (nothing on it is unsaved by design, see
    /// `launcher-stage.ts`), a monolith (a page keeps its own edits, and the launcher does not
    /// interpose on them), and a page opened without this app behind it.
    fn unsaved(&self, label: &str) -> bool {
        self.0
            .lock()
            .map(|answers| answers.get(label).copied().unwrap_or(false))
            .unwrap_or(false)
    }
}

/// The page's half of the close guard: what the document on screen would lose if this window
/// closed now.
///
/// Invoked by the mounted engine as its own dirty status changes (`MOUNTED_CLOSE_GUARD` in
/// `launcher-ui/src/legacy-launcher-runtime.ts`), and by the launcher once on boot, where the
/// answer is always "nothing".
#[tauri::command]
fn close_guard_report(window: tauri::WebviewWindow, dirty: bool, state: tauri::State<CloseGuard>) {
    state.report(window.label(), dirty);
}

/// Hand a close that would drop unsaved edits back to the page, so the question is the browser's.
///
/// The × destroys the webview without running the page's unload path, which is why TiddlyWiki's
/// `beforeunload` task never ran and an edit could go without a word. That task *does* run for a
/// navigation, so the close becomes one: the page navigates, and the browser asks its own question
/// with the app's own Lith still behind it. The navigation is also the answer, and the page records
/// which way it went (`__LITHIC_CLOSE_PROMPT__`), because a document cannot see that the person
/// chose to stay.
///
/// A script rather than an event with a reply, and with the navigation as its fallback: a document
/// without the guard would otherwise be a window that refuses to close with nothing on screen to
/// explain it, which is the one shape this app is built to avoid. It answers whether the page was
/// reached at all, so a window whose webview has gone is closed rather than held.
fn prompt_before_closing_with_unsaved_edits(window: &tauri::Window) -> bool {
    let script = "if (window.__LITHIC_CLOSE_PROMPT__) { window.__LITHIC_CLOSE_PROMPT__(); } else { window.location.reload(); }";
    match tauri::Manager::get_webview_window(tauri::Manager::app_handle(window), window.label()) {
        Some(webview) => webview.eval(script).is_ok(),
        None => false,
    }
}

/// Close this window, once an install has put the new copy where it can be launched from.
///
/// Closing the window rather than exiting the process, so the app's own close handling (the
/// part that decides what a close means) is what runs, and so nothing about this sits beside
/// the ordinary exit path as a second, quieter way out.
#[tauri::command]
fn quit_launcher(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

/// Keep the installed copy out of the folder's own content.
///
/// The install folder is also the folder a first backup proposes to live in (see
/// `proposed_sync_folder`), so a copy landing in `Documents/Lithic` would otherwise be
/// committed and pushed by the next save: a multi-megabyte binary inside somebody's wiki
/// history, and one every machine that clones it gets back. The folder's own `.gitignore`
/// is what says otherwise, and it is written before the copy arrives rather than after it.
///
/// The bare file name rather than a path, so the same line covers a backup rooted a level
/// or two above this folder, and idempotent, because every install writes it again. Best
/// effort: a folder whose ignore file cannot be written is still a folder to install into.
///
/// The shared helper makes the ignore rule identical for both distributions; tests in each
/// crate exercise it against a scratch directory.
///
/// Copy the running program to a stable, *visible* per-user location so file
/// associations ("Open with Lithic") survive updates and app moves, then ask the
/// platform to make it launchable and reachable from its own menu.
///
/// Registration is deliberately non-destructive on every platform: it adds Lithic to
/// each file type's Open With list without stealing any default association. The
/// platform-specific half of every step lives in `platform`.
#[tauri::command]
fn install_monolith() -> Result<InstallResult, String> {
    // The running *image* rather than `current_exe`: where the app is an AppImage, the
    // executable in a temporary mount is what `current_exe` answers with, and copying
    // that produces a file that is gone at the next reboot.
    let source = platform::running_image()
        .ok_or_else(|| "Could not find the program to install".to_string())?;

    // `Documents\Lithic\Lithic.exe`, or `Documents/Lithic/Lithic.AppImage` where the app
    // is an AppImage: user-visible and statically reachable, which is what lets a menu
    // entry pointing at it survive the original being moved.
    // (Copying a running executable is safe on Windows: the source is locked for
    // write/delete, not for read, so self-copy needs no external download.)
    let target = platform::install_target()
        .ok_or_else(|| "Could not resolve a user program directory".to_string())?;
    let target_dir = target
        .parent()
        .map(|parent| parent.to_path_buf())
        .ok_or_else(|| "Could not resolve a user program directory".to_string())?;

    // The folder is also where a first backup proposes to live, so the copy is named in
    // its ignore file before the copy lands there rather than after it.
    if let Some(name) = target.file_name().and_then(|name| name.to_str()) {
        shared_sync_core::ignore_installed_copy(&target_dir, name);
    }

    // Copy only when different to keep timestamps stable across re-installs.
    let needs_copy = match fs::read(&source) {
        Ok(current) => fs::read(&target).map(|existing| existing != current).unwrap_or(true),
        Err(_) => true,
    };
    if needs_copy {
        fs::create_dir_all(&target_dir).map_err(|error| error.to_string())?;
        fs::copy(&source, &target).map_err(|error| error.to_string())?;
        // A copy that will not run is not an install. A no-op where the file arrives
        // runnable, and the executable bit on Linux, where a release download may not
        // have one.
        platform::make_launchable(&target)?;
    }

    // Tidy up a copy left by an earlier install that used the artifact's
    // own name (e.g. Lithic-Offline.exe) instead of the canonical target.
    if let Some(legacy) = source.file_name().map(|name| target_dir.join(name)) {
        if legacy != target {
            let _ = fs::remove_file(&legacy);
        }
    }

    // The menu entry and the associations both point at the *copied* file, so they stay
    // valid even if the original install location changes. Both are best effort: the copy
    // already succeeded, and a missing entry should not turn a working install into a
    // failure the user is told about.
    let entry = match platform::install_launch_entry(&target) {
        Ok(entry) => entry,
        Err(error) => {
            eprintln!("The launcher entry was not written: {}", error);
            None
        }
    };
    if let Err(error) = platform::register_file_associations(&target) {
        eprintln!("File association registration failed: {}", error);
    }

    // Show the installed file so the user sees where it went. Best effort, and on Linux
    // it opens the folder rather than selecting the file: the freedesktop file managers
    // share no argument for "and this one". A platform that cannot do it is not a failed
    // install, so the answer travels back rather than becoming an error.
    let revealed = platform::reveal(&target).is_ok();

    let entry = entry.map(|path| path.to_string_lossy().into_owned());
    Ok(InstallResult {
        path: target.to_string_lossy().into_owned(),
        start_menu: entry.clone(),
        entry,
        revealed,
    })
}

// The Windows Open With registration moved to `platform/windows.rs`, where the other
// two platforms' answers to the same question are read beside it.

// Git for the GitHub sync is in-process via libgit2 — see `gitcore`. There is
// no spawn left anywhere: nothing for the user to install, no PATH to get
// wrong, and no child console window to flash on Windows.

/// Extensions the GitHub sync treats as user documents. Used to report a
/// divergence worth mentioning; every remote-only file is rescued regardless
/// of type so the union push below can never delete one.
const SYNC_DOC_EXTENSIONS: [&str; 7] = ["lith", "json", "md", "tid", "txt", "ipynb", "html"];

/// True for the document types the sync reports on.
fn is_sync_doc(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| SYNC_DOC_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Progress line for the launcher's sync modal. Connect is a handful of long
/// blocking calls (fetch, the rescue writes, commit, push), so the modal shows
/// the stage it is on instead of a dead "Syncing…" label that reads as frozen.
#[derive(Clone, serde::Serialize)]
struct SyncProgress {
    stage: String,
    detail: String,
}

/// What `git_sync_setup` hands back: the summary line for the modal, plus the
/// folder's wikis so a first connect can slot them into recents immediately.
#[derive(serde::Serialize)]
struct GitSyncSetup {
    summary: String,
    recents: Vec<String>,
}

/// A staging line: the total first, then how far along it is, because "0 of
/// 3,910" as the opening line reads like a fault rather than a beginning.
fn stage_label(verb: &str, done: usize, total: usize) -> String {
    if done == 0 {
        format!("{} {} files…", verb, total)
    } else {
        format!("{} {} of {} files…", verb, done, total)
    }
}

/// One stage of the sync: written to the log and emitted to the modal. The log
/// line is why `detail` may be a running count — the modal only needs the
/// latest, but "how far did it get" is the question afterwards. Best effort on
/// the emit: a closed window just means nobody is watching.
fn report(window: &tauri::WebviewWindow, stage: &str, detail: &str) {
    log_sync(&format!("{} · {}", stage, detail));
    let _ = window.emit(
        "git-sync-progress",
        SyncProgress {
            stage: stage.to_string(),
            detail: detail.to_string(),
        },
    );
}

// --- Sync log (disabled) ----------------------------------------------------
// The modal shows one stage and no history, and on Windows this build has no
// console at all, so a sync that stalls or fails leaves nothing to look at
// afterwards. This file used to be that record: which folder, which stage, how
// far it got, and how it ended — appended per stage and rotated at a megabyte.
// It is verbose for ordinary use, so it is commented out; uncomment the block
// below to bring it back for troubleshooting.
//
// To re-enable: restore the static and `sync_log_path` here, then uncomment the
// body of `log_sync` below (the `[+Ns]` offset comes from `SYNC_STARTED`, which
// marks where the current run began, so a stall can be measured from one run's
// start without needing a calendar in a build that has no date library).
// static SYNC_STARTED: Mutex<Option<std::time::Instant>> = Mutex::new(None);
//
// fn sync_log_path() -> Option<PathBuf> {
//     dirs::data_local_dir().map(|dir| dir.join("Lithic").join("sync.log"))
// }

fn log_sync(message: &str) {
    // Body commented out; see the note above. The calls stay in place so
    // re-enabling is a matter of uncommenting here, not rethreading them.
    let _ = message;
    /*
    let Some(path) = sync_log_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::metadata(&path)
        .map(|meta| meta.len() > 1_000_000)
        .unwrap_or(false)
    {
        let _ = fs::remove_file(&path);
    }
    let elapsed = SYNC_STARTED
        .lock()
        .ok()
        .and_then(|slot| *slot)
        .map(|started| started.elapsed().as_secs())
        .unwrap_or(0);
    use std::io::Write;
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[+{}s] {}", elapsed, message);
    }
    */
}

/// Start a run's log: the marker line, then the folder this run acts on.
/// No-op while verbose sync logging is commented out.
fn begin_sync_log(_dir: &Path, _repo: &str) {}

/// What the first-connect merge did, for the message the launcher shows.
#[derive(Debug, Default, PartialEq, Eq)]
struct SyncMerge {
    /// Remote files the local folder did not have; brought down.
    rescued: Vec<String>,
    /// Documents present on both sides with different content. The folder's
    /// copy is kept, so these are reported rather than acted on.
    diverged: Vec<String>,
}

/// The desktop counterpart of the self-host `/setup` rescue step
/// (deploy/github-sync.sh): fetch (never merge working trees), then bring down
/// everything only the remote has.
///
/// The folder is the source of truth and GitHub is the backup, so a document
/// that exists on both sides with different content keeps its local copy — the
/// same thing an ordinary save does, since `git_sync_commit` never pulls.
/// Nothing is ever overwritten on this side, and the remote's previous copy
/// stays in the repository's history.
///
/// Every remote-only file is rescued, not just documents: the push that follows
/// rewrites the remote branch, so anything left behind would be deleted from
/// GitHub. Offline, or a remote branch that does not exist yet, leaves the
/// folder untouched.
fn merge_with_remote_branch(
    dir: &Path,
    progress: &dyn Fn(&str, &str),
) -> Result<SyncMerge, String> {
    let mut merge = SyncMerge::default();
    let repo = gitcore::open(dir)?;
    let url = gitcore::remote_url(&repo, "origin").unwrap_or_default();
    progress("fetch", "Fetching from GitHub…");
    if !gitcore::fetch_main(&repo, &url)? {
        return Ok(merge);
    }
    // Remote-only entries are the slowest part of a first connect on a big
    // repo, so count them up front and report each one as it lands.
    progress("merge", "Comparing with GitHub…");
    let files = match gitcore::files_at(&repo, gitcore::REMOTE_MAIN) {
        Ok(files) => files,
        Err(_) => return Ok(merge),
    };

    let remote_only = files
        .iter()
        .filter(|entry| !dir.join(entry.as_str()).exists())
        .count();
    if remote_only > 0 {
        progress(
            "pull",
            &format!(
                "Pulling {} file{} from GitHub…",
                remote_only,
                if remote_only == 1 { "" } else { "s" }
            ),
        );
    }
    let mut pulled = 0usize;

    for entry in files {
        // Checked per file rather than per stage: a first connect to a repository
        // with thousands of files spends its whole time in this loop, and
        // Cancel has to land somewhere inside it.
        if gitcore::cancelled() {
            return Err("Sync cancelled.".to_string());
        }
        let local = dir.join(&entry);
        if !local.exists() {
            if let Some(parent) = local.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            // Written from the object database rather than checked out, so the
            // bytes are exactly what GitHub holds: no line-ending filter can
            // rewrite a rescued document on its way to disk.
            let bytes = gitcore::bytes_at(&repo, gitcore::REMOTE_MAIN, &entry)?;
            fs::write(&local, bytes).map_err(|error| error.to_string())?;
            pulled += 1;
            if remote_only > 1 {
                progress(
                    "pull",
                    &format!("Pulled {}/{} · {}", pulled, remote_only, entry),
                );
            }
            merge.rescued.push(entry);
            continue;
        }
        if !is_sync_doc(&entry) {
            continue;
        }
        let identical = gitcore::bytes_at(&repo, gitcore::REMOTE_MAIN, &entry)
            .map(|remote| fs::read(&local).map(|local| local == remote).unwrap_or(false))
            .unwrap_or(false);
        if identical {
            // Byte-identical to the remote copy: nothing to report.
            continue;
        }
        merge.diverged.push(entry);
    }

    Ok(merge)
}

/// Point the folder at a remote, merge in what only the remote has, and
/// publish the union. Split out from the command so the whole connect flow can
/// run against a local remote in tests; `remote_url` already embeds the token.
fn sync_with_remote(
    dir: &Path,
    remote_url: &str,
    progress: &dyn Fn(&str, &str),
) -> Result<SyncMerge, String> {
    let created = !dir.join(".git").is_dir();
    let repo = if created {
        gitcore::init(dir)?
    } else {
        gitcore::open(dir)?
    };
    gitcore::ensure_identity(&repo);
    let _ = gitcore::remove_remote(&repo, "origin");
    gitcore::set_remote(&repo, "origin", remote_url)?;
    // Attached now, whatever a Disconnect once said about this folder.
    gitcore::clear_detached(&repo);
    log_sync(&format!(
        "repository {} ({})",
        if created { "created" } else { "opened" },
        dir.display()
    ));

    // A commit must exist before the merge can compare against the remote and
    // before a branch can be pushed.
    if !gitcore::head_exists(&repo) {
        progress("commit", "Committing the folder's files…");
        let staged = gitcore::stage_working_tree(
            &repo,
            Some(gitcore::FIRST_SYNC_FILE_CAP),
            gitcore::cancelled,
            |done, total| progress("commit", &stage_label("Committing", done, total)),
        )?;
        log_sync(&format!(
            "first connect staged {} files (over_cap {} cancelled {})",
            staged.files, staged.over_cap, staged.cancelled
        ));
        // Both exits leave the folder as it was found: nothing staged, nothing
        // committed, and a repository Lithic created is removed again. A
        // declined or cancelled first connect must not leave a `.git` sitting in
        // somebody's Downloads folder.
        if staged.over_cap || staged.cancelled {
            let _ = gitcore::remove_remote(&repo, "origin");
            drop(repo);
            if created {
                let _ = fs::remove_dir_all(dir.join(".git"));
            }
            return Err(if staged.over_cap {
                // The count is exact, because the walk only counts here: nothing
                // was hashed and the index is untouched.
                format!(
                    "This folder holds {} files. Back up the folder your liths live in.",
                    staged.files
                )
            } else {
                "Sync cancelled.".to_string()
            });
        }
        gitcore::commit(&repo, "Initial sync from Lithic", true)?;
    }

    // Everything only GitHub has comes down, the folder keeps its own version of
    // anything that exists on both sides, and then the union goes up.
    let merge = merge_with_remote_branch(dir, progress)?;
    log_sync(&format!(
        "merged: {} rescued, {} kept local",
        merge.rescued.len(),
        merge.diverged.len()
    ));
    if gitcore::cancelled() {
        return Err("Sync cancelled.".to_string());
    }

    progress("commit", "Recording the merged state…");
    let staged = gitcore::stage_working_tree(
        &repo,
        None,
        gitcore::cancelled,
        |done, total| progress("commit", &stage_label("Recording", done, total)),
    )?;
    if staged.cancelled {
        return Err("Sync cancelled.".to_string());
    }
    gitcore::commit(&repo, "System: finalize GitHub sync", false)?;
    gitcore::set_upstream(&repo, "origin", "main");
    progress("push", "Pushing to GitHub…");
    gitcore::push_main(&repo, remote_url, true)?;
    Ok(merge)
}

/// Set up the directory containing `path` as a git repo synced to a GitHub
/// remote — the desktop counterpart of the self-host github-sync workflow:
/// init (if needed), point origin at the repo with the token embedded (same as
/// self-host's oauth2 URL), run the same first-connect merge the CGI does —
/// remote-only files come down, a name clash keeps the local copy — then
/// publish the union, then hand back the folder's wikis so a first connect can
/// populate the launcher's recents. The git work is blocking (libgit2
/// fetch/commit/push over HTTPS), so it runs on the blocking pool rather than
/// holding an async worker for the length of a network round trip, and each
/// stage is reported to the modal as it starts.
#[tauri::command]
async fn git_sync_setup(
    path: String,
    repo: String,
    token: String,
    window: tauri::WebviewWindow,
) -> Result<GitSyncSetup, String> {
    // The folder the dialog named, made when it is the one Lithic itself proposed: a fresh
    // machine has no `Documents\Lithic`, and the first connect is what creates it.
    let proposal = proposed_sync_folder(platform::program_dir().as_deref(), install_folder().as_deref());
    let dir = connect_dir(&path, proposal.as_deref())?;
    let repo = repo.trim().trim_end_matches(".git").trim().to_string();
    if repo.is_empty() || token.trim().is_empty() {
        return Err("Both repository (owner/name) and token are required".to_string());
    }

    let outcome = tauri::async_runtime::spawn_blocking(move || -> Result<GitSyncSetup, String> {
        let url = sync_remote_url(&repo, token.trim());
        // A request left over from a previous run would cancel this one before it
        // did anything.
        gitcore::clear_cancel();
        begin_sync_log(&dir, &repo);
        // The cancel flag belongs to this run and not to the app: left set after a
        // cancelled connect it would abort the next save's push, which would then
        // report a failed backup over a backup nobody asked it to stop.
        let merge = match sync_with_remote(&dir, &url, &|stage, detail| report(&window, stage, detail)) {
            Ok(merge) => {
                gitcore::clear_cancel();
                merge
            }
            Err(error) => {
                gitcore::clear_cancel();
                return Err(error);
            }
        };

        let mut summary = format!("Backed up to github.com/{}", repo);
        if !merge.rescued.is_empty() {
            summary.push_str(&format!(" · pulled {} from GitHub", merge.rescued.len()));
        }
        if !merge.diverged.is_empty() {
            summary.push_str(&format!(" · kept {} local", merge.diverged.len()));
        }
        log_sync(&format!("done · {}", summary));
        Ok(GitSyncSetup {
            summary,
            recents: list_lith_wikis(&dir, WIKI_LIST_LIMIT),
        })
    })
    .await;
    match outcome {
        Ok(Ok(setup)) => Ok(setup),
        Ok(Err(error)) => {
            log_sync(&format!("failed · {}", error));
            Err(error)
        }
        Err(error) => {
            log_sync(&format!("failed · {}", error));
            Err(error.to_string())
        }
    }
}

/// Stop the running connect at its next checkpoint.
///
/// Returns immediately: the work carries on to the end of whatever libgit2 call
/// it is inside, then unwinds and reports its own outcome. The launcher must
/// therefore keep showing progress until `git_sync_setup` itself answers rather
/// than treating this as having finished the job.
#[tauri::command]
fn git_sync_cancel() {
    gitcore::cancel();
}

/// Absolute paths of the folder's own `.lith` wikis, newest first: what a first
/// connect drops into the launcher's recents, so the wikis GitHub just handed
/// the user are visible without hunting through the mount dialog.
///
/// Flat on purpose — top-level files only, nothing from subfolders. A synced
/// folder is one unit the user adds, and wikis that ride along from deeper in
/// the tree are the ones that later become a support headache: rename the
/// parent and the backup quietly stops matching. A subfolder worth backing up
/// is a folder the user adds on its own.
///
/// `max_results` is a parameter because the two callers want different things:
/// a first connect samples the newest wikis to put a few rows in front of the
/// user, while a rebuild re-indexes as much as it can find.
const WIKI_LIST_LIMIT: usize = 20;
const REINDEX_LIST_LIMIT: usize = 500;

fn list_lith_wikis(dir: &Path, max_results: usize) -> Vec<String> {
    let mut found: Vec<(std::time::SystemTime, String)> = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.to_ascii_lowercase().ends_with(".lith") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        found.push((modified, entry.path().to_string_lossy().into_owned()));
    }
    found.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    found
        .into_iter()
        .take(max_results)
        .map(|(_, path)| path)
        .collect()
}

/// The managed repository backing each of these wiki paths, as the folder that
/// contains it — absent when no repository covers the path.
///
/// Walks *up* from each file, because the commit does: staging is recursive, so
/// a wiki in `Lithic/projects/` really is published by the repository at
/// `Lithic/`. Reporting it as un-backed-up would be false, and worse, it would
/// point the user at "back up this folder" for a folder inside a repository —
/// which git handles badly. Answering this in one call also spares the desktop
/// app a status round trip per ancestor per row.
///
/// Discovery stays flat (`list_lith_wikis`); this only resolves containment for
/// a file the user already has in front of them.
#[tauri::command]
fn git_sync_coverage(paths: Vec<String>) -> std::collections::HashMap<String, String> {
    let mut backed: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for path in paths {
        if let Some(root) = sync_dir_of(Path::new(&path)).and_then(|dir| managed_root_for(&dir)) {
            backed.insert(path.clone(), root.to_string_lossy().into_owned());
        }
    }
    backed
}

/// The folder a sync path names: the path itself when it is a folder, else the
/// folder holding it.
///
/// Commands address a Lith, but the launcher also hands over a folder once it has
/// resolved which folder the backup acts on, and a rebuild hands over whichever of
/// the two it holds. Accepting both keeps one command serving both callers, rather
/// than a mode flag or a second command per subject.
fn sync_dir_of(given: &Path) -> Option<PathBuf> {
    if given.is_dir() {
        return Some(given.to_path_buf());
    }
    given.parent().map(Path::to_path_buf)
}

/// Whether this folder is itself a repository Lithic manages.
///
/// The marker is an origin URL Lithic wrote, with the token embedded — the same
/// one self-host writes — and it is what keeps a git folder the user made
/// themselves out of every automatic commit and push.
fn is_managed_dir(dir: &Path) -> bool {
    dir.join(".git").is_dir() && managed_remote_url(dir).is_some()
}

/// Whether a Lithic attachment here is *finished*: the marker **and** a commit.
///
/// A stricter question than `is_managed_dir`, and deliberately so. A connect that
/// was killed, or refused for the folder holding thousands of files, leaves the
/// marker behind with no commit — measured on the user's machine, a Downloads
/// folder carrying `remote.origin.url` and no branch at all. Treating that as an
/// attachment is what would keep aiming the backup at the folder that failed. A save
/// is still committed into such a folder (a save only needs the marker); what it
/// cannot do is outrank the folder the user actually attached.
fn is_attached(dir: &Path) -> bool {
    is_managed_dir(dir) && has_commit(dir)
}

/// Whether Lithic has ever committed here — so a repository it made is on disk,
/// whatever became of the remote.
fn has_commit(dir: &Path) -> bool {
    gitcore::open(dir)
        .map(|repo| gitcore::head_exists(&repo))
        .unwrap_or(false)
}

/// Whether the folder the app is installed in leaves a repository a previous
/// attachment made, which is the one thing `is_attached` cannot tell apart from a
/// first connect.
///
/// The marker is deliberately not required here, and that asymmetry is the point:
/// `is_attached` walks up from a file the user happened to open — possibly inside a
/// source checkout — so it demands positive proof the folder is Lithic's, while these
/// are only ever the app's own folders. Meanwhile a remote *can* legitimately be gone
/// while the attachment is real: a Disconnect removes it, and a stalled connect can
/// lose it. A commit is what a previous attachment leaves behind either way — the
/// measured case being the user's `Documents\Lithic`, whose commits survive and whose
/// origin does not. A repository the user deliberately disconnected is not preferred
/// again (`lithic.detached`), which is also the only way to point the backup at a
/// different folder afterwards.
fn is_left_repository(dir: &Path) -> bool {
    if !dir.join(".git").is_dir() || !has_commit(dir) {
        return false;
    }
    gitcore::open(dir)
        .map(|repo| !gitcore::is_detached(&repo))
        .unwrap_or(false)
}

/// Every folder at or above `dir`, nearest first. Walks up because that is what a
/// commit does: staging is recursive, so a wiki in a subfolder is published by the
/// repository at the root.
fn walk_up(dir: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    std::iter::successors(Some(dir.to_path_buf()), |current| {
        current.parent().map(Path::to_path_buf)
    })
}

/// The nearest folder at or above `dir` that is a repository Lithic manages.
fn managed_root_for(dir: &Path) -> Option<PathBuf> {
    walk_up(dir).find(|candidate| is_managed_dir(candidate))
}

/// The nearest folder at or above `dir` that is a finished attachment.
fn attached_root_for(dir: &Path) -> Option<PathBuf> {
    walk_up(dir).find(|candidate| is_attached(candidate))
}

/// The folder the app installs itself into: `Documents` beside it on every platform.
fn install_folder() -> Option<PathBuf> {
    platform::install_dir()
}

/// Where a Lithic library lives, best first.
///
/// `Documents\Lithic` is the folder the app installs into and the one liths are
/// meant to live in, so it is the first candidate whether or not the app was
/// installed from here. The running exe's own folder is the second: a portable or
/// thumb-drive bundle keeps its liths beside the program, which is also where the
/// mount dialog starts looking.
fn library_folders() -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = Vec::new();
    if let Some(dir) = install_folder() {
        folders.push(dir);
    }
    if let Some(dir) = platform::program_dir() {
        if !folders.contains(&dir) {
            folders.push(dir);
        }
    }
    folders
}

/// The folder Lithic itself prefers, given the path the launcher derived on its
/// own. Two rules, in this order:
///
/// 1. the folder behind `derived`, when Lithic already backs it up — the Lith the
///    user is looking at is the one they mean;
/// 2. a library folder a previous attachment left a repository in.
///
/// The second rule is what stops a stray file from moving the backup: save one
/// exported Lith into Downloads and it becomes the newest recent row, and the
/// folder derived from that row would otherwise become what the next connect
/// commits — the measured failure this exists to prevent, a first connect aimed at
/// a Downloads folder of 3,910 files. Nothing here overrules a folder the launcher
/// derived from the picker: `None` means the caller keeps what it chose, which is
/// also what a Disconnect leaves behind — the folder you are working in is the next
/// thing the dialog proposes.
fn preferred_sync_folder(derived: Option<&Path>, libraries: &[PathBuf]) -> Option<PathBuf> {
    if let Some(root) = derived.and_then(sync_dir_of).and_then(|dir| attached_root_for(&dir)) {
        return Some(root);
    }
    libraries.iter().find(|dir| is_left_repository(dir)).cloned()
}

/// The folder the backup should act on, with the user's own pick in front of Lithic's
/// inference.
///
/// A separate function rather than a rule inside `preferred_sync_folder` on purpose: that
/// one is Lithic working out which folder the user means from evidence, and this is the
/// user having said so. The order is deliberate and so is the check — a recorded folder
/// that is not on this machine falls through to the inference instead of naming a path
/// that is not there.
fn resolved_sync_folder(chosen: Option<&Path>, derived: Option<&Path>, libraries: &[PathBuf]) -> Option<PathBuf> {
    if let Some(dir) = chosen.filter(|dir| dir.is_dir()) {
        return Some(dir.to_path_buf());
    }
    preferred_sync_folder(derived, libraries)
}

/// Whether a folder keeps a Lith of its own. Flat, because that is how every other
/// reader here lists a folder: a wiki in a subfolder belongs to that subfolder.
fn holds_a_lith(dir: &Path) -> bool {
    !list_lith_wikis(dir, 1).is_empty()
}

/// The folder to propose when Lithic has nothing of its own to go on: a fresh download
/// with no recents, no open Lith and no repository anywhere.
///
/// The running exe's own folder, but only where that folder is evidence rather than an
/// accident of where the program was unzipped. Evidence is the app's own install folder
/// (`Documents\Lithic`, where liths are meant to live, and where the installer puts the
/// program) or a bundle that already keeps a Lith beside the program, which is the
/// portable case this rule exists for. Anywhere else says nothing about where the liths
/// are: a Downloads folder, an extracted zip, a `Program Files` install. And a proposal
/// is not free, because the first connect commits what it finds and a repository that
/// exists is what every rule above it prefers from then on — the measured version of
/// that mistake being a first connect aimed at a Downloads folder of 3,910 files.
/// Failing both, the folder the app installs into (`Documents\Lithic`), whether or not it
/// is there yet: a machine that has never synced has never made it, and `connect_dir`
/// makes it when the first connect runs. Pre-filling it is the whole point, because the
/// alternative is asking somebody setting up a new device to invent the folder their own
/// backup already lives in. Only a machine with no Documents folder to name at all has
/// nothing to propose, and the dialog asks instead of guessing.
fn proposed_sync_folder(exe: Option<&Path>, install: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = exe {
        if install == Some(dir) || holds_a_lith(dir) {
            return Some(dir.to_path_buf());
        }
    }
    install.map(Path::to_path_buf)
}

/// The folder a connect acts on: the path the launcher named, made first when it is the
/// folder Lithic proposed and it is not on disk yet.
///
/// `sync_dir_of` must not be asked about that folder, which is the whole reason this
/// function exists: it answers the folder *holding* a path that is not a directory, so a
/// `Documents\Lithic` the machine has never made would resolve to `Documents` and the
/// first connect would commit the user's entire documents folder — the same measured
/// failure the proposal rules exist to prevent, one folder up. So the proposal is
/// recognised by name and made, and every other path keeps the rule it had.
///
/// Nothing is ever made for a path the launcher derived: a stale recents row naming a
/// folder that is gone must not turn that name into a new folder, because the answer to
/// where a backup goes has to come from the user rather than from an old row.
fn connect_dir(path: &str, proposal: Option<&Path>) -> Result<PathBuf, String> {
    let given = Path::new(path);
    if given.is_dir() {
        return Ok(given.to_path_buf());
    }
    if proposal.is_some_and(|dir| dir == given) {
        fs::create_dir_all(given).map_err(|error| error.to_string())?;
        return Ok(given.to_path_buf());
    }
    sync_dir_of(given)
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| format!("Cannot resolve a folder for {}", path))
}

/// The folder the backup acts on, in the order the answers outrank each other: the pick
/// recorded in the sidecar, then Lithic's inference, then — only when the launcher named
/// nothing that is on this machine — the proposed folder.
///
/// The proposal is last and conditional, which is the whole reason it is here rather than
/// another rule inside `preferred_sync_folder`: a derived path that names a Lith on this
/// machine is the launcher saying which Lith the user is looking at, and the folder that path
/// implies beats a proposal about the program's own folder. A proposal that outranked it would
/// aim the backup at the folder the app happens to sit in while the user was working somewhere
/// else entirely, and `None` is the same answer it always was for that case: the launcher keeps
/// the folder it worked out.
///
/// A derived path that is *not* here has no such claim to make, and this is the case the rule
/// exists for as much as an empty launcher is. A recents row outlives the Lith it names, and a
/// folder is no evidence that the Lith inside it still is — deleting a Lith is easier than
/// deleting the folder it was in. `None` there would hand the launcher back a path nothing can
/// act on: measured as a dialog naming a folder that is gone, with no advice line under it
/// (the "save a Lith first" line is about the launcher having nothing, and it does have a row),
/// and a Connect that answers `Cannot resolve a folder for …` after the fact. The proposal
/// answers instead, which is the folder a machine with no recents at all is offered.
fn answer_folder(
    chosen: Option<&Path>,
    derived: Option<&Path>,
    libraries: &[PathBuf],
    proposal: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(dir) = resolved_sync_folder(chosen, derived, libraries) {
        return Some(dir);
    }
    if derived.is_some_and(Path::exists) {
        return None;
    }
    proposal.map(Path::to_path_buf)
}

/// What `git_sync_folder` answers, and why it is two fields rather than one: the dialog
/// names the folder it is about to act on, and it also has to know whether that folder is
/// the user's own pick — the only case where offering to go back to the automatic one makes
/// sense.
#[derive(serde::Serialize)]
struct SyncFolderAnswer {
    /// `None` means nothing is attached near either and nothing can be proposed, and the
    /// launcher draws the folder line empty — see `preferred_sync_folder` and
    /// `proposed_sync_folder`.
    folder: Option<String>,
    /// The folder in force is the one the sidecar records, not one Lithic worked out.
    overridden: bool,
}

/// The folder the desktop app's backup should act on, given the path the launcher derived
/// for itself.
#[tauri::command]
fn git_sync_folder(derived: Option<String>) -> SyncFolderAnswer {
    let chosen = chosen_sync_folder();
    // An empty string is a launcher with nothing to name, not a folder called nothing.
    let derived = derived.filter(|path| !path.trim().is_empty());
    let proposal = proposed_sync_folder(platform::program_dir().as_deref(), install_folder().as_deref());
    let folder = answer_folder(
        chosen.as_deref(),
        derived.as_deref().map(Path::new),
        &library_folders(),
        proposal.as_deref(),
    );
    SyncFolderAnswer {
        folder: folder.map(|dir| dir.to_string_lossy().into_owned()),
        overridden: chosen.is_some(),
    }
}

/// Every `.lith` under a folder, for the launcher's re-index.
///
/// Accepts a folder or any file inside it, so the caller can hand over the same
/// path it uses as its sync target without knowing which it holds.
#[tauri::command]
fn list_folder_liths(path: String) -> Vec<String> {
    let Some(dir) = sync_dir_of(Path::new(&path)) else {
        return Vec::new();
    };
    list_lith_wikis(&dir, REINDEX_LIST_LIMIT)
}

/// The origin URL of a folder Lithic manages, if it manages one. Saves only
/// auto-commit in these repositories: Lithic's remotes embed the oauth2 token
/// (the marker self-host uses too), so opening a file from a git folder the
/// user made themselves never causes it to be committed or pushed anywhere.
fn managed_remote_url(dir: &Path) -> Option<String> {
    let repo = gitcore::open(dir).ok()?;
    let url = gitcore::remote_url(&repo, "origin")?;
    url.contains(git_sync_contract::MANAGED_MARKER).then_some(url)
}

/// Lithic's remote shape: the token is embedded in the URL, exactly as
/// self-host's github-sync.sh writes it, and it doubles as the marker that
/// tells us a folder is ours to commit into. One function builds it so the
/// connect path and the reconnect path cannot drift apart.
fn sync_remote_url(repo: &str, token: &str) -> String {
    shared_sync_core::managed_url(repo, token)
}

/// A managed remote taken apart. The embedded token is what marks the folder
/// as ours; owner/name are what a health check needs to address the repository.
use crate::shared_sync_core::ManagedRemote;

/// Split `https://oauth2:<token>@github.com/<owner>/<name>.git` back into its
/// parts, for the callers that need the repository and the credential rather
/// than the raw URL.
///
/// Lenient about the path — a missing `.git` or a trailing slash still parses —
/// because this also reads remotes an older Lithic or self-host may have
/// written. A URL that carries the marker but cannot be read reports as
/// malformed to the user, which is a state reconnect can repair.
fn parse_managed_remote(url: &str) -> Option<ManagedRemote> {
    shared_sync_core::parse_managed_remote(url)
}

/// What one save's backup did.
///
/// `pushed: false` with no error means there was nothing for Lithic to do — the
/// folder is not a managed sync repository. With an error it means the copy on
/// GitHub is now behind. Either way the save itself succeeded, which is why a
/// failed push is reported here rather than returned as a failure: an offline
/// save must still work.
#[derive(serde::Serialize)]
struct GitSyncCommit {
    /// The folder is a Lithic-managed repository, so this save was a backup.
    /// Told apart from "nothing to do" because only a real push proves the
    /// connection works, and the launcher must not read silence as success.
    managed: bool,
    pushed: bool,
    error: Option<String>,
}

impl GitSyncCommit {
    fn nothing() -> Self {
        Self { managed: false, pushed: false, error: None }
    }

    fn ok() -> Self {
        Self { managed: true, pushed: true, error: None }
    }

    fn failed(error: String) -> Self {
        Self { managed: true, pushed: false, error: Some(error) }
    }
}

/// What this app has done about backups since it started: why each folder's last
/// backup failed, if it did, and which backups are running right now.
///
/// The save that fails happens inside the engine document, which is a rewrite of
/// the launcher page — so the event it fires has nowhere to land, and the icon
/// only learns about it when the launcher comes back. Remembering the outcome
/// here is what makes a backup that stopped landing visible at all, instead of a
/// log line nobody reads.
///
/// "Running right now" is recorded for the same reason in reverse: coming back
/// from a wiki reloads the launcher, and the push triggered by that wiki's exit
/// save is still in progress in Rust. Without this the icon would look idle
/// while a backup is genuinely under way.
#[derive(Default)]
struct CommitLog {
    failures: Mutex<std::collections::HashMap<String, String>>,
    /// Counted rather than flagged, so two backups of one folder cannot clear the
    /// mark when only the first of them finishes.
    in_flight: Mutex<std::collections::HashMap<String, u32>>,
}

impl CommitLog {
    /// `None` clears the folder: a push that landed is the fix, so there is
    /// nothing left to warn about.
    fn record(&self, folder: &str, error: Option<String>) {
        let Ok(mut log) = self.failures.lock() else { return };
        match error {
            Some(error) => {
                log.insert(folder.to_string(), error);
            }
            None => {
                log.remove(folder);
            }
        }
    }

    fn last_error(&self, folder: &str) -> Option<String> {
        self.failures.lock().ok()?.get(folder).cloned()
    }

    /// A backup of this folder has started. Called before the git work, because
    /// the push — the long part — is what the launcher can come back and ask
    /// about.
    fn begin(&self, folder: &str) {
        let Ok(mut map) = self.in_flight.lock() else { return };
        *map.entry(folder.to_string()).or_insert(0) += 1;
    }

    /// That backup finished, however it finished.
    fn finish(&self, folder: &str) {
        let Ok(mut map) = self.in_flight.lock() else { return };
        match map.get_mut(folder) {
            Some(count) if *count > 1 => *count -= 1,
            _ => {
                map.remove(folder);
            }
        }
    }

    fn in_flight(&self, folder: &str) -> bool {
        self.in_flight
            .lock()
            .map(|map| map.contains_key(folder))
            .unwrap_or(false)
    }
}

/// The log's key for a folder: separators normalized, because the same folder
/// arrives here from the engine's own saver and from the launcher's recent list,
/// and those two do not have to spell it with the same slash. A key that missed
/// would silently drop the one signal that a backup stopped landing.
fn folder_key(dir: &Path) -> String {
    dir.to_string_lossy().replace('\\', "/")
}

/// Process-wide on purpose: this is process-scoped truth about what this app has
/// done since it started, and the commands that read and write it are stateless
/// by design (an async command holding a managed `State` borrow cannot span an
/// await, which is exactly what a heartbeat does).
static COMMIT_LOG: std::sync::OnceLock<CommitLog> = std::sync::OnceLock::new();

fn commit_log() -> &'static CommitLog {
    COMMIT_LOG.get_or_init(CommitLog::default)
}

/// The synchronous half: stage the file, commit it, and push.
fn commit_saved_file(
    dir: &Path,
    file: &Path,
    url: &str,
    message: &str,
) -> Result<GitSyncCommit, String> {
    let repo = gitcore::open(dir)?;
    gitcore::ensure_identity(&repo);

    let Some(file_name) = file.file_name().and_then(|name| name.to_str()) else {
        return Ok(GitSyncCommit::nothing());
    };
    gitcore::stage_path(&repo, file_name)?;
    gitcore::commit(&repo, message, false)?;
    // Push best-effort: offline saves must still succeed locally. The failure
    // travels back to the launcher instead of only into a log line, so a green
    // icon can never sit over a backup that stopped landing.
    match gitcore::push_main(&repo, url, false) {
        Ok(()) => Ok(GitSyncCommit::ok()),
        Err(error) => {
            eprintln!("git push skipped: {}", error);
            Ok(GitSyncCommit::failed(error))
        }
    }
}

/// Auto-commit of one saved file, recording what the backup did so the launcher
/// can report it later. Skips non-synced folders so plain saves never error, and
/// runs the git work — including a network push — on the blocking pool rather
/// than holding an async worker for the length of a round trip.
async fn git_sync_commit_inner(
    path: String,
    message: String,
    log: &CommitLog,
) -> Result<GitSyncCommit, String> {
    let file = PathBuf::from(&path);
    let dir = match file.parent().filter(|parent| parent.is_dir()) {
        Some(dir) => dir.to_path_buf(),
        None => return Ok(GitSyncCommit::nothing()),
    };
    if !dir.join(".git").is_dir() {
        return Ok(GitSyncCommit::nothing());
    }
    // A save is not the operation a Connect's Cancel was aimed at, so it starts
    // with a clean flag: only a request that arrives while this push is in
    // flight can stop it.
    gitcore::clear_cancel();
    // Only auto-commit in repos Lithic configured itself: its remotes embed
    // the oauth2 token, mirroring self-host, so a git folder the user opened a
    // file from is never touched by saves.
    let Some(url) = managed_remote_url(&dir) else {
        return Ok(GitSyncCommit::nothing());
    };
    let folder = folder_key(&dir);
    // Bracket the whole git call, push included: this is what lets the launcher
    // show "syncing" for a backup that outlives the wiki page that started it.
    log.begin(&folder);
    let joined = tauri::async_runtime::spawn_blocking(move || {
        commit_saved_file(&dir, &file, &url, &message)
    })
    .await;
    // Cleared before the join is inspected, so a task that died cannot leave the
    // icon pulsing forever.
    log.finish(&folder);
    let outcome = joined.map_err(|error| error.to_string())?;

    match outcome {
        Ok(commit) => {
            log.record(&folder, commit.error.clone());
            Ok(commit)
        }
        Err(error) => {
            // A stage or commit failure is just as much a backup that did not
            // happen as a rejected push.
            log.record(&folder, Some(error.clone()));
            Err(error)
        }
    }
}

#[tauri::command]
async fn git_sync_commit(path: String, message: String) -> Result<GitSyncCommit, String> {
    git_sync_commit_inner(path, message, commit_log()).await
}

// The trail's size is the launcher's own number, generated into `git_sync_contract` from
// `launcher-ui/src/git-sync-contract.ts`, so the page and this backend cannot drift.

/// The folder's history: the newest commits on the branch the sync publishes.
///
/// Empty rather than an error when this folder is not one Lithic manages. The dialog that asks
/// is the same one that would then offer to connect it, and "there is no trail here" is the
/// state it draws, not a fault to report to somebody who never asked for a backup.
#[tauri::command]
fn git_sync_history(path: String, limit: Option<usize>) -> Result<Vec<gitcore::CommitRow>, String> {
    let Some(dir) = sync_dir_of(Path::new(&path)).filter(|dir| dir.is_dir()) else {
        return Ok(Vec::new());
    };
    if managed_remote_url(&dir).is_none() {
        return Ok(Vec::new());
    }
    let repo = gitcore::open(&dir)?;
    gitcore::log(
        &repo,
        limit
            .unwrap_or(git_sync_contract::TRAIL_LIMIT)
            .clamp(1, git_sync_contract::TRAIL_LIMIT_MAX),
    )
}

/// What a revert hands back. `error` is the push's, when there was one: the folder is back at
/// the target either way, and a backup that did not land has to be visible rather than implied.
#[derive(serde::Serialize)]
struct GitSyncRevert {
    /// The commit the revert added, shortened.
    short: String,
    /// The commit it went back to, shortened.
    target: String,
    /// How many paths moved.
    changes: usize,
    /// Whether the folder's own uncommitted work was committed first, which the trail it draws
    /// next will show.
    saved_first: bool,
    error: Option<String>,
}

/// The synchronous half of a revert: whatever the folder has not committed goes in first, then
/// the tree goes back to the target as a new commit, then it is pushed.
///
/// The push is best-effort for the same reason a save's is: a revert made offline is still a
/// revert, and the failure travels back to the dialog instead of failing the operation.
fn revert_folder(dir: &Path, target: &str, url: &str) -> Result<GitSyncRevert, String> {
    let repo = gitcore::open(dir)?;
    gitcore::ensure_identity(&repo);
    // The folder's own work first, so a revert can never discard a change git was never given.
    // Nothing to commit is not a failure: it leaves the trail one commit shorter, which is what
    // a folder with nothing pending should look like.
    let saved_first = match gitcore::stage_tracked_changes(&repo)? {
        0 => false,
        _ => gitcore::commit(&repo, gitcore::PRE_REVERT_MESSAGE, false)?.is_some(),
    };
    let report = gitcore::revert_to(&repo, target)?;
    let error = match gitcore::push_main(&repo, url, false) {
        Ok(()) => None,
        Err(error) => {
            eprintln!("git push skipped: {}", error);
            Some(error)
        }
    };
    Ok(GitSyncRevert {
        short: report.short,
        target: report.target,
        changes: report.changes,
        saved_first,
        error,
    })
}

/// Put the instance back as it was at one of its own commits.
///
/// Async and on the blocking pool for the reason a save is: the push is a round trip, and a
/// modal that waits for one is a modal that cannot draw its own progress. The outcome is
/// recorded in the commit log as well as returned, so the heading's sync mark goes red here the
/// same way it does for a save whose push failed.
#[tauri::command]
async fn git_sync_revert(path: String, commit: String) -> Result<GitSyncRevert, String> {
    let file = PathBuf::from(&path);
    let Some(dir) = file.parent().filter(|parent| parent.is_dir()) else {
        return Err("There is no backup folder here".to_string());
    };
    let Some(url) = managed_remote_url(dir) else {
        return Err("This folder is not backed up to GitHub".to_string());
    };
    let dir = dir.to_path_buf();
    // A revert is its own operation, so it starts with a clean flag: only a Cancel pressed while
    // this one runs may stop it, never one aimed at the connect before it.
    gitcore::clear_cancel();
    let folder = folder_key(&dir);
    let log = commit_log();
    log.begin(&folder);
    let joined = tauri::async_runtime::spawn_blocking(move || revert_folder(&dir, &commit, &url)).await;
    log.finish(&folder);
    let outcome = joined.map_err(|error| error.to_string())?;
    match outcome {
        Ok(revert) => {
            log.record(&folder, revert.error.clone());
            Ok(revert)
        }
        Err(error) => {
            log.record(&folder, Some(error.clone()));
            Err(error)
        }
    }
}

// --- GitHub OAuth device flow ------------------------------------------------
// The self-host launcher proxies these two GitHub endpoints through its CGI
// handler (deploy/github-sync.sh) because a browser can't call them directly.
// The desktop app has no such restriction: tauri::api::http (reqwest) calls
// GitHub from Rust, so the same GitHub App device flow works server-free.

/// Device-flow app client id (the "Lithic Sync" GitHub App). Same shape as
/// self-host's GITHUB_CLIENT_ID; overridable for local testing.
fn github_client_id() -> String {
    std::env::var("GITHUB_CLIENT_ID")
        .unwrap_or_else(|_| "Iv23lippjEJMp4KLlLKI".to_string())
}

/// One shared outbound HTTP client.
///
/// reqwest's client owns the connection pool and the TLS configuration, and v1's
/// `tauri::api::http` wrapper built a fresh one per call — the device flow polls
/// every few seconds, so that re-handshook on every poll. Redirects are capped
/// rather than unlimited: GitHub and a self-hosted instance each answer with a
/// small number of their own, and nothing here should be walked further.
fn http_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::limited(3))
                .build()
                .ok()
        })
        .as_ref()
}

async fn github_post_form(url: &str, form: &str) -> Result<serde_json::Value, String> {
    let client = http_client().ok_or_else(|| "no HTTP client".to_string())?;
    let response = client
        .post(url)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form.to_string())
        .send()
        .await
        .map_err(|error| error.to_string())?;
    // Deliberately not `error_for_status`: GitHub reports an expired device code
    // and a rate limit as a 4xx whose *body* says so, and the poller reads it.
    response.json().await.map_err(|error| error.to_string())
}

async fn github_api_get(url: &str, token: &str) -> Result<serde_json::Value, String> {
    let client = http_client().ok_or_else(|| "no HTTP client".to_string())?;
    let mut request = client
        .get(url)
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "Lithic-Sync");
    // An empty token means the public API: GitHub rejects a bare `Bearer `, so
    // the header is left off entirely rather than sent empty.
    if !token.is_empty() {
        request = request.header("Authorization", format!("Bearer {}", token));
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    if status >= 400 {
        return Err(format!("GitHub API returned {}", status));
    }
    response.json().await.map_err(|error| error.to_string())
}

async fn github_api_post(url: &str, token: &str, json: &serde_json::Value) -> Result<serde_json::Value, String> {
    let client = http_client().ok_or_else(|| "no HTTP client".to_string())?;
    let response = client
        .post(url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "Lithic-Sync")
        .header("Content-Type", "application/json")
        .json(json)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    // Parsed tolerantly: the error message is worth having, but a non-JSON error
    // page must still surface as the status rather than a decode failure.
    let data = response
        .json::<serde_json::Value>()
        .await
        .unwrap_or(serde_json::Value::Null);
    if status >= 400 {
        let message = data
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("request failed");
        return Err(format!("GitHub API error ({}): {}", status, message));
    }
    Ok(data)
}

fn json_str(value: &serde_json::Value, key: &str) -> Option<String> {
    value.get(key).and_then(|field| field.as_str()).map(|field| field.to_string())
}

/// Step 1 of the device flow: ask GitHub for a user code to authorize the
/// Lithic Sync app. Mirrors self-host's /api/github/device-code handler.
#[tauri::command]
async fn github_device_code() -> Result<serde_json::Value, String> {
    let form = format!("client_id={}&scope=repo", github_client_id());
    let data = github_post_form("https://github.com/login/device/code", &form).await?;
    if let Some(error) = json_str(&data, "error") {
        return Err(json_str(&data, "error_description").unwrap_or(error));
    }
    Ok(data)
}

/// Step 2 of the device flow: poll the token endpoint while the user
/// authorizes. Returns `pending` until GitHub issues the access token.
#[tauri::command]
async fn github_device_poll(device_code: String) -> Result<serde_json::Value, String> {
    let form = format!(
        "client_id={}&device_code={}&grant_type=urn:ietf:params:oauth:grant-type:device_code",
        github_client_id(),
        device_code
    );
    let data = github_post_form("https://github.com/login/oauth/access_token", &form).await?;
    if let Some(token) = json_str(&data, "access_token") {
        return Ok(serde_json::json!({ "access_token": token }));
    }
    match json_str(&data, "error").as_deref() {
        // Expected while the user is still typing the code.
        Some("authorization_pending") => Ok(serde_json::json!({ "pending": true })),
        // GitHub asks the client to back off; surfaced so the poller can wait longer.
        Some("slow_down") => Ok(serde_json::json!({ "pending": true, "slow_down": true })),
        Some(error) => Err(json_str(&data, "error_description").unwrap_or_else(|| error.to_string())),
        None => Err("GitHub did not return a token".to_string()),
    }
}

#[derive(serde::Serialize)]
struct ManagedRepo {
    full_name: String,
}

/// Repos the user owns, filtered client-side by the UI for Lithic-managed
/// names (parity with self-host's /api/github/list-repos).
#[tauri::command]
async fn github_list_repos(token: String) -> Result<Vec<ManagedRepo>, String> {
    let data = github_api_get(
        "https://api.github.com/user/repos?type=owner&sort=updated&per_page=100",
        token.trim(),
    )
    .await?;
    let array = match data.as_array() {
        Some(array) => array.clone(),
        None => return Err("Unexpected response from GitHub".to_string()),
    };
    Ok(array
        .iter()
        .filter_map(|repo| {
            let full_name = json_str(repo, "full_name")?;
            Some(ManagedRepo { full_name })
        })
        .collect())
}

/// Create a private sync repo (parity with self-host's /api/github/create-repo).
#[tauri::command]
async fn github_create_repo(token: String, name: String) -> Result<ManagedRepo, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Repository name is required".to_string());
    }
    let data = github_api_post(
        "https://api.github.com/user/repos",
        token.trim(),
        &serde_json::json!({
            "name": name,
            "private": true,
            "description": "Lithic Automated Sync"
        }),
    )
    .await?;
    let full_name = json_str(&data, "full_name").ok_or_else(|| "GitHub did not return the new repository".to_string())?;
    Ok(ManagedRepo { full_name })
}

#[derive(serde::Serialize)]
struct GitSyncStatus {
    connected: bool,
    repo: String,
    /// A backup of this folder is running right now, so the launcher can say so
    /// instead of showing an idle icon over work in progress.
    in_flight: bool,
}

/// Status for the reactive sync icon: connected only when the file's folder
/// is a git repo whose origin was configured by Lithic (oauth2 remote, same
/// marker git_sync_commit uses).
#[tauri::command]
fn git_sync_status(path: String) -> Option<GitSyncStatus> {
    let dir = sync_dir_of(Path::new(&path))?;
    if !dir.join(".git").is_dir() {
        return None;
    }
    let url = managed_remote_url(&dir)?;
    let repo = url
        .split("github.com/")
        .nth(1)
        .map(|tail| tail.trim_end_matches(".git").trim().to_string())
        .unwrap_or_else(|| "github repository".to_string());
    let in_flight = commit_log().in_flight(&folder_key(&dir));
    Some(GitSyncStatus { connected: true, repo, in_flight })
}

/// Disconnect: drop the managed origin remote, and forget the folder pick that aimed the
/// backup. Refuses to touch repos the user configured themselves (no oauth2 marker) —
/// those aren't ours.
#[tauri::command]
fn git_sync_disconnect(path: String) -> Result<(), String> {
    disconnect_sync_folder(&path, platform::state_dir().as_deref())
}

/// The disconnect itself, with the sidecar directory named by the caller so the whole of it
/// — the detached mark and the forgotten pick — can be tested against a folder of its own.
fn disconnect_sync_folder(path: &str, sidecar: Option<&Path>) -> Result<(), String> {
    let dir = sync_dir_of(Path::new(path))
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| format!("Cannot resolve a folder for {}", path))?;
    let repo = gitcore::open(&dir)?;
    let url = gitcore::remote_url(&repo, "origin").unwrap_or_default();
    if !url.contains("oauth2:") {
        return Err("This folder is not a Lithic-managed sync folder".to_string());
    }
    gitcore::remove_remote(&repo, "origin")?;
    // Recorded, because the commits stay behind: without it the launcher would keep
    // preferring this folder and there would be no way to back up another one.
    gitcore::mark_detached(&repo);
    // The pick was made for the backup that just ended, and the dialog offers the folder
    // picker only while setting one up — so a folder recorded for a backup that is gone is
    // a choice nobody can see or undo. Forgetting it hands the next setup back to the
    // automatic rules, which work the folder out from evidence. Best-effort, because the
    // disconnect is what the user asked for: failing to rewrite a preference must not read
    // as a failed disconnect.
    if let Some(dir) = sidecar {
        let _ = set_sync_folder_in(dir, None);
    }
    Ok(())
}

// --- Bookmarked instances (the meta-launcher) --------------------------------
// A self-hosted instance usually serves its manifest and favicon without
// `Access-Control-Allow-Origin` unless its operator added one, and a browser
// cannot tell a blocked-but-fine instance from a dead host: both reject the
// fetch, because a CORS-blocked response is withheld from the script entirely.
// Measured against a stock self-host deployment: `/manifest.json` answers 200
// with no such header, so the launcher's own probe reported "not a Lithic
// instance" about a perfectly good one. The desktop app asks from Rust instead,
// where the real status and the real bytes are visible, which is what makes
// bookmarking work at all.

/// What a cross-origin probe of another instance learned.
#[derive(serde::Serialize)]
struct InstanceProbe {
    /// `lithic` | `other` | `protected` | `unreachable`.
    state: &'static str,
    /// The HTTP status, or 0 when nothing answered.
    status: u16,
}

/// Classify `/manifest.json`.
///
/// Pure, because the cases that decide whether the user is let through are the
/// ones a real deployment produces, and they are otherwise only reachable with a
/// protected server in hand. `protected` is not a failure: 401 and 403 mean
/// something is there and asking for credentials, which the user confirms by
/// hand rather than being refused.
fn classify_manifest(status: u16, body: &[u8]) -> &'static str {
    if status == 401 || status == 403 {
        return "protected";
    }
    if !(200..=299).contains(&status) {
        return "other";
    }
    let lithic = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .map(|manifest| {
            manifest.get("name").and_then(|value| value.as_str()) == Some("Lithic")
                || manifest.get("short_name").and_then(|value| value.as_str()) == Some("Lithic")
        })
        .unwrap_or(false);
    if lithic {
        "lithic"
    } else {
        "other"
    }
}

/// The cached wikis other instances keep in this app's own storage.
///
/// The launcher asks for the addresses it bookmarked and gets back whatever their
/// origins have cached. The argument is the limit of what can be read: an address the
/// user did not save is never looked at.
///
/// Empty is a complete answer. An origin with no Lithic storage, a store that was never
/// written, an instance that could not be reached, a platform without the hook — every
/// one of them is "no cached wikis here", which the launcher shows as nothing. There is
/// no error path because none of these is the user's problem to be told about;
/// `truncated` is the one thing that is not empty, and it says a cap stopped the read.
#[tauri::command]
async fn instance_cache_search(
    app: tauri::AppHandle,
    origins: Vec<String>,
) -> Vec<instance_search::InstanceCacheRead> {
    // Each origin's read opens its own hidden window and waits for the main thread to
    // answer it, so this runs on a blocking task while the launcher's search stays
    // responsive. The launcher's own window is not involved: the reader is its own.
    tauri::async_runtime::spawn_blocking(move || instance_search::read_caches(&app, &origins))
        .await
        .unwrap_or_default()
}

/// Drop the copy this app downloaded of one instance.
///
/// The × on a bookmarked instance is the gesture, and this is the half of it the
/// launcher's own page cannot do: that copy sits under the instance's origin, which is
/// another origin's storage to everything but the app itself (see `instance_copy`). The
/// saved login is not involved — credentials live in the vault file, and forgetting one
/// is the vault's own named action.
#[tauri::command]
async fn forget_instance_copy(app: tauri::AppHandle, origin: String) -> instance_copy::CopyDropped {
    // The protocol calls belong to the thread that owns the webview, and they wait for it
    // to answer, so this runs on a blocking task while the launcher stays responsive.
    let Some(window) = tauri::Manager::get_webview_window(&app, "main") else {
        // No window to speak to: there is nowhere left to draw a sentence about this, so
        // it is reported as unsupported rather than as a copy that is still there.
        return instance_copy::CopyDropped::unsupported();
    };
    tauri::async_runtime::spawn_blocking(move || instance_copy::forget(&window, &origin))
        .await
        .unwrap_or_else(|_| instance_copy::CopyDropped::unsupported())
}

#[tauri::command]
async fn probe_instance(url: String, state: tauri::State<'_, VaultState>) -> Result<InstanceProbe, String> {
    // `Result` because a Tauri 2 async command that borrows state has to return
    // one. Nothing here actually fails: being unreachable is a verdict the
    // launcher renders, exactly as before, so every path still answers `Ok`.
    let unreachable = InstanceProbe { state: "unreachable", status: 0 };
    let Some(client) = http_client() else {
        return Ok(unreachable);
    };
    // A protected instance answers `lithic` once the vault can supply credentials
    // for it, which is what turns "ask the user to confirm" into a plain verify.
    let mut request = client
        .get(format!("{url}/manifest.json"))
        .timeout(std::time::Duration::from_secs(6));
    if let Some(header) = credential_header(&url, &state) {
        request = request.header("Authorization", header);
    }
    let Ok(response) = request.send().await else {
        return Ok(unreachable);
    };
    let status = response.status().as_u16();
    // Read only when there is a body to classify: a protected or missing
    // manifest is decided by its status alone.
    let body = match response.bytes().await {
        Ok(raw) => raw.to_vec(),
        Err(_) => Vec::new(),
    };
    Ok(InstanceProbe { state: classify_manifest(status, &body), status })
}

/// What checking one saved login against its instance found.
#[derive(serde::Serialize)]
struct LoginCheck {
    /// `accepted` | `refused` | `not-required` | `unclear` | `unreachable`.
    outcome: &'static str,
    /// The status the credential-carrying request got, or 0 when nothing answered.
    status: u16,
    /// One sentence for the user, written here so the rule has one home.
    detail: String,
}

/// Decide what an instance said about a saved login, from two statuses.
///
/// Pure, because the cases that matter are the ones a real deployment produces and
/// they are otherwise only reachable with a protected server in hand.
///
/// The second request is what makes the first one mean anything. A 200 says the
/// address serves the instance; only a challenge the credential *answered* says the
/// password still works. Without it, "Signs in" would be printed for an instance
/// that had stopped asking for a password at all — which is a thing its operator
/// would want to know, not a thing to paper over.
fn classify_login(authenticated: u16, without: u16) -> LoginCheck {
    let challenged = |status: u16| status == 401 || status == 403;
    if authenticated == 0 {
        return LoginCheck {
            outcome: "unreachable",
            status: 0,
            detail: "Nothing answered at this address.".to_string(),
        };
    }
    if challenged(authenticated) {
        return LoginCheck {
            outcome: "refused",
            status: authenticated,
            detail: format!("The instance refused this login ({}).", authenticated),
        };
    }
    if (200..=299).contains(&authenticated) {
        if challenged(without) {
            return LoginCheck {
                outcome: "accepted",
                status: authenticated,
                detail: "The instance asks for a password, and accepts this login.".to_string(),
            };
        }
        if (200..=299).contains(&without) {
            return LoginCheck {
                outcome: "not-required",
                status: authenticated,
                detail: "This instance answered without a password at all: it no longer asks for one.".to_string(),
            };
        }
        if without == 0 {
            return LoginCheck {
                outcome: "unclear",
                status: authenticated,
                detail: format!(
                    "The instance answered {} with this login, and then nothing at all without it.",
                    authenticated
                ),
            };
        }
    }
    LoginCheck {
        outcome: "unclear",
        status: authenticated,
        detail: format!(
            "The instance answered {} with this login and {} without it, which is not a verdict.",
            authenticated, without
        ),
    }
}

/// The two questions that decide what an instance says about a login, asked in the
/// one place both callers share.
///
/// Extracted so that "is this password right?" and "is this password still right?"
/// cannot drift apart: the offer dialog asks the first about a login typed seconds
/// ago, the manager asks the second about a saved one, and an instance answers both
/// the same way. `/manifest.json` is the request this app already trusts to describe
/// an instance (see `probe_instance`), so it is the same one a login is checked
/// against rather than a path of its own.
async fn ask_instance_about_login(origin: &str, header: &str) -> LoginCheck {
    let Some(client) = http_client() else {
        return classify_login(0, 0);
    };
    let url = format!("{}/manifest.json", origin);
    let timeout = std::time::Duration::from_secs(8);
    let authenticated = match client
        .get(&url)
        .timeout(timeout)
        .header("Authorization", header)
        .send()
        .await
    {
        Ok(response) => response.status().as_u16(),
        // Nothing answered, so there is no second question to ask.
        Err(_) => return classify_login(0, 0),
    };
    // Asked a second time without the credential, and only when the first request
    // got far enough for the answer to be ambiguous. Deliberately no header: this
    // is the request that shows whether the instance still challenges at all.
    let without = if (200..=299).contains(&authenticated) {
        match client.get(&url).timeout(timeout).send().await {
            Ok(response) => response.status().as_u16(),
            Err(_) => 0,
        }
    } else {
        0
    };
    classify_login(authenticated, without)
}

/// Check one saved login against the instance it was saved for.
///
/// The manager's "does this still work?" button, and — with
/// `check_login_for_instance` — one of the two commands that take a credential to
/// the network at all, both of them because the user asked for it. Nothing here runs
/// on a timer.
///
/// The secret is an argument, which is what lets the manager offer this without
/// holding anything open: the password is decrypted inside this call, sent, and gone
/// again by the time it returns. It is never returned to the launcher, not even in
/// an error message.
#[tauri::command]
async fn check_credential(origin: String, secret: String) -> Result<LoginCheck, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could be saved for.".to_string())?;
    // Built and dropped before the await: a response can take seconds, and the
    // decrypted vault has no business outliving the header it was opened to make.
    let header = with_vault(&secret, |vault| {
        vault
            .credential_for(&origin)
            .map(|entry| credentials::basic_header(&entry.user, &entry.password))
            .ok_or_else(|| format!("No saved login for {}.", origin))
    })?;
    Ok(ask_instance_about_login(&origin, &header).await)
}

/// Would this login be accepted, before it is written down anywhere?
///
/// The offer dialog's check, and the reason it exists: the launcher hands the window
/// to an instance and cannot speak on the pages that follow, so a password saved
/// wrong here is only discovered there. Asking first turns that into a sentence in
/// the dialog the user is already looking at.
///
/// The credential goes to the instance's own origin and nowhere else — the very
/// place it is about to be sent to sign in — and it never appears in an error
/// message. No vault state, deliberately: the case that matters is a dialog open
/// when there is no vault yet, where there is nothing saved to read a password from
/// in the first place.
#[tauri::command]
async fn check_login_for_instance(
    origin: String,
    user: String,
    password: String,
) -> Result<LoginCheck, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could be saved for.".to_string())?;
    Ok(ask_instance_about_login(&origin, &credentials::basic_header(&user, &password)).await)
}

/// One instance icon, as bytes for the launcher to cache as a data URL.
#[derive(serde::Serialize)]
struct InstanceIcon {
    content_type: String,
    bytes: Vec<u8>,
}

/// Icons live in localStorage, so refuse anything too large to be one.
const INSTANCE_ICON_MAX_BYTES: usize = 128 * 1024;

/// Fetch the instance's current icon through Rust, for the same reason as the
/// probe: the response is cross-origin, and a deployment that sends no
/// `Access-Control-Allow-Origin` is unreadable to the browser and perfectly
/// readable here. `None` when nothing usable answered.
#[tauri::command]
async fn fetch_instance_icon(url: String, state: tauri::State<'_, VaultState>) -> Result<Option<InstanceIcon>, String> {
    // Same `Result` reason as `probe_instance`; a missing icon is `Ok(None)`.
    let Some(client) = http_client() else {
        return Ok(None);
    };
    let header = credential_header(&url, &state);
    for path in ["/favicon-32x32.png", "/favicon.ico"] {
        let mut request = client
            .get(format!("{url}{path}"))
            .timeout(std::time::Duration::from_secs(6));
        if let Some(header) = header.clone() {
            request = request.header("Authorization", header);
        }
        let Ok(response) = request.send().await else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("image/png")
            .to_string();
        let Ok(raw) = response.bytes().await else { continue };
        if raw.is_empty() || raw.len() > INSTANCE_ICON_MAX_BYTES {
            continue;
        }
        return Ok(Some(InstanceIcon { content_type, bytes: raw.to_vec() }));
    }
    Ok(None)
}

// --- Sync health -------------------------------------------------------------
// The marker check above answers "is this folder wired to a repository". It
// cannot answer "is the backup still working": a revoked token, a repository
// that was deleted or renamed, and a token that can read but not write all
// leave the marker perfectly intact. One authenticated request answers those,
// which is what lets the launcher paint green only when it is telling the truth.

// The verdict table (the status arithmetic and the sentence for each state) is generated into
// `git_sync_contract` from the launcher's own source. See `git_sync_contract::classify` and
// `git_sync_contract::detail`.

/// The launcher's view of a heartbeat: a machine-readable verdict plus the one
/// sentence the icon's tooltip and the sync dialog both show.
#[derive(serde::Serialize)]
struct GitSyncHealth {
    state: &'static str,
    repo: String,
    detail: String,
    /// Why this folder's most recent save did not reach GitHub, if it did not.
    /// Kept separate from `state` because the two answer different questions:
    /// the repository can be perfectly reachable while a push is still failing.
    last_commit_error: Option<String>,
}

impl GitSyncHealth {
    fn unmanaged() -> Self {
        Self {
            state: "unmanaged",
            repo: String::new(),
            detail: git_sync_contract::detail("unmanaged", "", false),
            last_commit_error: None,
        }
    }

    fn malformed() -> Self {
        Self {
            state: "malformed",
            repo: String::new(),
            detail: git_sync_contract::detail("malformed", "", false),
            last_commit_error: None,
        }
    }

    fn offline(repo: String, reason: &str) -> Self {
        // The launcher shows one short line, so the transport error goes to the
        // log where it is useful for diagnosis rather than into the sentence.
        eprintln!("heartbeat offline: {reason}");
        Self {
            state: "offline",
            repo: repo.clone(),
            detail: git_sync_contract::detail("offline", &repo, false),
            last_commit_error: None,
        }
    }

    fn with_last_commit_error(mut self, error: Option<String>) -> Self {
        self.last_commit_error = error;
        self
    }

    fn new(state: &'static str, repo: String, status: u16) -> Self {
        let detail = git_sync_contract::detail(state, &repo, status == 409);
        Self {
            state,
            repo,
            detail,
            last_commit_error: None,
        }
    }
}

/// One authenticated GET, reporting the raw status and the two things a verdict
/// needs (the token's push permission, and whether GitHub is rate-limiting us).
///
/// Time-boxed: a heartbeat that can hang would leave the icon reading "checking"
/// forever, which is worse than the wrong colour. Errors here are transport
/// errors — being unreachable is a verdict, not a failed command.
async fn github_api_probe(url: &str, token: &str) -> Result<(u16, bool, Option<bool>), String> {
    let client = http_client().ok_or_else(|| "no HTTP client".to_string())?;
    let response = client
        .get(url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Lithic-Sync")
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let rate_limited = response
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim() == "0")
        .unwrap_or(false);
    // Read after the headers: consuming the body consumes the response.
    let push_allowed = response
        .json::<serde_json::Value>()
        .await
        .ok()
        .and_then(|payload| payload.get("permissions")?.get("push")?.as_bool());
    Ok((status, rate_limited, push_allowed))
}

/// Is the sync to GitHub actually working?
///
/// One authenticated request against the repository the folder's own remote
/// names, so the answer covers what the marker check cannot: a revoked token, a
/// repository that was deleted or renamed, and a token that can read but not
/// push. Never returns an error — "cannot reach github.com" is a verdict the
/// launcher renders, not a failed command.
#[tauri::command]
async fn git_sync_heartbeat(path: String) -> Result<GitSyncHealth, String> {
    let folder = sync_dir_of(Path::new(&path));
    // Read first: a save that failed in the engine document leaves its reason
    // here, and that is the only way the launcher ever finds out.
    let last_error = folder
        .as_deref()
        .and_then(|dir| commit_log().last_error(&folder_key(dir)));
    let Some(dir) = folder else {
        return Ok(GitSyncHealth::unmanaged());
    };
    let Some(url) = managed_remote_url(&dir) else {
        return Ok(GitSyncHealth::unmanaged());
    };
    let Some(remote) = parse_managed_remote(&url) else {
        return Ok(GitSyncHealth::malformed().with_last_commit_error(last_error));
    };
    let repo = remote.repo();
    let endpoint = format!("https://api.github.com/repos/{}", repo);
    let health = match github_api_probe(&endpoint, &remote.token).await {
        Ok((status, rate_limited, push_allowed)) => {
            GitSyncHealth::new(
                git_sync_contract::classify(status, push_allowed, rate_limited),
                repo,
                status,
            )
        }
        Err(reason) => GitSyncHealth::offline(repo, &reason),
    };
    Ok(health.with_last_commit_error(last_error))
}

/// Re-point a synced folder at the same repository with a fresh token, and do
/// nothing else.
///
/// The remedy for a token GitHub no longer accepts. Going through the full
/// connect again would re-fetch and re-merge a folder that has already been
/// merged, which is a lot of work and a chance to touch files for no reason.
#[tauri::command]
fn git_sync_reauth(path: String, repo: String, token: String) -> Result<String, String> {
    let dir = sync_dir_of(Path::new(&path))
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| format!("Cannot resolve a folder for {}", path))?;
    if !dir.join(".git").is_dir() {
        return Err("This folder is not a git repository".to_string());
    }
    // Only a folder Lithic already manages may be re-pointed: the marker is what
    // proves the remote is ours to rewrite.
    if managed_remote_url(&dir).is_none() {
        return Err("This folder is not a Lithic-managed sync folder".to_string());
    }
    let repo = repo.trim().trim_end_matches(".git").trim().to_string();
    if repo.is_empty() || token.trim().is_empty() {
        return Err("Both repository (owner/name) and token are required".to_string());
    }
    let handle = gitcore::open(&dir)?;
    gitcore::set_remote(
        &handle,
        "origin",
        &shared_sync_core::managed_url(&repo, token.trim()),
    )?;
    Ok(repo)
}

/// Best-effort relative path from base to target. Empty or `..`-leading
/// results (target outside the bundle, e.g. another drive) return None so
/// the caller keeps the absolute path — relative escapes would silently
/// re-anchor to whatever machine the drive is plugged into.
fn relative_to(target: &std::path::Path, base: &std::path::Path) -> Option<PathBuf> {
    let target_comps: Vec<_> = target.components().collect();
    let base_comps: Vec<_> = base.components().collect();
    let mut shared = 0;
    while shared < target_comps.len()
        && shared < base_comps.len()
        && target_comps[shared] == base_comps[shared]
    {
        shared += 1;
    }
    let mut out = PathBuf::new();
    for _ in shared..base_comps.len() {
        out.push("..");
    }
    for comp in &target_comps[shared..] {
        out.push(comp.as_os_str());
    }
    match out.components().next() {
        Some(std::path::Component::ParentDir) | None => None,
        Some(_) => Some(out),
    }
}

/// Read the portable recents sidecar: recents.txt beside the program, one path
/// per line, most recent first. Comments (#) and blanks are skipped.
/// Relative lines resolve against that folder (process CWD is not
/// reliable), and paths that no longer exist on this machine are dropped so
/// a moved thumb drive only ever offers files that are actually present.
/// Missing sidecar simply yields an empty list — optional by design.
///
/// The file also carries settings lines (`dismissed=`, `sync-folder=`). Those are not
/// paths and never become rows: the picked folder is read back by `chosen_sync_folder`.
#[tauri::command]
fn read_recents_sidecar() -> Vec<String> {
    let Some(dir) = platform::state_dir() else { return Vec::new(); };
    read_recents_in(&dir)
}

/// The sidecar's recent paths, resolved for `dir`.
///
/// Split out from the command because the folder a backup acts on rides in the same
/// file: both halves have to agree about which lines are paths, and this is where a
/// path line is decided.
fn read_recents_in(dir: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(dir.join("recents.txt")) else {
        return Vec::new();
    };
    text.lines()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with(SYNC_FOLDER_MARKER))
        .filter_map(|line| {
            let path = PathBuf::from(line);
            let resolved = if path.is_absolute() { path } else { dir.join(path) };
            if resolved.is_file() {
                Some(resolved.to_string_lossy().into_owned())
            } else {
                None
            }
        })
        .collect()
}

/// Write the portable recents sidecar beside the program. Paths that live under
/// the program's folder are stored relative (so a thumb-drive bundle keeps its
/// recents across machines); everything else stays absolute and is skipped
/// gracefully on machines where it doesn't resolve.
///
/// A `dismissed=1` line records the install-offer dismissal ("Dismiss" on
/// the Install button): delete recents.txt to restore the offer.
#[tauri::command]
fn write_recents_sidecar(paths: Vec<String>, dismissed: bool) -> Result<(), String> {
    let Some(dir) = platform::state_dir() else { return Ok(()); };
    write_recents_in(&dir, paths, dismissed)
}

/// Write the sidecar for `dir`.
///
/// Whatever else the file holds is carried across, which is why the picked folder is
/// read back here rather than taken as an argument: the launcher knows the recents and
/// the dismissal and nothing about that folder, and a recents save must not be the
/// thing that forgets the user's own choice.
fn write_recents_in(dir: &Path, paths: Vec<String>, dismissed: bool) -> Result<(), String> {
    let mut lines = vec![RECENTS_HEADER.to_string()];
    if dismissed {
        lines.push("dismissed=1".to_string());
    }
    if let Some(value) = sync_folder_value_in(dir) {
        lines.push(format!("{}{}", SYNC_FOLDER_MARKER, portable_form(Path::new(&value), dir)));
    }
    for path in paths.into_iter().take(20) {
        let target = PathBuf::from(&path);
        if let Some(rel) = relative_to(&target, dir) {
            lines.push(rel.to_string_lossy().into_owned());
        } else {
            lines.push(path);
        }
    }
    fs::write(dir.join("recents.txt"), lines.join("\n") + "\n").map_err(|error| error.to_string())
}

/// The sidecar's opening line, shared by both of its writers so a file created by a
/// folder pick and one created by a recents save say the same thing.
const RECENTS_HEADER: &str = "# Lithic recent files (portable). One path per line, most recent first.";

/// The sidecar's setting line for the folder GitHub Sync acts on.
///
/// In this file deliberately: a portable bundle already travels with `recents.txt` beside
/// it, and where it syncs is part of what makes it portable. A third sidecar would be a
/// third thing to keep beside the exe, and the settings shape is one the file already has
/// (`dismissed=1` was the first).
const SYNC_FOLDER_MARKER: &str = "sync-folder=";

/// A path the way the sidecar spells it: relative to the exe's folder when it lives under
/// it, so a thumb drive names its own folder on whatever machine it is plugged into, and
/// absolute when it does not — there is nothing to be relative to.
fn portable_form(path: &Path, dir: &Path) -> String {
    if !path.is_absolute() {
        return path.to_string_lossy().into_owned();
    }
    if path == dir {
        // The app's own folder is a legitimate pick ("back up everything here"), and `.`
        // is the one relative spelling that means it on every machine.
        return ".".to_string();
    }
    relative_to(path, dir)
        .map(|rel| rel.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// The path a sidecar line names, on this machine: a relative one is relative to the exe's
/// folder, because the process CWD is not reliable on Windows.
///
/// No existence check here. The caller asks that question, and keeping it out of the
/// resolution is what stops a rewrite from dropping a line whose folder is simply not
/// mounted at the moment — a thumb drive that is not plugged in is not a folder the user
/// un-picked.
fn resolve_sidecar_path(value: &str, dir: &Path) -> PathBuf {
    if value == "." {
        return dir.to_path_buf();
    }
    let path = PathBuf::from(value);
    if path.is_absolute() {
        path
    } else {
        dir.join(path)
    }
}

/// The folder the sidecar's `sync-folder=` line names, spelled the way the file spells it.
fn sync_folder_value_in(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join("recents.txt")).ok()?;
    text.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix(SYNC_FOLDER_MARKER))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// The folder the user picked, resolved here.
///
/// `None` when nothing is recorded, or when the folder is not on this machine any more —
/// a drive that was not plugged in hands the dialog back to the automatic rules rather
/// than naming a path that is not there.
fn chosen_sync_folder() -> Option<PathBuf> {
    chosen_sync_folder_in(&platform::state_dir()?)
}

/// The picked folder as it resolves for `dir` — the half of the question that does not
/// need a running executable, so it can be tested.
fn chosen_sync_folder_in(dir: &Path) -> Option<PathBuf> {
    let path = resolve_sidecar_path(&sync_folder_value_in(dir)?, dir);
    path.is_dir().then_some(path)
}

/// Record — or clear — the folder the user picked, leaving every other line of the sidecar
/// exactly as it was: the file is also the recents list and the install-offer marker, and
/// a folder choice is not licence to rewrite either.
fn set_sync_folder_in(dir: &Path, picked: Option<&Path>) -> Result<(), String> {
    let mut lines: Vec<String> = match fs::read_to_string(dir.join("recents.txt")) {
        Ok(text) => text
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.starts_with(SYNC_FOLDER_MARKER))
            .collect(),
        Err(_) => vec![RECENTS_HEADER.to_string()],
    };
    if let Some(path) = picked {
        lines.push(format!("{}{}", SYNC_FOLDER_MARKER, portable_form(path, dir)));
    }
    fs::write(dir.join("recents.txt"), lines.join("\n") + "\n").map_err(|error| error.to_string())
}

/// Ask the OS which folder to back up, instead of the one Lithic worked out.
///
/// The dialog's folder line answers "which folder is this about", and it was inferred: the
/// open Lith, else the newest recent row, else a library folder with a repository in it.
/// That is right most of the time and wrong when the liths live somewhere else, which used
/// to leave Disconnect as the only way to move a backup.
///
/// Async, and that is load-bearing: a command runs on the main thread, and Tauri 2's
/// blocking pickers must not be called there. This one parks on a channel while the
/// dialog's own callback (which fires on the main thread) delivers the chosen folder.
///
/// DESKTOP ONLY, and the split is the plugin's rather than the platform's: `pick_folder` is the
/// desktop half of `tauri-plugin-dialog`, which is the `Cargo.toml` Android table's own reason
/// for the phone build carrying no sync ("no folder picker that reaches one"). The other
/// definition below is what Android gets, so the launcher's invoke list is the same on every
/// target and a caller there is answered rather than told the command does not exist.
#[cfg(not(any(target_os = "android", test)))]
#[tauri::command]
async fn pick_sync_folder(app: tauri::AppHandle, current: Option<String>) -> Result<Option<String>, String> {
    // The trait lives here rather than at the top of the file because this is the only function
    // left that opens a dialog itself: every other picker is `platform::pick_*`, whose desktop
    // half reaches this plugin from `platform/documents.rs`. A top-level import would be unused
    // in the test build, which is what this function is `cfg`-ed out of.
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = std::sync::mpsc::channel();
    let mut picker = app.dialog().file();
    // Opens where the dialog already points, so changing the folder is a step from the
    // answer on screen rather than from wherever the OS last happened to be. The page sends
    // the folder it is naming, and the fallbacks are for a caller that sends nothing.
    let start = current
        .as_deref()
        .map(Path::new)
        .filter(|dir| dir.is_dir())
        .map(Path::to_path_buf)
        .or_else(chosen_sync_folder)
        .or_else(platform::program_dir);
    if let Some(dir) = start {
        picker = picker.set_directory(dir);
    }
    picker.pick_folder(move |folder| {
        let _ = sender.send(folder);
    });
    let Some(folder) = receiver.recv().ok().flatten() else { return Ok(None) };
    let path = folder.into_path().map_err(|error| error.to_string())?;
    if let Some(dir) = platform::state_dir() {
        set_sync_folder_in(&dir, Some(&path))?;
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// The same command where there is no picker to open, which is every phone and this crate's own
/// test build on every platform. The second half is this crate's usual rule for an answer the
/// target decides (`gitcore`/`gitcore_unsupported` above): the local gate runs on Windows, so a
/// body behind `cfg(target_os = "android")` alone is a body `cargo check`, `clippy` and
/// `cargo test` on that machine never look at.
///
/// `None` rather than an error, because it is the answer the page already handles: it is what the
/// picker itself sends back when the dialog is dismissed, and the folder line then keeps the
/// folder it was showing. Nothing on a phone asks for it either way, since the capability table
/// turns the whole sync half off there.
#[cfg(any(target_os = "android", test))]
#[tauri::command]
async fn pick_sync_folder(_app: tauri::AppHandle, _current: Option<String>) -> Result<Option<String>, String> {
    Ok(None)
}

// --- Folder crawl -----------------------------------------------------------
// A search index of one folder: the desktop app picks the folder, lists the files here, and the
// mounted engine reads their bytes and builds `<folder>_search.html` in that same folder. The walk lives in
// Rust because only this side can list a network share's folders reliably; the text readers live
// in the engine because the parsers are there.

/// The most files one crawl indexes. Over the limit the listing is refused and names the real
/// count, so the page can say how far over the folder is instead of quietly indexing part of it.
/// It matches StructureTable's two-character row-code capacity (58 * 58 = 3,364;
/// `ROW_CODE_CAPACITY` in `$:/lithic/modules/structuretable/schema.js`), so one crawl fits in one table.
pub(crate) const CRAWL_FILE_LIMIT: usize = 3364;

/// One file a crawl found: enough to read it and to name it before reading.
#[derive(serde::Serialize, Debug, Clone)]
struct CrawlFile {
    /// The absolute path the filesystem gives: a drive path or a canonical network share path.
    path: String,
    /// The path inside the chosen folder, written with forward slashes.
    relative: String,
    /// The file's own name, with its extension.
    name: String,
    /// Size in bytes.
    size: u64,
    /// Last write time in milliseconds since the epoch, or 0 when the filesystem has none.
    modified: u64,
}

/// One folder a crawl found: a row of its own so the Parent relation can point at it.
#[derive(serde::Serialize, Debug, Clone)]
struct CrawlFolder {
    /// The absolute path the filesystem gives: a drive path or a canonical network share path.
    path: String,
    /// The path inside the chosen folder, written with forward slashes.
    relative: String,
    /// The folder's own name.
    name: String,
    /// Last write time in milliseconds since the epoch, or 0 when the filesystem has none.
    modified: u64,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CrawlListing {
    files: Vec<CrawlFile>,
    folders: Vec<CrawlFolder>,
    search_indexes: Vec<CrawlFile>,
    total: usize,
    lith_path: String,
    lith_exists: bool,
}

fn crawl_modified(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|stamp| stamp.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}

/// Ask the OS which folder to index. A crawl reads only, so unlike the backup picker this leaves
/// the sync folder alone.
///
/// Desktop only, for the same reason `pick_sync_folder` is: the folder dialog is the desktop half
/// of the dialog plugin. The stub below keeps the invoke list the same on every target.
#[cfg(not(any(target_os = "android", test)))]
#[tauri::command]
async fn pick_crawl_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = std::sync::mpsc::channel();
    let mut picker = app.dialog().file();
    if let Some(dir) = platform::program_dir() {
        picker = picker.set_directory(dir);
    }
    picker.pick_folder(move |folder| {
        let _ = sender.send(folder);
    });
    let Some(folder) = receiver.recv().ok().flatten() else { return Ok(None) };
    let path = folder.into_path().map_err(|error| error.to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(any(target_os = "android", test))]
#[tauri::command]
async fn pick_crawl_folder(_app: tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(None)
}

/// The companion `.lith` this crawl writes beside the index: `<folder>.lith`, or `search.lith`
/// for a filesystem root or a folder name that cannot be a file name. The engine uses the same
/// rule through the `write_crawl_lith` command, and the walk skips this file at the root.
fn crawl_lith_file_name(root: &Path) -> String {
    let raw = root.file_name().and_then(|name| name.to_str()).unwrap_or("");
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') && !c.is_control())
        .collect();
    let trimmed = cleaned.trim_end_matches(|c| c == '.' || c == ' ');
    if !raw.is_empty() && trimmed == raw && !trimmed.is_empty() {
        format!("{trimmed}.lith")
    } else {
        "search.lith".to_string()
    }
}

fn crawl_lith_path(root: &Path) -> PathBuf {
    root.join(crawl_lith_file_name(root))
}

/// Where a crawl may write the companion `.lith`. An existing file is kept unless `replace` is
/// true (an explicit re-import), and a folder that is not there is refused.
fn crawl_lith_target(root: &Path, replace: bool) -> Result<Option<PathBuf>, String> {
    if !root.is_dir() {
        return Err("That folder cannot be read.".to_string());
    }
    let target = crawl_lith_path(root);
    if target.exists() && !replace {
        if target.is_file() {
            return Ok(None);
        }
        return Err(format!("{} is not a file", target.display()));
    }
    Ok(Some(target))
}

/// Walk `root` and answer every file a crawl should read, every subfolder it holds, and any
/// nested `*_search.html` index files that stopped a branch, sorted by relative path.
///
/// Skipped on purpose: hidden files and folders (a leading dot), `node_modules`, links (so a link
/// cannot walk out of the folder or loop), and the files this crawl writes at the root
/// (`<folder>_search.html`, the older `search.html`, and the generated companion `<folder>.lith`
/// or `search.lith`). A non-root folder holding a `*_search.html` file is a branch another crawl
/// already indexed: its index files are returned in the third list to be logged, and its other
/// files and subfolders are not walked. A folder the walk cannot open is skipped rather than
/// failing the whole crawl. Over `limit` files the whole listing is refused with the real count
/// in the message.
fn collect_crawl_files(
    root: &Path,
    limit: usize,
) -> Result<(Vec<CrawlFile>, Vec<CrawlFolder>, Vec<CrawlFile>), String> {
    const MAX_DEPTH: usize = 64;
    let mut files: Vec<CrawlFile> = Vec::new();
    let mut folders: Vec<CrawlFolder> = Vec::new();
    let mut search_indexes: Vec<CrawlFile> = Vec::new();
    let mut total = 0usize;
    let folder_index = root
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| format!("{name}_search.html"));
    let folder_lith = crawl_lith_file_name(root);
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root.to_path_buf(), String::new(), 0)];
    while let Some((dir, relative_dir, depth)) = stack.pop() {
        let Ok(read_dir) = fs::read_dir(&dir) else { continue };
        let entries: Vec<_> = read_dir.flatten().collect();
        // A child search index means this branch was already crawled on its own. Log the index
        // file and stop here: nothing else in this folder or below it belongs in the parent index.
        if !relative_dir.is_empty() {
            let mut branch_indexes: Vec<CrawlFile> = Vec::new();
            for entry in &entries {
                let Ok(file_type) = entry.file_type() else { continue };
                if file_type.is_symlink() || !file_type.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") {
                    continue;
                }
                if !name.to_ascii_lowercase().ends_with("_search.html") {
                    continue;
                }
                let Ok(metadata) = entry.metadata() else { continue };
                branch_indexes.push(CrawlFile {
                    path: entry.path().to_string_lossy().into_owned(),
                    relative: format!("{relative_dir}/{name}"),
                    name,
                    size: metadata.len(),
                    modified: crawl_modified(&metadata),
                });
            }
            if !branch_indexes.is_empty() {
                search_indexes.extend(branch_indexes);
                continue;
            }
        }
        for entry in entries {
            let Ok(file_type) = entry.file_type() else { continue };
            // `file_type` does not follow links, so a link is skipped in either position.
            if file_type.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") {
                continue;
            }
            let relative = if relative_dir.is_empty() {
                name.clone()
            } else {
                format!("{relative_dir}/{name}")
            };
            if file_type.is_dir() {
                if depth < MAX_DEPTH {
                    let modified = entry
                        .metadata()
                        .ok()
                        .map(|metadata| crawl_modified(&metadata))
                        .unwrap_or(0);
                    folders.push(CrawlFolder {
                        path: entry.path().to_string_lossy().into_owned(),
                        relative: relative.clone(),
                        name,
                        modified,
                    });
                    stack.push((entry.path(), relative, depth + 1));
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            // The index itself is never part of what it indexes: a second crawl of the same
            // folder would otherwise read the previous index's text.
            let is_index = name.eq_ignore_ascii_case("search.html")
                || folder_index
                    .as_deref()
                    .map_or(false, |index| name.eq_ignore_ascii_case(index))
                || name.eq_ignore_ascii_case(&folder_lith);
            if relative_dir.is_empty() && is_index {
                continue;
            }
            total += 1;
            if files.len() >= limit {
                continue;
            }
            let Ok(metadata) = entry.metadata() else { continue };
            files.push(CrawlFile {
                path: entry.path().to_string_lossy().into_owned(),
                relative,
                name,
                size: metadata.len(),
                modified: crawl_modified(&metadata),
            });
        }
    }
    if total > limit {
        return Err(format!(
            "This folder holds {total} files. The limit is {limit} files."
        ));
    }
    files.sort_by(|a, b| {
        a.relative
            .to_lowercase()
            .cmp(&b.relative.to_lowercase())
            .then_with(|| a.relative.cmp(&b.relative))
    });
    folders.sort_by(|a, b| {
        a.relative
            .to_lowercase()
            .cmp(&b.relative.to_lowercase())
            .then_with(|| a.relative.cmp(&b.relative))
    });
    search_indexes.sort_by(|a, b| {
        a.relative
            .to_lowercase()
            .cmp(&b.relative.to_lowercase())
            .then_with(|| a.relative.cmp(&b.relative))
    });
    Ok((files, folders, search_indexes))
}

/// List the files a crawl of `path` should read.
///
/// The launcher names the folder, the engine reads the bytes, and the limit is the one above, so
/// the refusal and the page's explanation cannot drift from the walk.
#[tauri::command]
fn list_crawl_files(path: String) -> Result<CrawlListing, String> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err("That folder cannot be read.".to_string());
    }
    let (files, folders, search_indexes) = collect_crawl_files(&root, CRAWL_FILE_LIMIT)?;
    let lith_path = crawl_lith_path(&root);
    let lith_exists = lith_path.is_file();
    Ok(CrawlListing {
        total: files.len(),
        files,
        folders,
        search_indexes,
        lith_path: lith_path.to_string_lossy().into_owned(),
        lith_exists,
    })
}

/// Write the companion `.lith` inside `path`. The engine passes `replace: false` on a crawl, so
/// an existing file is kept; only an explicit re-import asks for `replace: true`.
#[tauri::command]
fn write_crawl_lith(
    app: tauri::AppHandle,
    path: String,
    text: String,
    replace: Option<bool>,
) -> Result<Option<String>, String> {
    let root = PathBuf::from(&path);
    let Some(target) = crawl_lith_target(&root, replace.unwrap_or(false))? else {
        return Ok(None);
    };
    let target_text = target.to_string_lossy().into_owned();
    platform::write_document(&app, &target_text, &text)?;
    Ok(Some(target_text))
}

/// Go back to the folder Lithic works out for itself. The recents and the install-offer
/// marker are left alone, and the next read answers with the automatic folder.
#[tauri::command]
fn clear_sync_folder_override() -> Result<(), String> {
    let Some(dir) = platform::state_dir() else { return Ok(()) };
    set_sync_folder_in(&dir, None)
}

/// Current install-offer state for the launcher: whether an install exists
/// (independent of up-to-dateness) and whether the user dismissed the offer
/// (persisted as a sidecar marker). Delete recents.txt to restore the offer.
#[derive(serde::Serialize)]
struct InstallOfferStatus {
    installed: bool,
    dismissed: bool,
}

/// Read the sidecar's install-offer dismissal marker.
fn sidecar_dismissed(dir: &Path) -> bool {
    fs::read_to_string(dir.join("recents.txt"))
        .map(|text| text.lines().any(|line| line.trim() == "dismissed=1"))
        .unwrap_or(false)
}

#[tauri::command]
fn install_offer_status() -> InstallOfferStatus {
    let installed = platform::install_target().map(|path| path.is_file()).unwrap_or(false);
    let dismissed = platform::state_dir().map(|dir| sidecar_dismissed(&dir)).unwrap_or(false);
    InstallOfferStatus { installed, dismissed }
}

/// Record or clear the install-offer dismissal in the sidecar. Fire-and-
/// forget friendly: recents (if any) are preserved.
#[tauri::command]
fn set_install_dismissed(dismissed: bool) -> Result<(), String> {
    let Some(dir) = platform::state_dir() else { return Ok(()); };
    let paths: Vec<String> = if dir.join("recents.txt").is_file() {
        fs::read_to_string(dir.join("recents.txt"))
            .map(|text| {
                text.lines()
                    .map(|line| line.trim())
                    .filter(|line| !line.is_empty() && !line.starts_with('#') && *line != "dismissed=1" && !line.starts_with(SYNC_FOLDER_MARKER))
                    .map(|line| {
                        let path = PathBuf::from(line);
                        if path.is_absolute() {
                            path.to_string_lossy().into_owned()
                        } else {
                            dir.join(path).to_string_lossy().into_owned()
                        }
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    write_recents_sidecar(paths, dismissed)
}

/// The published release this build compares itself against.
///
/// The tag is the whole comparison: the release workflow bakes the tag it cut
/// the build from into the executable as `LITHIC_BUILD_TAG`, so "is something
/// newer published" is an equality check. No version parsing, no timestamps, no
/// semver ordering, and one unauthenticated call.
const RELEASES_LATEST_API: &str = "https://api.github.com/repos/Xyvir/Lithic-UK/releases/latest";

/// What the offer opens. The releases page rather than an asset, because the
/// user picks the download in their own browser.
const RELEASES_LATEST_PAGE: &str = "https://github.com/Xyvir/Lithic-UK/releases/latest";

/// Whether the download page should be offered, and where it is.
#[derive(serde::Serialize)]
struct InstallUpdate {
    available: bool,
    url: String,
    latest: String,
}

impl InstallUpdate {
    fn none() -> Self {
        Self { available: false, url: String::new(), latest: String::new() }
    }
}

/// Is a newer release published than the build this process is running?
///
/// Deliberately the app's *only* network question about its own updates, and
/// deliberately read-only: it downloads nothing, runs nothing and never writes
/// to the install location. The user fetches the new exe in their browser and
/// launches it themselves, then presses Update Install, which is what keeps an
/// update from looking like the behaviour Defender exists to stop.
///
/// Every failure is "no update". Offline, rate limited, an answer we cannot
/// read: a launch that could not ask must not grow a button promising what it
/// cannot deliver. Nothing is cached, so the question is asked once per launch.
#[tauri::command]
async fn install_update_check() -> InstallUpdate {
    // One test covers both reasons a copy is never offered a newer release by hand: this is
    // not the copy Lithic installed into its own folder. That is a portable copy, and it is
    // also every copy a package manager placed, because a manager installs to its own
    // locations and never to `Documents\Lithic`. So a managed copy is offered nothing here,
    // which is what keeps `apt`, `winget` and `brew` the only updaters of their own installs.
    if !platform::launched_from_install() {
        return InstallUpdate::none();
    }
    // A build the release workflow did not cut carries no tag: a local build is
    // not a release, and must never claim one is waiting.
    let Some(built) = option_env!("LITHIC_BUILD_TAG").filter(|tag| !tag.is_empty()) else {
        return InstallUpdate::none();
    };
    match github_api_get(RELEASES_LATEST_API, "").await {
        Ok(data) => install_update_from(&data, built),
        Err(_) => InstallUpdate::none(),
    }
}

/// Fold GitHub's answer into the offer it justifies.
///
/// Split out from the command so the decision is testable without a network.
fn install_update_from(data: &serde_json::Value, built: &str) -> InstallUpdate {
    let Some(latest) = data.get("tag_name").and_then(|value| value.as_str()) else {
        return InstallUpdate::none();
    };
    if latest == built {
        return InstallUpdate::none();
    }
    // The page has to have something to download. The exe is attached by the
    // Tauri job, so a newest release that lists assets and no exe means that job
    // did not finish, and pointing at it is a dead end. An answer with no
    // `assets` at all is a shape we do not know, so there the tag stands on its
    // own rather than the feature going quiet on a shape change.
    let has_exe = data
        .get("assets")
        .and_then(|value| value.as_array())
        .map(|assets| {
            assets.is_empty()
                || assets.iter().any(|asset| {
                    asset
                        .get("name")
                        .and_then(|name| name.as_str())
                        .map(|name| name.to_ascii_lowercase().ends_with(".exe"))
                        .unwrap_or(false)
                })
        })
        .unwrap_or(true);
    if !has_exe {
        return InstallUpdate::none();
    }
    InstallUpdate {
        available: true,
        url: RELEASES_LATEST_PAGE.to_string(),
        latest: latest.to_string(),
    }
}

/// Open an http(s) address in the user's own browser.
///
/// The update offer is the only caller. It has to land the user on a page they
/// asked to see, in a real window, because everything after that is theirs to
/// drive: download the file, launch it, then use Update Install here. Only
/// http(s) is accepted, so a page's own anchors cannot reach this to open a
/// local file or a shell scheme.
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only http and https addresses can be opened".to_string());
    }
    platform::open_in_browser(&app, &url)
}

/// Open a UNC path in the user's file manager.
///
/// The desktop app's half of the wiki's local-path links (`\\host\share\...`).
/// Only a UNC path with a host and a share is accepted: another scheme, a local drive
/// path or a relative name is refused here, so a wiki link cannot reach anything but
/// the network location it names.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    if !is_unc_path(&path) && !is_local_absolute_path(&path) {
        return Err("Only network paths and absolute local paths can be opened".to_string());
    }
    platform::open_path(&path)
}

/// Whether `path` is an absolute local path: a Windows drive path (`C:\\folder\\file`) or a POSIX
/// path (`/folder/file`). A relative path, a scheme and a device prefix all stay refused, so a
/// link can only open a place that names itself completely.
fn is_local_absolute_path(path: &str) -> bool {
    if path.is_empty()
        || path.chars().any(char::is_control)
        || path.contains('"')
        || path.contains('<')
        || path.contains('>')
    {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    // A POSIX absolute path; `//host/share` is the network form and `/?`/`/.` name devices.
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.starts_with("/?")
        && !path.starts_with("/.")
}

/// Whether `path` is a UNC path with a host and a share (`\\host\share...`).
fn is_unc_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix(r"\\") else {
        return false;
    };
    if rest.is_empty() || rest.starts_with('\\') || path.contains('/') {
        return false;
    }
    if path.chars().any(char::is_control) || path.contains('"') || path.contains('<') || path.contains('>') {
        return false;
    }
    let mut parts = rest.split('\\');
    let host = parts.next().unwrap_or("");
    let share = parts.next().unwrap_or("");
    !host.is_empty() && !share.is_empty() && host != "?" && host != "."
}

/// Whether a target starts with a URI scheme (`https:`, `file:`, `mailto:`, a Windows drive
/// letter). A linked document is a relative path or a UNC path, never a scheme.
fn has_uri_scheme(target: &str) -> bool {
    let Some(colon) = target.find(':') else {
        return false;
    };
    let head = &target[..colon];
    !head.is_empty()
        && head.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && head
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// Whether a linked target is a Lithic document: a `.lith` file or an HTML monolith
/// (`.html`/`.htm`), matched without regard to case.
fn is_linked_document_target(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("lith")
                || extension.eq_ignore_ascii_case("html")
                || extension.eq_ignore_ascii_case("htm")
        })
}

/// The file a markdown link to another Lithic document names, resolved against the open
/// document's folder.
///
/// A link target is either a network path (`\\host\share\notes.lith`) or a relative path
/// (`notes.lith`, `../shared/guide.html`). Schemes, root-relative paths and drive paths are
/// refused, as is any target that is not a `.lith`, `.html` or `.htm` file, so a link can only
/// name a Lithic document and never another kind of file or program. The command canonicalizes
/// the answer and checks that it is an existing file before starting a second instance.
fn resolve_linked_document_path(base_lith: Option<&str>, target: &str) -> Option<PathBuf> {
    let target = target.trim();
    if target.is_empty() || target.chars().any(char::is_control) {
        return None;
    }
    if !is_linked_document_target(Path::new(target)) {
        return None;
    }
    if is_unc_path(target) {
        return Some(PathBuf::from(target));
    }
    if target.starts_with('/')
        || target.starts_with('\\')
        || has_uri_scheme(target)
        || Path::new(target).is_absolute()
    {
        return None;
    }
    let base = base_lith?.trim();
    if base.is_empty() || base.starts_with("content://") {
        return None;
    }
    let directory = Path::new(base).parent()?;
    if directory.as_os_str().is_empty() {
        return None;
    }
    Some(directory.join(target))
}

/// Open a linked Lithic document (`.lith` or HTML monolith) in another instance of the app.
///
/// The desktop app's half of a markdown link to an external Lithic document: the wiki hands
/// over the link target and the open document's path, and this side resolves a relative target
/// against that document's folder. Only an existing `.lith`, `.html` or `.htm` file is
/// accepted, and the new instance receives it as its normal startup file (`get_startup_file`),
/// so it opens in its own window exactly as a double-click on the file would.
#[tauri::command]
fn open_lith_instance(target: String, base: Option<String>) -> Result<(), String> {
    let candidate = resolve_linked_document_path(base.as_deref(), &target)
        .ok_or_else(|| format!("{target} is not a Lithic document this window can open"))?;
    let resolved = fs::canonicalize(&candidate)
        .map_err(|error| format!("{} could not be found: {error}", candidate.display()))?;
    if !resolved.is_file() {
        return Err(format!("{} is not a file", resolved.display()));
    }
    if !is_linked_document_target(&resolved) {
        return Err(format!("{} is not a Lithic document", resolved.display()));
    }
    platform::open_new_instance(&resolved)
}

/// Write the launcher page out and open it in a Chromium browser, at `?flash=1`.
///
/// The fallback for a window that cannot flash: WKWebView and WebKitGTK implement no Web Serial,
/// and an older WebView2 may not either, so the offer hands the work to a Chromium browser,
/// which is a real browser and brings a chooser the write can rely on. What is handed over is
/// this same artifact: one flat HTML file carrying its own script and stylesheet, read from the
/// assets the window itself was loaded from, so the browser flashes the version that is running
/// rather than whatever happens to be installed on the machine.
///
/// The file is written into the temporary folder and left there, overwritten on the next press.
/// It is a page and not a second entry point: `?flash=1` mounts the flasher alone, and the
/// document has no bridge back into this app, so the browser cannot ask it for anything.
#[tauri::command]
fn flash_in_browser(app: tauri::AppHandle, lang: Option<String>) -> Result<(), String> {
    let browser = platform::flash_browser()
        .ok_or_else(|| "no Chromium browser is installed".to_string())?;
    let asset = app
        .asset_resolver()
        .get("launcher.html".to_string())
        .ok_or_else(|| "the launcher page is not in this build".to_string())?;
    let page = std::env::temp_dir().join("lithic-flash.html");
    fs::write(&page, &asset.bytes)
        .map_err(|error| format!("the flash page could not be written: {error}"))?;
    let url = flash_page_url(&page, lang.as_deref())?;
    platform::open_in_named_browser(&browser, url.as_str())
}

/// The address the browser is handed: the temporary page, plus the flash-only query.
///
/// The language travels with it (see `flash_in_browser`), and only language is passed on: a
/// query the app does not own would be a way for this command to ask the page for more than
/// the flasher.
fn flash_page_url(page: &Path, lang: Option<&str>) -> Result<tauri::Url, String> {
    let mut url = tauri::Url::from_file_path(page)
        .map_err(|_| "the flash page has no address".to_string())?;
    let mut query = url.query_pairs_mut();
    query.append_pair("flash", "1");
    if let Some(lang) = lang.map(str::trim).filter(|tag| !tag.is_empty()) {
        query.append_pair("lang", lang);
    }
    drop(query);
    Ok(url)
}

// --- Credential vault --------------------------------------------------------
// The launcher's side of a self-hosted instance asking for HTTP Basic auth. The
// storage and the cryptography live in `credentials`; what is here is the session
// (locked or unlocked), the commands the launcher drives it with, and the lookup
// the HTTP calls use to answer a challenge without a human.

use credentials::{CredentialSummary, VaultError};

/// What the app holds in memory, and for how long.
///
/// One credential, and only ever one: a [`credentials::Grant`] lent to an instance
/// while it loads, because the webview asks the server's password challenge long
/// after the launcher has left the page. It expires on a clock
/// ([`credentials::GRANT_TTL`]) and is dropped the moment the launcher comes back.
///
/// There is deliberately no wider thing here. The manager used to keep the whole
/// vault open while its dialog was up, which made "managing logins" a *state* the
/// process sat in — and, because [`credential_pair`] answered from whatever was
/// already in memory, a state that answered **any** origin's password challenge for
/// as long as that dialog was on screen. Now every command that needs the vault opens it, does
/// one thing, and drops it, so `with_vault` is the whole of the unlock policy and
/// the key is zeroized on the way out of each call.
///
/// The price is one KDF per management action instead of one per dialog. At the
/// cost this vault is set to ([`credentials::M_COST_KIB`]), and for the three to
/// five logins it is meant to hold, that is the cheap side of the trade.
pub(crate) struct VaultState {
    grant: Mutex<Option<credentials::Grant>>,
}

impl VaultState {
    pub(crate) fn new() -> VaultState {
        VaultState { grant: Mutex::new(None) }
    }
}

#[derive(serde::Serialize)]
struct CredentialStatus {
    /// A vault file exists on disk.
    exists: bool,
    /// An instance load is holding one credential right now. There is no other
    /// kind of open: nothing the launcher can ask for outlives the call that asked.
    granted: bool,
    /// How many logins are stored, answered from the file's origin index, so it is
    /// known while the vault is locked. The count is not one of the things the
    /// secret protects — the launcher says "3 saved" rather than pretending to know
    /// nothing — while the origins, usernames and passwords stay inside it.
    count: usize,
    /// Where the file lives, so the UI can name it.
    path: String,
}

#[derive(serde::Serialize)]
struct SecretCheck {
    ok: bool,
    problem: Option<String>,
    warning: Option<String>,
    /// `weak`, `average` or `strong` — the same word the line is coloured by, so the
    /// colour and the verdict cannot be derived twice and disagree.
    band: Option<String>,
}

/// Where the vault lives: beside the program for a portable bundle, in app
/// data for an installed copy — the question `platform::state_dir` already
/// answers for the sidecar beside it (and on macOS, behind a bundle).
fn vault_path() -> PathBuf {
    credentials::vault_path(platform::state_dir(), dirs::data_dir().map(|dir| dir.join("Lithic")))
}

/// Can this process create a file in `dir`?
///
/// Asked rather than assumed: the executable folder is the right home for a
/// portable bundle's vault and the wrong one for an install under `Program
/// Files`, and trying it is the only honest way to tell the two apart.
pub(crate) fn dir_writable(dir: &Path) -> bool {
    let probe = dir.join(".lithic-write-probe");
    let written = fs::write(&probe, b"").is_ok();
    let _ = fs::remove_file(&probe);
    written
}

/// Run `work` against the vault, opened for exactly the length of the call.
///
/// This is the whole unlock policy. The derived key exists on this stack frame and
/// nowhere else, and dropping `vault` zeroizes it along with the passwords it
/// decrypted — so every command that needs the vault asks for the secret in the
/// same breath as the thing it is doing, and there is no state for one command to
/// find and none left behind for the next.
///
/// A wrong secret is not a special case: it fails the file's tag, which is what
/// `credentials::unlock` reports, and the sentence the launcher shows is that one.
fn with_vault<T>(secret: &str, work: impl FnOnce(&mut credentials::Unlocked) -> Result<T, String>) -> Result<T, String> {
    let mut vault = credentials::unlock(&vault_path(), secret)?;
    work(&mut vault)
}

/// The same, for the two commands that may be the *first* thing a vault ever sees.
///
/// Saving a login into a vault that does not exist yet creates it under the secret
/// being typed, which is what keeps first use one dialog rather than a separate
/// "create a vault" step — and it means a vault file only ever exists because
/// there is a login in it, so an empty one is not a state the app can reach.
fn with_vault_or_create<T>(
    secret: &str,
    work: impl FnOnce(&mut credentials::Unlocked) -> Result<T, String>,
) -> Result<T, String> {
    let path = vault_path();
    let mut vault = match credentials::unlock(&path, secret) {
        Ok(vault) => vault,
        Err(VaultError::Missing) => credentials::create(&path, secret, std::collections::BTreeMap::new())?,
        Err(error) => return Err(error.into()),
    };
    work(&mut vault)
}

/// The `Authorization` header for a URL's origin, when an instance load is holding
/// a grant that covers it.
///
/// Origin-exact: a saved credential is offered to the host it was saved for and
/// to nothing that merely resembles it. reqwest strips this header again if a
/// redirect leaves the host, which is what keeps it from following a bounce to
/// somewhere else.
fn credential_header(url: &str, state: &VaultState) -> Option<String> {
    let (user, password) = credential_pair(url, state)?;
    Some(credentials::basic_header(&user, &password))
}

/// The saved username and password for a URL's origin, when an instance load is
/// holding a grant that covers it.
///
/// Split out from the header above because the webview hook needs the two parts
/// rather than the joined form: WebView2 takes a username and a password
/// separately and does the encoding itself (`webview_auth`).
///
/// A grant is the *only* thing this can answer from. That is the point of it being
/// the only thing in [`VaultState`]: origin-exact, scoped to one instance load, and
/// expiring, so what the app can answer for is always something the user just asked
/// for by opening that instance — never a mode the app is sitting in. Nothing on
/// this path can unlock anything either, which is what lets `webview_auth` call it on
/// the UI thread: an absent or expired grant is simply no answer, and running the
/// KDF here would freeze the window while it waits.
pub(crate) fn credential_pair(url: &str, state: &VaultState) -> Option<(String, String)> {
    let origin = credentials::normalize_origin(url)?;
    let guard = state.grant.lock().ok()?;
    let grant = guard.as_ref()?;
    grant
        .credential_for(&origin)
        .map(|(user, password)| (user.to_string(), password.to_string()))
}

/// The current state, for the launcher's controls.
///
/// Every field is answerable without the secret, which is what makes it safe to
/// ask on every mount and after every action: the file's existence, whether an
/// instance load is holding a credential, how many logins are stored, and where.
/// The count comes from the file's own origin index, so it is known while nothing
/// is open — which is the difference between "3 saved" and pretending to know
/// nothing, and it is the only thing that index is for.
fn status_of(state: &VaultState) -> CredentialStatus {
    let path = vault_path();
    let granted = state
        .grant
        .lock()
        .ok()
        .and_then(|slot| slot.as_ref().map(|grant| grant.is_live()))
        .unwrap_or(false);
    CredentialStatus {
        exists: path.exists(),
        granted,
        count: credentials::stored_count(&path),
        path: path.to_string_lossy().into_owned(),
    }
}

#[tauri::command]
fn credentials_status(state: tauri::State<VaultState>) -> CredentialStatus {
    status_of(&state)
}

/// Which of the addresses the launcher knows about have a saved login.
///
/// Answered from the vault file's origin index, so it works while the vault is
/// locked — which is the point: a bookmark's key control is coloured before
/// anything is unlocked, and asking must not create a vault, run the KDF, or ask
/// for a secret. An address that is not an origin is simply not answered.
#[tauri::command]
fn credential_coverage(origins: Vec<String>) -> Vec<String> {
    let asked: Vec<String> = origins
        .iter()
        .filter_map(|origin| credentials::normalize_origin(origin))
        .collect();
    credentials::coverage(&vault_path(), &asked)
}

/// Validate a candidate secret before anything is written with it, so the rule
/// lives in one place: the launcher shows exactly what the vault enforces, and the
/// verdict carries its own arithmetic.
#[tauri::command]
fn check_credentials_secret(secret: String) -> SecretCheck {
    match credentials::validate_secret(&secret) {
        Ok(()) => {
            let verdict = credentials::secret_verdict(&secret);
            SecretCheck {
                ok: true,
                problem: None,
                warning: verdict.as_ref().map(|answer| answer.detail.clone()),
                band: verdict.map(|answer| answer.band.as_str().to_string()),
            }
        }
        Err(error) => {
            SecretCheck { ok: false, problem: Some(error.to_string()), warning: None, band: None }
        }
    }
}

/// Lend one instance the credential that was just typed for it, without saving it.
///
/// The one grant that is not built from the file: nothing is opened, nothing is
/// written and no secret is needed, because the values came from the boxes. It exists
/// because the page answers its own 401s from the grant (`webview_auth`), and with no
/// grant the webview puts up its own dialog — which is the prompt this replaces. What
/// it leaves behind is the same origin-exact, expiring grant any other open leaves,
/// so "type it once, save nothing" is the whole of the difference.
#[tauri::command]
fn lend_instance_credentials(
    origin: String,
    user: String,
    password: String,
    state: tauri::State<VaultState>,
) -> Result<InstanceGrant, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could be saved for.".to_string())?;
    let grant = credentials::Grant::new(origin, user.clone(), password);
    let answer = InstanceGrant { origin: grant.origin().to_string(), user };
    if let Ok(mut slot) = state.grant.lock() {
        // Assigning over the slot drops any previous grant, which zeroizes it.
        *slot = Some(grant);
    }
    Ok(answer)
}

/// What one instance load gets: confirmation of the origin it may sign in to, and
/// who it will answer as. Never the password — nothing here returns that.
#[derive(serde::Serialize)]
struct InstanceGrant {
    /// The origin the grant covers, normalised the way the vault stores it.
    origin: String,
    /// The username the instance will be signed in as.
    user: String,
}

/// The answer to a bookmark being opened: one unlock, one credential, and no
/// session left open behind it.
///
/// This is the ephemeral model in one command. The secret is entered for a single
/// instance load, and what it buys is a [`credentials::Grant`] that expires and is
/// dropped when the launcher comes back. The unlocked vault in this function is
/// local, so dropping it at the end zeroizes the key and the passwords it held —
/// and the manager, if its dialog happens to be open, is neither read nor closed.
#[tauri::command]
fn unlock_for_instance(
    origin: String,
    secret: String,
    state: tauri::State<VaultState>,
) -> Result<InstanceGrant, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could be saved for.".to_string())?;
    let path = vault_path();
    let vault = match credentials::unlock(&path, &secret) {
        Ok(vault) => vault,
        // Nothing saved yet: there is no credential to lend, and saying so is
        // better than creating an empty vault the user did not ask for.
        Err(VaultError::Missing) => return Err("No saved logins yet.".to_string()),
        Err(error) => return Err(error.into()),
    };
    let Some(entry) = vault.credential_for(&origin) else {
        return Err(format!("No login is saved for {}.", origin));
    };
    let grant = credentials::Grant::new(origin, entry.user.clone(), entry.password.clone());
    let answer = InstanceGrant { origin: grant.origin().to_string(), user: entry.user.clone() };
    if let Ok(mut slot) = state.grant.lock() {
        // Assigning over the slot drops any previous grant, which zeroizes it.
        *slot = Some(grant);
    }
    Ok(answer)
}

/// Save one instance's login and leave a grant for it behind, in one unlock.
///
/// This is the launcher's "add a saved credential?" modal as one call. Saving needs
/// the vault open and opening an instance needs a grant, so doing them as two
/// commands would derive the key from the PIN twice — and, worse, would leave the
/// vault open in between. Here the vault is local to the function: dropping it at
/// the end zeroizes the key and the passwords, and what survives is the same
/// one-origin, expiring grant any other instance open leaves. The manager's own copy
/// is neither read nor closed, because the manager is not what asked.
#[tauri::command]
fn save_login_for_instance(
    origin: String,
    secret: String,
    user: String,
    password: String,
    state: tauri::State<VaultState>,
) -> Result<InstanceGrant, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could be saved for.".to_string())?;
    let path = vault_path();
    // No vault yet means the PIN typed here is the one this vault will have — the same
    // first-use bargain `remember_credentials` makes, one dialog and no separate
    // "create" step.
    let mut vault = match credentials::unlock(&path, &secret) {
        Ok(vault) => vault,
        Err(VaultError::Missing) => credentials::create(&path, &secret, std::collections::BTreeMap::new())?,
        Err(error) => return Err(error.into()),
    };
    vault.remember(origin.clone(), user, password);
    credentials::save(&path, &vault)?;
    let Some(entry) = vault.credential_for(&origin) else {
        return Err(format!("No login is saved for {}.", origin));
    };
    let grant = credentials::Grant::new(origin, entry.user.clone(), entry.password.clone());
    let answer = InstanceGrant { origin: grant.origin().to_string(), user: entry.user.clone() };
    if let Ok(mut slot) = state.grant.lock() {
        // Assigning over the slot drops any previous grant, which zeroizes it.
        *slot = Some(grant);
    }
    Ok(answer)
}

/// What the vault holds, opened for the length of the call.
///
/// The list itself has to be behind the secret, and that is a fact about the file
/// rather than a choice made here: its origin index is salted hashes, so nothing can
/// enumerate what is saved without decrypting it. What the secret does *not* do is
/// leave anything open afterwards — the summaries are the answer, not a session, and
/// they carry no password (see [`CredentialSummary`]).
#[tauri::command]
fn list_credentials(secret: String) -> Result<Vec<CredentialSummary>, String> {
    with_vault(&secret, |vault| Ok(vault.summaries()))
}

/// Drop whatever an instance load is holding, so nothing answers any more.
///
/// This is not a lock control and there is no matching unlock one: there is no open
/// vault to close, and the manager neither holds one nor needs one. It is the
/// launcher saying "the load that credential was for is over" — and it is called on
/// every launcher mount, because the webview hands the window back long after the
/// grant was made and a grant left behind would keep signing that one origin in
/// from memory. Which is the single state this design exists not to keep.
#[tauri::command]
fn lock_credentials(state: tauri::State<VaultState>) -> CredentialStatus {
    drop_grant(&state);
    status_of(&state)
}

fn drop_grant(state: &VaultState) {
    if let Ok(mut slot) = state.grant.lock() {
        *slot = None;
    }
}

/// Add or replace one login, and say what the vault holds afterwards.
///
/// The secret is what opens the vault, and — when there is no vault yet — what
/// becomes the vault's. That is first use: one dialog, no separate "create" step,
/// and no way to end up with a file that holds nothing.
#[tauri::command]
fn remember_credentials(
    origin: String,
    user: String,
    password: String,
    secret: String,
) -> Result<Vec<CredentialSummary>, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials can be saved for.".to_string())?;
    with_vault_or_create(&secret, |vault| {
        vault.remember(origin, user, password);
        credentials::save(&vault_path(), vault)?;
        Ok(vault.summaries())
    })
}

/// Drop one login, and say what the vault holds afterwards.
///
/// The secret is not asked for because of what forgetting would *reveal*: the file's
/// index already answers "is there a login for this address?" without one, because a
/// bookmark's key control has to be grey or green before anything is opened. It is
/// asked for because forgetting is a change — and an unauthenticated change here
/// would be a one-at-a-time destructive probe, where handing it a hostname either
/// deletes a login or says there was none. That is precisely what the index was
/// built as salted hashes to avoid handing out.
///
/// Destroying the whole vault is the deliberate exception, because it is the way back
/// from a forgotten secret rather than a way to lose one quietly.
#[tauri::command]
fn forget_credentials(origin: String, secret: String) -> Result<Vec<CredentialSummary>, String> {
    let origin = credentials::normalize_origin(&origin)
        .ok_or_else(|| "That is not an address credentials could have been saved for.".to_string())?;
    with_vault(&secret, |vault| {
        vault.forget(&origin);
        credentials::save(&vault_path(), vault)?;
        Ok(vault.summaries())
    })
}

/// Start over: delete the file and lock the session. This is the recovery path
/// for a forgotten secret, and it costs the saved passwords rather than the
/// files they open.
#[tauri::command]
fn destroy_credentials(state: tauri::State<VaultState>) -> Result<CredentialStatus, String> {
    credentials::destroy(&vault_path())?;
    // Including any grant: the file is gone, so nothing should still be answering
    // from memory on the strength of it.
    drop_grant(&state);
    Ok(status_of(&state))
}

/// The whole application. Desktop builds call it from `main`; a mobile build
/// enters through the entry point the `mobile_entry_point` macro generates.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    // Nobody passes a file to open on mobile, and there may be no arguments at
    // all: `get(1)` is simply None there, which is already the "nothing to open"
    // state the launcher starts in.
    let startup_file = args.get(1).cloned();

    tauri::Builder::default()
        // Ahead of the dialog plugin on purpose: init scripts run in registration order, and this
        // one has to hold the engine's own `confirm`/`alert` before the dialog plugin overwrites
        // them. Moving it below `tauri_plugin_dialog::init()` silently restores the do-nothing
        // replacement the module documents.
        .plugin(native_dialogs::plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        // This project's own Android bridge: the phone's picker and the webview's answer to an
        // authentication challenge, both Kotlin (see `platform/android.rs`). Registered on every
        // platform, where it owns nothing, so the gate that runs on Windows compiles the routing
        // around it.
        .plugin(platform::android::plugin())
        .manage(StartupFile(Mutex::new(startup_file)))
        .manage(VaultState::new())
        .manage(LauncherStage::new())
        .manage(CloseGuard::default())
        // The window's own ×, and the one moment an unsaved Lith can be lost without a word:
        // the page's unload prompt is not run when the app closes a window, so the question is
        // asked here instead of being left to a navigation that never happens.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let unsaved = tauri::Manager::try_state::<CloseGuard>(window)
                    .map(|guard| guard.unsaved(window.label()))
                    .unwrap_or(false);
                if !unsaved {
                    return;
                }
                // Prevented only when there is a page to hand the question to, so a window whose
                // webview cannot be reached is still a window that can be closed.
                if prompt_before_closing_with_unsaved_edits(window) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            // Window configuration is applied before this hook runs, so the
            // launcher's webview exists by now. The handler has to be attached
            // once per window, and it is what keeps the page's own requests to a
            // protected instance from re-prompting on every launch.
            if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                webview_auth::install(&window, app.handle().clone());
            }
            // This window joins the machine's registry as a launcher. The page takes the
            // record over from its first beat (`launcher_stage`); this writes one now so a
            // window whose page is slow to start is still a window an install can see. The
            // sweep is the registry's only housekeeping, and a start is the one moment it is
            // safe: every live window beats, so anything this old is a crash nobody missed.
            if let Some(registry) = instances::Registry::open() {
                registry.sweep(instances::now_ms());
                // A copy rather than the guard: the entry is written as this window's own
                // record, and holding the lock across a file write would block the first
                // beat for no reason.
                let entry = {
                    let stage = tauri::Manager::state::<LauncherStage>(app);
                    stage.presence.lock().map(|presence| presence.clone()).ok()
                };
                if let Some(entry) = entry {
                    let _ = registry.write(&entry);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_startup_file,
            get_cli_args,
            read_lith_path,
            lith_modified_times,
            lith_file_stamp,
            read_file_base64,
            lith_relative_path,
            lith_sibling_path,
            document_name,
            import_lith_target,
            pdf_lith_target,
            open_lith_file,
            open_lith_files,
            save_lith_file,
            save_lith_download,
            write_text_path,
            copy_lith_to_synced_dir,
            launcher_stage,
            install_preflight,
            quit_launcher,
            close_guard_report,
            install_monolith,
            install_status,
            platform_capabilities,
            machine_identity,
            local_ephemeral_status,
            local_ephemeral_run,
            take_deep_link,
            take_shared_text,
            take_open_document,
            flash_in_browser,
            install_offer_status,
            set_install_dismissed,
            install_update_check,
            open_external,
            open_path,
            open_lith_instance,
            read_recents_sidecar,
            write_recents_sidecar,
            git_sync_setup,
            git_sync_cancel,
            git_sync_commit,
            github_device_code,
            github_device_poll,
            github_list_repos,
            github_create_repo,
            git_sync_status,
            git_sync_history,
            git_sync_revert,
            git_sync_disconnect,
            git_sync_heartbeat,
            git_sync_reauth,
            git_sync_folder,
            pick_sync_folder,
            pick_crawl_folder,
            clear_sync_folder_override,
            list_crawl_files,
            write_crawl_lith,
            git_sync_coverage,
            list_folder_liths,
            probe_instance,
            fetch_instance_icon,
            check_credential,
            check_login_for_instance,
            credentials_status,
            credential_coverage,
            check_credentials_secret,
            unlock_for_instance,
            save_login_for_instance,
            lend_instance_credentials,
            list_credentials,
            lock_credentials,
            remember_credentials,
            forget_credentials,
            destroy_credentials,
            instance_cache_search,
            forget_instance_copy
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // The ordinary end of a session leaves nothing behind for the next install to
            // read or to reason about: a window that has gone is not one to close, and its
            // Lith is not one to name in a refusal.
            if let tauri::RunEvent::Exit = event {
                if let Some(registry) = instances::Registry::open() {
                    registry.forget(std::process::id());
                }
            }
        });
}
#[cfg(test)]
mod tests {
    use super::*;

    /// Only a UNC path with a host and a share reaches the open command: schemes, drive paths,
    /// device prefixes and a bare host all stay refused.
    #[test]
    fn only_a_unc_path_with_a_host_and_a_share_is_opened() {
        assert!(is_unc_path(r"\\server\share"));
        assert!(is_unc_path(r"\\server\share\subfolder\file.txt"));
        assert!(!is_unc_path(r"\\server"), "a host without a share names nothing to open");
        assert!(!is_unc_path(r"\\\server\share"));
        assert!(!is_unc_path(r"\\?\C:\docs"), "a device namespace is not a network share");
        assert!(!is_unc_path(r"\\.\pipe\name"), "a device path is not a network share");
        assert!(!is_unc_path(r"C:\docs\notes.txt"));
        assert!(!is_unc_path("file://server/share"));
        assert!(!is_unc_path("https://server/share"));
        assert!(!is_unc_path(r"\\server/share"));
        assert!(!is_unc_path("relative/path"));
        assert!(!is_unc_path(""));
    }

    /// The crawl opens network files and absolute local files, and refuses everything that does
    /// not name a complete place: a relative path, a scheme, a device prefix, a control character.
    #[test]
    fn a_local_path_is_opened_only_when_it_is_absolute() {
        assert!(is_local_absolute_path(r"C:\docs\notes.txt"));
        assert!(is_local_absolute_path("C:/docs/notes.txt"));
        assert!(is_local_absolute_path("/home/me/docs/notes.txt"));
        assert!(!is_local_absolute_path(r"C:notes.txt"), "a drive-relative path names no folder");
        assert!(!is_local_absolute_path("relative/path"));
        assert!(!is_local_absolute_path(r"\\server\share\file.txt"), "a network path is not local");
        assert!(!is_local_absolute_path("//server/share/file.txt"));
        assert!(!is_local_absolute_path("file:///C:/docs/notes.txt"));
        assert!(!is_local_absolute_path(r"\\.\pipe\name"));
        assert!(!is_local_absolute_path("/?/C:/docs"));
        assert!(!is_local_absolute_path(""));
        assert!(!is_local_absolute_path("C:\\docs\nnotes.txt"));
    }

    /// A crawl lists the files a person would expect and nothing else: hidden names, `node_modules`,
    /// the index it writes and unreadable folders are left out, and the relative path uses forward
    /// slashes on every platform.
    #[test]
    fn a_crawl_lists_files_and_skips_hidden_dependencies_and_the_index() {
        let root = scratch("crawl-walk");
        write(&root, "notes.txt", "notes\n");
        fs::create_dir_all(root.join("empty")).unwrap();
        write(&root, "papers/one.pdf", "pdf\n");
        write(&root, "papers/deep/two.md", "two\n");
        write(&root, ".hidden.md", "hidden\n");
        write(&root, ".git/config", "git\n");
        write(&root, "node_modules/pkg/index.js", "dep\n");
        write(&root, "papers/node_modules/x.js", "dep\n");
        write(&root, "search.html", "the previous index\n");
        let named_index = format!(
            "{}_search.html",
            root.file_name().unwrap().to_string_lossy()
        );
        write(&root, &named_index, "the current index\n");
        let companion_lith = crawl_lith_file_name(&root);
        write(&root, &companion_lith, "the generated companion\n");

        let (files, folders, search_indexes) = collect_crawl_files(&root, CRAWL_FILE_LIMIT).unwrap();
        let relative: Vec<&str> = files.iter().map(|file| file.relative.as_str()).collect();
        assert_eq!(relative, vec!["notes.txt", "papers/deep/two.md", "papers/one.pdf"]);
        let folder_relatives: Vec<&str> = folders.iter().map(|folder| folder.relative.as_str()).collect();
        assert_eq!(folder_relatives, vec!["empty", "papers", "papers/deep"]);
        assert!(search_indexes.is_empty(), "the root index is skipped, not logged");
        let pdf = files.iter().find(|file| file.name == "one.pdf").unwrap();
        assert!(pdf.path.ends_with("one.pdf"));
        assert_eq!(pdf.size, 4);

        let _ = fs::remove_dir_all(&root);
    }

    /// A nested `*_search.html` marks a subfolder that was crawled on its own: the walk logs that
    /// index file, keeps the subfolder row, and does not list its other files or deeper folders.
    #[test]
    fn a_crawl_stops_a_branch_at_a_child_search_index_and_logs_it() {
        let root = scratch("crawl-child-index");
        write(&root, "notes.txt", "notes\n");
        write(&root, "papers/keep.txt", "keep\n");
        write(&root, "papers/archive/Archive_Search.HTML", "child index\n");
        write(&root, "papers/archive/ignored.txt", "ignored\n");
        write(&root, "papers/archive/deep/also-ignored.md", "ignored\n");

        let (files, folders, search_indexes) = collect_crawl_files(&root, CRAWL_FILE_LIMIT).unwrap();
        let relative: Vec<&str> = files.iter().map(|file| file.relative.as_str()).collect();
        assert_eq!(relative, vec!["notes.txt", "papers/keep.txt"]);
        let folder_relatives: Vec<&str> = folders.iter().map(|folder| folder.relative.as_str()).collect();
        assert_eq!(folder_relatives, vec!["papers", "papers/archive"]);
        let index_relatives: Vec<&str> = search_indexes
            .iter()
            .map(|file| file.relative.as_str())
            .collect();
        assert_eq!(index_relatives, vec!["papers/archive/Archive_Search.HTML"]);
        let index = &search_indexes[0];
        assert!(index.path.ends_with("Archive_Search.HTML"));
        assert_eq!(index.size, 12);

        let _ = fs::remove_dir_all(&root);
    }

    /// The companion `.lith` is a sibling of the index, named after the folder, with `search.lith`
    /// as the fallback; an existing companion is kept unless the caller explicitly replaces it.
    #[test]
    fn a_crawl_names_the_companion_lith_beside_the_index_and_keeps_an_existing_one() {
        assert_eq!(
            crawl_lith_path(Path::new("/data/team"))
                .file_name()
                .and_then(|name| name.to_str()),
            Some("team.lith")
        );
        assert_eq!(
            crawl_lith_path(Path::new("/"))
                .file_name()
                .and_then(|name| name.to_str()),
            Some("search.lith")
        );
        assert_eq!(
            crawl_lith_path(Path::new("/data/a:b"))
                .file_name()
                .and_then(|name| name.to_str()),
            Some("search.lith")
        );

        let root = scratch("crawl-lith");
        let target = crawl_lith_path(&root);
        assert_eq!(crawl_lith_target(&root, false).unwrap(), Some(target.clone()));
        fs::write(&target, "existing wiki").unwrap();
        assert_eq!(crawl_lith_target(&root, false).unwrap(), None);
        assert_eq!(crawl_lith_target(&root, true).unwrap(), Some(target));
        let _ = fs::remove_dir_all(&root);
        assert!(crawl_lith_target(&root, false).is_err(), "a missing folder is refused");
    }

    /// The limit is one named constant, and its two sides are pinned: the limit-th file is allowed,
    /// the next is refused, and the refusal names how many files the folder really holds.
    #[test]
    fn a_crawl_allows_the_limit_and_refuses_one_more_with_the_real_count() {
        let root = scratch("crawl-limit");
        for index in 0..CRAWL_FILE_LIMIT {
            fs::write(root.join(format!("f{index:04}.txt")), "x").unwrap();
        }
        assert_eq!(collect_crawl_files(&root, CRAWL_FILE_LIMIT).unwrap().0.len(), CRAWL_FILE_LIMIT);

        fs::write(root.join("one-more.txt"), "x").unwrap();
        let refused = collect_crawl_files(&root, CRAWL_FILE_LIMIT).unwrap_err();
        let over = (CRAWL_FILE_LIMIT + 1).to_string();
        let limit = CRAWL_FILE_LIMIT.to_string();
        assert!(refused.contains(&over), "the refusal names the real count: {refused}");
        assert!(refused.contains(&limit), "and the limit it crossed: {refused}");

        let _ = fs::remove_dir_all(&root);
    }

    /// A markdown link to another Lithic document resolves relative to the open document's
    /// folder or takes a network path as it is, and refuses every other target: another
    /// extension, an absolute path, a drive path, a scheme or a relative link with no saved
    /// document to resolve against.
    #[test]
    fn a_linked_document_resolves_relative_or_on_the_network_only() {
        let base_dir = PathBuf::from("folder");
        let base = base_dir.join("notes.lith").to_string_lossy().into_owned();
        assert_eq!(
            resolve_linked_document_path(Some(&base), "other.lith"),
            Some(base_dir.join("other.lith")),
            "a sibling link resolves beside the open Lith"
        );
        assert_eq!(
            resolve_linked_document_path(Some(&base), "../shared/other.lith"),
            Some(base_dir.join("../shared/other.lith")),
            "a parent step is kept for the filesystem to resolve"
        );
        assert_eq!(
            resolve_linked_document_path(Some(&base), "guide.html"),
            Some(base_dir.join("guide.html")),
            "an HTML monolith beside the open document resolves the same way"
        );
        assert_eq!(
            resolve_linked_document_path(Some(&base), "../shared/guide.htm"),
            Some(base_dir.join("../shared/guide.htm")),
            "both HTML spellings are accepted"
        );
        assert_eq!(
            resolve_linked_document_path(None, r"\\server\share\other.lith"),
            Some(PathBuf::from(r"\\server\share\other.lith")),
            "a network path needs no saved document"
        );
        assert_eq!(
            resolve_linked_document_path(None, r"\\server\share\guide.html"),
            Some(PathBuf::from(r"\\server\share\guide.html")),
            "an HTML monolith on a share needs no saved document either"
        );
        assert_eq!(
            resolve_linked_document_path(Some(&base), "OTHER.HTML"),
            Some(base_dir.join("OTHER.HTML")),
            "the extension is matched without regard to case"
        );
        assert!(resolve_linked_document_path(Some(&base), "other.pdf").is_none());
        assert!(resolve_linked_document_path(Some(&base), "notes.lith.txt").is_none());
        assert!(resolve_linked_document_path(Some(&base), "page.xhtml").is_none());
        assert!(resolve_linked_document_path(Some(&base), "/etc/other.lith").is_none());
        assert!(resolve_linked_document_path(Some(&base), r"C:\other.lith").is_none());
        assert!(resolve_linked_document_path(Some(&base), "https://example.test/other.lith").is_none());
        assert!(resolve_linked_document_path(Some(&base), "file://host/share/other.lith").is_none());
        assert!(resolve_linked_document_path(None, "other.lith").is_none(), "no folder to resolve against");
        assert!(resolve_linked_document_path(Some("content://doc/notes.lith"), "other.lith").is_none());
        assert!(resolve_linked_document_path(Some(&base), "").is_none());
    }

    /// The close guard's whole state: a window's page answers for itself, an unasked window is
    /// unguarded, and one window's answer is never read as another's.
    #[test]
    fn the_close_guard_believes_only_the_window_that_answered() {
        let guard = CloseGuard::default();
        assert!(!guard.unsaved("main"), "nothing said yet, so nothing is at risk");
        guard.report("main", true);
        assert!(guard.unsaved("main"));
        guard.report("other", false);
        assert!(guard.unsaved("main"), "another window's word is not this one's");
        guard.report("main", false);
        assert!(!guard.unsaved("main"), "a save clears it");
    }

    /// The flash page's address is a file URL with the flash-only query on it, and the app's
    /// language when it has one. A blank language is not one: the browser's own is better than
    /// a query the page would read as a request.
    #[test]
    fn the_flash_page_address_carries_the_flash_query_and_the_language() {
        let page = std::env::temp_dir().join("lithic-flash.html");

        let spanish = flash_page_url(&page, Some("es")).expect("a temporary file has an address");
        assert!(spanish.as_str().starts_with("file://"), "{spanish}");
        assert_eq!(spanish.query(), Some("flash=1&lang=es"));

        let bare = flash_page_url(&page, None).expect("a temporary file has an address");
        assert_eq!(bare.query(), Some("flash=1"));

        let blank = flash_page_url(&page, Some("   ")).expect("a temporary file has an address");
        assert_eq!(blank.query(), Some("flash=1"), "an empty language is not a language");
    }

    /// The update offer's whole decision, minus the network: this build's own tag
    /// is nothing to offer, a different tag with an exe is an offer, and a newest
    /// release the Tauri job never fed is neither.
    #[test]
    fn an_update_is_offered_only_for_a_newer_release_you_can_download() {
        let built = "build-2026.09.28-1416";
        let release = |tag: &str, assets: serde_json::Value| serde_json::json!({ "tag_name": tag, "assets": assets });

        // This build's own tag: nothing to offer, whatever the release carries.
        let current = install_update_from(&release(built, serde_json::json!([])), built);
        assert!(!current.available);

        // A newer tag with an exe: the offer, pointing at the releases page.
        let newer = install_update_from(
            &release("build-2026.09.29-0900", serde_json::json!([{ "name": "Lithic-09.29.26-0900.exe" }])),
            built,
        );
        assert!(newer.available);
        assert_eq!(newer.url, RELEASES_LATEST_PAGE);
        assert_eq!(newer.latest, "build-2026.09.29-0900");

        // A newer tag whose release lists assets and no exe: the desktop build for
        // it did not finish, so there is nothing to download from it yet.
        let no_exe = install_update_from(
            &release("build-2026.09.29-0900", serde_json::json!([{ "name": "lithic.html" }])),
            built,
        );
        assert!(!no_exe.available);

        // No `assets` at all is a shape we do not know, so the tag stands alone.
        let unknown = install_update_from(&serde_json::json!({ "tag_name": "build-2026.09.29-0900" }), built);
        assert!(unknown.available);

        // Nothing usable at all is no offer.
        assert!(!install_update_from(&serde_json::json!({}), built).available);
    }

    /// A PDF's pages land beside it, and the flag says whether that Lith is already there:
    /// that answer is what keeps an import from replacing a Lith the user has been writing in.
    #[test]
    fn a_pdf_import_targets_the_lith_beside_it() {
        let folder = std::env::temp_dir().join(format!("lithic-pdf-sibling-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();

        let pdf = folder.join("thesis.pdf");
        let (target, exists) = lith_sibling_of(&pdf).expect("a named PDF has a sibling");
        assert_eq!(target, folder.join("thesis_pdf.lith"));
        assert!(!exists, "nothing has been written beside it yet");

        fs::write(&target, "existing").unwrap();
        let (same, exists) = lith_sibling_of(&pdf).expect("the rule does not change once the Lith exists");
        assert_eq!(same, target);
        assert!(exists, "a Lith that is already there is what opens instead of a re-import");

        // The extension is part of the name rather than replaced by it, and a path with no
        // stem has nowhere to write.
        assert_eq!(
            lith_sibling_of(&folder.join("paper.PDF")).map(|(path, _)| path),
            Some(folder.join("paper_PDF.lith")),
            "the extension is carried through as the file spells it"
        );
        assert!(lith_sibling_of(Path::new("")).is_none());
        assert!(lith_sibling_of(Path::new("notes.lith")).is_none(), "a Lith is not a PDF to import");

        let _ = fs::remove_dir_all(&folder);
    }

    /// An image is the second file this app imports rather than edits, and it lands under the
    /// same rule: a Lith beside it, named for the file and its extension. Every format the
    /// association registers lands in its own Lith, and so does each spelling of one, because
    /// the name says which file the board came from.
    ///
    /// The stem's case is carried through rather than folded, which is what a path means on
    /// Windows and macOS (one file however it is spelled) and the only safe answer on Linux,
    /// where `PHOTO.JPG` and `photo.jpg` are two files that a fold would merge into one Lith.
    #[test]
    fn an_image_import_targets_the_lith_beside_it() {
        let folder = std::env::temp_dir().join(format!("lithic-image-sibling-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();

        for (name, sibling) in [
            ("photo.png", "photo_png.lith"),
            ("photo.jpeg", "photo_jpeg.lith"),
            ("photo.jpg", "photo_jpg.lith"),
            ("photo.bmp", "photo_bmp.lith"),
            ("photo.webp", "photo_webp.lith"),
        ] {
            let (target, exists) = lith_sibling_of(&folder.join(name))
                .unwrap_or_else(|| panic!("{name} has no name to write a Lith beside"));
            assert_eq!(target, folder.join(sibling), "{name} names the Lith beside it");
            assert!(!exists, "nothing has been written beside {name} yet");
        }
        assert_eq!(
            lith_sibling_of(&folder.join("PHOTO.JPG")).map(|(path, _)| path),
            Some(folder.join("PHOTO_JPG.lith")),
            "the case of the name is the file's business, not this rule's"
        );
        // Two files that share a stem keep their own Liths, which is the point of naming each
        // one after its own extension: `foobar.png` beside `foobar.pdf` is an ordinary folder,
        // and the second file opened must not land on the board the first one made.
        assert_ne!(
            lith_sibling_of(&folder.join("foobar.png")).map(|(path, _)| path),
            lith_sibling_of(&folder.join("foobar.pdf")).map(|(path, _)| path),
            "a picture and a PDF of the same name are two documents"
        );
        assert!(lith_sibling_of(&folder.join("photo.lith")).is_none(), "a Lith is not an image to import");

        let _ = fs::remove_dir_all(&folder);
    }

    /// The verdicts a saved login can get, each one a case a real deployment
    /// produces: a password that still works, one that was changed server-side, an
    /// instance that stopped asking, a host that is gone, and an answer that decides
    /// nothing.
    #[test]
    fn classify_login_tells_a_working_login_from_the_rest() {
        let accepted = classify_login(200, 401);
        assert_eq!(accepted.outcome, "accepted");
        assert_eq!(accepted.status, 200);
        assert!(accepted.detail.contains("accepts this login"), "{}", accepted.detail);
        // Every 2xx after a challenge reads the same, whatever the server chose.
        assert_eq!(classify_login(204, 403).outcome, "accepted");

        // A password changed server-side: the instance asks again and refuses what
        // was saved. A different fact from never having had a password at all.
        let refused = classify_login(401, 0);
        assert_eq!(refused.outcome, "refused");
        assert!(refused.detail.contains("401"), "{}", refused.detail);

        // It answers with and without the credential: it no longer asks for one, and
        // calling that "signs in" would be a claim the request never made.
        let open = classify_login(200, 200);
        assert_eq!(open.outcome, "not-required");
        assert!(open.detail.contains("no longer asks"), "{}", open.detail);

        let gone = classify_login(0, 0);
        assert_eq!(gone.outcome, "unreachable");
        assert_eq!(gone.status, 0);
        assert!(gone.detail.contains("Nothing answered"), "{}", gone.detail);

        // Anything else is reported as undecided rather than dressed up as one of the
        // three verdicts above.
        assert_eq!(classify_login(404, 0).outcome, "unclear");
        assert_eq!(classify_login(200, 404).outcome, "unclear");
        assert_eq!(classify_login(200, 0).outcome, "unclear");
        assert_eq!(classify_login(500, 500).outcome, "unclear");
    }

    /// A grant is the only thing that answers a password challenge.
    ///
    /// This is the regression the design exists to prevent, not a detail: while the
    /// manager kept the vault open, `credential_pair` answered **any** origin, so
    /// merely looking at the saved logins authorised browsing as any of them. Nothing
    /// opens the vault for a dialog any more, and what is left is origin-exact.
    #[test]
    fn only_a_grant_answers_a_password_challenge() {
        let state = VaultState::new();
        assert_eq!(credential_pair("https://personal.lithic.uk/", &state), None);

        let grant = credentials::Grant::new(
            "https://personal.lithic.uk".to_string(),
            "keeper".to_string(),
            "s3cret".to_string(),
        );
        *state.grant.lock().expect("the grant slot") = Some(grant);

        let answered = credential_pair("https://personal.lithic.uk/", &state);
        assert_eq!(answered, Some(("keeper".to_string(), "s3cret".to_string())));

        // Origin-exact, in all three directions a near-miss can come from: another
        // host, another scheme on the same host, and another port on it.
        assert_eq!(credential_pair("https://other.example/", &state), None);
        assert_eq!(credential_pair("http://personal.lithic.uk/", &state), None);
        assert_eq!(credential_pair("https://personal.lithic.uk:8443/", &state), None);

        // And dropping the grant is what leaves nothing answering — which is what
        // `lock_credentials` does on every launcher mount.
        drop_grant(&state);
        assert_eq!(credential_pair("https://personal.lithic.uk/", &state), None);
    }

    /// Shell out to real git — for fixtures and assertions only. The sync
    /// itself is in-process libgit2, so building the fixtures with git and
    /// reading the results back with git is a deliberate independent check
    /// that what libgit2 writes is a repository real git understands.
    fn run_git(dir: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git must be installed for the sync tests");
        assert!(
            output.status.success(),
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// True when `name` is committed in the remote's `main`.
    fn remote_has(remote: &Path, name: &str) -> bool {
        run_git(remote, &["ls-tree", "-r", "--name-only", "main"])
            .lines()
            .any(|line| line == name)
    }

    fn write(dir: &Path, name: &str, text: &str) {
        let path = dir.join(name);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run_git(dir, &["init", "-b", "main"]);
        // Pin line endings so the byte assertions below mean what they say.
        run_git(dir, &["config", "core.autocrlf", "false"]);
        run_git(dir, &["config", "user.name", "Lithic Test"]);
        run_git(dir, &["config", "user.email", "test@lithic.local"]);
    }

    /// A row's hover asks when the file was last written, and only the process can answer:
    /// the file's own stamp for a path it can see, and nothing at all for one it cannot.
    #[test]
    fn a_file_stamp_is_the_files_own_and_a_missing_path_is_no_answer() {
        let dir = scratch("modified");
        let present = dir.join("one.lith");
        fs::write(&present, "title: one").unwrap();
        let known = present.to_string_lossy().into_owned();
        let gone = dir.join("never-there.lith").to_string_lossy().into_owned();

        let stamps = lith_modified_times(vec![known.clone(), gone.clone()]);
        let stamp = stamps.get(&known).copied().expect("an existing file answers");
        // The epoch in milliseconds is past the first day of 2020, which is the whole point: a
        // zero would draw 1970 in a tooltip rather than the moment the file was written.
        assert!(stamp > 1_577_836_800_000, "the file stamp is not a real moment: {stamp}");
        assert!(!stamps.contains_key(&gone), "a file that is not there draws no stamp");
    }

    /// The hot reload stamp names modification time and length, changes when either changes, and
    /// has no answer for a path that is not there.
    #[test]
    fn a_hot_reload_stamp_tracks_time_and_length_and_missing_is_none() {
        let dir = scratch("hot-reload-stamp");
        let file = dir.join("one.lith");
        fs::write(&file, "title: one").unwrap();
        let path = file.to_string_lossy().into_owned();
        let first = lith_file_stamp(path.clone()).expect("an existing file has a stamp");
        assert!(first.ends_with(":10"), "the stamp carries the byte length: {first}");

        fs::write(&file, "title: one\n").unwrap();
        let second = lith_file_stamp(path.clone()).expect("the file still has a stamp");
        assert_ne!(first, second, "a write changes the stamp");

        let gone = dir.join("never-there.lith").to_string_lossy().into_owned();
        assert!(lith_file_stamp(gone).is_none(), "a missing path has no stamp");
    }

    /// A clean scratch directory under the system temp dir.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lithic-sync-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The local Ephemeral tray lookup accepts only an executable that is already on disk,
    /// and returns the first candidate that exists, so a copy beside the program wins.
    #[test]
    fn the_local_ephemeral_tray_is_found_only_where_a_file_exists() {
        let root = scratch("ephemeral-tray");
        let local = root.join("Ephemeral.exe");
        let distributed = root.join("Ephemeral-Distributed.exe");
        write(&root, "Ephemeral-Distributed.exe", "tray\n");
        assert_eq!(
            local_ephemeral_path_in(&[local.clone(), distributed.clone()]),
            Some(distributed.clone()),
            "the distributed tray is used when only it is installed"
        );
        assert_eq!(
            local_ephemeral_path_in(&[local.clone()]),
            None,
            "a missing file is not a tray"
        );
        write(&root, "Ephemeral.exe", "tray\n");
        assert_eq!(
            local_ephemeral_path_in(&[local.clone(), distributed]),
            Some(local),
            "a local tray beside the program wins over a distributed install"
        );
    }

    /// A bare repo standing in for GitHub, seeded with `files`.
    fn seed_remote(root: &Path, files: &[(&str, &str)]) -> PathBuf {
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        run_git(
            root,
            &["init", "--bare", "-b", "main", remote.to_str().unwrap()],
        );
        init_repo(&seed);
        for (name, text) in files {
            write(&seed, name, text);
        }
        run_git(&seed, &["add", "."]);
        run_git(&seed, &["commit", "-m", "seed"]);
        run_git(&seed, &["remote", "add", "origin", remote.to_str().unwrap()]);
        run_git(&seed, &["push", "-u", "origin", "main"]);
        remote
    }

    #[test]
    fn the_save_path_only_commits_in_lithic_managed_repos() {
        let root = scratch("managed");
        let remote = seed_remote(&root, &[("wiki.lith", "remote\n")]);
        let local = root.join("local");
        init_repo(&local);
        write(&local, "wiki.lith", "local\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);

        // A folder with no remote at all is not ours to commit into.
        assert_eq!(managed_remote_url(&local), None);

        // Neither is one pointing at a remote the user configured themselves.
        run_git(&local, &["remote", "add", "origin", remote.to_str().unwrap()]);
        assert_eq!(managed_remote_url(&local), None);

        // Lithic's own remote is identified by the token it embeds.
        let managed = "https://oauth2:gho_token@github.com/owner/lithic-sync-ab2d.git";
        run_git(&local, &["remote", "set-url", "origin", managed]);
        assert_eq!(managed_remote_url(&local).as_deref(), Some(managed));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_save_commits_the_changed_file_and_skips_empty_commits() {
        let root = scratch("save");
        let remote = seed_remote(&root, &[("wiki.lith", "start\n")]);
        // Start from the remote's history, so the save's push fast-forwards:
        // cloning is what a user would do to get a synced folder either way.
        let local = root.join("local");
        run_git(
            &root,
            &["clone", remote.to_str().unwrap(), local.to_str().unwrap()],
        );
        for (key, value) in [
            ("core.autocrlf", "false"),
            ("user.name", "Lithic Test"),
            ("user.email", "test@lithic.local"),
        ] {
            run_git(&local, &["config", key, value]);
        }

        let repo = gitcore::open(&local).unwrap();
        write(&local, "wiki.lith", "edited\n");
        gitcore::stage_path(&repo, "wiki.lith").unwrap();
        assert!(gitcore::commit(&repo, "save", false).unwrap().is_some());
        gitcore::push_main(&repo, remote.to_str().unwrap(), false).unwrap();
        assert_eq!(run_git(&remote, &["show", "main:wiki.lith"]), "edited");

        // Saving without changes must not pile up empty commits in the repo.
        assert!(gitcore::commit(&repo, "save", false).unwrap().is_none());
        assert_eq!(
            run_git(&local, &["rev-list", "--count", "main"]),
            "2"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_doc_filter_covers_lithic_documents_only() {
        assert!(is_sync_doc("wiki.lith"));
        assert!(is_sync_doc("Nested/Notebook.IPYNB"));
        assert!(is_sync_doc("notes.md"));
        assert!(!is_sync_doc("diagram.png"));
        assert!(!is_sync_doc("no-extension"));
    }

    #[test]
    fn merge_rescues_remote_only_files_and_keeps_the_local_copy_on_a_clash() {
        let root = scratch("merge");
        let remote = seed_remote(
            &root,
            &[
                ("remote-only.lith", "from github\n"),
                ("clash.lith", "github copy\n"),
                ("same.lith", "identical\n"),
                ("projects/paper.lith", "nested from github\n"),
                ("README.md", "project readme\n"),
                ("notes.png", "github image\n"),
            ],
        );
        let local = root.join("local");
        init_repo(&local);
        write(&local, "clash.lith", "local edits\n");
        write(&local, "same.lith", "identical\n");
        write(&local, "mine.lith", "local only\n");
        write(&local, "notes.png", "local image\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);
        run_git(&local, &["remote", "add", "origin", remote.to_str().unwrap()]);

        let merge =
            merge_with_remote_branch(&local, &|_, _| {}).expect("merge should succeed");

        // Every remote-only file comes down, documents and non-documents
        // alike, so the union push cannot delete it from GitHub.
        assert_eq!(
            merge.rescued,
            vec!["README.md", "projects/paper.lith", "remote-only.lith"]
        );
        // The clash is reported, not resolved against the local file.
        assert_eq!(merge.diverged, vec!["clash.lith"]);

        // Local-first: the folder's copy of the clash is untouched...
        assert_eq!(
            fs::read_to_string(local.join("clash.lith")).unwrap(),
            "local edits\n"
        );
        // ...and nothing was written anywhere to preserve it.
        assert!(!local.join(".lithic-backups").exists());
        // Rescued files land, nested ones included.
        assert_eq!(
            fs::read_to_string(local.join("remote-only.lith")).unwrap(),
            "from github\n"
        );
        assert_eq!(
            fs::read_to_string(local.join("projects/paper.lith")).unwrap(),
            "nested from github\n"
        );
        assert_eq!(
            fs::read_to_string(local.join("README.md")).unwrap(),
            "project readme\n"
        );
        // A non-document clash is left alone and is not reported as a document
        // divergence.
        assert_eq!(
            fs::read_to_string(local.join("notes.png")).unwrap(),
            "local image\n"
        );
        // Identical files are neither rescued nor reported.
        assert_eq!(
            fs::read_to_string(local.join("same.lith")).unwrap(),
            "identical\n"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn merge_is_a_no_op_without_a_remote_branch() {
        let root = scratch("fresh");
        let remote = root.join("remote.git");
        let local = root.join("local");

        run_git(
            &root,
            &["init", "--bare", "-b", "main", remote.to_str().unwrap()],
        );
        init_repo(&local);
        write(&local, "mine.lith", "local only\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);
        run_git(&local, &["remote", "add", "origin", remote.to_str().unwrap()]);

        // A brand-new (empty) GitHub repo must not break the connect.
        let merge = merge_with_remote_branch(&local, &|_, _| {})
            .expect("empty remote should be tolerated");
        assert_eq!(merge, SyncMerge::default());
        assert_eq!(
            fs::read_to_string(local.join("mine.lith")).unwrap(),
            "local only\n"
        );

        // Nor should an unreachable remote.
        run_git(
            &local,
            &["remote", "set-url", "origin", "https://example.invalid/nope.git"],
        );
        let offline = merge_with_remote_branch(&local, &|_, _| {})
            .expect("offline connect should be tolerated");
        assert_eq!(offline, SyncMerge::default());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn connect_publishes_the_union_without_overwriting_local_work() {
        let root = scratch("connect");
        let remote = seed_remote(
            &root,
            &[
                ("remote-only.lith", "from github\n"),
                ("clash.lith", "github copy\n"),
                ("README.md", "project readme\n"),
            ],
        );

        // What the user has been working on locally: a new wiki and one name
        // that already exists on GitHub with different content.
        let local = root.join("local");
        init_repo(&local);
        write(&local, "mine.lith", "local only\n");
        write(&local, "clash.lith", "local edits\n");
        // Nested folders have to survive the libgit2 staging path too: an
        // empty pathspec means "everything", and a pathspec of `*` would have
        // silently skipped files in subfolders.
        write(&local, "projects/nested.lith", "nested local\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);

        let merge =
            sync_with_remote(&local, remote.to_str().unwrap(), &|_, _| {})
                .expect("connect should succeed");
        assert_eq!(merge.rescued, vec!["README.md", "remote-only.lith"]);
        assert_eq!(merge.diverged, vec!["clash.lith"]);

        // GitHub ends up holding the union: the local wiki went up and the
        // remote-only files came down and stayed.
        assert!(remote_has(&remote, "mine.lith"));
        assert!(remote_has(&remote, "projects/nested.lith"));
        assert!(remote_has(&remote, "remote-only.lith"));
        assert!(remote_has(&remote, "README.md"));
        assert!(remote_has(&remote, "clash.lith"));
        // The clash resolved the local way on both sides: the folder's copy was
        // published over GitHub's.
        assert_eq!(
            run_git(&remote, &["show", "main:clash.lith"]),
            "local edits"
        );
        assert_eq!(
            fs::read_to_string(local.join("clash.lith")).unwrap(),
            "local edits\n"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// The modal's progress line is fed by these stages; without them a slow
    /// first connect sits on a dead "Syncing…" button and reads as frozen.
    #[test]
    fn connect_reports_each_stage_it_reaches() {
        let root = scratch("progress");
        let remote = seed_remote(&root, &[("remote-only.lith", "from github\n")]);
        let local = root.join("local");
        init_repo(&local);
        write(&local, "mine.lith", "local only\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);

        let stages = std::cell::RefCell::new(Vec::new());
        sync_with_remote(&local, remote.to_str().unwrap(), &|stage, _| {
            stages.borrow_mut().push(stage.to_string());
        })
        .expect("connect should succeed");

        let stages = stages.into_inner();
        for expected in ["fetch", "merge", "pull", "commit", "push"] {
            assert!(
                stages.iter().any(|stage| stage == expected),
                "connect never reported the '{}' stage: {:?}",
                expected,
                stages
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    /// A copy into the covered folder is the answer to "this one is not backed
    /// up", so it must not quietly become a move or an overwrite.
    #[test]
    fn copying_into_a_synced_folder_adds_the_file_and_keeps_the_original() {
        let root = scratch("copy-to-synced");
        let source_dir = root.join("downloads");
        let target_dir = root.join("lithic");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&target_dir).unwrap();
        write(&source_dir, "notes.lith", "downloaded\n");
        let source = source_dir.join("notes.lith").to_string_lossy().into_owned();
        let folder = target_dir.to_string_lossy().into_owned();

        let copied = copy_lith_to_synced_dir(source.clone(), folder.clone()).unwrap();
        assert_eq!(copied.name, "notes.lith");
        assert_eq!(fs::read_to_string(target_dir.join("notes.lith")).unwrap(), "downloaded\n");
        // A copy, not a move: the original is the user's file.
        assert!(source_dir.join("notes.lith").is_file());

        // The destination may already hold a different Lith under that name, so a
        // second copy is refused rather than silently replacing it.
        let again = copy_lith_to_synced_dir(source, folder);
        assert!(again.is_err(), "a name collision must be refused");

        let _ = fs::remove_dir_all(&root);
    }

    /// The folder is the backup unit, so a first connect stages whatever is in
    /// it — but a folder of thousands of unrelated files is the wrong unit, and
    /// the count is only knowable before anything is hashed. The index must come
    /// out untouched, because the caller treats a refusal as "leave no trace".
    #[test]
    fn a_first_connect_declines_a_folder_far_larger_than_a_backup() {
        let dir = scratch("oversized");
        gitcore::init(&dir).expect("the fixture repository should be created");
        for index in 0..35 {
            write(&dir, &format!("note-{}.lith", index), "body\n");
        }
        let repo = gitcore::open(&dir).unwrap();

        let mut totals = Vec::new();
        let report = gitcore::stage_working_tree(
            &repo,
            Some(25),
            || false,
            |done, total| totals.push((done, total)),
        )
        .expect("a refusal is an outcome, not an error");

        assert!(report.over_cap);
        assert!(!report.cancelled);
        // The real count, not the cap: the message names the folder's size.
        assert_eq!(report.files, 35);
        assert_eq!(repo.index().unwrap().len(), 0, "nothing may be staged");
        // Nothing is hashed, so the modal gets a count and no progress ticks.
        assert_eq!(totals, Vec::<(usize, usize)>::new());

        let _ = fs::remove_dir_all(&dir);
    }

    /// The staging walk has to be stoppable, or a first connect to the wrong
    /// folder can only be waited out or killed.
    #[test]
    fn a_cancelled_first_connect_stages_nothing() {
        let dir = scratch("cancelled");
        gitcore::init(&dir).expect("the fixture repository should be created");
        for index in 0..10 {
            write(&dir, &format!("note-{}.lith", index), "body\n");
        }
        let repo = gitcore::open(&dir).unwrap();

        let report = gitcore::stage_working_tree(&repo, None, || true, |_, _| {})
            .expect("a cancellation is an outcome, not an error");

        assert!(report.cancelled);
        assert!(!report.over_cap);
        assert_eq!(report.files, 10, "the count is known before the walk starts");
        assert_eq!(repo.index().unwrap().len(), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    /// The install folder is where a first backup proposes to live, so the copy is
    /// named in that folder's own ignore file and never becomes content of the backup.
    #[test]
    fn the_installed_copy_is_named_in_the_folders_gitignore() {
        let root = scratch("install-ignore");
        let dir = root.join("Documents").join("Lithic");

        // A folder with no ignore file gains one, and gains it even though the folder
        // itself did not exist yet.
        shared_sync_core::ignore_installed_copy(&dir, "Lithic.exe");
        let ignore = dir.join(".gitignore");
        assert_eq!(fs::read_to_string(&ignore).unwrap(), "Lithic.exe\n");

        // A folder with one keeps every line it had, and a second install does not repeat
        // this one: the same folder is somebody's backups as well as this program's home.
        fs::write(&ignore, "*.lock\nlighttpd.user").unwrap();
        shared_sync_core::ignore_installed_copy(&dir, "Lithic.exe");
        shared_sync_core::ignore_installed_copy(&dir, "Lithic.exe");
        let text = fs::read_to_string(&ignore).unwrap();
        assert_eq!(text, "*.lock\nlighttpd.user\nLithic.exe\n");
        assert_eq!(text.lines().filter(|line| *line == "Lithic.exe").count(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    /// Progress is what separates a slow first connect from a frozen one, and it
    /// has to arrive before the first file is hashed rather than after.
    #[test]
    fn staging_reports_its_total_before_it_starts_and_stages_every_file() {
        let dir = scratch("staging");
        gitcore::init(&dir).expect("the fixture repository should be created");
        for index in 0..12 {
            write(&dir, &format!("note-{}.lith", index), "body\n");
        }
        write(&dir, "ignored.lith", "skip me\n");
        write(&dir, ".gitignore", "ignored.lith\n");
        let repo = gitcore::open(&dir).unwrap();

        let mut seen = Vec::new();
        let report = gitcore::stage_working_tree(&repo, None, || false, |done, total| {
            seen.push((done, total));
        })
        .expect("staging should succeed");

        // 13 = twelve notes plus the .gitignore, and not the ignored file.
        assert_eq!(report.files, 13);
        assert_eq!(seen.first(), Some(&(0, 13)));
        assert_eq!(repo.index().unwrap().len(), 13);

        let _ = fs::remove_dir_all(&dir);
    }

    /// A shortcut has to be a real shell link, not merely a file with a `.lnk`
    /// name: Windows reads the header, and a malformed one shows up as a broken
    /// Start Menu entry. Written into a scratch folder — a test has no business
    /// putting an entry in the developer's real Start Menu.
    #[cfg(windows)]
    #[test]
    fn a_shell_link_is_a_real_link_to_the_installed_exe() {
        let root = scratch("shortcut");
        let exe = root.join("Lithic.exe");
        write(&root, "Lithic.exe", "not really an executable");

        let link = root.join("Lithic.lnk");
        platform::write_shell_link(&link, &exe).expect("the shell link should be written");

        let bytes = fs::read(&link).expect("the shortcut file should exist");
        // A shell link opens with a 76-byte header, little-endian, so a wrong
        // or truncated format fails here rather than in Explorer.
        assert_eq!(&bytes[..4], &[0x4c, 0x00, 0x00, 0x00]);
        // The target's name is stored as UTF-16 inside the link, which is how
        // this shows it points at the exe it was asked for and not merely that
        // some bytes were written.
        let target_name: Vec<u8> = "Lithic.exe"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert!(
            bytes.windows(target_name.len()).any(|window| window == target_name),
            "the link should hold the target's name in UTF-16"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// Coverage has to answer from the repository *root*: a wiki in a subfolder
    /// is still published by the repository above it, because staging is
    /// recursive. Marking it un-backed-up would be false and would send the
    /// user to create a repository inside another one.
    ///
    /// Discovery is flat, so this is the only place nesting is reasoned about.
    #[test]
    fn coverage_resolves_each_wiki_up_to_its_repository_root() {
        let root = scratch("coverage");
        let local = root.join("Lithic");
        init_repo(&local);
        write(&local, "top.lith", "top\n");
        write(&local, "projects/deep.lith", "deep\n");

        // Somebody else's repository: present, but not Lithic's to back up.
        let private = root.join("private");
        init_repo(&private);
        write(&private, "notes.lith", "notes\n");
        run_git(
            &private,
            &["remote", "add", "origin", "https://github.com/me/private.git"],
        );

        let top = local.join("top.lith").to_string_lossy().into_owned();
        let nested = local
            .join("projects/deep.lith")
            .to_string_lossy()
            .into_owned();
        let outside = private.join("notes.lith").to_string_lossy().into_owned();

        // Not connected yet: a repository with no Lithic remote covers nothing.
        assert!(git_sync_coverage(vec![top.clone(), nested.clone()]).is_empty());

        run_git(
            &local,
            &[
                "remote",
                "add",
                "origin",
                "https://oauth2:gho_token@github.com/owner/lithic-sync-ab2d.git",
            ],
        );
        let covered = git_sync_coverage(vec![top.clone(), nested.clone(), outside.clone()]);
        let expected_root = local.to_string_lossy().into_owned();
        assert_eq!(covered.get(&top), Some(&expected_root));
        assert_eq!(covered.get(&nested), Some(&expected_root));
        assert_eq!(covered.get(&outside), None);

        let _ = fs::remove_dir_all(&root);
    }

    /// Lithic's remote shape, as the connect path writes it.
    const MANAGED_REMOTE: &str = "https://oauth2:gho_token@github.com/owner/lithic-sync-ab2d.git";

    /// A repository with one commit and no remote: what a previous attachment
    /// leaves on disk once its remote is gone. Measured on the user's own
    /// `Documents\Lithic`, whose commits survive and whose origin does not.
    fn commit_repo(dir: &Path) {
        init_repo(dir);
        write(dir, "seed.lith", "seed\n");
        run_git(dir, &["add", "."]);
        run_git(dir, &["commit", "-m", "Initial sync from Lithic"]);
    }

    /// A folder as a *finished* Lithic attachment: Lithic's marker on origin plus
    /// a commit.
    fn attach(dir: &Path) {
        commit_repo(dir);
        run_git(dir, &["remote", "add", "origin", MANAGED_REMOTE]);
    }

    /// The library folder outranks the folder a recent row implies. Without this,
    /// saving one exported Lith into Downloads made the next connect commit
    /// Downloads — the measured failure this exists to prevent.
    #[test]
    fn an_attached_library_outranks_the_derived_folder() {
        let root = scratch("prefer");
        let library = root.join("Documents/Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);

        let downloads = root.join("Downloads");
        write(&downloads, "tiddlers.lith", "stray\n");

        assert_eq!(
            preferred_sync_folder(Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library.clone())
        );

        // With nothing attached anywhere the launcher keeps what it derived, so a
        // first connect still works in a folder of the user's own choosing.
        let plain = root.join("plain");
        write(&plain, "one.lith", "one\n");
        assert_eq!(
            preferred_sync_folder(Some(&plain.join("one.lith")), std::slice::from_ref(&plain)),
            None
        );
        // No derived path at all — a fresh install with empty recents — is still
        // enough to answer.
        assert_eq!(preferred_sync_folder(None, std::slice::from_ref(&library)), Some(library));

        let _ = fs::remove_dir_all(&root);
    }

    /// A folder the user picked in the dialog outranks both automatic rules: the derived
    /// path and the library folder a previous attachment left behind.
    #[test]
    fn a_picked_folder_outranks_the_automatic_answers() {
        let root = scratch("picked");
        let library = root.join("Documents/Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);

        let downloads = root.join("Downloads");
        write(&downloads, "tiddlers.lith", "stray\n");

        let picked = root.join("Notes");
        fs::create_dir_all(&picked).unwrap();

        assert_eq!(
            resolved_sync_folder(Some(&picked), Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(picked)
        );
        // Picking the folder Lithic would have inferred is not a special case: the choice
        // is the answer either way, which is what keeps the dialog from arguing with a
        // user who picked what was already there.
        assert_eq!(
            resolved_sync_folder(Some(&library), Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library.clone())
        );
        // A folder that is not on this machine is not an answer — the drive it was on is
        // unplugged, or the bundle was copied without it. The dialog goes back to the
        // folder Lithic works out instead of naming a path that is not there.
        assert_eq!(
            resolved_sync_folder(Some(&root.join("gone")), Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library.clone())
        );
        // With nothing picked, the automatic answer stands.
        assert_eq!(
            resolved_sync_folder(None, Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library)
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// A fresh download with nothing to go on: no recents, no open Lith and no repository
    /// anywhere. The proposal is the program's own folder, and only where that folder is
    /// evidence rather than an accident of where the program was unzipped to.
    #[test]
    fn a_fresh_download_proposes_the_programs_own_folder_only_as_evidence() {
        let root = scratch("propose");
        let bundle = root.join("Lithic");
        fs::create_dir_all(&bundle).unwrap();
        let install = root.join("Documents/Lithic");
        fs::create_dir_all(&install).unwrap();

        // A bundle that already keeps a Lith beside the program: what a thumb drive is, and
        // the portable answer this rule exists for.
        write(&bundle, "notes.lith", "notes\n");
        assert_eq!(
            proposed_sync_folder(Some(&bundle), Some(&install)),
            Some(bundle.clone())
        );

        // The installed app runs from its own install folder, Lith or no Lith: that folder
        // is where liths are meant to live, so it is evidence whatever is in it — which is
        // the empty `Documents\Lithic` a fresh install starts with.
        assert_eq!(
            proposed_sync_folder(Some(&install), Some(&install)),
            Some(install.clone())
        );

        // Somewhere the program was merely unzipped to. No Lith, not the install folder, so
        // it says nothing about where the liths are and the install folder answers instead.
        let downloads = root.join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        assert_eq!(
            proposed_sync_folder(Some(&downloads), Some(&install)),
            Some(install.clone())
        );

        // The install folder is proposed whether or not it is there: a machine that has
        // never synced has never made it, and pre-filling it is the point of the rule. The
        // connect is what creates it (`connect_dir` below).
        assert_eq!(
            proposed_sync_folder(Some(&downloads), Some(&root.join("gone"))),
            Some(root.join("gone"))
        );

        // A machine with no Documents folder to name at all: nothing to propose, and the
        // dialog asks rather than naming a path that is not there.
        assert_eq!(proposed_sync_folder(Some(&downloads), None), None);
        assert_eq!(proposed_sync_folder(None, None), None);

        let _ = fs::remove_dir_all(&root);
    }

    /// The one folder a connect makes for itself, and the folder it must never silently
    /// become.
    #[test]
    fn a_connect_makes_the_proposed_folder_and_never_the_folder_holding_it() {
        let root = scratch("connect-dir");
        let install = root.join("Documents/Lithic");
        assert!(!install.is_dir(), "the fixture starts with no install folder");

        // The proposal, named and missing: the first connect makes it and acts on it, not on
        // `Documents` above it. Asserted through the answer, because the folder an answer
        // names is the whole of what the caller has to go on.
        assert_eq!(
            connect_dir(&install.to_string_lossy(), Some(&install)),
            Ok(install.clone())
        );
        assert!(install.is_dir(), "the proposal was made");

        // A folder the user derived that is not there keeps the old rule: nothing is made
        // for it, and the folder holding it is the answer.
        let downloads = root.join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        let stray = downloads.join("gone.lith");
        assert_eq!(
            connect_dir(&stray.to_string_lossy(), Some(&install)),
            Ok(downloads.clone())
        );
        assert!(!stray.exists(), "a stale row does not become a folder of its own");

        // And a path with no folder to hold it is refused rather than guessed at.
        assert!(connect_dir(&root.join("nowhere/gone.lith").to_string_lossy(), Some(&install)).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    /// The proposal fills the case where the launcher named nothing that is on this machine,
    /// and no case where it named something that is: a derived Lith is the one the user is
    /// working in, and a proposal about the program's own folder must not outrank it.
    #[test]
    fn the_proposal_fills_only_the_case_where_nothing_was_named_here() {
        let root = scratch("propose-fill");
        let app = root.join("Lithic");
        fs::create_dir_all(&app).unwrap();
        let downloads = root.join("Downloads");
        write(&downloads, "tiddlers.lith", "stray\n");

        // Nothing derived at all: the proposal is the answer, so a fresh download ends up
        // with a folder on the line instead of an empty one.
        assert_eq!(answer_folder(None, None, &[], Some(&app)), Some(app.clone()));
        // A derived path and no evidence anywhere: the launcher keeps the folder it worked
        // out, exactly as it did before this rule existed.
        assert_eq!(
            answer_folder(None, Some(&downloads.join("tiddlers.lith")), &[], Some(&app)),
            None
        );
        // A derived path that is not on this machine is a row rather than a subject, and the
        // proposal is what replaces it: the Lith was deleted, or the drive it was on is not
        // plugged in. The second shape is the likelier one, because the folder it was in is
        // still there — which is why the test for it is not the folder being gone.
        assert_eq!(
            answer_folder(None, Some(&root.join("unplugged/notes.lith")), &[], Some(&app)),
            Some(app.clone())
        );
        assert_eq!(
            answer_folder(None, Some(&downloads.join("gone.lith")), &[], Some(&app)),
            Some(app.clone())
        );
        // And a pick outranks the proposal, which is the one thing that must not be true of
        // a folder nobody chose.
        let picked = root.join("Notes");
        fs::create_dir_all(&picked).unwrap();
        assert_eq!(
            answer_folder(Some(&picked), None, &[], Some(&app)),
            Some(picked)
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// The picked folder rides in `recents.txt`, spelled relative to the app's own folder
    /// when it lives under it. That spelling is the whole point: a thumb drive gets a
    /// different letter on the next machine, and a relative line still names the folder
    /// beside the executable, which an absolute one would not.
    #[test]
    fn the_picked_folder_rides_in_the_recents_sidecar() {
        let root = scratch("sidecar-folder");
        let app = root.join("Lithic");
        fs::create_dir_all(app.join("liths")).unwrap();
        let elsewhere = root.join("Notes");
        fs::create_dir_all(&elsewhere).unwrap();

        // Under the app's folder: relative, so the bundle keeps its own folder.
        set_sync_folder_in(&app, Some(&app.join("liths"))).unwrap();
        assert_eq!(sync_folder_value_in(&app).as_deref(), Some("liths"));
        assert_eq!(chosen_sync_folder_in(&app), Some(app.join("liths")));
        // The app's folder itself is `.`, not its absolute path.
        set_sync_folder_in(&app, Some(&app)).unwrap();
        assert_eq!(sync_folder_value_in(&app).as_deref(), Some("."));
        assert_eq!(chosen_sync_folder_in(&app), Some(app.clone()));

        // Outside it there is nothing to be relative to, so it stays absolute — and a
        // machine that does not have that folder gets the automatic answer instead.
        set_sync_folder_in(&app, Some(&elsewhere)).unwrap();
        assert_eq!(sync_folder_value_in(&app).as_deref(), Some(elsewhere.to_string_lossy().as_ref()));

        // A recents save carries the choice across rather than sweeping it away, and the
        // marker never becomes a row.
        fs::write(app.join("one.lith"), "one\n").unwrap();
        write_recents_in(&app, vec![app.join("one.lith").to_string_lossy().into_owned()], true).unwrap();
        let text = fs::read_to_string(app.join("recents.txt")).unwrap();
        assert!(text.contains("sync-folder="), "{text}");
        assert!(text.contains("dismissed=1"), "{text}");
        assert_eq!(read_recents_in(&app).len(), 1, "{text}");

        // Clearing it takes only that line: the recents and the dismissal stay.
        set_sync_folder_in(&app, None).unwrap();
        let text = fs::read_to_string(app.join("recents.txt")).unwrap();
        assert!(!text.contains("sync-folder="), "{text}");
        assert!(text.contains("dismissed=1"), "{text}");
        assert_eq!(read_recents_in(&app).len(), 1, "{text}");
        assert_eq!(chosen_sync_folder_in(&app), None);

        let _ = fs::remove_dir_all(&root);
    }

    /// The marker is deliberately not required of the app's own folder: a remote can
    /// be gone while the attachment is real, and the commits it left are the
    /// evidence. The user's `Documents\Lithic` was measured in exactly this state,
    /// so requiring the marker would have left the launcher aiming at a Downloads row.
    #[test]
    fn a_library_whose_remote_is_gone_is_still_the_backup_folder() {
        let root = scratch("lostremote");
        let library = root.join("Documents/Lithic");
        write(&library, "notes.lith", "notes\n");
        commit_repo(&library);
        // Nothing would be committed here right now, and it is still the folder the
        // launcher should be talking about.
        assert!(!is_managed_dir(&library));

        let downloads = root.join("Downloads");
        write(&downloads, "tiddlers.lith", "stray\n");
        assert_eq!(
            preferred_sync_folder(Some(&downloads.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library)
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// A folder with a `.git` and nothing in it is not an attachment: that is what a
    /// connect killed before its first commit leaves behind — measured on the user's
    /// Downloads folder, which carried Lithic's remote and no branch at all.
    #[test]
    fn an_empty_repository_is_not_an_attachment() {
        let root = scratch("emptyrepo");
        let library = root.join("Lithic");
        fs::create_dir_all(&library).unwrap();
        init_repo(&library);
        run_git(&library, &["remote", "add", "origin", MANAGED_REMOTE]);

        assert!(!is_left_repository(&library));
        assert_eq!(preferred_sync_folder(None, std::slice::from_ref(&library)), None);

        let _ = fs::remove_dir_all(&root);
    }

    /// Disconnect has to leave a mark. The commits stay on disk either way, so
    /// without one the folder it just detached is preferred straight back and there
    /// is no way to point the backup at another folder — which is also why
    /// re-attaching is what lifts it, and why this drives the real connect path.
    ///
    /// `None` for the sidecar on purpose: the command wrapper hands it the program's own
    /// folder, and a test has no business writing a recents file beside the test binary.
    #[test]
    fn a_disconnected_library_is_not_preferred_again_until_it_is_attached() {
        let root = scratch("disconnect");
        let library = root.join("Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);
        assert_eq!(preferred_sync_folder(None, std::slice::from_ref(&library)), Some(library.clone()));

        disconnect_sync_folder(&library.to_string_lossy(), None)
            .expect("disconnect should succeed");
        assert_eq!(preferred_sync_folder(None, std::slice::from_ref(&library)), None);

        let remote = seed_remote(&root, &[("notes.lith", "remote\n")]);
        sync_with_remote(&library, remote.to_str().unwrap(), &|_, _| {})
            .expect("re-attaching should succeed");
        assert_eq!(preferred_sync_folder(None, std::slice::from_ref(&library)), Some(library));

        let _ = fs::remove_dir_all(&root);
    }

    /// The pick goes with the backup it was made for. The dialog draws the picker only
    /// while a backup is being set up, so a folder left recorded after a Disconnect would
    /// be a choice nobody could see and nobody could undo — and it would outrank the rules
    /// that work the folder out from evidence on the setup that follows.
    #[test]
    fn a_disconnect_forgets_the_folder_that_was_picked() {
        let root = scratch("disconnect-pick");
        let library = root.join("Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);
        set_sync_folder_in(&root, Some(&library)).unwrap();
        assert_eq!(chosen_sync_folder_in(&root), Some(library.clone()));
        // The sidecar is also the recents list: the disconnect may take the pick and
        // nothing else, so the header it was written over has to still be there.
        let before = fs::read_to_string(root.join("recents.txt")).unwrap();
        assert!(before.starts_with(RECENTS_HEADER), "{before}");
        assert!(before.contains(SYNC_FOLDER_MARKER), "{before}");

        disconnect_sync_folder(&library.to_string_lossy(), Some(&root))
            .expect("disconnect should succeed");

        assert_eq!(sync_folder_value_in(&root), None, "the pick went with the backup");
        assert_eq!(chosen_sync_folder_in(&root), None, "...so no folder is recorded any more");
        let after = fs::read_to_string(root.join("recents.txt")).unwrap();
        assert!(!after.contains(SYNC_FOLDER_MARKER), "{after}");
        assert_eq!(
            after.lines().count(),
            before.lines().count() - 1,
            "one line left, and it is the pick: {before:?} -> {after:?}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// The folder the user is looking at wins when it is itself attached, and a
    /// wiki nested inside an attachment resolves to the root that publishes it.
    #[test]
    fn an_attachment_behind_the_open_lith_outranks_the_library() {
        let root = scratch("opened");
        let library = root.join("Documents/Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);

        let work = root.join("work");
        write(&work, "projects/deep.lith", "deep\n");
        attach(&work);

        assert_eq!(
            preferred_sync_folder(Some(&work.join("projects/deep.lith")), &[library]),
            Some(work.clone())
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// A connect that dies before its first commit leaves the marker and no
    /// commit. Preferring that is what would keep aiming the backup at the folder
    /// that failed, so the marker alone is not an attachment.
    #[test]
    fn a_marker_without_a_commit_is_not_an_attachment() {
        let root = scratch("halfwritten");
        let half = root.join("Downloads");
        write(&half, "tiddlers.lith", "stray\n");
        init_repo(&half);
        run_git(
            &half,
            &[
                "remote",
                "add",
                "origin",
                "https://oauth2:gho_token@github.com/owner/lithic-sync-ab2d.git",
            ],
        );
        // The marker is there — it is what a save would commit through — but no
        // commit has ever landed, so it is not something to aim at.
        assert!(is_managed_dir(&half));
        assert_eq!(
            preferred_sync_folder(Some(&half.join("tiddlers.lith")), std::slice::from_ref(&half)),
            None
        );

        let library = root.join("Lithic");
        write(&library, "notes.lith", "notes\n");
        attach(&library);
        assert_eq!(
            preferred_sync_folder(Some(&half.join("tiddlers.lith")), std::slice::from_ref(&library)),
            Some(library)
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// A rebuild hands over whichever path it holds, and the launcher hands over a
    /// folder once it has resolved which folder the backup acts on, so the folder
    /// walk has to work from a file inside the folder as well as from the folder
    /// itself.
    #[test]
    fn list_folder_liths_accepts_a_file_or_a_folder() {
        let root = scratch("folderlist");
        write(&root, "one.lith", "one\n");
        write(&root, "sub/two.lith", "two\n");

        let from_folder = list_folder_liths(root.to_string_lossy().into_owned());
        let from_file = list_folder_liths(root.join("one.lith").to_string_lossy().into_owned());
        // Flat: `sub/two.lith` is a different folder's wiki, not this one's.
        assert_eq!(from_folder.len(), 1);
        assert_eq!(from_file, from_folder);

        // The same resolution the sync commands use, so a resolved folder and a
        // Lith inside it address the same place.
        assert_eq!(sync_dir_of(&root), Some(root.clone()));
        assert_eq!(sync_dir_of(&root.join("one.lith")), Some(root.clone()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_lith_wikis_lists_only_the_folder_itself() {
        let root = scratch("recents");
        let local = root.join("local");
        init_repo(&local);
        write(&local, "top.lith", "top\n");
        write(&local, "other.lith", "other\n");
        write(&local, "notes.md", "not a wiki\n");
        write(&local, "projects/nested.lith", "a different folder's wiki\n");
        write(&local, "node_modules/pkg/vendored.lith", "dependency\n");

        let found = list_lith_wikis(&local, WIKI_LIST_LIMIT);
        // Sorted by mtime, so compare as a set; what matters is what is absent.
        let mut names: Vec<String> = found
            .iter()
            .map(|path| {
                Path::new(path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();

        // Nothing from a subfolder, however deep — including the repository's own.
        assert_eq!(names, vec!["other.lith".to_string(), "top.lith".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    /// The remote URL is written by the connect path and read by the health
    /// check, so the two halves have to agree — a drift here would show up as a
    /// user whose sync is fine but whose heartbeat insists it is malformed.
    #[test]
    fn a_managed_remote_round_trips_through_its_parts() {
        let url = sync_remote_url("owner/lithic-sync-ab2d", "gho_token");
        assert_eq!(
            parse_managed_remote(&url),
            Some(ManagedRemote {
                owner: "owner".to_string(),
                name: "lithic-sync-ab2d".to_string(),
                token: "gho_token".to_string(),
            })
        );

        // Lenient about the path, because these remotes outlive the code that
        // wrote them: no `.git`, or a trailing slash, still addresses the repo.
        let no_suffix = parse_managed_remote("https://oauth2:tok@github.com/owner/name").unwrap();
        assert_eq!(no_suffix.name, "name");
        let trailing = parse_managed_remote("https://oauth2:tok@github.com/owner/name/").unwrap();
        assert_eq!(trailing.name, "name");

        // A remote the user configured themselves is never ours to read.
        assert_eq!(parse_managed_remote("https://github.com/owner/name.git"), None);
        // Nor is the marker without a token to use.
        assert_eq!(parse_managed_remote("https://oauth2:@github.com/owner/name.git"), None);
        // Nor a path that is only half a repository.
        assert_eq!(parse_managed_remote("https://oauth2:tok@github.com/owner"), None);
    }

    /// The mapping that decides whether a green icon is honest. A revoked token,
    /// a deleted repository and a read-only token all leave the marker intact,
    /// so this is the only thing between the user and a silent failure.
    #[test]
    fn a_heartbeat_verdict_says_which_failure_it_is() {
        assert_eq!(git_sync_contract::classify(200, Some(true), false), "ok");
        // A token that can read but not push would otherwise look healthy right
        // up until a save failed to upload.
        assert_eq!(git_sync_contract::classify(200, Some(false), false), "readonly");
        // Permissions absent (an older API shape) still counts as healthy.
        assert_eq!(git_sync_contract::classify(200, None, false), "ok");
        assert_eq!(git_sync_contract::classify(401, None, false), "auth");
        // 403 is GitHub's rate limit *and* its forbidden, told apart by header.
        assert_eq!(git_sync_contract::classify(403, None, true), "throttled");
        assert_eq!(git_sync_contract::classify(403, None, false), "auth");
        // GitHub answers 404 for a private repository the token cannot see.
        assert_eq!(git_sync_contract::classify(404, None, false), "missing");
        // A repository with no commits yet is a first push waiting to happen.
        assert_eq!(git_sync_contract::classify(409, Some(true), false), "ok");
        assert_eq!(git_sync_contract::classify(500, None, false), "offline");
        // The sentence is the contract's too, and it fills the repository in.
        assert_eq!(
            git_sync_contract::detail("readonly", "o/n", false),
            "This token can only read github.com/o/n. Reconnect to allow pushes."
        );
        assert_eq!(
            git_sync_contract::detail("ok", "o/n", true),
            "github.com/o/n is empty, so the next save starts it."
        );
        // And the same verdict without the empty branch, which is the sentence a healthy
        // backup shows: the two differ only in which arm the status chose.
        assert_eq!(
            git_sync_contract::detail("ok", "o/n", false),
            "Backed up to github.com/o/n."
        );
    }

    /// A plain save in a folder Lithic does not manage must never look like a
    /// failed backup — that is the whole reason the outcome is reported rather
    /// than thrown.
    #[test]
    fn a_save_outside_a_managed_folder_reports_nothing_to_do() {
        let root = scratch("commitoutcome");
        let local = root.join("local");
        init_repo(&local);
        write(&local, "wiki.lith", "local\n");

        let log = CommitLog::default();
        let outcome = tauri::async_runtime::block_on(git_sync_commit_inner(
            local.join("wiki.lith").to_string_lossy().into_owned(),
            "save".to_string(),
            &log,
        ))
        .expect("a save must never fail because there is nothing to sync");
        assert!(!outcome.managed);
        assert!(!outcome.pushed);
        assert_eq!(outcome.error, None);

        let _ = fs::remove_dir_all(&root);
    }

    /// Reconnecting re-points the credential and nothing else: the folder was
    /// already merged, so a re-auth that re-fetched would be slow and a chance
    /// to touch files for no reason.
    #[test]
    fn a_reauth_repoints_the_credential_without_touching_the_work_tree() {
        let root = scratch("reauth");
        let local = root.join("local");
        init_repo(&local);
        write(&local, "wiki.lith", "keep me\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "local"]);
        run_git(
            &local,
            &["remote", "add", "origin", &sync_remote_url("owner/name", "old_token")],
        );
        let before = run_git(&local, &["rev-parse", "HEAD"]);

        let wiki = local.join("wiki.lith").to_string_lossy().into_owned();
        let repo = git_sync_reauth(wiki.clone(), "owner/name.git".to_string(), "new_token".to_string())
            .expect("a managed folder can be re-pointed");
        assert_eq!(repo, "owner/name");
        assert_eq!(
            managed_remote_url(&local).as_deref(),
            Some(sync_remote_url("owner/name", "new_token").as_str())
        );
        assert_eq!(fs::read_to_string(&wiki).unwrap(), "keep me\n");
        assert_eq!(run_git(&local, &["rev-parse", "HEAD"]), before);

        // A folder Lithic does not manage is not ours to re-point.
        run_git(
            &local,
            &["remote", "set-url", "origin", "https://github.com/owner/name.git"],
        );
        assert!(git_sync_reauth(wiki, "owner/name".to_string(), "tok".to_string()).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    /// A rejected push has to come back as a failed backup with its reason,
    /// not as a log line: this is the case the icon turns red about, and a
    /// report that swallowed the message would leave a red cloud with nothing
    /// to say about it.
    #[test]
    fn a_rejected_push_is_reported_as_a_failed_backup() {
        let root = scratch("pushreject");
        let remote = seed_remote(&root, &[("wiki.lith", "theirs\n")]);
        let local = root.join("local");
        // An unrelated history cannot fast-forward, which is how a real remote
        // rejects a real push without needing the network.
        init_repo(&local);
        write(&local, "wiki.lith", "mine\n");
        run_git(&local, &["add", "."]);
        run_git(&local, &["commit", "-m", "unrelated"]);
        run_git(&local, &["remote", "add", "origin", remote.to_str().unwrap()]);

        let outcome = commit_saved_file(
            &local,
            &local.join("wiki.lith"),
            &sync_remote_url("owner/name", "tok"),
            "save",
        )
        .expect("a rejected push is not a failed save");
        assert!(outcome.managed);
        assert!(!outcome.pushed);
        assert!(
            outcome.error.is_some(),
            "a rejected push must carry the reason it was rejected"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// The log is how a failed backup reaches the icon at all: the save happens
    /// inside the engine document, so nothing else carries the reason back to
    /// the launcher, and a record that outlived its fix would be a permanent
    /// red cloud.
    #[test]
    fn the_commit_log_remembers_a_failure_until_a_push_lands() {
        let log = CommitLog::default();
        let folder = "/documents/lithic";
        assert_eq!(log.last_error(folder), None);

        log.record(folder, Some("not authorized".to_string()));
        assert_eq!(log.last_error(folder).as_deref(), Some("not authorized"));
        // Another folder's failure is not this folder's problem.
        assert_eq!(log.last_error("/documents/work"), None);

        log.record(folder, None);
        assert_eq!(log.last_error(folder), None);
    }

    /// A backup is "running" only between begin and finish, which is the window
    /// in which the launcher, freshly reloaded from a wiki, asks.
    /// The bookmark probe's whole job is telling "not a Lithic instance" apart
    /// from "there, but asking for credentials", and the second case is exactly
    /// the one a CORS-bound browser fetch cannot see.
    #[test]
    fn a_manifest_response_is_classified_by_status_then_content() {
        let lithic = br#"{"name":"Lithic","short_name":"Lithic"}"#;
        assert_eq!(classify_manifest(200, lithic), "lithic");
        // Either field is enough: the launcher checks both.
        assert_eq!(classify_manifest(200, br#"{"short_name":"Lithic"}"#), "lithic");
        assert_eq!(classify_manifest(200, br#"{"name":"Lithic"}"#), "lithic");

        assert_eq!(classify_manifest(401, b""), "protected");
        assert_eq!(classify_manifest(403, b""), "protected");
        // Answered, but not one of ours.
        assert_eq!(classify_manifest(404, b"not found"), "other");
        assert_eq!(classify_manifest(500, b"boom"), "other");
        assert_eq!(classify_manifest(200, br#"{"name":"Something Else"}"#), "other");
        // A JSON parser error is not a crash: an instance behind an auth proxy
        // can answer 200 with a login page.
        assert_eq!(classify_manifest(200, b"<html>login</html>"), "other");
        assert_eq!(classify_manifest(200, b""), "other");
    }

    #[test]
    fn the_commit_log_tracks_a_backup_while_it_runs() {
        let log = CommitLog::default();
        let folder = "/documents/lithic";
        assert!(!log.in_flight(folder));

        log.begin(folder);
        assert!(log.in_flight(folder));
        // Another folder's backup is not this folder's.
        assert!(!log.in_flight("/documents/work"));

        log.finish(folder);
        assert!(!log.in_flight(folder));
    }

    /// Two in-flight backups of one folder must not clear the mark when the
    /// first finishes, or the icon would go idle while the second is still
    /// pushing.
    #[test]
    fn overlapping_backups_hold_the_mark_until_the_last_one_finishes() {
        let log = CommitLog::default();
        let folder = "/documents/lithic";

        log.begin(folder);
        log.begin(folder);
        log.finish(folder);
        assert!(log.in_flight(folder));

        log.finish(folder);
        assert!(!log.in_flight(folder));
        // A finish without a matching begin is harmless, not a panic.
        log.finish(folder);
        assert!(!log.in_flight(folder));
    }

    /// The engine's saver and the launcher's recent list both report a folder,
    /// and the two do not have to agree on the separator. A key that missed
    /// would drop the only signal that a backup stopped landing.
    #[test]
    fn the_commit_log_key_ignores_separator_style() {
        assert_eq!(
            folder_key(Path::new("C:\\Lithic\\work")),
            folder_key(Path::new("C:/Lithic/work"))
        );
    }
}
