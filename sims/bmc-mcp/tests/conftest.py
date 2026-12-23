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


def readout_seq(path: Path, offsets: list[float] = (-300.0, -2.0, 0.0, 3.5), kz: list[int] | None = None, slices: int = 1, nx: int = 16,
                arbitrary_blip: bool = False, single_shot_kz: bool = False, z_spoiler_after_adc: bool = False) -> str:
    """The CEST preparation of :func:`cest_seq` followed per offset by a slice-selective excitation and a gradient-echo readout.

    ``kz`` lists the kz phase-encode step of each offset (a z blip before the readout; none when omitted, a 2D sequence);
    ``arbitrary_blip`` writes the z blip as an arbitrary gradient instead of a trapezoid;
    ``slices`` > 1 excites that many slices per offset by shifting the RF frequency and reads each out, as multi-slice 2D does;
    ``single_shot_kz`` blips kz twice inside the one ADC of each offset (single-shot 3D: the same z moment at every ADC);
    ``z_spoiler_after_adc`` puts a z spoiler in the readout block after the ADC has stopped sampling (still 2D).
    """
    import pypulseq as pp

    system = pp.Opts(max_grad=40, grad_unit="mT/m", max_slew=130, slew_unit="T/m/s", rf_ringdown_time=0, rf_dead_time=0)
    seq = pp.Sequence(system)
    sat = pp.make_block_pulse(flip_angle=2 * np.pi * 1.0 * GAMMA_HZ_PER_UT * 0.1, duration=0.1, system=system)
    spoiler = pp.make_trapezoid(channel="z", amplitude=0.8 * system.max_grad, duration=4.5e-3, rise_time=1e-3, system=system)
    rf, gz, gz_reph = pp.make_sinc_pulse(flip_angle=np.radians(10), duration=1e-3, slice_thickness=5e-3, apodization=0.5,
                                         time_bw_product=4, system=system, return_gz=True)
    gx = pp.make_trapezoid(channel="x", flat_area=nx / 0.2, flat_time=2e-3, system=system)
    adc = pp.make_adc(num_samples=nx, duration=gx.flat_time, delay=gx.rise_time, system=system)
    pre = pp.make_trapezoid(channel="x", area=-gx.area / 2, duration=1e-3, system=system)
    for i, ppm in enumerate(offsets):
        seq.add_block(pp.make_delay(0.2))
        sat.freq_offset = ppm * GAMMA_HZ_PER_UT * B0
        seq.add_block(sat)
        seq.add_block(spoiler)
        for s in range(slices):
            rf.freq_offset = gz.amplitude * 5e-3 * (s - (slices - 1) / 2) * 2
            seq.add_block(rf, gz)
            seq.add_block(gz_reph, pre)
            if kz is not None:
                area = kz[i] * 100.0
                blip = (pp.make_extended_trapezoid_area(channel="z", grad_start=0, grad_end=0, area=area, system=system)[0] if arbitrary_blip
                        else pp.make_trapezoid(channel="z", area=area, duration=1e-3, system=system))
                seq.add_block(blip)
            if single_shot_kz:
                # Two 0.2 ms kz blips of 20 1/m at 0.6 and 1.4 ms, inside the 2 ms the ADC samples.
                start, top = gx.rise_time + 0.5e-3, 1e5
                times = np.array([0.0, start, start + 1e-4, start + 2e-4, start + 3e-4, start + 8e-4, start + 9e-4, start + 1e-3, start + 1.1e-3])
                blips = pp.make_extended_trapezoid(channel="z", amplitudes=np.array([0, 0, top, top, 0, 0, top, top, 0]), times=times, system=system)
                seq.add_block(gx, adc, blips)
            elif z_spoiler_after_adc:
                after = pp.make_trapezoid(channel="z", area=200.0, duration=1e-3, delay=gx.rise_time + gx.flat_time + gx.fall_time, system=system)
                seq.add_block(gx, adc, after)
            else:
                seq.add_block(gx, adc)
    seq.set_definition("offsets_ppm", list(offsets) if slices == 1 else [o for o in offsets for _ in range(slices)])
    seq.set_definition("M0_offset", offsets[0])
    seq.set_definition("B0", B0)
    seq.write(str(path))
    return path.read_text()


def layered_brain(directory: Path) -> Path:
    """An 8 x 6 x 6 voxel brain of 2 mm voxels (fov 16 x 12 x 12 mm): wm in z planes 0-2, gm in plane 3, csf elsewhere, and csf all round."""
    directory.mkdir(parents=True, exist_ok=True)
    shape = (8, 6, 6)
    wm, gm = np.zeros(shape, np.float32), np.zeros(shape, np.float32)
    wm[1:7, 1:5, 0:3] = 1
    gm[1:7, 1:5, 3] = 1
    csf = (1 - wm - gm).astype(np.float32)
    maps = {"tissue_wm": wm, "tissue_gm": gm, "tissue_csf": csf, "tissue_vessels": np.zeros(shape, np.float32), "tissue_fat": np.zeros(shape, np.float32)}
    np.savez_compressed(directory / "brainweb-3d.npz", FOV=np.array([0.016, 0.012, 0.012], np.float32), **maps)
    return directory
