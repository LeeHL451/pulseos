"""Regenerate the small .seq fixtures the unsupported-sequence tests read.

From the repository root::

    uv run --project python python sims/mrzero-mcp/tests/data/make_fixtures.py

Needs pypulseq (the ``python`` project), not the engine's environment.
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
import pypulseq as pp

HERE = Path(__file__).parent
ROOT = HERE.parents[3]
SYSTEM = pp.Opts(max_grad=32, grad_unit="mT/m", max_slew=130, slew_unit="T/m/s", rf_ringdown_time=20e-6, rf_dead_time=100e-6, adc_dead_time=10e-6)
FOV, N = 0.2, 16


def gre2d_recipe(name: str, **params: float) -> None:
    """The bundled gre2d recipe with other parameters."""
    request = {"recipe": {"bundled": "gre2d"}, "params": {"Nx": N, "Ny": N, "FOV": FOV, **params}, "seqPath": str(HERE / name)}
    done = subprocess.run([sys.executable, "-m", "pulseos_seq.run"], input=json.dumps(request), text=True, capture_output=True, cwd=ROOT / "python", check=True)
    assert json.loads(done.stdout)["ok"], done.stdout


def spoiled_gre(name: str, lines: list[tuple[float, float, float]]) -> None:
    """One excitation and readout per ``(angle, ky area, kz area)``; the readout runs along ``angle`` in the x-y plane."""
    seq = pp.Sequence(system=SYSTEM)
    rf, gz, gz_reph = pp.make_sinc_pulse(flip_angle=math.radians(15), duration=1e-3, slice_thickness=3e-3, apodization=0.5,
                                         time_bw_product=4, system=SYSTEM, return_gz=True, use="excitation")
    dk = 1 / FOV
    adc = pp.make_adc(num_samples=N, duration=3.2e-3, delay=pp.make_trapezoid(channel="x", flat_area=N * dk, flat_time=3.2e-3, system=SYSTEM).rise_time, system=SYSTEM)
    for angle, ky, kz in lines:
        gx, gy = (pp.make_trapezoid(channel=c, flat_area=N * dk * w, flat_time=3.2e-3, system=SYSTEM) for c, w in (("x", math.cos(angle)), ("y", math.sin(angle))))
        seq.add_block(rf, gz)
        seq.add_block(pp.make_trapezoid(channel="x", area=-gx.area / 2, duration=1.5e-3, system=SYSTEM),
                      pp.make_trapezoid(channel="y", area=-gy.area / 2 + ky, duration=1.5e-3, system=SYSTEM),
                      pp.make_trapezoid(channel="z", area=gz_reph.area + kz, duration=1.5e-3, system=SYSTEM))
        seq.add_block(gx, gy, adc)
        seq.add_block(pp.make_delay(2e-3))
    seq.set_definition("Name", name.removesuffix(".seq"))
    seq.write(str(HERE / name))


if __name__ == "__main__":
    dk = 1 / FOV
    gre2d_recipe("gre2d_fov100.seq", FOV=0.1)
    gre2d_recipe("gre2d_2slices.seq", n_slices=2)
    spoiled_gre("radial.seq", [(math.pi * i / N, 0.0, 0.0) for i in range(N)])
    spoiled_gre("gre3d.seq", [(0.0, (j - N / 2) * dk, (k - 1) * 50.0) for k in range(3) for j in range(4)])
