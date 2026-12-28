#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

# Explicit allowlist of extension package files (no backend, docs, landing, .git, .DS_Store).
EXT_FILES=(
  "manifest.json"
  "background.js"
  "api.js"
  "analytics.js"
  "tab-organizer.js"
  "spotlight.js"
  "content.js"
  "sidepanel.html"
  "sidepanel.css"
  "sidepanel.js"
  "options.html"
  "options.css"
  "options.js"
  "group-picker.html"
  "group-picker.css"
  "group-picker.js"
  "spotlight.html"
  "spotlight-page.js"
  "icons/icon16.png"
  "icons/icon48.png"
  "icons/icon128.png"
  "lib/katex.min.css"
  "lib/katex.min.js"
  "lib/marked.min.js"
  "lib/mixpanel.min.js"
  "lib/fonts/KaTeX_AMS-Regular.woff2"
  "lib/fonts/KaTeX_Caligraphic-Bold.woff2"
  "lib/fonts/KaTeX_Caligraphic-Regular.woff2"
  "lib/fonts/KaTeX_Fraktur-Bold.woff2"
  "lib/fonts/KaTeX_Fraktur-Regular.woff2"
  "lib/fonts/KaTeX_Main-Bold.woff2"
  "lib/fonts/KaTeX_Main-BoldItalic.woff2"
  "lib/fonts/KaTeX_Main-Italic.woff2"
  "lib/fonts/KaTeX_Main-Regular.woff2"
  "lib/fonts/KaTeX_Math-BoldItalic.woff2"
  "lib/fonts/KaTeX_Math-Italic.woff2"
  "lib/fonts/KaTeX_SansSerif-Bold.woff2"
  "lib/fonts/KaTeX_SansSerif-Italic.woff2"
  "lib/fonts/KaTeX_SansSerif-Regular.woff2"
  "lib/fonts/KaTeX_Script-Regular.woff2"
  "lib/fonts/KaTeX_Size1-Regular.woff2"
  "lib/fonts/KaTeX_Size2-Regular.woff2"
  "lib/fonts/KaTeX_Size3-Regular.woff2"
  "lib/fonts/KaTeX_Size4-Regular.woff2"
  "lib/fonts/KaTeX_Typewriter-Regular.woff2"
)

# Validate manifest.json: description <= 132 chars, all manifest-referenced files exist & are packaged.
VERSION="$(python3 - "${EXT_FILES[@]}" <<'PY'
import json, os, sys

packaged = set(sys.argv[1:])
with open("manifest.json", "r", encoding="utf-8") as f:
    m = json.load(f)

version = m.get("version")
if not isinstance(version, str) or not version.strip():
    sys.exit("ERROR: manifest.json missing valid 'version'")

desc = m.get("description", "")
if not isinstance(desc, str):
    sys.exit("ERROR: manifest.json 'description' must be a string")
if len(desc) > 132:
    sys.exit(f"ERROR: manifest.json description is {len(desc)} chars (Chrome Web Store max is 132)")

referenced = set()
bg = m.get("background") or {}
if bg.get("service_worker"):
    referenced.add(bg["service_worker"])
for cs in m.get("content_scripts") or []:
    for p in cs.get("js") or []:
        referenced.add(p)
    for p in cs.get("css") or []:
        referenced.add(p)
sp = m.get("side_panel") or {}
if sp.get("default_path"):
    referenced.add(sp["default_path"])
opt = m.get("options_ui") or {}
if opt.get("page"):
    referenced.add(opt["page"])
action = m.get("action") or {}
if isinstance(action.get("default_popup"), str):
    referenced.add(action["default_popup"])
if isinstance(action.get("default_icon"), dict):
    referenced.update(action["default_icon"].values())
elif isinstance(action.get("default_icon"), str):
    referenced.add(action["default_icon"])
if isinstance(m.get("icons"), dict):
    referenced.update(m["icons"].values())
for war in m.get("web_accessible_resources") or []:
    for r in war.get("resources") or []:
        if "*" not in r:
            referenced.add(r)

missing_on_disk = sorted(p for p in (referenced | packaged) if not os.path.isfile(p))
if missing_on_disk:
    sys.exit("ERROR: missing file(s): " + ", ".join(missing_on_disk))

missing_from_pkg = sorted(referenced - packaged)
if missing_from_pkg:
    sys.exit("ERROR: manifest-referenced file(s) missing from package list: " + ", ".join(missing_from_pkg))

print(version.strip())
PY
)"

OUT="dia-${VERSION}.zip"
rm -f "$OUT"
zip -q -X "$OUT" "${EXT_FILES[@]}"

echo "Built $OUT (${#EXT_FILES[@]} files)"
