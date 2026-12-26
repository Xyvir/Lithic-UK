#!/bin/bash
set -euo pipefail

# Inject Library plugin tiddlers into a self-host instance's engine file.
#
# The engine the server serves is one HTML monolith with its TiddlyWiki tiddlers in a
# `tiddlywiki-tiddler-store` JSON array. A TiddlyWiki that runs from a file cannot be
# told about a plugin the way the node edition can: the plugin has to be one of those
# tiddlers. So a plugin the installer wants on every wiki of an instance (the Ephemeral
# runner with ENABLE_EPHEMERAL=true) is appended to that array, idempotently.
#
#   install-plugins.sh /app/public /app/plugins/*.json
#
# Each argument after the public directory is a plugin tiddler in the plugin library's
# shape: the JSON object TiddlyWiki puts in its store (`title`, `plugin-type`, `text`
# holding the plugin's own tiddlers as JSON). The engine is rewritten in place only when
# a title is missing, so autoupdate can run this after every engine replacement and a
# second run changes nothing.

PUBLIC_DIR="${1:-}"
if [ -z "${PUBLIC_DIR}" ]; then
  echo "install-plugins: no public directory given" >&2
  exit 2
fi
shift || true

ENGINE="${PUBLIC_DIR}/src/lithic.html"
if [ ! -f "${ENGINE}" ]; then
  echo "install-plugins: ${ENGINE} is missing" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  exit 0
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "install-plugins: jq is required to install plugins" >&2
  exit 1
fi

SCRIPT_MARKER='<script class="tiddlywiki-tiddler-store" type="application/json">'
start_line=$(grep -n -F "${SCRIPT_MARKER}" "${ENGINE}" | head -n 1 | cut -d: -f1 || true)
if [ -z "${start_line}" ]; then
  echo "install-plugins: ${ENGINE} carries no tiddlywiki-tiddler-store" >&2
  exit 1
fi
end_line=$(awk -v s="${start_line}" '
  NR < s { next }
  NR == s && index($0, "</script>") { print NR; exit }
  NR > s && index($0, "</script>") { print NR; exit }
' "${ENGINE}")
if [ -z "${end_line}" ]; then
  echo "install-plugins: ${ENGINE} has no end of tiddler store" >&2
  exit 1
fi

# The array body, from just after the opening tag to just before `</script>`.
store_body() {
  awk -v s="${start_line}" '
    NR < s { next }
    NR == s {
      line = $0
      p = index(line, "application/json\">")
      if (!p) exit 1
      line = substr(line, p + length("application/json\">"))
      q = index(line, "</script>")
      if (q) { print substr(line, 1, q - 1); exit 0 }
      print line
      next
    }
    {
      q = index($0, "</script>")
      if (q) { print substr($0, 1, q - 1); exit 0 }
      print $0
    }
  ' "$1"
}

for PLUGIN in "$@"; do
  if [ ! -f "${PLUGIN}" ]; then
    echo "install-plugins: ${PLUGIN} is missing" >&2
    exit 1
  fi
  if ! jq -e 'type == "object" and (.title | type == "string") and .title != ""' "${PLUGIN}" >/dev/null; then
    echo "install-plugins: ${PLUGIN} is not a plugin tiddler" >&2
    exit 1
  fi
  title=$(jq -r '.title' "${PLUGIN}")
  # Already in the engine's store: nothing to do (autoupdate runs this after each engine swap).
  if grep -Fq "\"title\":\"${title}\"" "${ENGINE}"; then
    echo "install-plugins: ${title} is already in ${ENGINE}"
    continue
  fi
  # One compact line, because the insertion point is line-based. Escape `<` as `\u003C`
  # so a plugin string can never close the surrounding script tag (JSON has no bare `<`
  # outside strings, so replacing every one is safe).
  compact=$(jq -c . "${PLUGIN}")
  backslash='\'
  compact=${compact//</${backslash}u003C}
  TMP=$(mktemp "${ENGINE}.XXXXXX")
  if [ "${end_line}" -eq "${start_line}" ]; then
    # The whole store sits on one line: put the new entry just before its closing bracket.
    awk -v s="${start_line}" -v c="${compact}" '
      NR == s {
        p = index($0, "]</script>")
        if (p == 0) { exit 1 }
        print substr($0, 1, p - 1) "," c substr($0, p)
        next
      }
      { print }
    ' "${ENGINE}" > "${TMP}" || { rm -f "${TMP}"; echo "install-plugins: could not find the end of the tiddler store" >&2; exit 1; }
  else
    {
      head -n $((end_line - 1)) "${ENGINE}"
      # The previous entry has no trailing comma; put the separator on its own line so the
      # JSON array stays valid however the engine's renderer laid out the store.
      printf ',\n%s\n' "${compact}"
      tail -n +"${end_line}" "${ENGINE}"
    } > "${TMP}"
  fi
  # Refuse to replace the engine with a broken store: verify the new array parses first.
  if ! store_body "${TMP}" | jq -e . >/dev/null 2>&1; then
    rm -f "${TMP}"
    echo "install-plugins: refusing to write a broken tiddler store for ${title}" >&2
    exit 1
  fi
  chmod 0644 "${TMP}"
  mv "${TMP}" "${ENGINE}"
  if [ "${end_line}" -gt "${start_line}" ]; then
    end_line=$((end_line + 2))
  fi
  echo "install-plugins: installed ${title} into ${ENGINE}"
done
