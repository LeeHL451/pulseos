"""The slices of a 3D phantom that a 2D sequence is simulated on.

The ``simulate`` settings are parsed once into a :class:`SlicePrescription`; :func:`cut_slab` applies it to
arrays indexed ``[x, y, z]``:

- ``orientation``: ``axial``, ``coronal`` or ``sagittal`` (see :data:`AXES`);
- ``slice``: mm from the phantom centre along the slice normal, the centre of the slice stack;
- ``slices`` and ``spacing``: the number of slices (default 1) and their centre-to-centre distance in mm
  (default the phantom's voxel size along the normal, i.e. contiguous slices);
- ``fov``: the in-plane region in mm, one number for a square or ``[u, v]``;
- ``offset``: ``[u, v]`` mm from the phantom centre to the centre of that region (default ``[0, 0]``).

This module is the same in the bmc-mcp and mrzero-mcp packages (they share no library); keep the two copies identical.
"""
from __future__ import annotations

import json
import math
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

#: Array axes (u, v, normal) of each orientation; arrays are indexed [x, y, z].
AXES = {"axial": (0, 1, 2), "coronal": (0, 2, 1), "sagittal": (1, 2, 0)}
#: Settings keys that make up a prescription.
SETTINGS_KEYS = ("slice", "orientation", "fov", "offset", "slices", "spacing")
#: Tissue fraction (gm + wm) at which a voxel counts as brain when looking for the middle of the brain.
BRAIN_THRESHOLD = 0.5
#: Most slices one simulation takes.
MAX_SLICES = 64


class SliceError(ValueError):
    """The slice prescription is invalid or outside the phantom; the message is shown to the user."""


def _number(key: str, value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise SliceError(f"{key} must be a finite number, got {value!r}")
    return float(value)


def _pair(key: str, value: Any, scalar: bool) -> tuple[float, float]:
    if scalar and not isinstance(value, (list, tuple)):
        number = _number(key, value)
        return number, number
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise SliceError(f"{key} must be {'a number or ' if scalar else ''}a pair [u, v] of numbers in mm, got {value!r}")
    return _number(key, value[0]), _number(key, value[1])


@dataclass(frozen=True)
class SlicePrescription:
    """Which slabs of a 3D phantom to simulate. ``None`` position: the middle of the brain; ``None`` fov: the whole phantom."""

    orientation: str = "axial"
    position: float | None = None  # mm from the phantom centre along the normal: the centre of the stack
    fov: tuple[float, float] | None = None  # mm, in-plane size along u and v
    offset: tuple[float, float] = (0.0, 0.0)  # mm, centre of the in-plane region along u and v
    slices: int = 1
    spacing: float | None = None  # mm between slice centres; None: the voxel size along the normal

    @classmethod
    def given(cls, raw: Mapping[str, Any]) -> bool:
        return any(raw.get(key) is not None for key in SETTINGS_KEYS)

    @classmethod
    def parse(cls, raw: Mapping[str, Any]) -> "SlicePrescription":
        orientation = raw.get("orientation")
        if orientation is None:
            orientation = "axial"
        if orientation not in AXES:
            raise SliceError(f"orientation must be one of {', '.join(AXES)}, got {orientation!r}")
        position = None if raw.get("slice") is None else _number("slice", raw["slice"])
        fov = None if raw.get("fov") is None else _pair("fov", raw["fov"], scalar=True)
        if fov is not None and min(fov) <= 0:
            raise SliceError(f"fov must be greater than 0 mm, got {raw['fov']!r}")
        offset = (0.0, 0.0) if raw.get("offset") is None else _pair("offset", raw["offset"], scalar=False)
        slices = 1
        if raw.get("slices") is not None:
            value = raw["slices"]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value) or not 1 <= value <= MAX_SLICES:
                raise SliceError(f"slices must be a whole number from 1 to {MAX_SLICES}, got {value!r}")
            slices = int(value)
        spacing = None if raw.get("spacing") is None else _number("spacing", raw["spacing"])
        if spacing is not None and spacing <= 0:
            raise SliceError(f"spacing must be greater than 0 mm, got {spacing:g}")
        return cls(orientation, position, fov, offset, slices, spacing)


def _extent(n: int, size: float, fov_mm: float | None) -> int:
    """Voxels of an in-plane axis kept for a region of ``fov_mm``: same parity as ``n`` so a centred crop stays centred."""
    if fov_mm is None:
        return n
    kept = n - 2 * round((n - fov_mm / size) / 2)
    return int(min(n, max(kept, 1 if n % 2 else 2)))


def _start(n: int, count: int, size: float, offset_mm: float) -> int:
    """First voxel of a run of ``count`` voxels centred ``offset_mm`` from the axis centre, moved inside the phantom when it would leave it."""
    return int(min(max((n - count) // 2 + round(offset_mm / size), 0), n - count))


def brain_centres(brain: np.ndarray | None, fov: Sequence[float]) -> dict[str, float]:
    """Default slice position (mm from the phantom centre) per orientation: the middle, along the normal, of the
    planes holding a voxel of ``brain`` (the gm + wm fraction map, indexed [x, y, z]) at or above :data:`BRAIN_THRESHOLD`.
    The phantom centre without a map or without such a voxel."""
    centres = {}
    for orientation, (_, _, normal) in AXES.items():
        position = 0.0
        if brain is not None:
            n, dw = brain.shape[normal], fov[normal] * 1e3 / brain.shape[normal]
            planes = np.flatnonzero((brain >= BRAIN_THRESHOLD).any(axis=tuple(a for a in range(3) if a != normal)))
            if len(planes) > 0:
                position = ((planes[0] + planes[-1] + 1) / 2 - n / 2) * dw
        centres[orientation] = round(float(position), 3)
    return centres


def cut_slab(arrays: Sequence[np.ndarray], fov: Sequence[float], prescription: SlicePrescription,
             brain: np.ndarray | None = None) -> tuple[list[np.ndarray], dict]:
    """Cut the prescribed slabs, one voxel thick each, out of arrays indexed ``[..., x, y, z]`` (leading axes are kept).

    ``fov`` is the phantom extent (x, y, z) in metres; ``brain`` is the gm + wm fraction map used to find the
    default position (see :func:`brain_centres`).
    Returns the arrays with axes ``[..., u, v, normal]`` (normal length = the number of slices, in order of
    increasing position) and the applied prescription in mm: ``{"orientation", "position", "thickness",
    "fov": [u, v]}``, the position being the centre of the stack, plus ``"offset": [u, v]`` when the region is
    not centred and ``"slices"``, ``"spacing"`` and ``"positions"`` (each slab's centre) for more than one slice.
    """
    au, av, normal = AXES[prescription.orientation]
    shape = arrays[0].shape[-3:]
    sizes = [fov[a] * 1e3 / shape[a] for a in range(3)]  # voxel size in mm
    n, dw = shape[normal], sizes[normal]
    position = prescription.position
    if position is None:
        position = brain_centres(brain, fov)[prescription.orientation] if brain is not None else 0.0
    spacing = dw if prescription.spacing is None else prescription.spacing
    count = prescription.slices
    wanted = [position + (i - (count - 1) / 2) * spacing for i in range(count)]
    half = n * dw / 2
    outside = [p for p in wanted if not -half <= p <= half]
    if outside:
        where = f"slice position {position:g} mm" if count == 1 else \
            f"the stack of {count} slices {spacing:g} mm apart around {position:g} mm (from {wanted[0]:g} to {wanted[-1]:g} mm)"
        raise SliceError(f"{where} is outside the phantom: the {prescription.orientation} range is -{half:g} to {half:g} mm from the centre")
    # Rounded first: a position on a voxel boundary (float32 phantom extents blur it by ~1e-7) belongs to the upper voxel.
    planes = [min(int(math.floor(round(p / dw + n / 2, 6))), n - 1) for p in wanted]
    if len(set(planes)) < count:
        raise SliceError(f"multiple slices sample the same voxel plane; increase the spacing to at least {dw:g} mm or move the stack away from the edge")
    fov_uv = (None, None) if prescription.fov is None else prescription.fov
    keep = {au: _extent(shape[au], sizes[au], fov_uv[0]), av: _extent(shape[av], sizes[av], fov_uv[1])}
    start = {au: _start(shape[au], keep[au], sizes[au], prescription.offset[0]),
             av: _start(shape[av], keep[av], sizes[av], prescription.offset[1])}
    cut = []
    for array in arrays:
        lead = array.ndim - 3
        index: list[Any] = [slice(None)] * array.ndim
        for axis, kept in keep.items():
            index[lead + axis] = slice(start[axis], start[axis] + kept)
        index[lead + normal] = planes
        order = [*range(lead), *(lead + a for a in (au, av, normal))]
        cut.append(np.array(array[tuple(index)].transpose(order), order="C"))  # owns its memory: not a view of the phantom
    centres = [round((k + 0.5 - n / 2) * dw, 3) for k in planes]
    applied: dict[str, Any] = {
        "orientation": prescription.orientation, "position": round((centres[0] + centres[-1]) / 2, 3), "thickness": round(dw, 3),
        "fov": [round(keep[au] * sizes[au], 3), round(keep[av] * sizes[av], 3)],
    }
    offset = [round((start[a] + keep[a] / 2 - shape[a] / 2) * sizes[a], 3) for a in (au, av)]
    if any(offset):
        applied["offset"] = offset
    if count > 1:
        applied.update(slices=count, spacing=round(spacing, 3), positions=centres)
    return cut, applied


#: Echo-free T1 weighting of the scout, PD (1 - exp(-TR / T1)) at this TR [s]: white matter brighter than gray matter, CSF dark.
SCOUT_TR = 0.5
#: Tissue values of the scout for phantoms made of tissue fractions only: the weighting above at 3 T (BrainWeb PD and T1).
SCOUT_TISSUES = {"wm": 0.32, "gm": 0.22, "csf": 0.12, "fat": 0.74, "vessels": 0.25}


def write_scout(root: Path, key: str, volume: np.ndarray, meta: dict) -> dict:
    """Store a scout volume indexed [x, y, z] as ``scout.f32`` [nz, ny, nx], scaled to a peak of 1, plus ``meta.json``, under
    ``root/<key>`` (the ``phantom_scout`` tool of ``pulseos.sim/1``). Returns the parts; an existing entry is kept."""
    target = root / key
    if (target / "meta.json").exists():
        return json.loads((target / "meta.json").read_text())["parts"]
    peak = float(volume.max())
    stored = np.ascontiguousarray((volume / peak if peak > 0 else volume).transpose(2, 1, 0), dtype="<f4")
    parts = {"scout": {"file": "scout.f32", "shape": list(stored.shape), "dtype": "float32"}}
    root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{key[:12]}-", dir=root))
    try:
        stored.tofile(staging / "scout.f32")
        (staging / "meta.json").write_text(json.dumps({**meta, "parts": parts}, allow_nan=False))
        for child in staging.iterdir():
            os.chmod(child, 0o644)
        os.chmod(staging, 0o755)
        try:
            os.rename(staging, target)
        except OSError:
            pass  # another writer stored the same key first; the content is identical by construction
    finally:
        if staging.exists():
            for child in staging.iterdir():
                child.unlink()
            staging.rmdir()
    return parts
