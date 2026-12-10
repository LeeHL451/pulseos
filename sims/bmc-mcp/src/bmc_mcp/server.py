"""MCP server (stdio) implementing the PulseOS simulation tool contract ``pulseos.sim/1`` with BMCTool.

Tools: ``engine_info``, ``list_phantoms``, ``simulate``. ``simulate`` takes the ``.seq`` text and a
pulseq-cest parameter-set YAML inline, writes the Z-spectrum to ``<out>/<resultKey>/`` and returns
only metadata; it reports ``notifications/progress`` once per measured offset when the caller
passes a progress token, and stops between offsets when the caller cancels.

Configuration (flags or environment): ``--out``/``BMC_OUT`` result directory. ``--device`` is
accepted for launcher compatibility; the engine runs on the CPU.

stdout carries the MCP stream only: at startup the original stdout descriptor is kept for MCP and
descriptor 1 is pointed at stderr, so prints from BMCTool or pypulseq cannot corrupt it.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import sys
import threading
import time
from importlib.metadata import version
from pathlib import Path
from typing import Any

from mcp.server.fastmcp import Context, FastMCP
from mcp.server.fastmcp.exceptions import ToolError

PROTOCOL = "pulseos.sim/1"
KEY_RE = re.compile(r"^[0-9a-f]{64}$")
# The engine simulates one voxel; the tissue is the parameter set, so there is one phantom.
VOXEL = {
    "id": "voxel",
    "title": "Single voxel",
    "description": "One voxel whose pools (water, MT, CEST) come from the parameter set.",
    "dims": [1, 1, 1],
    "fov": [0.0, 0.0, 0.0],
    "tissues": [],
    "hash": "sha256:" + hashlib.sha256(b"bmc-mcp voxel 1").hexdigest(),
}


def _isolate_stdout() -> int:
    """Return a private descriptor for the MCP stream and redirect fd 1 (and sys.stdout) to stderr."""
    sys.stdout.flush()
    mcp_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return mcp_fd


def build_server(out: Path):
    import anyio

    from .simulate import Cancelled, SimulationError, params_hash, simulate, write_result

    lock = threading.Lock()
    mcp = FastMCP("bmc-mcp", instructions="PulseOS simulation engine (BMCTool, Bloch-McConnell). Tool contract pulseos.sim/1.")

    def info() -> dict[str, Any]:
        return {
            "protocol": PROTOCOL,
            "engine": "bmc",
            "title": "BMCTool (Bloch-McConnell)",
            "version": version("bmc-mcp"),
            # Part of the result cache key, so it names this server too: a change here to how the
            # spectrum is normalised or summarised must not be answered from older stored results.
            "engineVersion": f"{version('BMCTool')}+bmc-mcp.{version('bmc-mcp')}",
            "bmctoolVersion": version("BMCTool"),
            "pypulseqVersion": version("pypulseq"),
            "device": "cpu",
            "gpu": None,
            "license": "MIT",
            "dependencyLicenses": {"BMCTool": "MIT", "pypulseq": "MIT"},
            "source": "https://github.com/mikecjz/pulseos/tree/main/sims/bmc-mcp",
        }

    @mcp.tool(description="Engine name, versions, compute device and licenses.")
    def engine_info() -> dict[str, Any]:
        return info()

    @mcp.tool(description="Phantoms this engine can simulate: one voxel, defined by the parameter set.")
    def list_phantoms() -> dict[str, Any]:
        return {"phantoms": [VOXEL]}

    @mcp.tool(name="simulate", description="Simulate a pulseq-cest .seq file with a pulseq-cest parameter-set YAML (Bloch-McConnell). "
              "The Z-spectrum is written to the result directory under resultKey; the reply carries metadata only.")
    async def simulate_tool(seqText: str, seqHash: str, phantom: str, resultKey: str, ctx: Context,
                            paramsYaml: str | None = None, settings: dict[str, Any] | None = None) -> dict[str, Any]:
        if not KEY_RE.match(resultKey):
            raise ToolError("resultKey must be 64 lowercase hex digits")
        if phantom != VOXEL["id"]:
            raise ToolError(f'unknown phantom "{phantom}"; the bmc engine has one phantom: {VOXEL["id"]}')
        if settings:
            raise ToolError(f"unknown settings: {', '.join(sorted(settings))}; the bmc engine takes its options from the parameter set")
        if not paramsYaml:
            raise ToolError("the bmc engine needs a parameter set: a pulseq-cest sim-library YAML (water_pool, mt_pool, cest_pool, b0)")
        cancel = threading.Event()

        def progress(done: int, total: int) -> None:
            if cancel.is_set():
                raise Cancelled()
            try:
                anyio.from_thread.run(ctx.report_progress, done, total, f"offset {done}/{total}")
            except Exception:  # noqa: BLE001 - progress is best effort (the call may be gone)
                pass

        def work():
            with lock:
                if cancel.is_set():
                    raise Cancelled()
                started = time.perf_counter()
                result = simulate(seqText, paramsYaml, progress)
                result.timing["totalMs"] = (time.perf_counter() - started) * 1e3
                reply = {"resultKey": resultKey, "kind": "spectrum", "spectrum": result.stats, "timing": result.timing,
                         "warnings": result.warnings, "device": "cpu", "phantomHash": VOXEL["hash"],
                         "paramsHash": params_hash(paramsYaml)}
                meta = {"protocol": PROTOCOL, "engine": info(), "phantom": VOXEL, "seqHash": seqHash, **reply}
                return {**reply, "parts": write_result(out, resultKey, result, meta)}

        try:
            return await anyio.to_thread.run_sync(work, abandon_on_cancel=True)
        except anyio.get_cancelled_exc_class():
            cancel.set()
            raise
        except Cancelled as error:
            raise ToolError("the simulation was cancelled") from error
        except SimulationError as error:
            raise ToolError(str(error)) from error
        except Exception as error:  # noqa: BLE001 - reported as an engine failure (pulseos.sim/1 prefix)
            raise ToolError(f"engine error: {type(error).__name__}: {error}") from error

    return mcp


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="bmc-mcp", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command")
    serve = sub.add_parser("serve", help="run the MCP server on stdio (default)")
    for p in (parser, serve):
        p.add_argument("--out", default=os.environ.get("BMC_OUT"))
        p.add_argument("--device", default="cpu", help="auto or cpu; the engine has no GPU path")
    args = parser.parse_args(argv)
    if not args.out:
        parser.error("--out (or BMC_OUT) is required")
    if args.device not in ("auto", "cpu"):
        raise SystemExit(f'bmc-mcp: device "{args.device}" is not supported; the engine runs on the CPU')
    mcp_fd = _isolate_stdout()
    server = build_server(Path(args.out))

    import anyio
    from mcp.server.stdio import stdio_server

    async def run() -> None:
        stdout = anyio.wrap_file(os.fdopen(mcp_fd, "w", encoding="utf-8", newline="\n", buffering=1))
        async with stdio_server(stdout=stdout) as (read, write):
            low = server._mcp_server
            await low.run(read, write, low.create_initialization_options())

    anyio.run(run)


if __name__ == "__main__":
    main()
