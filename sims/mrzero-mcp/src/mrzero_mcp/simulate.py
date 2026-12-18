"""One simulation: Pulseq text + phantom -> ADC signal, Cartesian k-space and image.

Runs synchronously in a worker thread. ``progress(done, total)`` is called once per sequence
repetition and may raise :class:`Cancelled` to stop between repetitions.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np
import torch

from .params import ParamsError, apply_params, resolve_params
from .phantoms import PhantomMaps, cut_phantom, plane
from .slab import SETTINGS_KEYS, SliceError, SlicePrescription

MAX_RESOLUTION = 256


class Cancelled(Exception):
    """The caller cancelled the simulation."""


class SimulationError(Exception):
    """The inputs cannot be simulated; the message is shown to the user."""


@dataclass
class Settings:
    """Simulation settings; every field has a default."""

    resolution: int | None = None
    max_states: int = 200
    min_state_mag: float = 1e-4
    min_emitted: float = 0.01
    min_latent: float = 0.01
    noise: float = 0.0
    b0: bool = True
    b1: bool = True
    #: Slice of a 3D phantom: orientation, position (mm from its centre) and in-plane FOV; defaults to the middle of the brain, axial.
    slab: SlicePrescription = SlicePrescription()

    @classmethod
    def parse(cls, raw: dict | None) -> "Settings":
        raw = raw or {}
        known = {"resolution", "maxStates", "minStateMag", "minEmitted", "minLatent", "noise", "b0", "b1", *SETTINGS_KEYS}
        unknown = set(raw) - known
        if unknown:
            raise SimulationError(f"unknown settings: {', '.join(sorted(unknown))}")
        try:
            slab = SlicePrescription.parse(raw)
        except SliceError as error:
            raise SimulationError(str(error)) from error
        s = cls(
            resolution=raw.get("resolution"),
            max_states=int(raw.get("maxStates", 200)),
            min_state_mag=float(raw.get("minStateMag", 1e-4)),
            min_emitted=float(raw.get("minEmitted", 0.01)),
            min_latent=float(raw.get("minLatent", 0.01)),
            noise=float(raw.get("noise", 0.0)),
            b0=bool(raw.get("b0", True)),
            b1=bool(raw.get("b1", True)),
            slab=slab,
        )
        if s.resolution is not None and not (8 <= int(s.resolution) <= MAX_RESOLUTION):
            raise SimulationError(f"resolution must be between 8 and {MAX_RESOLUTION}")
        if not (1 <= s.max_states <= 10_000):
            raise SimulationError("maxStates must be between 1 and 10000")
        if not (0 <= s.noise <= 1):
            raise SimulationError("noise must be between 0 and 1 (fraction of the peak signal)")
        return s


@dataclass
class Result:
    arrays: dict[str, np.ndarray]
    stats: dict
    timing: dict[str, float]
    grid: dict
    warnings: list[str] = field(default_factory=list)
    params: dict | None = None
    #: The slice cut out of a 3D phantom (see :func:`slab.cut_slab`); None for a phantom that already is one slice.
    slice: dict | None = None


@contextmanager
def _progress_hook(progress: Callable[[int, int], None]):
    """Route MRzero's per-repetition tqdm updates to ``progress`` (the only checkpoint it offers)."""
    from MRzeroCore.simulation import main_pass

    class Hook:
        def __init__(self, total: int = 0, **_: object):
            self.total, self.n = total, 0

        def update(self, k: int = 1) -> None:
            self.n += k
            progress(self.n, self.total)

        def close(self) -> None:
            pass

    original = main_pass.tqdm
    main_pass.tqdm = Hook
    try:
        yield
    finally:
        main_pass.tqdm = original


_SUPPORTED = "the MRzero engine reconstructs single-slice 2D Cartesian sequences only"


def _grid(kspace: np.ndarray, samples_per_adc: int) -> dict:
    """Infer the Cartesian matrix and FOV (m) from the ADC trajectory (1/m); anything else is an input error."""
    kx, ky, kz = kspace[:, 0], kspace[:, 1], kspace[:, 2]
    n = len(kx)
    nx = samples_per_adc
    ny = n // nx
    extent = max(float(np.ptp(kx)), float(np.ptp(ky)), 1.0)
    planes = len(np.unique(np.round(kz / (1e-3 * extent))))
    if planes > 1:
        raise SimulationError(f"the ADC trajectory covers {planes} kz planes; {_SUPPORTED}")
    if nx < 2:
        raise SimulationError(f"each ADC event has {nx} sample; {_SUPPORTED}, so a readout needs several samples")
    line_ky = ky.reshape(ny, nx)
    means = np.round(line_ky.mean(axis=1), 6)
    lines = np.unique(means)
    dky = float(np.median(np.diff(lines))) if len(lines) > 1 else 0.0
    dkx = float(np.median(np.abs(np.diff(kx[:nx]))))
    spread = float(np.ptp(line_ky, axis=1).max())
    if dkx <= 0 or dky <= 0 or spread > 0.1 * dky:
        raise SimulationError(
            f"the ADC trajectory is not a set of readout lines along kx: {ny} readout{'s' if ny != 1 else ''} cover "
            f"{len(lines)} distinct ky position{'s' if len(lines) != 1 else ''} and ky changes by up to {spread:.3g} 1/m within one readout "
            f"(radial, spiral, EPI and single-readout trajectories are not supported); {_SUPPORTED}")
    if len(lines) < ny:
        raise SimulationError(
            f"the sequence acquires {ny} readout lines at only {len(lines)} distinct ky positions; repeated lines "
            f"(several slices, averages or contrasts) do not fit one 2D k-space grid; {_SUPPORTED}")
    # Index from the smallest k so half-sample readout offsets stay on the grid.
    rx, ry = (kx - kx.min()) / dkx, (ky - ky.min()) / dky
    ix, iy = np.round(rx).astype(int), np.round(ry).astype(int)
    on_grid = bool((np.abs(rx - ix) < 0.05).all() and (np.abs(ry - iy) < 0.05).all())
    inside = ix.max() < nx and iy.max() < ny
    return {"nx": nx, "ny": ny, "fov": [1 / dkx, 1 / dky], "cartesian": bool(on_grid and inside), "ix": ix, "iy": iy}


def _wrap_warning(phantom: PhantomMaps, fov: list[float]) -> str | None:
    """A warning when the object extends beyond the sequence's FOV: the image aliases, as on a scanner."""
    occupied = np.argwhere(phantom.PD.max(axis=2) > 0)
    if len(occupied) == 0:
        return None
    size = [phantom.fov[i] / phantom.PD.shape[i] for i in (0, 1)]
    half = [float(np.abs((occupied[:, i] + 0.5) * size[i] - phantom.fov[i] / 2).max() + size[i] / 2) for i in (0, 1)]
    if all(2 * half[i] <= fov[i] * 1.01 for i in (0, 1)):
        return None
    return (f'phantom "{phantom.id}" fills {2 * half[0] * 1e3:.0f} x {2 * half[1] * 1e3:.0f} mm around the centre but the sequence\'s '
            f"field of view is {fov[0] * 1e3:.0f} x {fov[1] * 1e3:.0f} mm; the image wraps around and per-tissue means mix tissues")


def _declared_version(seq_text: str) -> str:
    match = re.search(r"\[VERSION\]\s+major\s+(\d+)\s+minor\s+(\d+)\s+revision\s+(\d+)", seq_text)
    return f" (it declares Pulseq version {'.'.join(match.groups())}; MRzero reads 1.5)" if match else ""


def _tissue_sums(phantom: PhantomMaps, image: np.ndarray, fov: list[float]) -> dict[str, tuple[float, int]]:
    """Sum of the image magnitude and voxel count inside each tissue (voxels at least 80% that tissue), nearest-neighbour mapped."""
    ny, nx = image.shape
    pnx, pny, _ = phantom.PD.shape
    xs = (np.arange(nx) - nx / 2 + 0.5) * fov[0] / nx
    ys = (np.arange(ny) - ny / 2 + 0.5) * fov[1] / ny
    ys = ys[::-1]  # image row 0 is +y
    jx = np.round(xs / (phantom.fov[0] / pnx) + pnx / 2 - 0.5).astype(int)
    jy = np.round(ys / (phantom.fov[1] / pny) + pny / 2 - 0.5).astype(int)
    vx, vy = (jx >= 0) & (jx < pnx), (jy >= 0) & (jy < pny)
    sums = {}
    mag = np.abs(image)
    for name, mask in phantom.tissues.items():
        sampled = np.zeros((ny, nx), np.float32)
        sampled[np.ix_(vy, vx)] = mask[:, :, 0][np.ix_(jx[vx], jy[vy])].T
        pure = sampled >= 0.8
        sums[name] = (float(mag[pure].sum()), int(pure.sum()))
    return sums


def _simulate_plane(mr0, seq, kspace: np.ndarray, grid: dict, phantom: PhantomMaps, settings: Settings, device: str,
                    progress: Callable[[int, int], None], timing: dict[str, float], seed: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, int, float]:
    """Simulate one slice: returns the signal [adc * samples], k-space and image [ny, nx], the simulation grid size and the noise-free signal peak."""
    nx, ny = grid["nx"], grid["ny"]
    t = time.perf_counter()
    res = settings.resolution or min(max(nx, ny), MAX_RESOLUTION)
    # Voxel size in mm per axis (the in-plane grid is not square for a coronal or sagittal slice); the origin is the first voxel's centre.
    size = [phantom.fov[i] / phantom.PD.shape[i] * 1000 for i in range(3)]
    affine = torch.tensor([
        [size[0], 0, 0, -phantom.fov[0] * 500 + size[0] / 2],
        [0, size[1], 0, -phantom.fov[1] * 500 + size[1] / 2],
        [0, 0, phantom.fov[2] * 1000, 0],
    ], dtype=torch.float32)
    B0 = phantom.B0 if settings.b0 else np.zeros_like(phantom.B0)
    B1 = phantom.B1 if settings.b1 else np.ones_like(phantom.B1)
    obj = mr0.VoxelGridPhantom(phantom.PD, phantom.T1, phantom.T2, phantom.T2dash, phantom.D, B0, B1,
                               torch.ones(1, *phantom.PD.shape), affine)
    data = obj.interpolate(res, res, 1).build()
    if device.startswith("cuda"):
        # The server selected the device with torch.cuda.set_device at startup.
        data = data.cuda()
        seq = seq.cuda()
    timing["phantomMs"] = timing.get("phantomMs", 0.0) + (time.perf_counter() - t) * 1e3

    t = time.perf_counter()
    graph = mr0.compute_graph(seq, data, settings.max_states, settings.min_state_mag)
    timing["graphMs"] = timing.get("graphMs", 0.0) + (time.perf_counter() - t) * 1e3

    t = time.perf_counter()
    with _progress_hook(progress):
        signal = mr0.execute_graph(graph, seq, data, settings.min_emitted, settings.min_latent, print_progress=True)
    if device.startswith("cuda"):
        torch.cuda.synchronize()
    timing["simulateMs"] = timing.get("simulateMs", 0.0) + (time.perf_counter() - t) * 1e3

    t = time.perf_counter()
    signal = signal.detach().cpu()[:, 0]
    peak = float(signal.abs().max())
    noise_std = settings.noise * peak
    if noise_std > 0:
        generator = torch.Generator().manual_seed(seed)
        signal = signal + noise_std * torch.complex(torch.randn(signal.shape, generator=generator), torch.randn(signal.shape, generator=generator)) / np.sqrt(2)
    if grid["cartesian"]:
        kgrid = np.zeros((ny, nx), np.complex64)
        kgrid[grid["iy"], grid["ix"]] = signal.numpy()
        kgrid = kgrid[::-1].copy()  # row 0 = +ky
        # Centred inverse FFT; equals MRzero's adjoint reconstruction in magnitude (it is a dense
        # DFT, O(N^4) in time and memory, which does not fit 256^2 into a 16 GB container).
        image = np.roll(np.fft.fftshift(np.fft.ifft2(np.fft.ifftshift(kgrid), norm="forward")), -1, axis=0)
    else:
        image = mr0.reco_adjoint(signal[:, None], torch.as_tensor(kspace), resolution=(nx, ny, 1), FOV=(grid["fov"][0], grid["fov"][1], 1))
        image = image[:, :, 0].numpy().T[::-1].copy()  # [y, x], row 0 = +y
        kgrid = np.fft.fftshift(np.fft.fft2(np.fft.ifftshift(image))).astype(np.complex64)
    timing["recoMs"] = timing.get("recoMs", 0.0) + (time.perf_counter() - t) * 1e3
    return signal.numpy(), kgrid, image, res, peak


def simulate(seq_text: str, phantom: PhantomMaps, settings: Settings, device: str,
             progress: Callable[[int, int], None], params: dict | None = None) -> Result:
    """Simulate the sequence on the phantom, or on each slice of the prescribed stack of a 3D phantom.

    One slice: arrays ``signal`` [adc, samples], ``kspace`` and ``image`` [ny, nx]. A stack of S slices adds a leading
    slice axis to each (in order of increasing position), and the tissue means and peaks cover every slice.
    """
    import MRzeroCore as mr0

    warnings: list[str] = []
    try:
        phantom, applied_slice = cut_phantom(phantom, settings.slab)
    except SliceError as error:
        raise SimulationError(str(error)) from error
    if not float(phantom.PD.max()) > 0:
        raise SimulationError(("the slices hold" if phantom.PD.shape[2] > 1 else "the slice holds") +
                              " no tissue (the proton density is 0 everywhere in it); choose another slice or a larger fov"
                              if applied_slice else "the phantom holds no tissue (the proton density is 0 everywhere)")
    applied = None
    if params is not None:
        try:
            applied = resolve_params(params, phantom)
        except ParamsError as error:
            raise SimulationError(str(error)) from error
        phantom = apply_params(phantom, applied.tissues)
    timing: dict[str, float] = {}
    t = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix="mrzero-") as scratch:
        path = Path(scratch) / "in.seq"
        path.write_text(seq_text)
        try:
            seq = mr0.Sequence.import_file(str(path))
        except Exception as error:  # noqa: BLE001 - parser errors are user input errors
            raise SimulationError(f"MRzero could not read the .seq file{_declared_version(seq_text)}: {error}") from error
    timing["parseMs"] = (time.perf_counter() - t) * 1e3

    if len(seq) == 0 or not any(float(rep.pulse.angle.abs()) > 0 for rep in seq):
        raise SimulationError("the sequence has no RF pulse, so nothing is excited and there is no signal to simulate")
    kspace = seq.get_kspace().cpu().numpy()
    adc_reps = [rep for rep in seq if int(rep.adc_usage.gt(0).sum()) > 0]
    if not adc_reps or len(kspace) == 0:
        raise SimulationError("the sequence has no ADC samples, so nothing is acquired to reconstruct")
    counts = [int(rep.adc_usage.gt(0).sum()) for rep in adc_reps]
    if len(set(counts)) != 1:
        found = ", ".join(f"{c} samples x {counts.count(c)}" for c in sorted(set(counts)))
        raise SimulationError(f"ADC readouts have different sample counts ({found}); the MRzero engine needs every readout to have the same number")
    samples = counts[0]
    grid = _grid(kspace, samples)
    wrap = _wrap_warning(phantom, grid["fov"])
    if wrap is not None:
        warnings.append(wrap)
    if not grid["cartesian"]:
        warnings.append("the trajectory is not exactly Cartesian; reconstructed with MRzero's adjoint operator and k-space shown as the FFT of the image")
    nx, ny = grid["nx"], grid["ny"]

    count = phantom.PD.shape[2]
    planes = [phantom] if count == 1 else [plane(phantom, k) for k in range(count)]
    signals, kspaces, images = [], [], []
    sums: dict[str, list[float]] = {}
    res, peak = 0, 0.0
    for k, one in enumerate(planes):
        def step(done: int, total: int, base: int = k) -> None:
            progress(base * total + done, count * total)
        if count > 1 and not float(one.PD.max()) > 0:
            # An empty slice of a stack: no signal, no need to run the engine.
            signals.append(np.zeros(len(kspace), np.complex64))
            kspaces.append(np.zeros((ny, nx), np.complex64))
            images.append(np.zeros((ny, nx), np.complex64))
            continue
        signal, kgrid, image, res, plane_peak = _simulate_plane(mr0, seq, kspace, grid, one, settings, device, step, timing, seed=k)
        peak = max(peak, plane_peak)
        signals.append(signal)
        kspaces.append(kgrid)
        images.append(image)
        for name, (total, voxels) in _tissue_sums(one, image, grid["fov"]).items():
            acc = sums.setdefault(name, [0.0, 0])
            acc[0] += total
            acc[1] += voxels
    if count > 1 and any(not float(one.PD.max()) > 0 for one in planes):
        empty = [k + 1 for k, one in enumerate(planes) if not float(one.PD.max()) > 0]
        warnings.append(f"slice{'s' if len(empty) > 1 else ''} {', '.join(map(str, empty))} of {count} hold no tissue; their images are 0")

    t = time.perf_counter()
    sig = np.stack([s.reshape(-1, samples) for s in signals]).astype(np.complex64)
    kgrid = np.stack(kspaces).astype(np.complex64)
    image = np.stack(images).astype(np.complex64)
    centre_line = int(np.argmin(np.abs(kspace[::samples, 1])))
    if count == 1:
        sig, kgrid, image = sig[0], kgrid[0], image[0]
    timing["recoMs"] = timing.get("recoMs", 0.0) + (time.perf_counter() - t) * 1e3
    stats = {
        "signalPeak": peak,
        "echoPeak": float(np.abs(sig[..., centre_line, :]).max()),
        "centreLine": centre_line,
        "imageMax": float(np.abs(image).max()),
        "imageMean": float(np.abs(image).mean()),
        "noiseStd": settings.noise * peak,
        "tissueMeans": {name: total / voxels for name, (total, voxels) in sums.items() if voxels >= 2},
        "simResolution": res,
        "repetitions": len(seq),
    }
    arrays = {"signal": sig, "kspace": kgrid, "image": image}
    return Result(arrays=arrays, stats=stats, timing=timing,
                  grid={"nx": nx, "ny": ny, "fov": grid["fov"], "cartesian": grid["cartesian"], "samplesPerAdc": samples, "adcCount": int(sig.shape[-2]),
                        **({"slices": count} if count > 1 else {})},
                  warnings=warnings, params=None if applied is None else applied.reply(), slice=applied_slice)


def write_result(root: Path, key: str, result: Result, meta: dict) -> dict:
    """Write arrays as interleaved little-endian complex64 plus ``meta.json`` under ``root/<key>``."""
    target = root / key
    parts = {}
    if target.exists() and (target / "meta.json").exists():
        return json.loads((target / "meta.json").read_text())["parts"]
    root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{key[:12]}-", dir=root))
    try:
        for name, array in result.arrays.items():
            file = f"{name}.c64"
            np.ascontiguousarray(array, dtype="<c8").tofile(staging / file)
            parts[name] = {"file": file, "shape": list(array.shape), "dtype": "complex64"}
        (staging / "meta.json").write_text(json.dumps({**meta, "parts": parts}, allow_nan=False))
        for child in staging.iterdir():
            os.chmod(child, 0o644)
        os.chmod(staging, 0o755)
        try:
            os.rename(staging, target)
        except OSError:
            # Another writer stored the same key first; content is identical by construction.
            pass
    finally:
        if staging.exists():
            for child in staging.iterdir():
                child.unlink()
            staging.rmdir()
    return parts
