"""Spiral GRE test recipe: interleaved Archimedean spirals; Nz > 1 makes a stack of spirals (3D)."""

import math

import numpy as np
import pypulseq as pp

from pulseos_seq import param

SEQUENCE = "spiral"

PARAMS = {
    "FOV": param(256e-3, "m", "In-plane field of view", min=10e-3, max=600e-3),
    "N": param(64, "", "In-plane matrix size", min=8, max=512, integer=True),
    "interleaves": param(8, "", "Spiral interleaves", min=1, max=64, integer=True),
    "Nz": param(1, "", "Partitions; 1 is 2D", min=1, max=64, integer=True),
    "slab": param(64e-3, "m", "Slab thickness (3D)", min=1e-3, max=300e-3),
    "TR": param(20e-3, "s", "Repetition time", min=5e-3, max=1.0),
}


def build(b, p):
    system = b.system
    raster = system.grad_raster_time
    gmax = 0.8 * system.max_grad
    smax = 0.6 * system.max_slew
    kmax = p.N / (2 * p.FOV)
    turns = p.N / (2 * p.interleaves)

    # k(s) = kmax * s * exp(i 2 pi turns s), s = (t/T)^2 starts with zero gradient; stretch T to the limits.
    T = 1e-3
    while True:
        n = int(math.ceil(T / raster))
        t = (np.arange(n) + 0.5) * raster
        s = (t / (n * raster)) ** 2
        k = kmax * s * np.exp(2j * math.pi * turns * s)
        g = np.gradient(k, raster)
        slew = np.gradient(g, raster)
        if np.max(np.abs(g)) <= gmax and np.max(np.abs(slew)) <= smax:
            break
        T *= 1.1
    ramp = [int(math.ceil(abs(x) / (smax * raster))) + 1 for x in (g[-1].real, g[-1].imag)]
    m = max(ramp)
    tail = np.linspace(1, 0, m + 1)[1:]
    gx_wave = np.concatenate([g.real, g[-1].real * tail])
    gy_wave = np.concatenate([g.imag, g[-1].imag * tail])

    rf, gz, _ = pp.make_sinc_pulse(flip_angle=math.radians(15), duration=1e-3, slice_thickness=p.slab if p.Nz > 1 else 5e-3,
                                   apodization=0.5, time_bw_product=4, system=system, return_gz=True, use="excitation",
                                   delay=system.rf_dead_time)
    gz_reph = pp.make_trapezoid(channel="z", area=-gz.area / 2, system=system)
    dkz = 1 / p.slab
    pe_time = pp.calc_duration(pp.make_trapezoid(channel="z", area=-gz.area / 2 - p.Nz / 2 * dkz, system=system))
    adc = pp.make_adc(num_samples=n, dwell=raster, system=system)
    spoil = pp.make_trapezoid(channel="z", area=4 / 5e-3, system=system)

    for part in b.loop("partition", range(p.Nz)):
        kz = (part - p.Nz / 2) * dkz if p.Nz > 1 else 0.0
        for arm in b.loop("arm", range(p.interleaves)):
            phi = 2 * math.pi * arm / p.interleaves
            c, sn = math.cos(phi), math.sin(phi)
            gx = pp.make_arbitrary_grad(channel="x", waveform=c * gx_wave - sn * gy_wave, system=system, first=0, last=0)
            gy = pp.make_arbitrary_grad(channel="y", waveform=sn * gx_wave + c * gy_wave, system=system, first=0, last=0)
            start = b.now()
            b.block("excitation", rf=rf, gz=gz)
            b.block("prephase", gz=pp.make_trapezoid(channel="z", area=-gz.area / 2 + kz, duration=pe_time, system=system))
            b.block("readout", gx=gx, gy=gy, adc=adc)
            b.block("spoil", gz=spoil)
            fill = math.ceil(round((start + p.TR - b.now()) / raster, 6)) * raster
            if fill > 0:
                b.block("fill", delay=pp.make_delay(fill))
