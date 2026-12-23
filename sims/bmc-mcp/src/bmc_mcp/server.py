"""MCP server (stdio) implementing the PulseOS simulation tool contract ``pulseos.sim/1`` with BMCTool.

Tools: ``engine_info``, ``list_phantoms``, ``simulate``. ``simulate`` takes the ``.seq`` text and the
parameter set (``params``: pulseq-cest YAML text per tissue; the voxel uses ``*`` or its only entry), writes the Z-spectrum to ``<out>/<resultKey>/`` and returns
only metadata; it reports ``notifications/progress`` once per measured offset when the caller
passes a progress token, and stops between offsets when the caller cancels.

Configuration (flags or environment): ``--out``/``BMC_OUT`` result directory, ``--phantoms``/
``BMC_PHANTOMS`` directory of the prepared ``brainweb-3d`` phantom (``bmc-mcp prepare-phantoms``). ``--device`` is
accepted for launcher compatibility; the engine runs on the CPU.

stdout carries the MCP stream only: at startup the original stdout descriptor is kept for MCP and
descriptor 1 is pointed at stderr, so prints from BMCTool or pypulseq cannot corrupt it.
"""
from __future__ import annotations

import argparse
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


def _isolate_stdout() -> int:
    """Return a private descriptor for the MCP stream and redirect fd 1 (and sys.stdout) to stderr."""
    sys.stdout.flush()
    mcp_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return mcp_fd


def voxel_yaml(params: dict[str, Any] | None) -> str:
    """The YAML text of the voxel: the ``*`` entry, or the only entry of the set."""
    if not params:
        raise ToolError("the bmc engine needs a parameter set: a pulseq-cest sim-library YAML (water_pool, mt_pool, cest_pool, b0)")
    tissues = params.get("tissues")
    if not isinstance(tissues, dict) or not tissues:
        raise ToolError("params.tissues must name at least one entry")
    entry = tissues.get("*") if "*" in tissues else next(iter(tissues.values())) if len(tissues) == 1 else None
    if entry is None:
        raise ToolError(f'the bmc engine simulates one voxel, but parameter set "{params.get("set")}" names several tissues '
                        f'({", ".join(sorted(tissues))}); choose a single-entry set such as {next(iter(tissues.values())).get("id")}')
    if not isinstance(entry, dict) or not isinstance(entry.get("yaml"), str) or not entry["yaml"]:
        raise ToolError("each params.tissues entry needs its yaml text")
    return entry["yaml"]


def tissue_yaml(params: dict[str, Any] | None, tissues: list[str]) -> dict[str, str]:
    """The YAML text per tissue of a brain phantom: the tissue's own entry, else ``*``."""
    if not params or not isinstance(params.get("tissues"), dict):
        raise ToolError("the bmc engine needs a parameter set with an entry per tissue (or *) for this phantom")
    entries = params["tissues"]
    missing = [t for t in tissues if t not in entries and "*" not in entries]
    if missing:
        raise ToolError(f'parameter set "{params.get("set")}" has no entry for tissue(s) {", ".join(missing)}')
    found = {t: (entries.get(t) or entries.get("*")) for t in tissues}
    if not all(isinstance(e, dict) and isinstance(e.get("yaml"), str) and e["yaml"] for e in found.values()):
        raise ToolError("each params.tissues entry needs its yaml text")
    return {t: e["yaml"] for t, e in found.items()}


def build_server(out: Path, phantom_dir: Path | None = None):
    import anyio

    from .phantoms import VOXEL, PhantomLibrary
    from .simulate import Cancelled, SimulationError, params_hash, simulate, simulate_tissues, write_result
    from .slab import SETTINGS_KEYS, SliceError, SlicePrescription, write_scout

    library = PhantomLibrary(phantom_dir)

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

    @mcp.tool(description="Phantoms this engine can simulate: one voxel defined by the parameter set, and the 3D BrainWeb head when prepared.")
    def list_phantoms() -> dict[str, Any]:
        return {"phantoms": library.all()}

    @mcp.tool(name="phantom_scout", description="Store a T1-weighted scout of a 3D phantom (scout.f32, [nz, ny, nx], peak 1) under resultKey to plan slices on, "
              "and return the default slice position per orientation (the middle of the brain). Part of pulseos.sim/1, optional.")
    def phantom_scout(phantom: str, resultKey: str) -> dict[str, Any]:
        if not KEY_RE.match(resultKey):
            raise ToolError("resultKey must be 64 lowercase hex digits")
        brain = library.brain(phantom)
        if brain is None:
            raise ToolError(f'phantom "{phantom}" has no volume to plan on' if phantom == VOXEL["id"] else f'unknown phantom "{phantom}"')
        info_ = brain.info()
        meta = {"protocol": PROTOCOL, "engine": info(), "phantom": info_, "centres": brain.centres()}
        parts = write_scout(out, resultKey, brain.scout(), meta)
        return {"resultKey": resultKey, "parts": parts, "phantomHash": info_["hash"], "centres": meta["centres"]}

    @mcp.tool(name="simulate", description="Simulate a pulseq-cest .seq file with a pulseq-cest parameter-set YAML (Bloch-McConnell). "
              "The Z-spectrum is written to the result directory under resultKey; the reply carries metadata only. "
              "On the brain phantom a 2D sequence is simulated on one slice or a stack of slices (settings slice, orientation, fov, offset, slices, spacing), a 3D sequence on the whole volume.")
    async def simulate_tool(seqText: str, seqHash: str, phantom: str, resultKey: str, ctx: Context,
                            params: dict[str, Any] | None = None, settings: dict[str, Any] | None = None) -> dict[str, Any]:
        if not KEY_RE.match(resultKey):
            raise ToolError("resultKey must be 64 lowercase hex digits")
        brain = library.brain(phantom) if phantom != VOXEL["id"] else None
        if phantom != VOXEL["id"] and brain is None:
            raise ToolError(f'unknown phantom "{phantom}"; phantoms: {", ".join(p["id"] for p in library.all())}')
        unknown = sorted(set(settings or {}) - set(SETTINGS_KEYS))
        if unknown:
            raise ToolError(f"unknown settings: {', '.join(unknown)}; the bmc engine takes its options from the parameter set "
                            f"and, for a 2D sequence on the brain phantom, the slice ({', '.join(SETTINGS_KEYS)})")
        if settings and brain is None and SlicePrescription.given(settings):
            raise ToolError(f"{', '.join(k for k in SETTINGS_KEYS if settings.get(k) is not None)}: the voxel phantom has no slice to choose")
        try:
            prescription = SlicePrescription.parse(settings) if settings and SlicePrescription.given(settings) else None
        except SliceError as error:
            raise ToolError(str(error)) from error
        if brain is None:
            params_yaml = voxel_yaml(params)
            phantom_info = VOXEL
        else:
            entries = tissue_yaml(params, brain.names)
            params_yaml = "\n---\n".join(entries[t] for t in brain.names)
            phantom_info = brain.info()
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
                result = simulate(seqText, params_yaml, progress) if brain is None else simulate_tissues(seqText, entries, brain.tissues, brain.fov, prescription, progress)
                result.timing["totalMs"] = (time.perf_counter() - started) * 1e3
                reply = {"resultKey": resultKey, "kind": "spectrum", "spectrum": result.stats, "timing": result.timing,
                         "warnings": result.warnings, "device": "cpu", "phantomHash": phantom_info["hash"],
                         "paramsHash": params_hash(params_yaml), **({"slice": result.slice} if result.slice else {})}
                meta = {"protocol": PROTOCOL, "engine": info(), "phantom": phantom_info, "seqHash": seqHash, **reply}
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
    prep = sub.add_parser("prepare-phantoms", help="download BrainWeb and store the 3D brain phantom")
    for p in (parser, serve, prep):
        p.add_argument("--out", default=os.environ.get("BMC_OUT"))
        p.add_argument("--device", default="cpu", help="auto or cpu; the engine has no GPU path")
        p.add_argument("--phantoms", default=os.environ.get("BMC_PHANTOMS", str(Path.home() / ".cache/bmc-mcp/phantoms")))
    args = parser.parse_args(argv)
    if args.command == "prepare-phantoms":
        from .phantoms import prepare_brainweb_3d

        print(prepare_brainweb_3d(Path(args.phantoms)))
        return
    if not args.out:
        parser.error("--out (or BMC_OUT) is required")
    if args.device not in ("auto", "cpu"):
        raise SystemExit(f'bmc-mcp: device "{args.device}" is not supported; the engine runs on the CPU')
    mcp_fd = _isolate_stdout()
    server = build_server(Path(args.out), Path(args.phantoms))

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
