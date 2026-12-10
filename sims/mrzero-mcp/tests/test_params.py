"""Tissue parameters from pulseq-cest YAML: mapping onto the phantom maps and the reply."""
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pytest

from mrzero_mcp.params import apply_params, resolve_params
from mrzero_mcp.phantoms import PhantomLibrary, tubes
from mrzero_mcp.simulate import Settings, SimulationError, simulate

SEQ = (Path(__file__).parent / "data/gre2d.seq").read_text()
LIBRARY = Path(__file__).resolve().parents[3] / "profiles/sim-library"
HASH = "sha256:" + "0" * 64


def entry_yaml(f: float = 1.0, t1: float = 1.0, t2: float = 0.1, extra: str = "", b0_inhom: float = 0.0, rel_b1: float = 1.0) -> str:
    return f"water_pool: {{f: {f}, t1: {t1}, t2: {t2}}}\n{extra}b0: 3\ngamma: 267.5153\nb0_inhom: {b0_inhom}\nrel_b1: {rel_b1}\nscale: 1\n"


def library_params(set_id: str) -> dict:
    """The ``params`` argument the host would send for a shipped set."""
    tissues = json.loads((LIBRARY / f"sets/{set_id}.json").read_text())["tissues"]
    return {
        "set": set_id, "hash": HASH,
        "tissues": {t: {"id": e, "yaml": (LIBRARY / f"entries/{e}.yaml").read_text()} for t, e in tissues.items()},
    }


def uniform(**kwargs: float) -> dict:
    return {"set": "uniform", "hash": HASH, "tissues": {"*": {"id": "uniform-entry", "yaml": entry_yaml(**kwargs)}}}


def run(params: dict | None, phantom=None, settings: Settings | None = None):
    return simulate(SEQ, phantom or tubes(), settings or Settings(), "cpu", lambda done, total: None, params)


def test_tubes_set_reproduces_the_builtin_maps_and_image() -> None:
    phantom = tubes()
    applied = apply_params(phantom, resolve_params(library_params("tubes-3t"), phantom).tissues)
    for name in ("PD", "T1", "T2", "T2dash", "D", "B0", "B1"):
        np.testing.assert_allclose(getattr(applied, name), getattr(phantom, name), rtol=1e-6, err_msg=name)
    plain, with_params = run(None), run(library_params("tubes-3t"))
    assert with_params.stats["tissueMeans"] == pytest.approx(plain.stats["tissueMeans"], rel=1e-5)
    assert with_params.stats["imageMax"] == pytest.approx(plain.stats["imageMax"], rel=1e-5)
    assert plain.params is None


def test_reply_reports_what_was_applied() -> None:
    reply = run(library_params("tubes-3t")).params
    assert reply["set"] == "tubes-3t" and reply["hash"] == HASH
    assert reply["tissues"]["gm-like"] == {"entry": "tubes-3t-gm-like", "t1": 1.56, "t2": 0.083, "pd": 0.8}
    assert set(reply["tissues"]) == set(tubes().tissues)


def test_brainweb_set_reproduces_the_stored_maps() -> None:
    directory = Path(os.environ.get("MRZERO_PHANTOMS", Path.home() / ".cache/mrzero-mcp/phantoms"))
    phantom = PhantomLibrary(directory).get("brainweb-axial", missing_ok=True)
    if phantom is None:
        pytest.skip(f"BrainWeb slice not prepared in {directory}; run `mrzero-mcp prepare-phantoms` (needs network)")
    applied = apply_params(phantom, resolve_params(library_params("brainweb-3t"), phantom).tissues)
    for name in ("PD", "T1", "T2"):
        np.testing.assert_allclose(getattr(applied, name), getattr(phantom, name), rtol=1e-4, atol=1e-6, err_msg=name)
    np.testing.assert_array_equal(applied.B0, phantom.B0)
    with_params, plain = run(library_params("brainweb-3t"), phantom), run(None, phantom)
    assert with_params.stats["imageMax"] == pytest.approx(plain.stats["imageMax"], rel=1e-4)


def test_changing_one_tissue_changes_its_signal_and_not_the_geometry() -> None:
    base = library_params("tubes-3t")
    changed = json.loads(json.dumps(base))
    changed["tissues"]["gm-like"]["yaml"] = entry_yaml(f=0.8, t1=0.2, t2=0.083)
    before, after = run(base), run(changed)
    assert after.stats["tissueMeans"]["gm-like"] != pytest.approx(before.stats["tissueMeans"]["gm-like"], rel=0.05)
    for tissue in ("wm-like", "long-T2", "csf-like"):
        assert after.stats["tissueMeans"][tissue] == pytest.approx(before.stats["tissueMeans"][tissue], rel=0.05)
    assert after.grid == before.grid
    phantom = tubes()
    moved = apply_params(phantom, resolve_params(changed, phantom).tissues)
    assert ((moved.PD > 0) == (phantom.PD > 0)).all()


def test_star_covers_every_tissue_not_named() -> None:
    phantom = tubes()
    params = uniform(f=0.5, t1=2.0, t2=0.2)
    params["tissues"]["csf-like"] = {"id": "special", "yaml": entry_yaml(f=1.0, t1=4.0, t2=1.0)}
    resolved = resolve_params(params, phantom)
    assert {n: p.entry for n, p in resolved.tissues.items()} == {**{n: "uniform-entry" for n in phantom.tissues}, "csf-like": "special"}
    applied = apply_params(phantom, resolved.tissues)
    inside = phantom.tissues["wm-like"][..., 0] == 1
    assert (applied.T1[..., 0][inside] == np.float32(2.0)).all() and (applied.PD[..., 0][inside] == np.float32(0.5)).all()


def test_params_for_tissues_the_phantom_lacks_are_ignored() -> None:
    params = library_params("tubes-3t")
    params["tissues"]["not-in-phantom"] = {"id": "x", "yaml": "this: [is not valid"}
    assert run(params).params["tissues"].keys() == tubes().tissues.keys()


def test_uncovered_tissue_is_an_input_error() -> None:
    params = library_params("tubes-3t")
    del params["tissues"]["short-T2"]
    with pytest.raises(SimulationError, match=r'parameter set "tubes-3t" has no entry for tissue "short-T2" of phantom "tubes"'):
        run(params)


@pytest.mark.parametrize("text,message", [
    ("water_pool: [unclosed", r'entry "bad".*does not parse'),
    ("scale: 1\n", r'entry "bad": water_pool is missing'),
    (entry_yaml(t1=0), r'entry "bad": water_pool.t1 must be positive'),
    (entry_yaml(t2=-1), r'entry "bad": water_pool.t2 must be positive'),
    (entry_yaml(f=0), r'entry "bad": water_pool.f must be positive'),
    ("water_pool: {f: 1, t1: 1}\n", r'entry "bad": water_pool.t2 is missing'),
    ("water_pool: {f: 1, t1: fast, t2: 0.1}\n", r'entry "bad": water_pool.t1 must be a number, got \'fast\''),
    ("water_pool: {f: 1, r1: 0, r2: 10}\n", r'entry "bad": water_pool.r1 must be positive'),
])
def test_bad_entries_name_the_entry_and_field(text: str, message: str) -> None:
    params = {"set": "s", "hash": HASH, "tissues": {"*": {"id": "bad", "yaml": text}}}
    with pytest.raises(SimulationError, match=message):
        run(params)


def test_b0_inhom_and_rel_b1_must_agree_across_entries() -> None:
    for field, kwargs in (("b0_inhom", {"b0_inhom": 0.5}), ("rel_b1", {"rel_b1": 0.9})):
        params = uniform()
        params["tissues"]["gm-like"] = {"id": "other-entry", "yaml": entry_yaml(**kwargs)}
        with pytest.raises(SimulationError, match=rf'"uniform-entry" and "other-entry" differ in {field}'):
            run(params)


def test_b0_inhom_shifts_the_b0_map_in_hz_and_rel_b1_scales_b1() -> None:
    phantom = tubes()
    resolved = resolve_params(uniform(b0_inhom=1.0, rel_b1=0.8), phantom)
    applied = apply_params(phantom, resolved.tissues)
    # 1 ppm at 3 T with gamma = 267.5153 rad/(s*uT) = 42.5764 MHz/T: 1e-6 * 3 T * 42.5764e6 Hz/T = 127.729 Hz.
    np.testing.assert_allclose(applied.B0 - phantom.B0, 127.729, rtol=1e-5)
    np.testing.assert_allclose(applied.B1, phantom.B1 * 0.8, rtol=1e-6)


def test_exchange_pools_are_ignored_with_a_warning_naming_the_entry() -> None:
    extra = "mt_pool: {f: 0.1, t1: 1, t2: 1e-5, k: 20, dw: -2.5, lineshape: SuperLorentzian}\ncest_pool: {amide: {f: 0.001, t1: 1, t2: 0.1, k: 30, dw: 3.5}, noe: {f: 0.002, t1: 1, t2: 0.1, k: 20, dw: -3.5}}\n"
    params = uniform(extra=extra)
    warnings = run(params).warnings
    assert len(warnings) == 1
    assert 'entry "uniform-entry" has 3 MT/CEST pools' in warnings[0] and "Bloch-McConnell" in warnings[0]
    assert run(library_params("tubes-3t")).warnings == []


def single(text: str) -> dict:
    return {"set": "s", "hash": HASH, "tissues": {"*": {"id": "entry", "yaml": text}}}


def test_floats_written_without_a_dot_are_numbers() -> None:
    """pulseq-cest files write `t2: 62e-3`; YAML 1.1 (PyYAML) reads that as a string."""
    text = "water_pool: {\n  f: 1,\n  t1: 2.5,\n  t2: 71e-3, # a comment\n}\nb0: 3\ngamma: 267.5153\nb0_inhom: 1e-1\nrel_b1: 1\n"
    applied = resolve_params(single(text), tubes())
    tissue = applied.tissues["wm-like"]
    assert (tissue.t1, tissue.t2, tissue.b0_inhom_ppm) == (2.5, 0.071, 0.1)
    assert run(single(text)).params["tissues"]["wm-like"] == {"entry": "entry", "t1": 2.5, "t2": 0.071, "pd": 1.0}


def test_water_pool_given_as_rates_is_converted_to_times() -> None:
    rates = resolve_params(single("water_pool: {f: 0.8, r1: 0.5, r2: 20}\nb0: 3\n"), tubes()).tissues["wm-like"]
    assert (rates.pd, rates.t1, rates.t2) == (0.8, 2.0, 0.05)
    times = single(entry_yaml(f=0.8, t1=2.0, t2=0.05))
    assert run(single("water_pool: {f: 0.8, r1: 0.5, r2: 20}\nb0: 3\n")).stats["tissueMeans"] == run(times).stats["tissueMeans"]


def test_a_3d_phantom_is_simulated_on_one_axial_slice() -> None:
    from mrzero_mcp.phantoms import BRAINWEB_3D_SLICE_Z, PhantomMaps, axial_slice

    shape = (4, 4, 10)
    z = np.arange(10, dtype=np.float32).reshape(1, 1, 10) * np.ones(shape, np.float32)
    volume = PhantomMaps(
        id="cube", title="cube", description="", fov=(0.04, 0.04, 0.1), PD=np.ones(shape, np.float32), T1=z, T2=z, T2dash=z, D=z,
        B0=z, B1=z[None], tissues={"a": np.ones(shape, np.float32)},
    )
    centre = axial_slice(volume, 0.0)
    assert centre.PD.shape == (4, 4, 1) and centre.B1.shape == (1, 4, 4, 1)
    assert float(centre.T1[0, 0, 0]) == 5 and centre.fov == (0.04, 0.04, 0.01)
    assert float(axial_slice(volume, -0.05).T1[0, 0, 0]) == 0
    assert float(axial_slice(volume, 0.049).T1[0, 0, 0]) == 9
    assert float(axial_slice(volume).T1[0, 0, 0]) == int(np.floor(BRAINWEB_3D_SLICE_Z / 0.01 + 5))
    with pytest.raises(ValueError, match="outside the phantom"):
        axial_slice(volume, 0.06)
    flat = axial_slice(centre, 0.04)
    assert flat is centre
