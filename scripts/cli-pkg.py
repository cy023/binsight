#!/usr/bin/env python3
"""
Unified offline packager & installer for the standalone Binsight CLI & MCP Server.
Completely independent of VS Code and npm. Respects XDG directories on POSIX.

Usage:
  python3 scripts/cli-pkg.py package [--out <path>]
  python3 scripts/cli-pkg.py install [--prefix <dir>] [--bin-dir <dir>]
  python3 scripts/cli-pkg.py uninstall [--prefix <dir>] [--bin-dir <dir>]
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import stat
import sys
import tarfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent

# Pure Node.js directories — strictly excludes src/vscode/ and media/.
CLI_SRC_DIRS = ("src/core", "src/cli")
EXECUTABLE_SRC_RELS = {"src/cli/cli.js"}
VSCODE_IMPORT_RE = re.compile(r"""require\(\s*['"]vscode['"]\s*\)""")


def collect_cli_src_files(root_dir: Path = ROOT_DIR) -> list[str]:
    rels: list[str] = []
    for sub in CLI_SRC_DIRS:
        base = root_dir / sub
        if not base.is_dir():
            raise FileNotFoundError(f"Missing CLI source directory: {base}")
        for p in sorted(base.rglob("*.js")):
            rels.append(p.relative_to(root_dir).as_posix())
    return rels


def verify_vscode_free(root_dir: Path = ROOT_DIR) -> list[str]:
    rels = collect_cli_src_files(root_dir)
    if not rels:
        raise RuntimeError("No CLI/Core JS files found")
    for rel in rels:
        text = (root_dir / rel).read_text(encoding="utf-8")
        if VSCODE_IMPORT_RE.search(text):
            raise RuntimeError(f"VS Code isolation violation: {rel} imports 'vscode'")
    return rels


def build_standalone_package_json(root_pkg: dict) -> dict:
    return {
        "name": "binsight-cli",
        "version": root_pkg.get("version", "0.1.0"),
        "description": "Zero-dependency offline hardware register, struct, trace & protocol binary inspector CLI & MCP Server.",
        "license": root_pkg.get("license", "MIT"),
        "engines": {"node": ">=18.0.0"},
        "bin": {"binsight": "./src/cli/cli.js"},
        "files": ["src/core/", "src/cli/", "schemas/", "LICENSE", "README.md"],
        "keywords": root_pkg.get("keywords", []) + ["cli", "mcp"],
    }


def _add_bytes(tf: tarfile.TarFile, arcname: str, data: bytes, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mode = mode
    info.mtime = 0
    tf.addfile(info, io.BytesIO(data))


def package_cli(root_dir: Path = ROOT_DIR, out_path: Path | None = None) -> Path:
    src_rels = verify_vscode_free(root_dir)
    root_pkg = json.loads((root_dir / "package.json").read_text(encoding="utf-8"))
    version = root_pkg.get("version", "0.1.0")
    tarball_path = out_path or (root_dir / f"binsight-cli-{version}.tgz")

    standalone_pkg = build_standalone_package_json(root_pkg)
    pkg_bytes = (json.dumps(standalone_pkg, indent=2) + "\n").encode("utf-8")

    with tarfile.open(tarball_path, "w:gz") as tf:
        _add_bytes(tf, "package/package.json", pkg_bytes, mode=0o644)
        for meta_file in ("LICENSE", "README.md"):
            p = root_dir / meta_file
            if p.is_file():
                _add_bytes(tf, f"package/{meta_file}", p.read_bytes(), mode=0o644)
        for rel in src_rels:
            p = root_dir / rel
            mode = 0o755 if rel in EXECUTABLE_SRC_RELS else 0o644
            _add_bytes(tf, f"package/{rel}", p.read_bytes(), mode=mode)
        schemas_dir = root_dir / "schemas"
        if schemas_dir.is_dir():
            for p in sorted(schemas_dir.rglob("*")):
                if p.is_file():
                    rel = p.relative_to(root_dir).as_posix()
                    _add_bytes(tf, f"package/{rel}", p.read_bytes(), mode=0o644)

    size_kb = tarball_path.stat().st_size / 1024.0
    print(f"Successfully packaged standalone CLI/MCP tarball: {tarball_path} ({size_kb:.1f} KB)")
    print(f"Offline npm install: npm install -g {tarball_path}")
    return tarball_path


def default_install_paths() -> tuple[Path, Path, Path]:
    if sys.platform == "win32":
        local_app = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        roaming_app = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
        return local_app / "binsight", local_app / "binsight" / "bin", roaming_app / "binsight" / "schemas"

    xdg_data = Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local" / "share"))
    xdg_config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    return xdg_data / "binsight", Path.home() / ".local" / "bin", xdg_config / "binsight" / "schemas"


def write_executable_wrapper(bin_path: Path, target_js: Path) -> None:
    bin_path.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        cmd_path = bin_path.with_suffix(".cmd")
        cmd_path.write_text(f'@echo off\r\nnode "{target_js}" %*\r\n', encoding="utf-8")
        return

    bin_path.write_text(f'#!/usr/bin/env sh\nexec node "{target_js}" "$@"\n', encoding="utf-8")
    bin_path.chmod(bin_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def install_cli(prefix: Path, bin_dir: Path, user_schema_dir: Path) -> None:
    src_rels = verify_vscode_free(ROOT_DIR)
    root_pkg = json.loads((ROOT_DIR / "package.json").read_text(encoding="utf-8"))
    standalone_pkg = build_standalone_package_json(root_pkg)

    for sub in ("src", "schemas"):
        target = prefix / sub
        if target.exists():
            shutil.rmtree(target)
        target.mkdir(parents=True, exist_ok=True)

    (prefix / "package.json").write_text(json.dumps(standalone_pkg, indent=2) + "\n", encoding="utf-8")
    for meta_file in ("LICENSE", "README.md"):
        src_meta = ROOT_DIR / meta_file
        if src_meta.is_file():
            shutil.copy2(src_meta, prefix / meta_file)

    for rel in src_rels:
        dst = prefix / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT_DIR / rel, dst)
        if rel in EXECUTABLE_SRC_RELS and sys.platform != "win32":
            dst.chmod(dst.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    shutil.copytree(ROOT_DIR / "schemas", prefix / "schemas", dirs_exist_ok=True)
    write_executable_wrapper(bin_dir / "binsight", prefix / "src" / "cli" / "cli.js")
    user_schema_dir.mkdir(parents=True, exist_ok=True)

    print("-" * 64)
    print("Installed standalone Binsight CLI & MCP (VS Code independent):")
    print(f"  Install Dir     : {prefix}")
    print(f"  Command         : {bin_dir / 'binsight'}")
    print(f"  User Schemas Dir: {user_schema_dir}")
    print("")
    print("MCP Client configuration (stable across upgrades):")
    print('  { "mcpServers": { "binsight": { "command": "binsight", "args": ["mcp"] } } }')
    print("-" * 64)


def uninstall_cli(prefix: Path, bin_dir: Path) -> None:
    if prefix.exists():
        shutil.rmtree(prefix)
    target = (bin_dir / "binsight").with_suffix(".cmd") if sys.platform == "win32" else (bin_dir / "binsight")
    if target.exists() or target.is_symlink():
        target.unlink()
    print(f"Uninstalled Binsight CLI/MCP from {prefix} and {bin_dir}")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    default_prefix, default_bin, default_schemas = default_install_paths()
    parser = argparse.ArgumentParser(description="Package or install standalone Binsight CLI & MCP Server offline.")
    sub = parser.add_subparsers(dest="command", required=True)

    pkg_p = sub.add_parser("package", help="Build offline npm tarball binsight-cli-<version>.tgz")
    pkg_p.add_argument("--out", type=Path, default=None, help="Output .tgz path")

    for name, help_text in (
        ("install", "Install standalone CLI/MCP to XDG prefix (no VS Code/npm required)"),
        ("uninstall", "Remove installed CLI/MCP files and wrapper (keeps user schemas)"),
    ):
        p = sub.add_parser(name, help=help_text)
        p.add_argument("--prefix", type=Path, default=default_prefix, help=f"Install data directory (default: {default_prefix})")
        p.add_argument("--bin-dir", type=Path, default=default_bin, help=f"Executable bin directory (default: {default_bin})")

    args = parser.parse_args()
    if args.command == "package":
        package_cli(ROOT_DIR, args.out)
    elif args.command == "install":
        install_cli(args.prefix, args.bin_dir, default_schemas)
    elif args.command == "uninstall":
        uninstall_cli(args.prefix, args.bin_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
