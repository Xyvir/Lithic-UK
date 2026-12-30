/**
 * Hot reload for a mounted local `.lith` in the desktop app.
 *
 * The launcher's injected saver exposes `window.__LITHIC_HOT_RELOAD_HOOKS__`
 * (the same user filter a save uses, whether the mount is writable, and a save
 * listener). This runtime is injected into the mounted document beside the
 * saver. It polls a cheap Rust file stamp, reads the file only when the stamp
 * changed, and merges the new text into the live wiki:
 *
 * - Base: the file as last loaded or saved.
 * - Local: the tiddlers currently in the wiki.
 * - Disk: the newly read file.
 *
 * A tiddler only one side changed follows that side. Fields of a tiddler both
 * sides changed are merged field by field; different edits to the same field
 * keep the local value and show a notice. The module is one ES5 string so the
 * launcher can splice it into the mounted document, where the launcher's own
 * listeners do not survive `document.open()`.
 */
export const HOT_RELOAD_RUNTIME = String.raw`(function(){
"use strict";

var root = window;
if (!root || !root.__TAURI__) return;

var POLL_MS = 800;
var DELIM_RE = /(?:\r?\n)*⁂⁂⁂(?:\r?\n)*/;
var noticeTimer = null;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getInvoke() {
  var tauri = root.__TAURI__;
  if (!tauri) return null;
  if (typeof tauri.invoke === "function") return function (command, args) { return tauri.invoke(command, args); };
  if (tauri.core && typeof tauri.core.invoke === "function") return function (command, args) { return tauri.core.invoke(command, args); };
  if (tauri.tauri && typeof tauri.tauri.invoke === "function") return function (command, args) { return tauri.tauri.invoke(command, args); };
  return null;
}

function activeFilePath() {
  var handle = root.__LITHIC_FILE_HANDLE__;
  if (handle && typeof handle.__lithicTauriPath__ === "string" && handle.__lithicTauriPath__) return handle.__lithicTauriPath__;
  try {
    var record = JSON.parse(root.sessionStorage.getItem("lithic-active-file") || "null");
    if (record && typeof record.path === "string" && record.path && record.unwritten !== true) return record.path;
  } catch (e) {}
  return null;
}

function parseTags(value) {
  if (Array.isArray(value)) {
    var arr = [];
    for (var a = 0; a < value.length; a++) {
      if (typeof value[a] === "string" && value[a] !== "") arr.push(value[a]);
    }
    return arr;
  }
  var s = typeof value === "string" ? value : "";
  var out = [];
  var i = 0;
  var n = s.length;
  function isSpace(ch) { return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"; }
  while (i < n) {
    var ch = s.charAt(i);
    if (isSpace(ch)) { i++; continue; }
    if (ch === "[" && s.charAt(i + 1) === "[") {
      var end = s.indexOf("]]", i + 2);
      if (end !== -1) {
        var t = s.slice(i + 2, end).trim();
        if (t) out.push(t);
        i = end + 2;
        continue;
      }
    }
    var start = i;
    while (i < n && !isSpace(s.charAt(i))) i++;
    var token = s.slice(start, i).trim();
    if (token) out.push(token);
  }
  return out;
}

function normalizeFields(raw) {
  var out = {};
  if (!raw) return out;
  for (var key in raw) {
    if (!hasOwn(raw, key)) continue;
    if (key === "created" || key === "modified") continue;
    var value = raw[key];
    if (value === undefined || value === null) continue;
    if (key === "tags") {
      var tags = parseTags(value);
      if (tags.length) out.tags = tags;
      continue;
    }
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) arr.push(String(value[i]));
      out[key] = arr;
      continue;
    }
    if (typeof value === "string") {
      if (value !== "") out[key] = value;
      continue;
    }
    out[key] = String(value);
  }
  return out;
}

function parseLithMap(text) {
  var map = {};
  if (typeof text !== "string" || !text) return map;
  var blocks = text.split(DELIM_RE);
  for (var bi = 0; bi < blocks.length; bi++) {
    var block = blocks[bi];
    if (!block.trim()) continue;
    var lead = 0;
    while (lead < block.length && (block.charAt(lead) === "\n" || block.charAt(lead) === "\r")) lead++;
    block = block.slice(lead);
    var sep = block.indexOf("\n\n");
    var sepLen = 2;
    var alt = block.indexOf("\r\n\r\n");
    if (alt !== -1 && (sep === -1 || alt < sep)) { sep = alt; sepLen = 4; }
    var fieldsStr = sep === -1 ? block : block.slice(0, sep);
    var body = sep === -1 ? "" : block.slice(sep + sepLen);
    var raw = {};
    var lines = fieldsStr.split(/\r?\n/);
    for (var li = 0; li < lines.length; li++) {
      var colon = lines[li].indexOf(":");
      if (colon === -1) continue;
      var key = lines[li].slice(0, colon).trim();
      var value = lines[li].slice(colon + 1).trim();
      if (key) raw[key] = value;
    }
    if (body) raw.text = body;
    if (typeof raw.title !== "string" || !raw.title) continue;
    map[raw.title] = normalizeFields(raw);
  }
  return map;
}

function snapshotWiki(wiki, filter) {
  var map = {};
  if (!wiki) return map;
  var titles;
  try { titles = wiki.filterTiddlers(filter); } catch (e) { titles = wiki.filterTiddlers("[all[tiddlers]!is[system]]"); }
  for (var i = 0; i < titles.length; i++) {
    var title = titles[i];
    var tiddler = wiki.getTiddler(title);
    if (!tiddler || !tiddler.fields) continue;
    var fields = normalizeFields(tiddler.fields);
    if (!fields.title) fields.title = title;
    map[title] = fields;
  }
  return map;
}

function fieldsFingerprint(fields) {
  if (!fields) return "";
  var keys = [];
  for (var key in fields) if (hasOwn(fields, key)) keys.push(key);
  keys.sort();
  var parts = [];
  for (var i = 0; i < keys.length; i++) parts.push([keys[i], fields[keys[i]]]);
  return JSON.stringify(parts);
}

function valueKey(value) {
  return value === undefined ? undefined : JSON.stringify(value);
}

function mergeFields(baseFields, localFields, diskFields) {
  var keys = {};
  var maps = [baseFields, localFields, diskFields];
  var m;
  var k;
  for (m = 0; m < maps.length; m++) {
    if (!maps[m]) continue;
    for (k in maps[m]) if (hasOwn(maps[m], k)) keys[k] = true;
  }
  var merged = {};
  var conflict = false;
  var names = [];
  for (k in keys) if (hasOwn(keys, k)) names.push(k);
  names.sort();
  for (var i = 0; i < names.length; i++) {
    var key = names[i];
    var bv = baseFields && hasOwn(baseFields, key) ? baseFields[key] : undefined;
    var lv = localFields && hasOwn(localFields, key) ? localFields[key] : undefined;
    var dv = diskFields && hasOwn(diskFields, key) ? diskFields[key] : undefined;
    var bk = valueKey(bv);
    var lk = valueKey(lv);
    var dk = valueKey(dv);
    var localChanged = lk !== bk;
    var diskChanged = dk !== bk;
    var chosen;
    if (!diskChanged) chosen = lv;
    else if (!localChanged) chosen = dv;
    else if (lk === dk) chosen = lv;
    else { conflict = true; chosen = lv; }
    if (chosen !== undefined) merged[key] = chosen;
  }
  return { fields: merged, conflict: conflict };
}

function mergeState(base, local, disk) {
  var actions = [];
  var conflicts = [];
  var titles = {};
  var t;
  var maps = [base, local, disk];
  var m;
  for (m = 0; m < maps.length; m++) {
    for (t in maps[m]) if (hasOwn(maps[m], t)) titles[t] = true;
  }
  for (t in titles) {
    if (!hasOwn(titles, t)) continue;
    var b = base && hasOwn(base, t) ? base[t] : null;
    var l = local && hasOwn(local, t) ? local[t] : null;
    var d = disk && hasOwn(disk, t) ? disk[t] : null;
    var bFp = b ? fieldsFingerprint(b) : null;
    var lFp = l ? fieldsFingerprint(l) : null;
    var dFp = d ? fieldsFingerprint(d) : null;
    var localChanged = lFp !== bFp;
    var diskChanged = dFp !== bFp;
    if (!diskChanged) continue;
    if (!localChanged) {
      if (d) actions.push({ type: "add", title: t, fields: d });
      else actions.push({ type: "delete", title: t });
      continue;
    }
    if (l && d) {
      var merged = mergeFields(b, l, d);
      if (merged.conflict) conflicts.push(t);
      if (fieldsFingerprint(merged.fields) !== lFp) actions.push({ type: "add", title: t, fields: merged.fields });
    } else if (!l && d) {
      conflicts.push(t);
    } else if (l && !d) {
      conflicts.push(t);
    }
  }
  return { actions: actions, conflicts: conflicts };
}

function showNotice(message, isWarning) {
  var doc = root.document;
  if (!doc || !doc.body) return;
  var el = doc.getElementById("lithic-hot-reload-notice");
  if (!el) {
    el = doc.createElement("div");
    el.id = "lithic-hot-reload-notice";
    el.style.position = "fixed";
    el.style.right = "16px";
    el.style.bottom = "16px";
    el.style.zIndex = "2147483000";
    el.style.maxWidth = "340px";
    el.style.padding = "8px 12px";
    el.style.borderRadius = "6px";
    el.style.border = "1px solid var(--lithic-c-node-border)";
    el.style.boxShadow = "0 2px 8px var(--lithic-c-foreground-alpha-25)";
    el.style.fontSize = "0.9em";
    doc.body.appendChild(el);
  }
  el.textContent = message;
  el.style.background = isWarning ? "var(--lithic-c-code-warn-alpha-25)" : "var(--lithic-c-notify-bg)";
  el.style.color = isWarning ? "var(--lithic-c-foreground)" : "var(--lithic-c-notify-fg)";
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(function () {
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }, 6000);
}

if (typeof root.__LITHIC_HOT_RELOAD_STOP__ === "function") {
  try { root.__LITHIC_HOT_RELOAD_STOP__(); } catch (e) {}
}

var hr = {
  path: null,
  base: null,
  lastText: null,
  lastStamp: null,
  pendingStamp: null,
  initialized: false,
  busy: false,
  stopping: false,
  timer: null
};

function stop() {
  if (hr.stopping) return;
  hr.stopping = true;
  if (hr.timer) clearInterval(hr.timer);
  hr.timer = null;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = null;
}
root.__LITHIC_HOT_RELOAD_STOP__ = stop;

function resetForPath(path) {
  hr.path = path;
  hr.base = null;
  hr.lastText = null;
  hr.lastStamp = null;
  hr.pendingStamp = null;
  hr.initialized = false;
  hr.busy = false;
}

function applyExternal(text) {
  var tw = root.$tw;
  var hooks = root.__LITHIC_HOT_RELOAD_HOOKS__;
  if (!tw || !tw.wiki || !hooks || typeof hooks.filter !== "function") return;
  var disk = parseLithMap(text);
  var local = snapshotWiki(tw.wiki, hooks.filter());
  var result = mergeState(hr.base || {}, local, disk);
  var changed = 0;
  var modifiers = {};
  for (var i = 0; i < result.actions.length; i++) {
    var action = result.actions[i];
    if (action.type === "delete") {
      try { tw.wiki.deleteTiddler(action.title); changed++; } catch (e) {}
      continue;
    }
    var fields = {};
    for (var key in action.fields) if (hasOwn(action.fields, key)) fields[key] = action.fields[key];
    fields.title = action.title;
    try {
      tw.wiki.addTiddler(new tw.Tiddler(fields));
      changed++;
      if (typeof fields.modifier === "string" && fields.modifier) modifiers[fields.modifier] = true;
    } catch (e) {}
  }
  hr.base = disk;
  hr.lastText = text;
  if (result.conflicts.length) {
    showNotice("Hot reload kept your local version of " + result.conflicts.length + " tiddler(s) that also changed on disk.", true);
  } else if (changed > 0) {
    var modifierNames = [];
    for (var modifier in modifiers) if (hasOwn(modifiers, modifier)) modifierNames.push(modifier);
    modifierNames.sort();
    var modifierNote = "";
    if (modifierNames.length) {
      modifierNote = (modifierNames.length === 1 ? " Modifier: " : " Modifiers: ") + modifierNames.join(", ") + ".";
    }
    showNotice("Hot reloaded " + changed + " tiddler(s) from disk." + modifierNote, false);
  }
}

function initialize(invoke, path) {
  hr.busy = true;
  invoke("lith_file_stamp", { path: path }).then(function (stamp) {
    if (!stamp) throw new Error("no stamp");
    return invoke("read_lith_path", { path: path }).then(function (file) {
      return invoke("lith_file_stamp", { path: path }).then(function (stampAfter) {
        if (hr.stopping || hr.path !== path) return;
        if (!file || typeof file.text !== "string" || stampAfter !== stamp) return;
        hr.base = parseLithMap(file.text);
        hr.lastText = file.text;
        hr.lastStamp = stampAfter;
        hr.pendingStamp = null;
        hr.initialized = true;
      });
    });
  }).then(function () { hr.busy = false; }, function () { hr.busy = false; });
}

function tick() {
  if (hr.stopping || hr.busy) return;
  var hooks = root.__LITHIC_HOT_RELOAD_HOOKS__;
  if (!hooks || hooks.writable === false) return;
  if (!getInvoke()) return;
  var tw = root.$tw;
  if (!tw || !tw.wiki || typeof tw.wiki.filterTiddlers !== "function") return;
  var path = activeFilePath();
  if (!path || path.slice(0, 8) === "content:") return;
  if (path.slice(-5).toLowerCase() !== ".lith") return;
  if (hr.path !== path) resetForPath(path);
  var invoke = getInvoke();
  if (!hr.initialized) { initialize(invoke, path); return; }
  hr.busy = true;
  invoke("lith_file_stamp", { path: path }).then(function (stamp) {
    if (hr.stopping || hr.path !== path) return;
    if (!stamp) return;
    if (stamp === hr.lastStamp) { hr.pendingStamp = null; return; }
    if (stamp !== hr.pendingStamp) { hr.pendingStamp = stamp; return; }
    return invoke("read_lith_path", { path: path }).then(function (file) {
      var text = file && typeof file.text === "string" ? file.text : "";
      return invoke("lith_file_stamp", { path: path }).then(function (stampAfter) {
        if (hr.stopping || hr.path !== path || stampAfter !== stamp) return;
        hr.lastStamp = stamp;
        hr.pendingStamp = null;
        if (text !== hr.lastText) applyExternal(text);
      });
    });
  }).then(function () { hr.busy = false; }, function () { hr.busy = false; });
}

var hooks = root.__LITHIC_HOT_RELOAD_HOOKS__;
if (hooks && typeof hooks.addSaveListener === "function") {
  hooks.addSaveListener(function (saved) {
    if (!saved || typeof saved.path !== "string" || typeof saved.text !== "string") return;
    if (saved.path.slice(-5).toLowerCase() !== ".lith") return;
    hr.path = saved.path;
    hr.base = parseLithMap(saved.text);
    hr.lastText = saved.text;
    hr.lastStamp = null;
    hr.pendingStamp = null;
    hr.initialized = true;
    hr.busy = false;
  });
}

setTimeout(function () {
  if (hr.stopping) return;
  tick();
  hr.timer = setInterval(tick, POLL_MS);
}, 400);

root.__LITHIC_HOT_RELOAD_API__ = { parse: parseLithMap, merge: mergeState, stop: stop };
})();`;
