"""Tissue parameters from pulseq-cest YAML entries, applied to a phantom's maps.

The host sends ``{set, hash, tissues: {<tissue or "*">: {id, yaml}}}``. :func:`resolve_params`
parses the YAML once at the tool boundary into frozen :class:`TissueParams`, one per phantom tissue;
:func:`apply_params` is a pure function from phantom maps to phantom maps.

MRzero models the water pool only. ``water_pool.f`` is the proton density, ``t1``/``t2`` are in
seconds (or ``r1``/``r2`` in 1/s). ``b0_inhom`` and ``rel_b1`` are per entry in the YAML format but global for MRzero's
B0 and B1 maps, so entries must agree. The MT and CEST pools of the entries in use are not simulated; their
count is reported as ``ignoredPools`` in the reply, summed over the distinct entries.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, replace
from typing import Any

import numpy as np
import yaml

from .phantoms import PhantomMaps

DEFAULT_GAMMA = 267.5153  # rad / (s * uT), pulseq-cest's 1H value


# PyYAML follows YAML 1.1, where a float needs a dot: it loads `62e-3` as a string. pulseq-cest
# files use that form, and the pulseq-cest tools read it as a number.
_YAML12_FLOAT = re.compile(r"^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$")
# The pulseq-cest format gives a pool's relaxation as times (s) or as rates (1/s).
_RELAXATION = (("t1", "r1"), ("t2", "r2"))


class ParamsError(ValueError):
    """The parameters cannot be applied; the message is shown to the user."""


@dataclass(frozen=True)
class TissueParams:
    entry: str
    t1: float
    t2: float
    pd: float
    b0_inhom_ppm: float
    rel_b1: float
    b0_tesla: float | None
    gamma: float
    extra_pools: int

    def b0_offset_hz(self) -> float:
        """``b0_inhom`` as a frequency offset: ppm * 1e-6 * B0 [T] * gamma [rad/(s*uT)] * 1e6 / 2pi."""
        if self.b0_inhom_ppm == 0:
            return 0.0
        if self.b0_tesla is None:
            raise ParamsError(f'entry "{self.entry}" sets b0_inhom but has no b0 (field strength in tesla)')
        return self.b0_inhom_ppm * 1e-6 * self.b0_tesla * self.gamma * 1e6 / (2 * math.pi)


@dataclass(frozen=True)
class ResolvedParams:
    set: str
    hash: str
    tissues: dict[str, TissueParams]
    ignored_pools: int

    def reply(self) -> dict[str, Any]:
        return {
            "set": self.set,
            "hash": self.hash,
            "tissues": {name: {"entry": p.entry, "t1": p.t1, "t2": p.t2, "pd": p.pd} for name, p in self.tissues.items()},
            **({"ignoredPools": self.ignored_pools} if self.ignored_pools else {}),
        }


def _number(entry: str, field: str, value: Any, *, positive: bool = False) -> float:
    if isinstance(value, str) and _YAML12_FLOAT.match(value):
        value = float(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ParamsError(f'entry "{entry}": {field} must be a number, got {value!r}')
    if positive and value <= 0:
        raise ParamsError(f'entry "{entry}": {field} must be positive, got {value}')
    return float(value)


def parse_entry(entry: str, text: str) -> TissueParams:
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise ParamsError(f'entry "{entry}": the YAML does not parse: {error}') from error
    if not isinstance(doc, dict):
        raise ParamsError(f'entry "{entry}": expected a YAML mapping with a water_pool')
    water = doc.get("water_pool")
    if not isinstance(water, dict):
        raise ParamsError(f'entry "{entry}": water_pool is missing; MRzero needs it for f, t1 and t2')
    if "f" not in water:
        raise ParamsError(f'entry "{entry}": water_pool.f is missing')
    values = {"f": _number(entry, "water_pool.f", water["f"], positive=True)}
    for time, rate in _RELAXATION:
        if time in water:
            values[time] = _number(entry, f"water_pool.{time}", water[time], positive=True)
        elif rate in water:
            values[time] = 1 / _number(entry, f"water_pool.{rate}", water[rate], positive=True)
        else:
            raise ParamsError(f'entry "{entry}": water_pool.{time} is missing (give {time} in seconds or {rate} in 1/s)')
    cest = doc.get("cest_pool")
    extra = (1 if doc.get("mt_pool") else 0) + (len(cest) if isinstance(cest, dict) else 0)
    b0 = doc.get("b0")
    return TissueParams(
        entry=entry, t1=values["t1"], t2=values["t2"], pd=values["f"],
        b0_inhom_ppm=_number(entry, "b0_inhom", doc.get("b0_inhom", 0.0)),
        rel_b1=_number(entry, "rel_b1", doc.get("rel_b1", 1.0), positive=True),
        b0_tesla=None if b0 is None else _number(entry, "b0", b0, positive=True),
        gamma=_number(entry, "gamma", doc.get("gamma", DEFAULT_GAMMA), positive=True),
        extra_pools=extra,
    )


def _check_global(used: list[TissueParams]) -> None:
    """b0_inhom and rel_b1 move whole maps, so every entry in use must ask for the same values."""
    first = used[0]
    for other in used[1:]:
        for label, a, b in (("b0_inhom", first.b0_inhom_ppm, other.b0_inhom_ppm), ("rel_b1", first.rel_b1, other.rel_b1),
                            ("the B0 offset in Hz (b0_inhom with b0 and gamma)", first.b0_offset_hz(), other.b0_offset_hz())):
            if not math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-12):
                raise ParamsError(
                    f'entries "{first.entry}" and "{other.entry}" differ in {label} ({a:g} vs {b:g}); '
                    "MRzero applies one B0 offset and one B1 scale to the whole phantom, so they must be equal")


def resolve_params(raw: dict[str, Any], phantom: PhantomMaps) -> ResolvedParams:
    set_id, tissues = raw.get("set"), raw.get("tissues")
    if not isinstance(set_id, str) or not isinstance(raw.get("hash"), str) or not isinstance(tissues, dict):
        raise ParamsError("params must be {set: str, hash: str, tissues: {<tissue or *>: {id, yaml}}}")
    parsed: dict[str, TissueParams] = {}
    by_entry: dict[str, TissueParams] = {}
    for tissue in sorted(phantom.tissues):
        ref = tissues.get(tissue, tissues.get("*"))
        if ref is None:
            raise ParamsError(
                f'parameter set "{set_id}" has no entry for tissue "{tissue}" of phantom "{phantom.id}" '
                f'(it covers: {", ".join(sorted(tissues)) or "nothing"})')
        if not isinstance(ref, dict) or not isinstance(ref.get("id"), str) or not isinstance(ref.get("yaml"), str):
            raise ParamsError(f'params.tissues["{tissue}"] must have a string id and yaml')
        if ref["id"] not in by_entry:
            by_entry[ref["id"]] = parse_entry(ref["id"], ref["yaml"])
        parsed[tissue] = by_entry[ref["id"]]
    entries = list(by_entry.values())
    _check_global(entries)
    ignored = sum(p.extra_pools for p in entries)
    return ResolvedParams(set=set_id, hash=raw["hash"], tissues=parsed, ignored_pools=ignored)


def apply_params(phantom: PhantomMaps, tissues: dict[str, TissueParams]) -> PhantomMaps:
    """Rebuild PD, T1, T2 from the tissue fraction maps; shift B0 and scale B1 by the (shared) entry values.

    Voxels without proton density keep the phantom's own T1 and T2. T2' and D are untouched.
    """
    names = sorted(phantom.tissues)
    fractions = np.stack([phantom.tissues[n].astype(np.float64) for n in names])
    weight = lambda attr: np.array([getattr(tissues[n], attr) for n in names], np.float64).reshape(-1, 1, 1, 1)  # noqa: E731
    pd_t = weight("pd")
    pd = (pd_t * fractions).sum(axis=0)
    occupied = pd > 0
    safe = np.where(occupied, pd, 1.0)
    t1 = np.where(occupied, (pd_t * weight("t1") * fractions).sum(axis=0) / safe, phantom.T1)
    t2 = np.where(occupied, (pd_t * weight("t2") * fractions).sum(axis=0) / safe, phantom.T2)
    shared = tissues[names[0]]
    return replace(
        phantom,
        PD=pd.astype(np.float32), T1=t1.astype(np.float32), T2=t2.astype(np.float32),
        B0=(phantom.B0 + shared.b0_offset_hz()).astype(np.float32),
        B1=(phantom.B1 * shared.rel_b1).astype(np.float32),
    )
