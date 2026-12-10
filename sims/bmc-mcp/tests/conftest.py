"""Shared fixtures: a small CEST sequence written with pypulseq and a parameter set, both made here.

Nothing is copied from pulseq-cest-library (it has no license); ``scripts/validate_upstream.py``
fetches upstream files at a pinned commit instead.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

import numpy as np
import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

GAMMA_HZ_PER_UT = 42.5764
B0 = 3.0
OFFSETS = [-300.0, *np.arange(-4, 4.25, 0.5).tolist()]

PARAMS = """\
water_pool: {f: 1.0, t1: 1.3, t2: 0.075}
mt_pool: {f: 0.05, t1: 1.3, t2: 1.0e-5, k: 23, dw: 0, lineshape: Lorentzian}
cest_pool:
  amide: {f: 0.002, t1: 1.3, t2: 0.1, k: 30, dw: 3.5}
b0: 3
gamma: 267.5153
b0_inhom: 0.0
rel_b1: 1
scale: 1
reset_init_mag: true
max_pulse_samples: 200
"""
PARAMS_NO_AMIDE = PARAMS.replace("cest_pool:\n  amide: {f: 0.002, t1: 1.3, t2: 0.1, k: 30, dw: 3.5}\n", "")


def cest_seq(path: Path, offsets: list[float] = OFFSETS, b1_ut: float = 1.0, tsat: float = 0.5, trec: float = 1.0) -> str:
    """Write a block-pulse CEST preparation: per offset a recovery delay, saturation, spoiler and one readout."""
    import pypulseq as pp

    system = pp.Opts(max_grad=40, grad_unit="mT/m", max_slew=130, slew_unit="T/m/s", rf_ringdown_time=0, rf_dead_time=0)
    seq = pp.Sequence(system)
    rf = pp.make_block_pulse(flip_angle=2 * np.pi * b1_ut * GAMMA_HZ_PER_UT * tsat, duration=tsat, system=system)
    spoiler = pp.make_trapezoid(channel="z", amplitude=0.8 * system.max_grad, duration=4.5e-3, rise_time=1e-3, system=system)
    adc = pp.make_adc(num_samples=1, duration=1e-3, system=system)
    for ppm in offsets:
        seq.add_block(pp.make_delay(trec))
        rf.freq_offset = ppm * GAMMA_HZ_PER_UT * B0
        seq.add_block(rf)
        seq.add_block(spoiler)
        seq.add_block(adc)
    seq.set_definition("offsets_ppm", offsets)
    seq.set_definition("M0_offset", offsets[0])
    seq.set_definition("B0", B0)
    seq.write(str(path))
    return path.read_text()


@pytest.fixture(scope="session")
def seq_text(tmp_path_factory: pytest.TempPathFactory) -> str:
    return cest_seq(tmp_path_factory.mktemp("seq") / "cest.seq")


def key(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


async def session(out: Path, body, phantoms: Path | None = None):
    # Without a phantom directory the server must not pick up a brain prepared on this machine.
    phantoms = phantoms or out / "no-phantoms"
    params = StdioServerParameters(command=sys.executable, args=["-m", "bmc_mcp.server", "--out", str(out), "--phantoms", str(phantoms)])
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as client:
            await client.initialize()
            return await body(client)


def voxel_params(yaml_text: str, tissue: str = "*") -> dict:
    """``params`` as the host sends it: one entry for the voxel."""
    import hashlib
    return {"set": "test", "hash": "sha256:" + hashlib.sha256(yaml_text.encode()).hexdigest(), "tissues": {tissue: {"id": "test", "yaml": yaml_text}}}


def small_brain(directory: Path) -> Path:
    """A 6 x 6 x 2 stand-in for the prepared BrainWeb head: wm in the middle, gm around it, the rest csf."""
    directory.mkdir(parents=True, exist_ok=True)
    x, y = np.meshgrid(np.arange(6) - 2.5, np.arange(6) - 2.5, indexing="ij")
    r = np.hypot(x, y)
    shells = {"wm": r < 1.5, "gm": (r >= 1.5) & (r < 2.5), "csf": r >= 2.5}
    maps = {f"tissue_{name}": np.repeat(mask[..., None], 2, axis=2).astype(np.float32) for name, mask in shells.items()}
    maps["tissue_vessels"] = np.zeros((6, 6, 2), np.float32)
    maps["tissue_fat"] = np.zeros((6, 6, 2), np.float32)
    np.savez_compressed(directory / "brainweb-3d.npz", FOV=np.array([0.012, 0.012, 0.004], np.float32), **maps)
    return directory
