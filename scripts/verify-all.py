#!/usr/bin/env python3
"""
Unified Binsight verification runner:
  1. Backend / CLI / MCP / Security / Async Worker tests (19 suites)
  2. Webview DOM / CSS / 5-tab init checks
  3. VSIX packaging & boundary verification (no src/cli/, samples/, scripts/, docs/)
  4. Standalone CLI/MCP tarball packaging & boundary verification (no src/vscode/, media/)
  5. End-to-end isolated cli-pkg.py install + live CLI & stdio MCP JSON-RPC smoke test
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent


def find_node_command() -> tuple[list[str], dict[str, str]]:
    """Find system node, falling back to VS Code embedded Electron Node if present."""
    env = os.environ.copy()
    node = shutil.which("node")
    if node:
        return [node], env
    for candidate in ("/snap/code/current/usr/share/code/code", "/usr/share/code/code"):
        if os.path.isfile(candidate):
            env["ELECTRON_RUN_AS_NODE"] = "1"
            return [candidate], env
    raise RuntimeError("Node.js runtime not found on PATH")


def run_step(title: str, cmd: list[str], env: dict[str, str] | None = None, input_text: str | None = None) -> str:
    print(f"\n==> {title}")
    proc = subprocess.run(
        cmd,
        cwd=str(ROOT_DIR),
        env=env or os.environ.copy(),
        input=input_text,
        text=True,
        capture_output=False if input_text is None else True,
        check=True,
    )
    return proc.stdout if input_text is not None else ""


def verify_vsix_archive(vsix_path: Path) -> None:
    with zipfile.ZipFile(vsix_path, "r") as zf:
        names = set(zf.namelist())
    assert "extension/src/vscode/extension.js" in names, "VSIX missing src/vscode/extension.js"
    assert "extension/src/vscode/schemaDiagnostics.js" in names, "VSIX missing src/vscode/schemaDiagnostics.js"
    assert "extension/src/core/codec.js" in names, "VSIX missing shared src/core/codec.js"
    assert "extension/src/core/rules.js" in names, "VSIX missing shared src/core/rules.js"
    assert "extension/src/core/traceAnalytics.js" in names, "VSIX missing src/core/traceAnalytics.js"
    assert "extension/src/core/protocolAnalytics.js" in names, "VSIX missing src/core/protocolAnalytics.js"
    assert "extension/src/core/schemaValidator.js" in names, "VSIX missing shared src/core/schemaValidator.js"
    assert "extension/schemas/binsight.schema.json" in names, "VSIX missing schemas/binsight.schema.json"
    assert "extension/schemas/binsight-regmap.schema.json" not in names, "VSIX must not contain removed binsight-regmap.schema.json"
    assert "extension/schemas/binsight-layout.schema.json" not in names, "VSIX must not contain removed binsight-layout.schema.json"
    assert "extension/media/styles/base.css" in names, "VSIX missing modular CSS media/styles/base.css"
    assert "extension/src/core/diagnose.js" not in names, "VSIX should not include CLI-only diagnose.js"
    forbidden = [n for n in names if n.startswith(("extension/src/cli/", "extension/samples/", "extension/scripts/", "extension/docs/"))]
    assert not forbidden, f"VSIX boundary violation: {forbidden[:5]}"
    print(f"   ✔ VSIX archive boundary verified ({len(names)} entries, zero src/cli/samples/scripts/docs)")


def verify_cli_tarball(tgz_path: Path) -> None:
    with tarfile.open(tgz_path, "r:gz") as tf:
        names = set(tf.getnames())
    assert "package/src/cli/cli.js" in names, "CLI tarball missing src/cli/cli.js"
    assert "package/src/core/codec.js" in names, "CLI tarball missing src/core/codec.js"
    assert "package/src/core/rules.js" in names, "CLI tarball missing src/core/rules.js"
    assert "package/src/core/traceAnalytics.js" in names, "CLI tarball missing src/core/traceAnalytics.js"
    assert "package/src/core/protocolAnalytics.js" in names, "CLI tarball missing src/core/protocolAnalytics.js"
    assert "package/src/core/schemaValidator.js" in names, "CLI tarball missing src/core/schemaValidator.js"
    assert "package/schemas/binsight.schema.json" in names, "CLI tarball missing schemas/binsight.schema.json"
    forbidden = [n for n in names if n.startswith(("package/src/vscode/", "package/media/", "package/samples/"))]
    assert not forbidden, f"CLI tarball boundary violation: {forbidden[:5]}"
    print(f"   ✔ CLI tarball boundary verified ({len(names)} entries, zero src/vscode/media/samples)")


def main() -> int:
    node_cmd, node_env = find_node_command()
    pkg = json.loads((ROOT_DIR / "package.json").read_text(encoding="utf-8"))
    version = pkg.get("version", "0.1.0")

    run_step("1/6 Backend, CLI, MCP, Security & Async Worker Tests", [*node_cmd, "scripts/test-analyzer.js"], node_env)
    run_step("2/6 Webview DOM / CSS / 5-Tab Initialization Tests", [*node_cmd, "scripts/test-webview.js"], node_env)
    run_step("3/6 Offline Schema Importer Tests (CSV, CMSIS-SVD, C Header)", [*node_cmd, "scripts/test-importer.js"], node_env)

    run_step("4/6 Package & Verify Offline VSIX", [sys.executable, "scripts/vsix.py", "package"])
    verify_vsix_archive(ROOT_DIR / f"binsight-{version}.vsix")

    run_step("5/6 Package & Verify Standalone CLI/MCP Tarball", [sys.executable, "scripts/cli-pkg.py", "package"])
    verify_cli_tarball(ROOT_DIR / f"binsight-cli-{version}.tgz")

    print("\n==> 6/6 End-to-End Isolated cli-pkg.py install & Live stdio MCP Smoke Test")
    with tempfile.TemporaryDirectory(prefix="binsight-verify-") as tmp:
        tmp_path = Path(tmp)
        prefix = tmp_path / "share"
        bin_dir = tmp_path / "bin"
        subprocess.run(
            [sys.executable, "scripts/cli-pkg.py", "install", "--prefix", str(prefix), "--bin-dir", str(bin_dir)],
            cwd=str(ROOT_DIR),
            check=True,
        )
        installed_cli = str(prefix / "src" / "cli" / "cli.js")
        assert (bin_dir / "binsight").exists() or (bin_dir / "binsight.cmd").exists(), "Missing binsight wrapper"
        assert not (bin_dir / "binsight-mcp").exists(), "Should only install single 'binsight' command"

        ver_out = subprocess.check_output([*node_cmd, installed_cli, "--version"], env=node_env, text=True).strip()
        assert ver_out == version, f"Expected CLI version {version}, got {ver_out}"

        read_out = subprocess.check_output(
            [*node_cmd, installed_cli, "read", str(ROOT_DIR / "samples" / "struct-telemetry.bin"), "--offset", "0", "--length", "4"],
            env=node_env,
            text=True,
        )
        assert json.loads(read_out)["ascii"] == "TELM"

        val_out = subprocess.check_output(
            [*node_cmd, installed_cli, "schemas", "validate", str(ROOT_DIR / "schemas"), "--strict"],
            env=node_env,
            text=True,
        )
        val_json = json.loads(val_out)
        assert val_json["valid"] is True and val_json["totalFiles"] == 4, f"Unexpected validate result: {val_json}"

        rpc_req = (
            '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n'
            '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n'
            '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"binsight_validate_schema","arguments":{"paths":["'
            + str(ROOT_DIR / "schemas").replace("\\", "\\\\")
            + '"],"strict":true}}}\n'
        )
        mcp_proc = subprocess.run(
            [*node_cmd, installed_cli, "mcp"],
            input=rpc_req,
            env=node_env,
            text=True,
            capture_output=True,
            check=True,
        )
        lines = [json.loads(line) for line in mcp_proc.stdout.strip().splitlines() if line.strip()]
        assert lines[0]["result"]["serverInfo"]["name"] == "binsight-mcp"
        assert len(lines[1]["result"]["tools"]) == 9
        mcp_val = json.loads(lines[2]["result"]["content"][0]["text"])
        assert mcp_val["valid"] is True and mcp_val["totalFiles"] == 4

        subprocess.run(
            [sys.executable, "scripts/cli-pkg.py", "uninstall", "--prefix", str(prefix), "--bin-dir", str(bin_dir)],
            cwd=str(ROOT_DIR),
            check=True,
        )
        assert not prefix.exists(), "Uninstall must remove install prefix"
        print("   ✔ Verified isolated CLI install, live CLI read, live 9-tool stdio MCP JSON-RPC & uninstall")

    print("\n✅ All Binsight verification gates passed!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
