"""Validate the engine against pulseq-cest-library: simulate an upstream seq-library case with an
upstream parameter set through the MCP server and compare with the reference M_z stored upstream.

    uv run --project sims/bmc-mcp python sims/bmc-mcp/scripts/validate_upstream.py [--plot z.png]

The upstream files are fetched at a pinned commit into a temporary directory and never stored in
this repository (pulseq-cest-library has no license). Exits non-zero when the largest difference
exceeds ``--tolerance``.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
import urllib.request
from pathlib import Path

import anyio
import numpy as np
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

COMMIT = "a25c1dec8c51a9bd16127237785b1f725f9ab3e0"
RAW = f"https://raw.githubusercontent.com/kherz/pulseq-cest-library/{COMMIT}"
CASE = "APTw_3T_000_2uT_1block_2s_braintumor"
PARAMS = "WM_3T_default_7pool_bmsim.yaml"


def fetch(path: str) -> str:
    with urllib.request.urlopen(f"{RAW}/{path}", timeout=60) as response:  # noqa: S310 - fixed https URL
        return response.read().decode()


def voxel_params(params_yaml: str) -> dict:
    return {"set": "upstream", "hash": "sha256:" + hashlib.sha256(params_yaml.encode()).hexdigest(), "tissues": {"*": {"id": "upstream", "yaml": params_yaml}}}


async def simulate(out: Path, seq_text: str, params_yaml: str) -> dict:
    key = hashlib.sha256((seq_text + params_yaml).encode()).hexdigest()
    server = StdioServerParameters(command=sys.executable, args=["-m", "bmc_mcp.server", "--out", str(out)])
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as client:
            await client.initialize()
            result = await client.call_tool("simulate", {"seqText": seq_text, "seqHash": "sha256:upstream", "phantom": "voxel",
                                                         "resultKey": key, "params": voxel_params(params_yaml)})
            if result.isError:
                raise SystemExit(result.content[0].text)
            return result.structuredContent


def validate(case: str = CASE, params: str = PARAMS, plot: Path | None = None) -> dict:
    seq_text = fetch(f"seq-library/{case}/{case}.seq")
    params_yaml = fetch(f"sim-library/{params}")
    reference = np.array(fetch(f"seq-library/{case}/M_z_{case}.seq.txt").split(), dtype=float)
    with tempfile.TemporaryDirectory(prefix="bmc-validate-") as scratch:
        reply = anyio.run(simulate, Path(scratch), seq_text, params_yaml)
        part = reply["parts"]["spectrum"]
        offsets, z, asym = np.fromfile(Path(scratch) / reply["resultKey"] / part["file"], "<f4").reshape(part["shape"]).astype(float)
    # The upstream file holds raw M_z per measurement in sequence order; this case measures M0 first.
    if reply["spectrum"]["m0Scans"] != 1 or len(reference) != len(z) + 1:
        raise SystemExit(f"unexpected layout: {len(reference)} reference values, {len(z)} offsets, {reply['spectrum']['m0Scans']} M0 scans")
    reference_z = reference[1:] / reference[0]
    difference = np.abs(z - reference_z)
    report = {"case": case, "params": params, "commit": COMMIT, "offsets": len(z), "maxAbsDifference": float(difference.max()),
              "m0": {"engine": reply["spectrum"]["m0"], "reference": float(reference[0])},
              "spectrum": reply["spectrum"], "timing": reply["timing"]}
    if plot is not None:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        figure, (top, bottom) = plt.subplots(2, 1, figsize=(7, 6.5), sharex=True, height_ratios=[3, 1.4])
        top.plot(offsets, reference_z, "-", color="#9aa4b2", linewidth=4, label="pulseq-cest-library reference (M_z / M0)")
        top.plot(offsets, z, "o-", color="#d0219c", markersize=3.5, linewidth=1, label="PulseOS bmc engine (BMCTool)")
        measured = ~np.isnan(asym)
        top.plot(offsets[measured], asym[measured], "s-", color="#2563eb", markersize=3, linewidth=1, label="MTRasym (bmc engine)")
        top.set_ylabel("Z = Mz / M0")
        top.set_title(f"{case}\n{params}", fontsize=10)
        top.legend(fontsize=8)
        top.grid(alpha=0.3)
        bottom.semilogy(offsets, np.maximum(difference, 1e-12), ".-", color="#475569")
        bottom.set_ylabel("|difference|")
        bottom.set_xlabel("offset [ppm]")
        bottom.grid(alpha=0.3)
        bottom.invert_xaxis()
        figure.tight_layout()
        figure.savefig(plot, dpi=150)
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--case", default=CASE)
    parser.add_argument("--params", default=PARAMS)
    parser.add_argument("--plot", type=Path)
    parser.add_argument("--tolerance", type=float, default=1e-5)
    args = parser.parse_args()
    report = validate(args.case, args.params, args.plot)
    print(json.dumps(report, indent=2))
    if report["maxAbsDifference"] > args.tolerance:
        raise SystemExit(f"largest difference {report['maxAbsDifference']:.3g} exceeds {args.tolerance:g}")


if __name__ == "__main__":
    main()
