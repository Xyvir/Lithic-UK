const fs = require('fs');
const path = require('path');

const EXTERNAL_DIR = path.join(__dirname, '../wiki/external');
const TARGET_PLUGINS_DIR = path.join(__dirname, '../wiki/plugins');
const LOCAL_PLUGINS_DIR = path.join(__dirname, '../wiki/local-plugins');

if (!fs.existsSync(EXTERNAL_DIR)) {
    console.error(`External plugins directory not found: ${EXTERNAL_DIR}`);
    process.exit(1);
}

// staging dirs are fully derived from the current build config; stale entries from
// retired sources must not survive between runs. Preserve tracked .gitkeep placeholders.
const STAGING_DIRS = [TARGET_PLUGINS_DIR, path.join(__dirname, '../wiki/themes')];
STAGING_DIRS.forEach(dir => {
    const keepFile = path.join(dir, '.gitkeep');
    let keepContent = null;
    if (fs.existsSync(keepFile)) keepContent = fs.readFileSync(keepFile);
    if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`Cleared stale staging: ${dir}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    if (keepContent !== null) fs.writeFileSync(keepFile, keepContent);
});

// Local plugins copied into wiki/external by mirror.js get priority when a
// third-party bundle happens to contain a plugin with the same title.
const localPluginNames = new Set();
if (fs.existsSync(LOCAL_PLUGINS_DIR)) {
    fs.readdirSync(LOCAL_PLUGINS_DIR, { withFileTypes: true }).forEach(dirent => {
        if (dirent.isDirectory() && dirent.name !== 'archive') {
            localPluginNames.add(dirent.name);
        }
    });
}

function findPluginInfoFiles(dir, fileList = []) {
    const files = fs.readdirSync(dir);

    for (const file of files) {
        const filePath = path.join(dir, file);
        const stat = fs.statSync(filePath);

        if (stat.isDirectory()) {
            if (file === 'archive') {
                console.log(`Skipping archive directory: ${filePath}`);
                return fileList; // Retired plugins must not leak into staging
            }
            findPluginInfoFiles(filePath, fileList);
        } else if (file === 'plugin.info') {
            fileList.push(filePath);
        }
    }
    return fileList;
}

function copyRecursiveSync(src, dest) {
    const exists = fs.existsSync(src);
    const stats = exists && fs.statSync(src);
    const isDirectory = exists && stats.isDirectory();

    if (isDirectory) {
        if (!fs.existsSync(dest)) {
            fs.mkdirSync(dest, { recursive: true });
        }
        fs.readdirSync(src).forEach((childItemName) => {
            copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
        });
    } else {
        fs.copyFileSync(src, dest);
    }
}

function compareVersions(a, b) {
    const partsA = String(a || '0').split(/[^0-9]+/).filter(Boolean).map(Number);
    const partsB = String(b || '0').split(/[^0-9]+/).filter(Boolean).map(Number);
    const length = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < length; i++) {
        const diff = (partsA[i] || 0) - (partsB[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

// Decide which copy of a duplicate plugin title gets staged. Old copies bundled
// inside unrelated full-wiki caches (streams, tiddlystudy) must not overwrite
// the dedicated upstream source. Prefer, in order:
//   1. a local plugin from wiki/local-plugins
//   2. a source whose folder name matches the plugin's short name
//   3. the higher plugin version
//   4. a stable lexical path tie-break
function preferCandidate(candidate, current, pluginKey) {
    const candidateLocal = localPluginNames.has(candidate.sourceName);
    const currentLocal = localPluginNames.has(current.sourceName);
    if (candidateLocal !== currentLocal) return candidateLocal;

    const candidateDedicated = candidate.sourceName.toLowerCase() === pluginKey;
    const currentDedicated = current.sourceName.toLowerCase() === pluginKey;
    if (candidateDedicated !== currentDedicated) return candidateDedicated;

    const versionDiff = compareVersions(candidate.version, current.version);
    if (versionDiff !== 0) return versionDiff > 0;

    return candidate.relativeInfoPath < current.relativeInfoPath;
}

const manifestPath = path.join(__dirname, '../wiki/flatten-manifest.log');
let manifestContent = "--- Flattened Plugin Manifest ---\nGenerated at: " + new Date().toISOString() + "\n\n";

console.log('Scanning for external plugins...');
const pluginInfos = findPluginInfoFiles(EXTERNAL_DIR);

console.log(`Found ${pluginInfos.length} plugin.info files.`);

if (pluginInfos.length === 0) {
    console.error('FATAL: no plugin.info files found under wiki/external — the mirror step produced no plugins. Failing the build so an empty wiki never ships. Check wiki/mirror.log / external.yml / external-lock.json.');
    process.exit(1);
}

const pluginsByTitle = new Map();

pluginInfos.forEach(infoPath => {
    try {
        const content = fs.readFileSync(infoPath, 'utf8');
        const pluginInfo = JSON.parse(content);

        if (!pluginInfo.title) {
            console.warn(`Skipping ${infoPath}: Missing 'title' in plugin.info`);
            manifestContent += `[SKIP] ${infoPath} (Missing title)\n`;
            return;
        }

        let targetBaseDir;
        let relativePathStart;
        let typeLabel = "PLUGIN";

        if (pluginInfo.title.startsWith('$:/plugins/')) {
            targetBaseDir = TARGET_PLUGINS_DIR;
            // $:/plugins/publisher/name -> publisher/name
            relativePathStart = 2;
        } else if (pluginInfo.title.startsWith('$:/themes/')) {
            targetBaseDir = path.join(__dirname, '../wiki/themes');
            // $:/themes/publisher/name -> publisher/name
            relativePathStart = 2;
            typeLabel = "THEME";
        } else {
            console.warn(`Skipping ${infoPath}: Unknown plugin type (title: ${pluginInfo.title})`);
            manifestContent += `[SKIP] ${infoPath} (Unknown type: ${pluginInfo.title})\n`;
            return;
        }

        // Extract publisher/plugin-name
        const parts = pluginInfo.title.split('/');
        if (parts.length < 4) {
            console.warn(`Skipping ${infoPath}: Title structure too short (${pluginInfo.title})`);
            manifestContent += `[SKIP] ${infoPath} (Title too short: ${pluginInfo.title})\n`;
            return;
        }

        const relativePath = parts.slice(relativePathStart).join('/');
        const relativeInfoPath = path.relative(EXTERNAL_DIR, infoPath);
        const sourceName = relativeInfoPath.split(path.sep)[0];
        const candidate = {
            infoPath,
            pluginInfo,
            typeLabel,
            targetPath: path.join(targetBaseDir, relativePath),
            sourceDir: path.dirname(infoPath),
            sourceName,
            relativeInfoPath,
            pluginKey: parts[parts.length - 1].toLowerCase(),
            version: pluginInfo.version || ''
        };

        if (!pluginsByTitle.has(pluginInfo.title)) {
            pluginsByTitle.set(pluginInfo.title, []);
        }
        pluginsByTitle.get(pluginInfo.title).push(candidate);
    } catch (e) {
        console.error(`Error processing ${infoPath}:`, e.message);
        manifestContent += `[ERROR] ${infoPath}: ${e.message}\n\n`;
    }
});

pluginsByTitle.forEach((candidates, title) => {
    let winner = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
        if (preferCandidate(candidates[i], winner, winner.pluginKey)) {
            winner = candidates[i];
        }
    }

    if (candidates.length > 1) {
        const skipped = candidates.filter(candidate => candidate !== winner);
        console.log(`Duplicate ${title}: using ${winner.sourceName} (${winner.version})`);
        manifestContent += `[DUPLICATE] ${title}\n`;
        manifestContent += `  Selected: ${winner.sourceDir} (${winner.version})\n`;
        skipped.forEach(candidate => {
            console.log(`  Skipping ${candidate.sourceName} copy (${candidate.version})`);
            manifestContent += `  Skipped: ${candidate.sourceDir} (${candidate.version})\n`;
        });
        manifestContent += '\n';
    }

    try {
        console.log(`Copying ${title} -> ${winner.targetPath}`);
        manifestContent += `[${winner.typeLabel}] ${title}\n`;
        manifestContent += `  Source: ${winner.sourceDir}\n`;
        manifestContent += `  Target: ${winner.targetPath}\n`;

        copyRecursiveSync(winner.sourceDir, winner.targetPath);
        manifestContent += `  Status: Copied\n\n`;
    } catch (e) {
        console.error(`Error copying ${title} from ${winner.infoPath}:`, e.message);
        manifestContent += `[ERROR] ${winner.infoPath}: ${e.message}\n\n`;
    }
});

fs.writeFileSync(manifestPath, manifestContent);
console.log(`Plugin flattening complete. Manifest written to ${manifestPath}`);
