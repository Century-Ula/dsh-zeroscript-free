#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""zs_kit — one-file CLI bridge from DSH to the vendored ZeroScript toolkit.

The vendored tree under ``../vendor/zeroscript-free`` is a pristine upstream
copy (see ``vendor/VERSION.json``): this file never writes into it, it only
imports it:

  * ``zeroscript_kit.luau_audit``  — the 60 Luau static gates
  * ``zeroscript_kit.toolkit_data`` — 19 starter Luau modules
  * ``skills_manager``             — 17 playbook skills + presets

Wire contract with the Node side (``lib/kit.js``):

  * success  -> exit 0, exactly ONE line of JSON on stdout
  * domain failure (bad path, unknown module) -> exit 2 and the same
    one-line JSON shape with ``ok:false`` and an ``error`` object
  * crash -> exit 1, ONE line of JSON on stdout, traceback on stderr only

Nothing else is ever printed to stdout: the Node side does a plain
``JSON.parse(stdout)``, so a stray ``print`` would be a bug.

The toolkit is pure standard library. Do not add numpy/pandas here — that
would break the zero-dependency promise of the vendor tree.
"""

import argparse
import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(HERE)
VENDOR_DIR = os.path.join(PROJECT_ROOT, "vendor", "zeroscript-free")
VERSION_PATH = os.path.join(PROJECT_ROOT, "vendor", "VERSION.json")

KIT_VERSION = "1.0.0"


# --------------------------------------------------------------------------- io


def _emit(payload):
    """Write the single JSON line the Node side parses. Never call print()."""
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def _fail(code, message, fix, exit_code=2):
    _emit({"ok": False, "error": {"code": code, "message": message, "fix": fix}})
    return exit_code


# --------------------------------------------------------------------- vendor


def _require_vendor():
    """Import the vendored toolkit, or raise a message the Node side can show."""
    if not os.path.isdir(VENDOR_DIR):
        raise RuntimeError(
            "vendored toolkit not found at %s; run `node tools/sync-vendor.mjs` "
            "to restore the vendor tree" % VENDOR_DIR
        )
    if VENDOR_DIR not in sys.path:
        sys.path.insert(0, VENDOR_DIR)
    # The vendored modules live in a read-only tree whose file count is pinned in
    # vendor/VERSION.json (61). Importing them normally would drop __pycache__/*.pyc
    # next to the sources and make a *read* command mutate the vendor tree, so
    # byte-code writing is switched off here as well as in the Node launcher.
    sys.dont_write_bytecode = True
    import skills_manager  # noqa: F401  (imported for its side-effect: sys.path above)
    from zeroscript_kit import luau_audit, toolkit_data

    return luau_audit, toolkit_data, skills_manager


def _read_version():
    try:
        with open(VERSION_PATH, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception as exc:  # noqa: BLE001 - reported, not swallowed
        return {"error": "cannot read %s: %s" % (VERSION_PATH, exc)}


# ----------------------------------------------------------------------- audit


def _count_eligible(root, skip_dirs):
    """Count every .lua/.luau file the auditor would consider, ignoring the walk
    limit.

    ``audit_directory`` stops walking the moment it reaches ``max_files``, so its
    own numbers cannot tell you whether files were left out. This count can, and
    the explicit ``filesTruncated``/``fileLimit``/``eligibleFiles`` fields are
    built from it — do not reuse the upstream ``truncated`` flag for this: that
    one only means "more than 500 findings", which is a different question.
    """
    total = 0
    for base, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for name in names:
            if name.lower().endswith((".luau", ".lua")):
                total += 1
    return total


def _audit_path(luau_audit, path, context, max_files):
    root = os.path.abspath(os.path.expanduser(path))
    if not os.path.exists(root):
        return None, _fail(
            "AUDIT_PATH_MISSING",
            "path does not exist: %s" % root,
            "Pass an existing .luau file or a directory that contains Luau sources.",
        )

    limit = max(1, min(500, int(max_files or 120)))

    if os.path.isfile(root):
        if not root.lower().endswith((".lua", ".luau")):
            return None, _fail(
                "AUDIT_NOT_LUAU",
                "not a .lua/.luau file: %s" % root,
                "Point zs_audit_luau at a Luau file, or at a directory of them.",
            )
        try:
            with open(root, "r", encoding="utf-8", errors="replace") as fh:
                code = fh.read()
        except OSError as exc:
            return None, _fail(
                "AUDIT_READ_FAILED",
                "cannot read %s: %s" % (root, exc),
                "Check the file permissions / that it is not locked by another process.",
            )
        ctx = (context or "unknown").strip().lower()
        if ctx == "auto":
            ctx = luau_audit._infer_context(root)
        result = luau_audit.audit_code(code, os.path.basename(root), ctx)
        result["scope"] = "file"
        result["fileLimit"] = limit
        result["eligibleFiles"] = 1
        result["filesTruncated"] = False
        result["findingsTruncated"] = False
        result["root"] = root
        return result, None

    if not os.path.isdir(root):
        return None, _fail(
            "AUDIT_NOT_A_DIRECTORY",
            "not a directory: %s" % root,
            "Pass a directory path or a single .luau file.",
        )

    eligible = _count_eligible(root, getattr(luau_audit, "SKIP_DIRS", frozenset()))
    result = luau_audit.audit_directory(root, max_files=limit)
    if not result.get("ok"):
        return None, _fail(
            "AUDIT_FAILED",
            str(result.get("error") or "audit_directory failed"),
            "Confirm the directory contains .lua/.luau sources outside node_modules/.git.",
        )

    # Replace the upstream flag, which means something else entirely.
    result.pop("truncated", None)
    result["scope"] = "directory"
    result["root"] = root
    result["fileLimit"] = limit
    result["eligibleFiles"] = eligible
    result["filesTruncated"] = eligible > limit
    result["findingsTruncated"] = bool(result.get("findings") and len(result["findings"]) >= 500)
    return result, None


def _audit_stdin(luau_audit, context, filename):
    code = sys.stdin.read()
    ctx = (context or "unknown").strip().lower()
    if ctx == "auto":
        ctx = "unknown"
    name = (filename or "").strip() or "Script.luau"
    result = luau_audit.audit_code(code, name, ctx)
    result["scope"] = "inline"
    result["fileLimit"] = 0
    result["eligibleFiles"] = 1
    result["filesTruncated"] = False
    result["findingsTruncated"] = False
    return result


# ------------------------------------------------------------------ subcommands


def _cmd_gates(luau_audit):
    gates = luau_audit.list_gates()
    _emit({"ok": True, "gateCount": len(gates), "gates": gates})
    return 0


def _cmd_version(luau_audit):
    meta = _read_version()
    payload = {
        "ok": True,
        "kit": {"version": KIT_VERSION, "python": sys.version.split()[0]},
        "vendor": meta,
        "gateCount": len(luau_audit.GATES),
    }
    _emit(payload)
    return 0


def _cmd_modules(action, name, toolkit_data):
    if action == "list":
        rows = toolkit_data.list_modules(include_code=False)
        _emit({
            "ok": True,
            "count": len(rows),
            "modules": [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "category": r["category"],
                    "context": r["context"],
                    "summary": r["summary"],
                    "lines": r["lines"],
                    "chars": r["chars"],
                }
                for r in rows
            ],
        })
        return 0

    if not (name or "").strip():
        return _fail(
            "MODULES_NAME_REQUIRED",
            "modules get needs a module name",
            "Call zs_modules with action='list' first and pass one of the returned ids.",
        )
    mod = toolkit_data.get_module(name)
    if not mod:
        ids = ", ".join(m["id"] for m in toolkit_data.list_modules())
        return _fail(
            "MODULE_NOT_FOUND",
            "unknown Luau starter module: %s" % name,
            "Known ids: %s" % ids,
        )
    _emit({"ok": True, "module": mod})
    return 0


def _cmd_skills(action, skill_id, skills_manager):
    if action == "list":
        rows = skills_manager.list_skills(include_content=False)
        _emit({
            "ok": True,
            "count": len(rows),
            "skills": [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "category": r["category"],
                    "tagline": r["tagline"],
                    "enabled": r["enabled"],
                    "mode": r["mode"],
                    "builtin": r["builtin"],
                    "chars": r["chars"],
                }
                for r in rows
            ],
        })
        return 0

    if not (skill_id or "").strip():
        return _fail(
            "SKILL_ID_REQUIRED",
            "skills get needs a playbook id",
            "Call zs_playbooks with action='list' first and pass one of the returned ids.",
        )
    skill = skills_manager.get_skill(skill_id)
    if not skill:
        ids = ", ".join(s["id"] for s in skills_manager.list_skills(include_content=False))
        return _fail(
            "SKILL_NOT_FOUND",
            "unknown playbook: %s" % skill_id,
            "Known ids: %s" % ids,
        )
    _emit({"ok": True, "skill": skill})
    return 0


def _cmd_presets(skills_manager):
    rows = skills_manager.list_presets()
    _emit({"ok": True, "count": len(rows), "presets": rows})
    return 0


# ------------------------------------------------------------------------ main


def build_parser():
    parser = argparse.ArgumentParser(
        prog="zs_kit",
        description="Read-only CLI bridge to the vendored ZeroScript toolkit.",
    )
    sub = parser.add_subparsers(dest="command")

    sub.add_parser("gates", help="list the 60 Luau audit gates")
    sub.add_parser("version", help="kit + vendor versions")
    sub.add_parser("presets", help="list the playbook presets")

    audit = sub.add_parser("audit", help="audit a file/directory, or stdin")
    audit.add_argument("--path", default=None, help="file or directory to audit")
    audit.add_argument("--stdin", action="store_true", help="read Luau source from stdin")
    audit.add_argument("--filename", default=None, help="filename used for --stdin")
    audit.add_argument("--context", default=None, help="server|client|shared|unknown|auto")
    audit.add_argument("--max-files", type=int, default=120, help="directory file cap (1-500)")

    modules = sub.add_parser("modules", help="19 starter Luau modules")
    modules.add_argument("action", choices=("list", "get"))
    modules.add_argument("name", nargs="?", default=None)

    skills = sub.add_parser("skills", help="17 playbook skills")
    skills.add_argument("action", choices=("list", "get"))
    skills.add_argument("id", nargs="?", default=None)

    return parser


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001 - older/embedded interpreters
        pass

    parser = build_parser()
    args = parser.parse_args(argv)
    command = args.command or "version"

    try:
        luau_audit, toolkit_data, skills_manager = _require_vendor()
    except Exception as exc:  # noqa: BLE001 - surfaced as a JSON failure
        return _fail(
            "VENDOR_MISSING",
            "cannot import the vendored ZeroScript toolkit: %s" % exc,
            "Run `node tools/sync-vendor.mjs` in the plugin folder to restore vendor/zeroscript-free.",
        )

    if command == "gates":
        return _cmd_gates(luau_audit)
    if command == "version":
        return _cmd_version(luau_audit)
    if command == "presets":
        return _cmd_presets(skills_manager)
    if command == "modules":
        return _cmd_modules(args.action, args.name, toolkit_data)
    if command == "skills":
        return _cmd_skills(args.action, args.id, skills_manager)

    if command == "audit":
        if args.stdin:
            result = _audit_stdin(luau_audit, args.context, args.filename)
            _emit(result)
            return 0 if result.get("ok") else 2
        if not args.path:
            return _fail(
                "AUDIT_TARGET_REQUIRED",
                "audit needs --path or --stdin",
                "Call zs_audit_luau with `path` (a file or folder) or `code` (inline source).",
            )
        result, failure = _audit_path(luau_audit, args.path, args.context, args.max_files)
        if failure is not None:
            return failure
        _emit(result)
        return 0 if result.get("ok") else 2

    return _fail(
        "UNKNOWN_COMMAND",
        "unknown command: %s" % command,
        "Use one of: gates, audit, modules, skills, presets, version.",
    )


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException:  # noqa: BLE001 - traceback belongs on stderr only
        traceback.print_exc(file=sys.stderr)
        _emit({
            "ok": False,
            "error": {
                "code": "KIT_INTERNAL",
                "message": "zs_kit crashed; see stderr for the traceback.",
                "fix": "Re-run with `py -3 python/zs_kit.py version` to reproduce, then run tools/sync-vendor.mjs.",
            },
        })
        sys.exit(1)
