"""One simulation: pulseq-cest ``.seq`` text + parameter-set YAML -> M0-normalised Z-spectrum.

Runs synchronously in a worker thread. ``progress(done, total)`` is called once per measured
offset and may raise :class:`Cancelled` to stop between offsets.
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
import warnings as py_warnings
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np
import yaml

from .slab import SliceError, SlicePrescription, cut_slab

# Offsets at least this far from water are M0 scans when the sequence names no ``M0_offset``
# (BMCTool's own normalisation threshold).
M0_THRESHOLD_PPM = 295.0
# Reported points: amide proton transfer and relayed NOE sit at +3.5 and -3.5 ppm.
MARKERS_PPM = {"APT": 3.5, "NOE": -3.5}
# The farthest measured offset is reported as the MT point only this far from water or farther:
# closer in, direct water saturation, CEST and NOE shape Z, so the value would not read as MT.
MT_MIN_PPM = 10.0
MAX_OFFSETS = 4096
MAX_BLOCKS = 200_000


class Cancelled(Exception):
    """The caller cancelled the simulation."""


class SimulationError(Exception):
    """The inputs cannot be simulated; the message is shown to the user."""


@dataclass
class Result:
    # Rows: offset [ppm], Z = Mz / M0, MTRasym (NaN where the mirrored offset was not measured).
    spectrum: np.ndarray
    stats: dict
    timing: dict[str, float]
    warnings: list[str] = field(default_factory=list)
    # Phantoms with tissue maps: Z per tissue [T, n] (offsets as in ``spectrum``) and the
    # proton-density-weighted tissue fractions [T, nz, nv, nu] (one slab, nz = 1, for a 2D sequence), tissues in ``stats["tissues"]`` order.
    tissue_z: np.ndarray | None = None
    tissue_maps: np.ndarray | None = None
    # The slice cut out of a 3D phantom (see :func:`slab.cut_slab`); None when the whole phantom was simulated.
    slice: dict | None = None


def params_hash(params_yaml: str) -> str:
    return "sha256:" + hashlib.sha256(params_yaml.encode()).hexdigest()


def _parameters(params_yaml: str):
    from bmctool.parameters.Parameters import Parameters

    try:
        config = yaml.safe_load(params_yaml)
    except yaml.YAMLError as error:
        raise SimulationError(f"the parameter set is not valid YAML: {error}") from error
    if not isinstance(config, dict) or not isinstance(config.get("water_pool"), dict):
        raise SimulationError("the parameter set is not a pulseq-cest YAML: it has no water_pool")
    if "b0" not in config:
        raise SimulationError("the parameter set has no b0 (field strength in tesla)")
    try:
        params = Parameters.from_dict(config)
    except Exception as error:  # noqa: BLE001 - BMCTool validates the pools; its message names the field
        raise SimulationError(f"the parameter set is not a pulseq-cest YAML: {error}") from error
    pools = ["water", *(["mt"] if params.mt_pool is not None else []), *(str(name) for name in (config.get("cest_pool") or {}))]
    return params, pools


def _sequence(seq_text: str):
    import pypulseq as pp

    with tempfile.TemporaryDirectory(prefix="bmc-") as scratch:
        path = Path(scratch) / "in.seq"
        path.write_text(seq_text)
        seq = pp.Sequence()
        try:
            with py_warnings.catch_warnings():
                py_warnings.simplefilter("ignore")
                seq.read(str(path))
        except Exception as error:  # noqa: BLE001 - parser errors are user input errors
            raise SimulationError(f"pypulseq could not read the .seq file: {error}") from error
    return seq


def mtr_asym(offsets: np.ndarray, z: np.ndarray) -> np.ndarray:
    """MTRasym(dw) = Z(-dw) - Z(+dw) at each offset dw >= 0 whose mirror was measured, else NaN."""
    asym = np.full(len(offsets), np.nan)
    for i, ppm in enumerate(offsets):
        if ppm < 0:
            continue
        mirror = np.flatnonzero(np.isclose(offsets, -ppm, atol=1e-6))
        if len(mirror) > 0:
            asym[i] = z[mirror[0]] - z[i]
    return asym


def _point(offsets: np.ndarray, z: np.ndarray, asym: np.ndarray, index: int) -> dict:
    return {"ppm": float(offsets[index]), "z": float(z[index]),
            "mtrAsym": None if np.isnan(asym[index]) else float(asym[index])}


def _stats(offsets: np.ndarray, z: np.ndarray, asym: np.ndarray, m0: float | None, m0_count: int, params, pools: list[str]) -> dict:
    lowest = int(np.argmin(z))
    span = float(offsets.max() - offsets.min())
    step = float(np.median(np.diff(np.unique(offsets)))) if len(np.unique(offsets)) > 1 else 0.0
    markers = []
    for name, target in MARKERS_PPM.items():
        nearest = int(np.argmin(np.abs(offsets - target)))
        # A marker is reported only when an offset was measured within one step of it.
        if abs(offsets[nearest] - target) <= max(step, 1e-6) and span > 0:
            markers.append({"name": name, **_point(offsets, z, asym, nearest)})
    farthest = float(np.abs(offsets).max())
    if params.mt_pool is not None and farthest >= MT_MIN_PPM:
        # Semi-solid MT is read at the measured offset farthest from water. When both sides reach
        # equally far, the negative one is used: the CEST pools sit at positive offsets.
        candidates = np.flatnonzero(np.isclose(np.abs(offsets), farthest))
        markers.append({"name": "MT", **_point(offsets, z, asym, int(candidates[np.argmin(offsets[candidates])]))})
    measured = asym[~np.isnan(asym) & (offsets > 0)]
    peak = None
    if len(measured) > 0:
        index = int(np.flatnonzero(~np.isnan(asym) & (offsets > 0))[np.argmax(np.abs(measured))])
        peak = {"ppm": float(offsets[index]), "mtrAsym": float(asym[index])}
    return {
        "points": int(len(offsets)),
        "offsetRange": [float(offsets.min()), float(offsets.max())],
        "m0": m0,
        "m0Scans": m0_count,
        "min": {"ppm": float(offsets[lowest]), "z": float(z[lowest])},
        "markers": markers,
        "mtrAsymPeak": peak,
        "pools": pools,
        "b0": float(params.system.b0),
    }


def simulate(seq_text: str, params_yaml: str, progress: Callable[[int, int], None]) -> Result:
    """Z-spectrum of one voxel (the pools of ``params_yaml``)."""
    t = time.perf_counter()
    seq = _sequence(seq_text)
    parse_ms = (time.perf_counter() - t) * 1e3
    result = simulate_sequence(seq, params_yaml, progress)
    result.timing["parseMs"] += parse_ms
    return result


def simulate_sequence(seq, params_yaml: str, progress: Callable[[int, int], None]) -> Result:
    """:func:`simulate` for a sequence that is already parsed (see :func:`_sequence`)."""
    from bmctool.simulation.BMCSim import BMCSim

    timing: dict[str, float] = {}
    warnings: list[str] = []
    t = time.perf_counter()
    params, pools = _parameters(params_yaml)
    definitions = seq.definitions
    if "offsets_ppm" not in definitions:
        raise SimulationError("the sequence has no offsets_ppm definition; the bmc engine simulates pulseq-cest sequences, "
                              "which list their saturation offsets there (use the mrzero engine for imaging sequences)")
    offsets_all = np.atleast_1d(np.asarray(definitions["offsets_ppm"], dtype=float))
    blocks = seq.block_events
    adcs = sum(1 for event in blocks.values() if event[5] != 0)
    if adcs != len(offsets_all):
        raise SimulationError(f"the sequence has {adcs} ADC events but {len(offsets_all)} offsets in offsets_ppm; "
                              "a pulseq-cest sequence has one readout per offset")
    if len(offsets_all) > MAX_OFFSETS or len(blocks) > MAX_BLOCKS:
        raise SimulationError(f"the sequence is too long for the bmc engine (at most {MAX_OFFSETS} offsets and {MAX_BLOCKS} blocks)")
    if "B0" in definitions and not np.isclose(float(np.atleast_1d(definitions["B0"])[0]), params.system.b0, rtol=0.02):
        # The pulses are in Hz from the sequence and the pools in ppm at the parameter set's B0,
        # so the sequence's ppm axis would no longer line up with the pools.
        raise SimulationError(f"the sequence was written for {float(np.atleast_1d(definitions['B0'])[0]):g} T "
                              f"but the parameter set is for {params.system.b0:g} T; use a parameter set for the sequence's field strength")
    timing["parseMs"] = (time.perf_counter() - t) * 1e3

    t = time.perf_counter()
    sim = BMCSim(params, seq, verbose=False)
    total = len(offsets_all)
    current_adc, accum_phase, mag = 0, 0.0, sim.m_init[:]
    progress(0, total)
    # BMCSim.run() without its progress bar, so each finished offset is a progress and cancel point.
    for number in range(1, len(blocks) + 1):
        before = current_adc
        try:
            current_adc, accum_phase, mag = sim._simulate_block(seq.get_block(number), current_adc, accum_phase, mag)  # noqa: SLF001
        except ValueError as error:
            raise SimulationError(f"block {number} cannot be simulated: {error}") from error
        if current_adc != before:
            progress(current_adc, total)
    timing["simulateMs"] = (time.perf_counter() - t) * 1e3

    mz = np.asarray(sim.m_out[params.mz_loc, :], dtype=float)
    if not np.isfinite(mz).all():
        raise SimulationError("the simulation diverged (non-finite magnetisation); check the pool sizes, rates and relaxation times")
    if "M0_offset" in definitions:
        is_m0 = np.isclose(offsets_all, float(np.atleast_1d(definitions["M0_offset"])[0]))
    else:
        is_m0 = np.abs(offsets_all) >= M0_THRESHOLD_PPM
    if is_m0.all():
        raise SimulationError("every offset of the sequence is an M0 scan; there is no Z-spectrum to report")
    if is_m0.any():
        m0 = float(mz[is_m0].mean())
        if m0 <= 0:
            raise SimulationError("the M0 scan returned no magnetisation; the Z-spectrum cannot be normalised")
        norm = m0
    else:
        m0 = None
        norm = float(params.water_pool.f * params.options.scale)
        warnings.append("the sequence has no M0 scan; Z is normalised to the equilibrium water magnetisation")
    offsets = offsets_all[~is_m0]
    z = mz[~is_m0] / norm
    asym = mtr_asym(offsets, z)
    return Result(spectrum=np.stack([offsets, z, asym]).astype(np.float32),
                  stats=_stats(offsets, z, asym, m0, int(is_m0.sum()), params, pools), timing=timing, warnings=warnings)


#: Distinct kz moments closer than this fraction of the largest one are the same.
KZ_RELATIVE_TOLERANCE = 1e-3
#: ... and moments closer than this [1/m] are the same whatever the largest one (a 3D sequence steps kz by 1/FOVz, 10 1/m or more).
KZ_ABSOLUTE_TOLERANCE = 1e-3


def _gradient_moment(gradient) -> float:
    """Area of a gradient event [Hz/m * s = 1/m]."""
    if gradient.type == "trap":
        return float(gradient.amplitude * (gradient.flat_time + (gradient.rise_time + gradient.fall_time) / 2))
    return float(gradient.area)


def _moment_in_window(gradient, start: float, end: float) -> float:
    """Integral of |gradient| over the block times ``start``..``end`` [1/m]; the absolute value, so blips of both signs count."""
    if gradient.type == "trap":
        times = gradient.delay + np.cumsum([0.0, gradient.rise_time, gradient.flat_time, gradient.fall_time])
        values = np.array([0.0, gradient.amplitude, gradient.amplitude, 0.0])
    else:
        times, values = gradient.delay + np.asarray(gradient.tt, dtype=float), np.asarray(gradient.waveform, dtype=float)
    inside = times[(times > start) & (times < end)]
    grid = np.concatenate([[start], inside, [end]])
    return float(np.trapezoid(np.abs(np.interp(grid, times, values, left=0.0, right=0.0)), grid))


def is_3d(seq) -> bool:
    """Whether the sequence phase-encodes along z (kz), i.e. is a 3D acquisition.

    Two rules; either makes the sequence 3D.

    - Between readouts: for each ADC block take the z-gradient moment accumulated since the most recent
      block that has an RF pulse (the moment restarts at zero after that block, and includes the ADC
      block's own z gradient). The ADC blocks do not all have the same moment (spread above a relative
      and an absolute tolerance).
    - Within a readout: a z gradient carries moment while an ADC samples, as in a single-shot 3D
      readout that blips kz inside one long ADC. Every offset then has the same total moment, so the
      first rule cannot see it.

    Otherwise it is 2D: this includes pulseq-cest sequences with a bare ADC and no imaging readout, and
    multi-slice 2D sequences, which move the slice with the RF frequency and keep the z gradients the same.

    Not detected: a spin-echo 3D sequence that phase-encodes kz before the refocusing pulse, with one
    ADC per kz step. The moment restarts at the refocusing pulse, so every ADC reads the same value.
    """
    moment, at_adc = 0.0, []
    for number, event in sorted(seq.block_events.items()):
        has_rf, has_gz, has_adc = event[1] != 0, event[4] != 0, event[5] != 0  # event: delay, rf, gx, gy, gz, adc, ext
        block = seq.get_block(number) if has_gz else None
        if has_gz and has_adc:
            adc = block.adc
            if _moment_in_window(block.gz, adc.delay, adc.delay + adc.num_samples * adc.dwell) > KZ_ABSOLUTE_TOLERANCE:
                return True
        if has_rf:
            moment = 0.0
            continue
        if has_gz:
            moment += _gradient_moment(block.gz)
        if has_adc:
            at_adc.append(moment)
    if not at_adc:
        return False
    spread = max(at_adc) - min(at_adc)
    return spread > max(KZ_ABSOLUTE_TOLERANCE, KZ_RELATIVE_TOLERANCE * max(abs(m) for m in at_adc))


#: Tissues whose voxels make up the reported mean spectrum of a brain phantom, when it has them.
PARENCHYMA = ("gm", "wm")


def simulate_tissues(seq_text: str, entries: dict[str, str], fractions: dict[str, np.ndarray], phantom_fov: tuple[float, float, float],
                     prescription: SlicePrescription | None, progress: Callable[[int, int], None]) -> Result:
    """One Z-spectrum per distinct YAML, then the maps a viewer needs to mix any voxel's spectrum.

    ``entries`` maps each tissue of ``fractions`` (indexed [x, y, z]) to its YAML text; ``phantom_fov`` is
    the phantom's extent in metres. A voxel's Z is sum_t(w_t Z_t) / sum_t(w_t) with w_t = water_pool.f of
    the tissue times its fraction in the voxel. The reported spectrum is that mix over all voxels of gm and
    wm (all tissues when there are none).

    A 2D sequence (see :func:`is_3d`) is simulated on the slab ``prescription`` names (``None``: the middle
    of the brain, axial, the whole in-plane extent), so the maps and the mean cover that slab only; a 3D
    sequence takes the whole volume, and a prescription it ignores is warned about.
    """
    t = time.perf_counter()
    seq = _sequence(seq_text)
    three_d = is_3d(seq)
    parse_ms = (time.perf_counter() - t) * 1e3
    names = sorted(fractions)
    maps_xyz = [fractions[n] for n in names]
    applied, warnings = None, []
    if three_d:
        if prescription is not None:
            warnings.append("slice, orientation and fov apply to 2D sequences only; this 3D sequence is simulated on the whole phantom")
    else:
        parenchyma = [fractions[n] for n in PARENCHYMA if n in fractions]
        try:
            maps_xyz, applied = cut_slab(maps_xyz, phantom_fov, prescription or SlicePrescription(),
                                         brain=sum(parenchyma) if parenchyma else None)
        except SliceError as error:
            raise SimulationError(str(error)) from error
    unique = list(dict.fromkeys(entries[name] for name in names))
    spectra: dict[str, Result] = {}
    for index, yaml_text in enumerate(unique):
        def step(current: int, total: int, base: int = index) -> None:
            progress(base * total + current, len(unique) * total)
        spectra[yaml_text] = simulate_sequence(seq, yaml_text, step)
    first = spectra[unique[0]]
    offsets = first.spectrum[0]
    for result in spectra.values():
        if result.spectrum.shape != first.spectrum.shape or not np.allclose(result.spectrum[0], offsets):
            raise SimulationError("the tissues' parameter sets measure different offsets; use one sequence for every tissue")
    params = {yaml_text: _parameters(yaml_text)[0] for yaml_text in unique}
    tissue_z = np.stack([spectra[entries[n]].spectrum[1] for n in names]).astype(np.float64)
    pd = np.array([float(params[entries[n]].water_pool.f) for n in names])
    # [T, u, v, normal] -> [T, normal, v, u] (for the whole volume [T, nx, ny, nz] -> [T, nz, ny, nx]), so one plane is contiguous in the stored file.
    maps = np.stack(maps_xyz).transpose(0, 3, 2, 1) * pd.reshape(-1, 1, 1, 1)
    chosen = [i for i, n in enumerate(names) if n in PARENCHYMA] or list(range(len(names)))
    weight = maps[chosen].reshape(len(chosen), -1).sum(axis=1)
    if weight.sum() <= 0:
        raise SimulationError("the simulated region holds no proton density in " + ("its gm or wm" if chosen != list(range(len(names))) else "its tissues")
                              + "; there is no Z-spectrum to report" + ("; choose another slice or a larger fov" if applied else ""))
    z = (weight[:, None] * tissue_z[chosen]).sum(axis=0) / weight.sum()
    asym = mtr_asym(offsets, z)
    with_mt = next((params[entries[names[i]]] for i in chosen if params[entries[names[i]]].mt_pool is not None), params[entries[names[chosen[0]]]])
    pools = list(dict.fromkeys(pool for result in spectra.values() for pool in result.stats["pools"]))
    stats = _stats(offsets.astype(np.float64), z, asym, first.stats["m0"], first.stats["m0Scans"], with_mt, pools)
    stats["tissues"] = names
    stats["meanOf"] = [names[i] for i in chosen]
    timing = {key: sum(r.timing.get(key, 0.0) for r in spectra.values()) for key in first.timing}
    timing["parseMs"] += parse_ms
    warnings += list(dict.fromkeys(w for r in spectra.values() for w in r.warnings))
    return Result(spectrum=np.stack([offsets, z, asym]).astype(np.float32), stats=stats, timing=timing, warnings=warnings,
                  tissue_z=tissue_z.astype(np.float32), tissue_maps=maps.astype(np.float32), slice=applied)


def write_result(root: Path, key: str, result: Result, meta: dict) -> dict:
    """Write the spectrum as little-endian float32 plus ``meta.json`` under ``root/<key>``."""
    target = root / key
    if (target / "meta.json").exists():
        return json.loads((target / "meta.json").read_text())["parts"]
    root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{key[:12]}-", dir=root))
    arrays = {"spectrum": result.spectrum, "tissues": result.tissue_z, "maps": result.tissue_maps}
    arrays = {name: array for name, array in arrays.items() if array is not None}
    parts = {name: {"file": f"{name}.f32", "shape": list(array.shape), "dtype": "float32"} for name, array in arrays.items()}
    try:
        for name, array in arrays.items():
            np.ascontiguousarray(array, dtype="<f4").tofile(staging / f"{name}.f32")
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
