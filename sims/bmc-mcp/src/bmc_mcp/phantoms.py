"""Phantoms of the bmc engine.

- ``voxel``: one voxel whose pools come from the parameter set (the Z-spectrum of one tissue).
- ``brainweb-3d``: the whole head of BrainWeb subject 04 at 2 mm isotropic, as tissue fraction
  maps (gm, wm, csf, vessels, fat). The engine simulates one Z-spectrum per tissue and stores the
  maps with them, so a viewer can mix the spectrum of any voxel. A 2D sequence is simulated on one
  slice of it (settings ``slice``, ``orientation``, ``fov``; see :mod:`slab`). Prepared once by
  :func:`prepare_brainweb_3d` (needs network) as ``<phantom dir>/brainweb-3d.npz``; the same grid
  and tissues as the MRzero engine's ``brainweb-3d``.

Raw segmentations come from the BrainWeb database (https://brainweb.bic.mni.mcgill.ca/; Collins et
al., IEEE TMI 1998; Aubert-Broche et al., NeuroImage 2006).
"""
from __future__ import annotations

import gzip
import hashlib
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .slab import SCOUT_TISSUES, brain_centres

BRAINWEB_3D_FILE = "brainweb-3d.npz"
BRAINWEB_URL = "https://brainweb.bic.mni.mcgill.ca/cgi/brainweb1"
BRAINWEB_SUBJECT = 4
#: BrainWeb fuzzy-model aliases that make up each tissue; the muscle, skin and dura classes count as fat,
#: as in the MRzero engine's phantom.
TISSUE_ALIASES = {"gm": ["gry"], "wm": ["wht"], "csf": ["csf"], "vessels": ["ves"], "fat": ["fat", "mus", "m-s", "dura", "fat2"]}
#: Raw volumes are 362 x 434 x 362 voxels of 0.5 mm in (z, y, x) file order.
RAW_SHAPE = (362, 434, 362)

VOXEL = {
    "id": "voxel",
    "title": "Single voxel",
    "description": "One voxel whose pools (water, MT, CEST) come from the parameter set.",
    "dims": [1, 1, 1],
    "fov": [0.0, 0.0, 0.0],
    "tissues": [],
    "hash": "sha256:" + hashlib.sha256(b"bmc-mcp voxel 1").hexdigest(),
}


@dataclass(frozen=True)
class TissuePhantom:
    """Tissue fraction maps, each of shape (nx, ny, nz), and the field of view in metres."""

    id: str
    title: str
    description: str
    fov: tuple[float, float, float]
    tissues: dict[str, np.ndarray]

    @property
    def names(self) -> list[str]:
        return sorted(self.tissues)

    def content_hash(self) -> str:
        digest = hashlib.sha256()
        digest.update(repr((self.id, self.fov, self.names)).encode())
        for name in self.names:
            digest.update(np.ascontiguousarray(self.tissues[name], dtype="<f4").tobytes())
        return f"sha256:{digest.hexdigest()}"

    def scout(self) -> np.ndarray:
        """A T1-weighted picture to plan slices on, indexed [x, y, z]: each tissue's :data:`slab.SCOUT_TISSUES` value times its fraction."""
        return sum(SCOUT_TISSUES.get(name, 0.2) * fraction for name, fraction in self.tissues.items())

    def centres(self) -> dict[str, float]:
        """The default slice position per orientation: the middle of the brain (see :func:`slab.brain_centres`)."""
        parenchyma = [self.tissues[n] for n in ("gm", "wm") if n in self.tissues]
        return brain_centres(sum(parenchyma) if parenchyma else None, self.fov)

    def info(self) -> dict:
        nx, ny, nz = self.tissues[self.names[0]].shape
        return {"id": self.id, "title": self.title, "description": self.description, "dims": [nx, ny, nz],
                "fov": list(self.fov), "tissues": self.names, "hash": self.content_hash()}


def _load_alias(alias: str, cache: Path) -> np.ndarray:
    """One BrainWeb fuzzy model as fractions 0..1, indexed [x, y, z] (RAS)."""
    name = f"subject{BRAINWEB_SUBJECT:02d}_{alias}"
    path = cache / f"{name}.i8.gz"
    if not path.exists():
        body = urllib.parse.urlencode({"do_download_alias": name, "format_value": "raw_byte", "zip_value": "gnuzip"}).encode()
        with urllib.request.urlopen(urllib.request.Request(BRAINWEB_URL, data=body), timeout=600) as response:  # noqa: S310 - fixed https URL
            data = response.read()
        partial = path.with_suffix(".part")
        partial.write_bytes(data)
        partial.rename(path)
    with gzip.open(path) as f:
        # The bytes are signed although BrainWeb labels them unsigned: shift to 0..255.
        raw = (np.frombuffer(f.read(), np.uint8) + np.uint8(128)).astype(np.float32)
    if alias == "ves":
        raw[raw == 1] = 0  # most of the vessel model's background is 1 instead of 0
    return raw.reshape(RAW_SHAPE).transpose(2, 1, 0) / 255.0


def prepare_brainweb_3d(directory: Path, cache: Path | None = None) -> Path:
    """Download BrainWeb subject 04 and store its tissue fractions at 2 mm isotropic (4x4x4 means)."""
    cache = cache or directory / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    out: dict[str, np.ndarray] = {}
    for tissue, aliases in TISSUE_ALIASES.items():
        fraction = 0
        for alias in aliases:
            volume = _load_alias(alias, cache)[1:361, 1:433, 1:361]
            fraction = fraction + volume.reshape(90, 4, 108, 4, 90, 4).mean(axis=(1, 3, 5))
        # Pad x (180 mm) to the y extent (216 mm) so the in-plane FOV is square.
        out[f"tissue_{tissue}"] = np.pad(np.clip(fraction, 0, 1), ((9, 9), (0, 0), (0, 0))).astype(np.float32)
    out["FOV"] = np.array([0.216, 0.216, 0.180], np.float32)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / BRAINWEB_3D_FILE
    np.savez_compressed(path, **out)
    return path


def brainweb_3d(directory: Path) -> TissuePhantom | None:
    path = directory / BRAINWEB_3D_FILE
    if not path.exists():
        return None
    with np.load(path) as data:
        return TissuePhantom(
            id="brainweb-3d",
            title="BrainWeb brain, 3D",
            description="BrainWeb subject 04, whole head at 2 mm isotropic. One Z-spectrum per tissue (gm, wm, csf, vessels, fat) "
                        "from the parameter set; a voxel's spectrum mixes them by its tissue fractions and proton densities. "
                        "A 2D sequence is simulated on one slice (settings slice, orientation, fov; default the middle of the brain, axial).",
            fov=tuple(float(v) for v in data["FOV"]),  # type: ignore[arg-type]
            tissues={k.removeprefix("tissue_"): data[k].astype(np.float32) for k in data.files if k.startswith("tissue_")},
        )


class PhantomLibrary:
    """Phantoms of this engine; the prepared brain is loaded once."""

    def __init__(self, directory: Path | None):
        self.directory = directory
        self._brain: TissuePhantom | None = None

    def brain(self, phantom_id: str) -> TissuePhantom | None:
        if self.directory is None:
            return None
        if self._brain is None:
            self._brain = brainweb_3d(self.directory)
        return self._brain if self._brain is not None and self._brain.id == phantom_id else None

    def all(self) -> list[dict]:
        brain = self.brain("brainweb-3d")
        return [VOXEL, *([brain.info()] if brain is not None else [])]
