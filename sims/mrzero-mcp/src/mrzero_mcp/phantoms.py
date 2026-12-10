"""Phantoms offered by the server.

- ``tubes``: a numeric phantom generated in code: six vials with distinct T1/T2 in air.
- ``brainweb-axial``: one axial slice of BrainWeb subject 04 at 3 T, prepared once by
  :func:`prepare_brainweb` (needs network) and stored as ``<phantom dir>/brainweb-axial.npz``.
- ``brainweb-3d``: the whole head of BrainWeb subject 04 at 2 mm isotropic, prepared with the
  slice and stored as ``<phantom dir>/brainweb-3d.npz``. A 2D sequence is simulated on one axial
  slice of it (:func:`axial_slice`; by default the slice of ``brainweb-axial``).

``tubes`` and ``brainweb-axial`` are 2D (one voxel in z). Maps use SI units: T1/T2/T2' in s, D in 1e-3 mm^2/s, B0 in Hz.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from pathlib import Path

import numpy as np

#: Tissue properties at 3 T, taken from MRzero's ``brainweb_data.json`` (field "3").
TUBES = [
    # (name, x [m], y [m], radius [m], T1 [s], T2 [s], PD)
    ("fat-like", -0.050, -0.045, 0.022, 0.37, 0.125, 1.0),
    ("wm-like", 0.000, -0.045, 0.022, 0.83, 0.075, 0.7),
    ("gm-like", 0.050, -0.045, 0.022, 1.56, 0.083, 0.8),
    ("long-T2", -0.050, 0.045, 0.022, 1.20, 0.300, 0.9),
    ("short-T2", 0.000, 0.045, 0.022, 1.00, 0.030, 0.9),
    ("csf-like", 0.050, 0.045, 0.022, 4.16, 1.650, 1.0),
]
TUBES_FOV = 0.2
TUBES_N = 128
SLICE_THICKNESS = 0.003

BRAINWEB_FILE = "brainweb-axial.npz"
BRAINWEB_SUBJECT = 4
BRAINWEB_SLICE = 220  # 0.5 mm voxels; z = 220 * 0.5 - 90.5 = 19.5 mm, through the lateral ventricles
BRAINWEB_3D_FILE = "brainweb-3d.npz"
#: Default slice of the 3D brain for 2D sequences: z of ``BRAINWEB_SLICE`` from the volume centre, in metres.
BRAINWEB_3D_SLICE_Z = BRAINWEB_SLICE * 0.5e-3 - 0.181 / 2


@dataclass(frozen=True)
class PhantomMaps:
    """Parameter maps of one phantom, shape (nx, ny, nz); B1 has a leading coil axis."""

    id: str
    title: str
    description: str
    fov: tuple[float, float, float]
    PD: np.ndarray
    T1: np.ndarray
    T2: np.ndarray
    T2dash: np.ndarray
    D: np.ndarray
    B0: np.ndarray
    B1: np.ndarray
    tissues: dict[str, np.ndarray]

    def content_hash(self) -> str:
        """``sha256:<hex>`` over the maps and geometry, so results can be cached by content."""
        digest = hashlib.sha256()
        digest.update(json.dumps({"id": self.id, "fov": self.fov}).encode())
        for array in (self.PD, self.T1, self.T2, self.T2dash, self.D, self.B0, self.B1):
            digest.update(np.ascontiguousarray(array, dtype=np.float32).tobytes())
        return f"sha256:{digest.hexdigest()}"

    def info(self) -> dict:
        nx, ny, nz = self.PD.shape
        return {
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "dims": [nx, ny, nz],
            "fov": list(self.fov),
            "tissues": sorted(self.tissues),
            "hash": self.content_hash(),
        }


def tubes() -> PhantomMaps:
    """Six vials with distinct relaxation times, for contrast checks."""
    n = TUBES_N
    axis = (np.arange(n) - n / 2 + 0.5) * (TUBES_FOV / n)
    x, y = np.meshgrid(axis, axis, indexing="ij")
    shape = (n, n, 1)
    PD, T1, T2 = (np.zeros(shape, np.float32) for _ in range(3))
    tissues: dict[str, np.ndarray] = {}
    for name, cx, cy, radius, t1, t2, pd in TUBES:
        mask = ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2)[..., None]
        PD[mask], T1[mask], T2[mask] = pd, t1, t2
        tissues[name] = mask.astype(np.float32)
    T1[PD == 0], T2[PD == 0] = 1.0, 0.1
    return PhantomMaps(
        id="tubes",
        title="Relaxation tubes",
        description="Numeric phantom: six vials (fat-, WM-, GM-, CSF-like, long and short T2) at 3 T, 200 mm FOV.",
        fov=(TUBES_FOV, TUBES_FOV, SLICE_THICKNESS),
        PD=PD, T1=T1, T2=T2,
        T2dash=np.full(shape, 0.1, np.float32) * (PD > 0),
        D=np.zeros(shape, np.float32),
        B0=np.zeros(shape, np.float32),
        B1=np.ones((1, *shape), np.float32),
        tissues=tissues,
    )


def _maps_from_fractions(fractions: dict[str, np.ndarray], props: dict, density: dict) -> dict[str, np.ndarray]:
    pd = sum(density[t] * fractions[t] for t in fractions)
    weights = {t: density[t] * fractions[t] / np.maximum(pd, 1e-9) for t in fractions}
    maps = {}
    for key, prop in (("T1_map", "T1"), ("T2_map", "T2"), ("T2dash_map", "T2'"), ("D_map", "ADC")):
        maps[key] = sum(weights[t] * props[t][prop] for t in fractions)
    maps["PD_map"] = pd
    return maps


def prepare_brainweb_3d(directory: Path, cache: Path) -> Path:
    """Store the whole BrainWeb subject 04 head at 2 mm isotropic (4x4x4 means of the 0.5 mm volume)."""
    from MRzeroCore.phantom.brainweb import generate_B0_B1, load_tissue

    config = json.loads((Path(__import__("MRzeroCore").__file__).parent / "phantom/brainweb/brainweb_data.json").read_text())
    fractions = {}
    for tissue, aliases in config["download-aliases"].items():
        fraction = 0
        for alias in aliases:
            # RAS [x, y, z] = 362 x 434 x 362 at 0.5 mm; drop the odd edge voxels, then 4x4x4 means.
            volume = load_tissue(BRAINWEB_SUBJECT, alias, cache)[1:361, 1:433, 1:361]
            fraction = fraction + volume.reshape(90, 4, 108, 4, 90, 4).mean(axis=(1, 3, 5))
        fractions[tissue] = np.clip(fraction, 0, 1)
    maps = _maps_from_fractions(fractions, config["props"]["3"], config["density"])
    # Pad x (180 mm) to the y extent (216 mm) so the in-plane FOV is square.
    pad = ((9, 9), (0, 0), (0, 0))
    out = {k: np.pad(v, pad).astype(np.float32) for k, v in maps.items()}
    mask = out["PD_map"] > 1e-3
    B0, B1 = generate_B0_B1(mask)
    out["B0_map"] = B0.astype(np.float32)
    out["B1_map"] = B1[None].astype(np.float32)
    for t in fractions:
        out[f"tissue_{t}"] = np.pad(fractions[t], pad).astype(np.float32)
    out["FOV"] = np.array([0.216, 0.216, 0.180], np.float32)
    path = directory / BRAINWEB_3D_FILE
    np.savez_compressed(path, **out)
    return path


def prepare_brainweb(directory: Path, cache: Path | None = None) -> Path:
    """Download BrainWeb subject 04 and store one 1 mm axial slice as an ``.npz`` phantom, and the 3D head.

    Raw segmentations come from the BrainWeb database (https://brainweb.bic.mni.mcgill.ca/);
    tissue properties and the download helper from MRzero-Core.
    """
    from MRzeroCore.phantom.brainweb import generate_B0_B1, load_tissue

    config = json.loads((Path(__import__("MRzeroCore").__file__).parent / "phantom/brainweb/brainweb_data.json").read_text())
    cache = cache or directory / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    props = config["props"]["3"]
    density = config["density"]
    fractions = {}
    for tissue, aliases in config["download-aliases"].items():
        fraction = 0
        for alias in aliases:
            volume = load_tissue(BRAINWEB_SUBJECT, alias, cache)
            # 0.5 mm -> 1 mm in-plane (2x2 mean), 2 mm slab through the chosen slice.
            slab = volume[:, :, BRAINWEB_SLICE - 2:BRAINWEB_SLICE + 2].mean(axis=2)
            fraction = fraction + slab.reshape(181, 2, 217, 2).mean(axis=(1, 3))
        fractions[tissue] = np.clip(fraction, 0, 1)
    pd = sum(density[t] * fractions[t] for t in fractions)
    weights = {t: density[t] * fractions[t] / np.maximum(pd, 1e-9) for t in fractions}
    maps = {}
    for key, prop in (("T1_map", "T1"), ("T2_map", "T2"), ("T2dash_map", "T2'"), ("D_map", "ADC")):
        maps[key] = sum(weights[t] * props[t][prop] for t in fractions)
    # Pad x (181 mm) to the y extent (217 mm) so the FOV is square.
    pad = ((18, 18), (0, 0))
    out = {k: np.pad(v, pad)[..., None].astype(np.float32) for k, v in maps.items()}
    out["PD_map"] = np.pad(pd, pad)[..., None].astype(np.float32)
    mask = out["PD_map"] > 1e-3
    B0, B1 = generate_B0_B1(mask)
    out["B0_map"] = B0.astype(np.float32)
    out["B1_map"] = B1.astype(np.float32)
    for t in fractions:
        out[f"tissue_{t}"] = np.pad(fractions[t], pad)[..., None].astype(np.float32)
    out["FOV"] = np.array([0.217, 0.217, SLICE_THICKNESS], np.float32)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / BRAINWEB_FILE
    np.savez_compressed(path, **out)
    prepare_brainweb_3d(directory, cache)
    return path


def brainweb_3d(directory: Path) -> PhantomMaps | None:
    """The prepared 3D BrainWeb head, or None when it has not been prepared."""
    path = directory / BRAINWEB_3D_FILE
    if not path.exists():
        return None
    with np.load(path) as data:
        return PhantomMaps(
            id="brainweb-3d",
            title="BrainWeb brain, 3D",
            description="BrainWeb subject 04, whole head at 2 mm isotropic, 3 T tissue values, synthetic B0/B1 maps. "
                        "2D sequences are simulated on one axial slice (setting slice, in mm from the centre; default +19.5 mm, through the lateral ventricles).",
            fov=tuple(float(v) for v in data["FOV"]),  # type: ignore[arg-type]
            PD=data["PD_map"], T1=data["T1_map"], T2=data["T2_map"], T2dash=data["T2dash_map"], D=data["D_map"],
            B0=data["B0_map"], B1=data["B1_map"],
            tissues={k.removeprefix("tissue_"): data[k] for k in data.files if k.startswith("tissue_")},
        )


def axial_slice(phantom: PhantomMaps, z: float | None = None) -> PhantomMaps:
    """One axial slice of a 3D phantom, as a 2D phantom of the slice's thickness.

    ``z`` is in metres from the volume centre; default :data:`BRAINWEB_3D_SLICE_Z`.
    """
    nz = phantom.PD.shape[2]
    if nz == 1:
        return phantom
    dz = phantom.fov[2] / nz
    z = BRAINWEB_3D_SLICE_Z if z is None else z
    k = int(np.floor(z / dz + nz / 2))
    if not 0 <= k < nz:
        raise ValueError(f"slice z = {z * 1e3:g} mm is outside the phantom (+/- {phantom.fov[2] * 500:g} mm)")
    cut = lambda a: np.ascontiguousarray(a[..., k:k + 1])  # noqa: E731
    return replace(
        phantom, fov=(phantom.fov[0], phantom.fov[1], dz),
        PD=cut(phantom.PD), T1=cut(phantom.T1), T2=cut(phantom.T2), T2dash=cut(phantom.T2dash), D=cut(phantom.D),
        B0=cut(phantom.B0), B1=cut(phantom.B1), tissues={n: cut(m) for n, m in phantom.tissues.items()},
    )


def brainweb(directory: Path) -> PhantomMaps | None:
    """The prepared BrainWeb slice, or None when it has not been prepared."""
    path = directory / BRAINWEB_FILE
    if not path.exists():
        return None
    with np.load(path) as data:
        tissues = {k.removeprefix("tissue_"): data[k] for k in data.files if k.startswith("tissue_")}
        b1 = data["B1_map"]
        return PhantomMaps(
            id="brainweb-axial",
            title="BrainWeb brain, axial slice",
            description="BrainWeb subject 04, 1 mm axial slice through the lateral ventricles, 3 T tissue values, synthetic B0/B1 maps.",
            fov=tuple(float(v) for v in data["FOV"]),  # type: ignore[arg-type]
            PD=data["PD_map"], T1=data["T1_map"], T2=data["T2_map"], T2dash=data["T2dash_map"], D=data["D_map"],
            B0=data["B0_map"], B1=b1 if b1.ndim == 4 else b1[None],
            tissues=tissues,
        )


class PhantomLibrary:
    """Phantoms available to this server; loaded maps are cached."""

    def __init__(self, directory: Path):
        self.directory = directory
        self._cache: dict[str, PhantomMaps] = {}

    def all(self) -> list[PhantomMaps]:
        found = [self.get("tubes")]
        for phantom_id in ("brainweb-axial", "brainweb-3d"):
            maps = self.get(phantom_id, missing_ok=True)
            if maps is not None:
                found.insert(0, maps)
        return found

    def get(self, phantom_id: str, missing_ok: bool = False) -> PhantomMaps | None:
        if phantom_id in self._cache:
            return self._cache[phantom_id]
        loaders = {"tubes": lambda: tubes(), "brainweb-axial": lambda: brainweb(self.directory), "brainweb-3d": lambda: brainweb_3d(self.directory)}
        maps = loaders[phantom_id]() if phantom_id in loaders else None
        if maps is None:
            if missing_ok:
                return None
            raise KeyError(f'unknown phantom "{phantom_id}"; call list_phantoms')
        self._cache[phantom_id] = maps
        return maps
