#!/bin/bash
set -euo pipefail

# ==============================================================================
# Lithic Server — Entrypoint
# Generates a Caddyfile from environment variables and boots Caddy.
# ==============================================================================

APP_DIR="/app"
SCRIPT_DIR="${APP_DIR}/scripts"
PUBLIC_DIR="${APP_DIR}/public"
DATA_DIR="/data"
CADDYFILE="${APP_DIR}/Caddyfile"

# --- Environment Variables ---
LITHIC_USER="${LITHIC_USER:-admin}"
LITHIC_PASSWORD="${LITHIC_PASSWORD:-changeme}"
LITHIC_PORT="${PORT:-${LITHIC_PORT:-8080}}"

echo "============================================"
echo "  Lithic Server"
echo "============================================"
echo "  User:  ${LITHIC_USER}"
echo "  Port:  ${LITHIC_PORT}"
echo "  Data:  ${DATA_DIR}"
echo "  Ephemeral Host: ${EPHEMERAL_HOST:-127.0.0.1}"
echo "============================================"

# --- Validate ---
if [ "${LITHIC_PASSWORD}" = "changeme" ]; then
  echo ""
  echo "  ⚠  WARNING: Using default password!"
  echo "  Set LITHIC_PASSWORD to secure your instance."
  echo ""
fi

# --- Ensure data directory and .gitignore exist ---
mkdir -p "${DATA_DIR}"
if [ ! -f "${DATA_DIR}/.gitignore" ]; then
  printf "*.lock\nlighttpd.user\n" > "${DATA_DIR}/.gitignore"
else
  grep -q "lighttpd.user" "${DATA_DIR}/.gitignore" || echo "lighttpd.user" >> "${DATA_DIR}/.gitignore"
fi

# --- Backup default icons (once, at first boot) ---
ICON_DEFAULTS_DIR="${PUBLIC_DIR}/_icon-defaults"
mkdir -p "${ICON_DEFAULTS_DIR}"
for icon in favicon.ico favicon-16x16.png favicon-32x32.png mstile-150x150.png \
             android-chrome-192x192.png android-chrome-512x512.png apple-touch-icon.png; do
  if [ -f "${PUBLIC_DIR}/${icon}" ] && [ ! -f "${ICON_DEFAULTS_DIR}/${icon}" ]; then
    cp "${PUBLIC_DIR}/${icon}" "${ICON_DEFAULTS_DIR}/${icon}"
  fi
done

# --- Apply custom icon if one was persisted from a previous session ---
if [ -f "${DATA_DIR}/custom.ico" ]; then
  echo "Applying persisted custom.ico..."
  "${APP_DIR}/watcher.sh" --apply-custom-icon "${DATA_DIR}/custom.ico" "${PUBLIC_DIR}" || true
fi


# --- Ensure Git is installed ---
if ! command -v git &> /dev/null; then
  echo "Git is not installed. Attempting to install git..."
  if command -v apk &> /dev/null; then
    apk add --no-cache git
  elif command -v apt-get &> /dev/null; then
    apt-get update -qq && apt-get install -y -qq git
  else
    echo "WARNING: Could not find apk or apt-get to install git. Git sync may fail."
  fi
fi

# --- Initialize Git if not present ---
if [ ! -d "${DATA_DIR}/.git" ]; then
  echo "Initializing Git repository in ${DATA_DIR}..."
  git -C "${DATA_DIR}" init
  git -C "${DATA_DIR}" config user.email "sync@lithic.uk"
  git -C "${DATA_DIR}" config user.name "Lithic Sync"
  git -C "${DATA_DIR}" branch -M main > /dev/null 2>&1

  # Ensure .gitignore is the VERY first thing committed to set the rules
  if [ ! -f "${DATA_DIR}/.gitignore" ]; then
    printf "*.lock\nlighttpd.user\n" > "${DATA_DIR}/.gitignore"
  fi
  git -C "${DATA_DIR}" add .gitignore >/dev/null 2>&1
  git -C "${DATA_DIR}" commit -m "System: Initialize .gitignore" >/dev/null 2>&1

  # Initial commit if files exist (will now strictly follow .gitignore)
  if ! git -C "${DATA_DIR}" rev-parse HEAD >/dev/null 2>&1; then
      git -C "${DATA_DIR}" add .
      git -C "${DATA_DIR}" commit -m "Initial Sync: $(date)" >/dev/null 2>&1
  fi
fi

# --- Purge Orphaned / Stale Lock Files ---
echo "Scanning for orphaned and stale lock files..."
orphaned=0
stale=0
now_epoch=$(date +%s)
lock_max_age_seconds=120  # 2 minutes — heartbeat is every 30s, so anything older is dead

while IFS= read -r lockfile; do
  # Derive the corresponding .lith path (strip trailing .lock)
  lithfile="${lockfile%.lock}"

  # Case 1: Orphaned — no matching .lith file
  if [ ! -f "${lithfile}" ]; then
    echo "  Removing orphaned lock (no matching .lith): ${lockfile}"
    rm -f "${lockfile}"
    orphaned=$((orphaned + 1))
    continue
  fi

  # Case 2: Stale — lock file's mtime is older than the heartbeat window
  file_mtime=$(stat -c %Y "${lockfile}" 2>/dev/null || echo 0)
  age=$(( now_epoch - file_mtime ))
  if [ "${age}" -gt "${lock_max_age_seconds}" ]; then
    echo "  Removing stale lock (age=${age}s): ${lockfile}"
    rm -f "${lockfile}"
    stale=$((stale + 1))
  fi
done < <(find "${DATA_DIR}" -maxdepth 1 -name "*.lock" -type f 2>/dev/null)

echo "  Purge complete: ${orphaned} orphaned, ${stale} stale lock(s) removed."

# --- Ensure Scripts are Executable ---
chmod +x "${APP_DIR}/watcher.sh" 2>/dev/null || true
chmod +x "${SCRIPT_DIR}/github-sync.sh" 2>/dev/null || true

# --- Installed plugins ---
# ENABLE_EPHEMERAL=true adds the Ephemeral runner, which is an optional store plugin and
# therefore not in the released engine; it lives as a tiddler in lithic.html. The same
# pass re-applies anything already in /app/plugins, so a restart heals a fresh engine.
PLUGIN_DIR="${APP_DIR}/plugins"
if [ "${ENABLE_EPHEMERAL:-false}" = "true" ] && [ -f "${APP_DIR}/plugin-store/ephemeral-runner.json" ]; then
  mkdir -p "${PLUGIN_DIR}"
  cp "${APP_DIR}/plugin-store/ephemeral-runner.json" "${PLUGIN_DIR}/ephemeral-runner.json"
fi
if [ -d "${PLUGIN_DIR}" ] && ls "${PLUGIN_DIR}"/*.json >/dev/null 2>&1 && [ -f "${APP_DIR}/install-plugins.sh" ]; then
  bash "${APP_DIR}/install-plugins.sh" "${PUBLIC_DIR}" "${PLUGIN_DIR}"/*.json ||
    echo "  WARNING: could not apply plugins to lithic.html"
fi

# --- Language pin (optional) ---
# LITHIC_LOCALE pins this instance's launcher to one language, so somebody who never said
# which they wanted reads it in the instance's own. It rewrites the redirector and the
# install manifest rather than the launcher, so an autoupdate cannot undo it and the
# released artifact is served unchanged. Unset, which is every deployment with no opinion,
# this does nothing at all. See deploy/pin-launcher-locale.sh for the whole of the rule.
if [ -n "${LITHIC_LOCALE:-}" ]; then
  if [ -f "${APP_DIR}/pin-launcher-locale.sh" ]; then
    bash "${APP_DIR}/pin-launcher-locale.sh" "${PUBLIC_DIR}" ||
      echo "  WARNING: LITHIC_LOCALE=${LITHIC_LOCALE} was not pinned; the launcher will follow each visitor instead"
  else
    echo "  WARNING: LITHIC_LOCALE=${LITHIC_LOCALE} was not pinned; pin-launcher-locale.sh is missing"
  fi
fi

# --- Start Watcher ---
echo "Starting sync watcher..."
"${APP_DIR}/watcher.sh" &

# --- Hash the password & Start Server ---
SERVER_BACKEND="${SERVER_BACKEND:-lighttpd}"
# --- Determine Backend ---
if [ "${SERVER_BACKEND}" = "caddy" ]; then
    echo "Generating password hash..."
    # Jane's Note: Passing plaintext passwords in CLI args can leak to process lists (`ps`).
    # In a transient Docker container, we'll tolerate it, but keep it in mind.
    HASHED_PASSWORD=$("${APP_DIR}/caddy" hash-password --plaintext "${LITHIC_PASSWORD}")
    echo "Password hash generated."

    # --- Write Caddyfile ---
    echo "Writing Caddyfile..."
    
    CADDY_SITE_ADDRESS=":${LITHIC_PORT}"
    CADDY_GLOBAL_BLOCK="auto_https off"
    
    if [ -n "${LITHIC_FQDN:-}" ]; then
        echo "Using FQDN: ${LITHIC_FQDN}. Auto-HTTPS is enabled."
        CADDY_SITE_ADDRESS="${LITHIC_FQDN}"
        CADDY_GLOBAL_BLOCK="# auto_https enabled by FQDN"
    fi

    cat > "${CADDYFILE}" <<EOF
{
    ${CADDY_GLOBAL_BLOCK}
    order webdav last
    order cgi last
}

${CADDY_SITE_ADDRESS} {
    # 1. Protection Rules
    # Authenticate everything EXCEPT the PWA installation assets and healthcheck
    @protected {
        not path /manifest.json /site.webmanifest /offline-service-worker.js /android-chrome-* /apple-touch-icon.png /favicon* /health
    }

    basic_auth @protected {
        ${LITHIC_USER} ${HASHED_PASSWORD}
    }

    # 1b. Public slots, readable cross-origin so a DIFFERENT Lithic instance (the
    # desktop/PWA meta-launcher) can bookmark this one: the manifest is what
    # verifies it, and the icons are what let its list tell instances apart.
    # Without the header the browser withholds both, and a bookmark attempt on a
    # perfectly good instance is reported as "not a Lithic instance".
    @publicIcons path /manifest.json /site.webmanifest /favicon.ico /favicon-16x16.png /favicon-32x32.png /apple-touch-icon.png /android-chrome-192x192.png /android-chrome-512x512.png
    header @publicIcons Access-Control-Allow-Origin "*"

    # 2a. Git-backed patch save API: the launcher sends only the changed lines
    # and this handler applies them with `git apply` and commits, so git is the
    # source of truth for wiki history instead of whole-file re-uploads.
    handle /api/lithic/* {
        cgi * ${SCRIPT_DIR}/lithic-sync.sh
    }

    # 2. GitHub Sync API (CGI)
    handle /api/github/* {
        cgi * ${SCRIPT_DIR}/github-sync.sh
    }

    # 3. WebDAV Sync
    handle /sync/* {
        # Ensure .lith files are served with explicit UTF-8 encoding
        # so clients (e.g. VS Code WebDAV) decode the triple-asterism ⁂ correctly.
        @lithFiles path *.lith
        header @lithFiles Content-Type "text/plain; charset=utf-8"

        webdav {
            root ${DATA_DIR}
            prefix /sync
        }
    }

    # 4. Ephemeral API Proxy (Optional Sidecar)
    handle /ephemeral/api/v1/* {
        reverse_proxy ${EPHEMERAL_HOST:-127.0.0.1}:8787
    }

    # 5. Web Server 
    # Serves all public assets. If a request made it past basic_auth, it lands here.
    handle * {
        file_server {
            root ${PUBLIC_DIR}
        }
    }
}
EOF

    echo "Caddyfile written to ${CADDYFILE}"
    echo ""
    echo "Starting Caddy..."
    exec "${APP_DIR}/caddy" run --config "${CADDYFILE}"

else
    # --- Write Lighttpd Config ---
    LIGHTTPD_CONF="${APP_DIR}/lighttpd.conf"
    LIGHTTPD_USER_FILE="${DATA_DIR}/lighttpd.user"
    
    echo "Writing Lighttpd config..."
    echo "${LITHIC_USER}:${LITHIC_PASSWORD}" > "${LIGHTTPD_USER_FILE}"
    chmod 600 "${LIGHTTPD_USER_FILE}"
    
    cat > "${LIGHTTPD_CONF}" <<EOF
server.modules = (
    "mod_access",
    "mod_auth",
    "mod_authn_file",
    "mod_alias",
    "mod_webdav",
    "mod_cgi",
    "mod_setenv",
    "mod_rewrite",
    "mod_proxy"
)

server.document-root = "${PUBLIC_DIR}"
server.port = ${LITHIC_PORT}
server.bind = "0.0.0.0"

# Fix for Lithic UI and paths
index-file.names = ( "index.html" )
mimetype.assign = (
    ".html" => "text/html",
    ".css"  => "text/css",
    ".js"   => "application/javascript",
    ".json" => "application/json",
    ".png"  => "image/png",
    ".ico"  => "image/x-icon",
    ".webmanifest" => "application/manifest+json",
    ".lith" => "text/plain; charset=utf-8"
)

# Authentication
auth.backend = "plain"
auth.backend.plain.userfile = "${LIGHTTPD_USER_FILE}"
auth.require = ( "" => (
    "method" => "basic",
    "realm" => "Lithic Server",
    "require" => "valid-user"
))

# Public slots, readable cross-origin so a different Lithic instance (the
# desktop/PWA meta-launcher) can bookmark this one: the manifest verifies it, and
# the icons let its list tell instances apart. Without the header the browser
# withholds both, so a bookmark attempt on a good instance looks like a failure.
\$HTTP["url"] =~ "^/(manifest\.json|site\.webmanifest|favicon.*\.(ico|png)|apple-touch-icon\.png|android-chrome-.*\.png)$" {
    setenv.add-response-header = ( "Access-Control-Allow-Origin" => "*" )
}

# Exclude public assets from auth
\$HTTP["url"] =~ "^/(manifest\.json|site\.webmanifest|offline-service-worker\.js|android-chrome-.*|apple-touch-icon\.png|favicon.*|health)$" {
    auth.require = ()
}

# CGI for the git-backed patch save API
alias.url += ( "/api/lithic" => "${SCRIPT_DIR}/lithic-sync.sh" )
\$HTTP["url"] =~ "^/api/lithic" {
    cgi.assign = ( ".sh" => "" )
    setenv.add-environment = (
        "DATA_DIR" => "${DATA_DIR}"
    )
}

# CGI for GitHub Sync
alias.url += ( "/api/github" => "${SCRIPT_DIR}/github-sync.sh" )
\$HTTP["url"] =~ "^/api/github" {
    cgi.assign = ( ".sh" => "" )
    setenv.add-environment = (
        "DATA_DIR" => "${DATA_DIR}"
    )
}


# WebDAV Sync
alias.url += ( "/sync/" => "${DATA_DIR}/" )
\$HTTP["url"] =~ "^/sync/" {
    webdav.activate = "enable"
    webdav.is-readonly = "disable"
    setenv.add-response-header = ( "Content-Type" => "text/plain; charset=utf-8" )
}

# Ephemeral API Proxy (Optional Sidecar)
\$HTTP["url"] =~ "^/ephemeral/api/v1/" {
    proxy.server = (
        "" => (
            (
                "host" => "${EPHEMERAL_HOST:-127.0.0.1}",
                "port" => 8787
            )
        )
    )
}
EOF
    
    echo "Lighttpd config written to ${LIGHTTPD_CONF}"
    echo ""
    echo "Starting Lighttpd..."
    exec lighttpd -D -f "${LIGHTTPD_CONF}"
fi