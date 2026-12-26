#!/bin/bash
set -euo pipefail

# ==============================================================================
# Lithic Server — Proxmox LXC Installer
#
# Designed for Debian/Ubuntu LXC containers.
# Fetches the latest release from GitHub Releases and sets up a systemd service.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Xyvir/Lithic/main/deploy/install-lxc.sh | bash
# ==============================================================================

REPO="${LITHIC_REPO:-Xyvir/Lithic}"
INSTALL_DIR="/app"
DATA_DIR="/data"
ENV_FILE="/etc/default/lithic"
SERVICE_NAME="lithic"

echo "============================================"
echo "  Lithic Server — LXC Installer"
echo "============================================"
echo ""

# --- Install core dependencies ---
echo "Installing core dependencies..."
# A failing third-party apt source must not abort the install: the packages
# below are served by Debian's own mirrors.
apt-get update -qq || echo "WARNING: Some apt sources failed to update (errors above); continuing."
if ! apt-get install -y -qq curl tar jq git inotify-tools; then
  echo "ERROR: Could not install required packages (curl tar jq git inotify-tools)."
  echo "        Check your network and apt sources, then re-run this installer."
  exit 1
fi

# --- Fetch latest release URL ---
echo "Fetching latest release from GitHub..."
RELEASE_URL=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
  | jq -r '.assets[] | select(.name == "lithic-server.tar.gz") | .browser_download_url')

if [ -z "${RELEASE_URL}" ] || [ "${RELEASE_URL}" = "null" ]; then
  echo "ERROR: Could not find lithic-server.tar.gz in the latest release."
  echo "        Check https://github.com/${REPO}/releases"
  exit 1
fi

echo "Found: ${RELEASE_URL}"

# --- Download and extract ---
echo "Downloading and installing to ${INSTALL_DIR}..."
mkdir -p "${INSTALL_DIR}"
curl -fsSL "${RELEASE_URL}" | tar -xz -C "${INSTALL_DIR}" --strip-components=1

chmod +x "${INSTALL_DIR}/entrypoint.sh"
[ -f "${INSTALL_DIR}/watcher.sh" ] && chmod +x "${INSTALL_DIR}/watcher.sh"
[ -f "${INSTALL_DIR}/autoupdate.sh" ] && chmod +x "${INSTALL_DIR}/autoupdate.sh"
[ -f "${INSTALL_DIR}/scripts/github-sync.sh" ] && chmod +x "${INSTALL_DIR}/scripts/github-sync.sh"
[ -f "${INSTALL_DIR}/scripts/lithic-sync.sh" ] && chmod +x "${INSTALL_DIR}/scripts/lithic-sync.sh"
[ -f "${INSTALL_DIR}/pin-launcher-locale.sh" ] && chmod +x "${INSTALL_DIR}/pin-launcher-locale.sh"
[ -f "${INSTALL_DIR}/install-plugins.sh" ] && chmod +x "${INSTALL_DIR}/install-plugins.sh"
[ -f "${INSTALL_DIR}/caddy" ] && chmod +x "${INSTALL_DIR}/caddy"

# --- Install optional plugins into the served engine ---
# The engine is a single HTML file with its TiddlyWiki tiddlers inside it. Plugins that
# are not part of the base build (the Ephemeral runner) are appended to that file; the
# copy under /app/plugins survives a reinstall and is re-applied to the new engine.
mkdir -p "${INSTALL_DIR}/plugins"
if [ "${ENABLE_EPHEMERAL:-false}" = "true" ]; then
  if [ -f "${INSTALL_DIR}/plugin-store/ephemeral-runner.json" ]; then
    cp "${INSTALL_DIR}/plugin-store/ephemeral-runner.json" "${INSTALL_DIR}/plugins/ephemeral-runner.json"
  else
    echo "WARNING: this server release carries no ephemeral-runner plugin; install it from the plugin store after setup."
  fi
fi
if [ -f "${INSTALL_DIR}/install-plugins.sh" ] && ls "${INSTALL_DIR}/plugins"/*.json >/dev/null 2>&1; then
  bash "${INSTALL_DIR}/install-plugins.sh" "${INSTALL_DIR}/public" "${INSTALL_DIR}/plugins"/*.json
fi

# --- Create data directory ---
mkdir -p "${DATA_DIR}"

# --- Create environment file ---
if [ ! -f "${ENV_FILE}" ]; then
  echo "Creating environment file at ${ENV_FILE}..."

  CONF_BACKEND="${SERVER_BACKEND:-lighttpd}"
  CONF_USER="${LITHIC_USER:-admin}"
  if [ -n "${LITHIC_PASSWORD:-}" ] && [ "${LITHIC_PASSWORD}" != "changeme" ]; then
    CONF_PASS="${LITHIC_PASSWORD}"
  else
    # Generate a 32-char disambiguous base32 password (excludes 0, 1, I, O)
    CONF_PASS=$(tr -dc '23456789ABCDEFGHJKLMNPQRSTUVWXYZ' < /dev/urandom | head -c 32 || true)
  fi
  CONF_PORT="${LITHIC_PORT:-8080}"
  CONF_FQDN="${LITHIC_FQDN:-}"

  # Interactive setup if running on a TTY
  if [ -t 0 ]; then
    echo ""
    echo "--- Interactive Setup ---"
    read -p "Backend (caddy/lighttpd) [${CONF_BACKEND}]: " input; CONF_BACKEND="${input:-${CONF_BACKEND}}"
    read -p "Admin Username [${CONF_USER}]: " input; CONF_USER="${input:-${CONF_USER}}"
    read -p "Admin Password [${CONF_PASS}]: " input; CONF_PASS="${input:-${CONF_PASS}}"
    read -p "HTTP Port [${CONF_PORT}]: " input; CONF_PORT="${input:-${CONF_PORT}}"
    
    if [ "${CONF_BACKEND}" = "caddy" ]; then
      read -p "Public FQDN for Auto-HTTPS (e.g. example.com) [none]: " input; CONF_FQDN="${input:-${CONF_FQDN}}"
    fi
    echo "-------------------------"
    echo ""
  fi

  cat > "${ENV_FILE}" <<EOF
# Lithic Server Configuration
# Edit these values and restart the service: systemctl restart ${SERVICE_NAME}
LITHIC_USER=${CONF_USER}
LITHIC_PASSWORD=${CONF_PASS}
LITHIC_PORT=${CONF_PORT}
SERVER_BACKEND=${CONF_BACKEND}
LITHIC_FQDN=${CONF_FQDN}
EOF
  echo "Created ${ENV_FILE} with specified credentials."
else
  echo "Environment file ${ENV_FILE} already exists, loading values."
  source "${ENV_FILE}"
  CONF_BACKEND="${SERVER_BACKEND:-lighttpd}"
fi

# --- Setup Web Server Backend ---
if [ "${CONF_BACKEND}" = "caddy" ]; then
  if [ ! -f "${INSTALL_DIR}/caddy" ]; then
    echo "Downloading Caddy with required plugins (webdav, cgi)..."
    curl -fsSL -o "${INSTALL_DIR}/caddy" "https://caddyserver.com/api/download?os=linux&arch=amd64&p=github.com/mholt/caddy-webdav&p=github.com/aksdb/caddy-cgi/v2"
    chmod +x "${INSTALL_DIR}/caddy"
  fi
elif [ "${CONF_BACKEND}" = "lighttpd" ]; then
  if ! command -v lighttpd &> /dev/null; then
    echo "Installing lighttpd..."
    apt-get install -y -qq lighttpd lighttpd-mod-webdav 2>/dev/null || apt-get install -y -qq lighttpd
  fi
fi

# --- Create systemd service ---
echo "Creating systemd service..."
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Lithic Server
After=network.target

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
Environment="HOME=${INSTALL_DIR}"
WorkingDirectory=${INSTALL_DIR}

ExecStart=${INSTALL_DIR}/entrypoint.sh
Restart=always
RestartSec=5

# Security hardening
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=${DATA_DIR} ${INSTALL_DIR}

[Install]
WantedBy=multi-user.target
EOF

# --- Create autoupdate systemd service and timer ---
echo "Creating autoupdate systemd service and timer..."
cat > "/etc/systemd/system/${SERVICE_NAME}-autoupdate.service" <<EOF
[Unit]
Description=Lithic Autoupdate Service
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/autoupdate.sh
WorkingDirectory=${INSTALL_DIR}
EOF

cat > "/etc/systemd/system/${SERVICE_NAME}-autoupdate.timer" <<EOF
[Unit]
Description=Lithic Daily Autoupdate Timer

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
EOF

# Create a system symlink for a terse command
ln -sf "${INSTALL_DIR}/autoupdate.sh" /usr/local/bin/lithic-autoupdate

# --- Enable and start ---
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"

# Enable daily updates if requested via environment variable
if [ "${LITHIC_AUTOUPDATE:-false}" = "true" ]; then
  echo "Enabling and starting daily autoupdate timer..."
  systemctl enable --now "${SERVICE_NAME}-autoupdate.timer"
fi

# Enable Ephemeral if requested via environment variable
# (its Lithic plugin was copied into /app/plugins above and injected into the engine)
if [ "${ENABLE_EPHEMERAL:-false}" = "true" ]; then
  echo "Installing Ephemeral Code Execution Engine..."
  TMP_EPH_DIR=$(mktemp -d)
  git clone https://github.com/Xyvir/Ephemeral.exe.git "$TMP_EPH_DIR"
  cd "$TMP_EPH_DIR"
  chmod +x install.sh
  ./install.sh
  cd - > /dev/null
  rm -rf "$TMP_EPH_DIR"
fi

# Source the env file to get the final values for the summary
source "${ENV_FILE}"

echo ""
echo "============================================"
echo "  ✅  Lithic Server installed!"
echo "============================================"
echo ""
echo "  Service:  systemctl status ${SERVICE_NAME}"
echo "  Logs:     journalctl -u ${SERVICE_NAME} -f"
echo "  Config:   ${ENV_FILE}"
echo "  Data:     ${DATA_DIR}"
echo ""
echo "  Credentials:"
echo "      User:     ${LITHIC_USER}"
echo "      Password: ${LITHIC_PASSWORD}"
echo ""

if [ -n "${LITHIC_FQDN:-}" ] && [ "${SERVER_BACKEND}" = "caddy" ]; then
echo "  Access:   https://${LITHIC_FQDN}"
else
echo "  Access:   http://$(hostname -I | awk '{print $1}'):${LITHIC_PORT}"
fi
echo "============================================"
