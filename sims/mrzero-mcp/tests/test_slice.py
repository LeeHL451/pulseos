"""A 3D phantom is cut to one slice for a 2D sequence: the cut, the reply, and the simulation on a non-square grid."""
from __future__ import annotations

import json
import os
from pathlib import Path

import anyio
import numpy as np
import pytest

from mrzero_mcp.phantoms import PhantomMaps, cut_phantom, tubes
from mrzero_mcp.simulate import Settings, SimulationError, simulate
from mrzero_mcp.slab import SlicePrescription

from test_server import SEQ as SEQ_FILE, _session, key

SEQ = SEQ_FILE.read_text()

SHAPE = (24, 20, 12)  # 10 mm voxels: fov 240 x 200 x 120 mm


def head(coded: bool = False) -> PhantomMaps:
    """A box head: wm in x 6-17, y 5-14, z 2-7, a gm shell around it (x 4-19, y 3-16, z 1-8), air elsewhere.

    With ``coded`` the B0 and B1 maps hold the voxel index (10000 x + 100 y + z), so a cut shows which voxels it took
    (not a map to simulate: the off-resonance is far too large).
    """
    wm, gm = np.zeros(SHAPE, np.float32), np.zeros(SHAPE, np.float32)
    gm[4:20, 3:17, 1:9] = 1
    wm[6:18, 5:15, 2:8] = 1
    gm -= wm
    x, y, z = np.meshgrid(*(np.arange(n) for n in SHAPE), indexing="ij")
    body = wm + gm
    return PhantomMaps(
        id="head", title="head", description="", fov=(0.24, 0.2, 0.12),
        PD=body * (0.7 * wm + 0.8 * gm) / np.maximum(body, 1), T1=np.where(wm > 0, 0.83, np.where(gm > 0, 1.56, 1.0)).astype(np.float32),
        T2=np.where(body > 0, 0.08, 0.1).astype(np.float32), T2dash=0.1 * body, D=0 * body,
        B0=(10000 * x + 100 * y + z).astype(np.float32) if coded else 0 * body,
        B1=np.stack([10000 * x + 100 * y + z + 0.5 if coded else 1 + 0 * body]).astype(np.float32),
        tissues={"gm": gm, "wm": wm},
    )


@pytest.mark.parametrize("settings, position, plane, shape, fov", [
    ({}, -5.0, 5, (24, 20, 1), (0.24, 0.2, 0.01)),
    ({"orientation": "coronal"}, 5.0, 10, (24, 12, 1), (0.24, 0.12, 0.01)),
    ({"orientation": "sagittal"}, 5.0, 12, (20, 12, 1), (0.2, 0.12, 0.01)),
    ({"orientation": "coronal", "fov": 140}, 5.0, 10, (14, 12, 1), (0.14, 0.12, 0.01)),
])
def test_the_cut_takes_every_map_from_the_same_voxels(settings: dict, position: float, plane: int, shape: tuple, fov: tuple) -> None:
    cut, applied = cut_phantom(head(coded=True), Settings.parse(settings).slab)
    assert applied["position"] == position and applied["thickness"] == 10.0
    assert applied["fov"] == [round(fov[0] * 1e3), round(fov[1] * 1e3)]
    assert cut.PD.shape == cut.B0.shape == cut.T1.shape == cut.tissues["wm"].shape == shape and cut.B1.shape == (1, *shape)
    np.testing.assert_allclose(cut.fov, fov)
    # Every voxel's own index is in B0: decode where each cut voxel came from, then check B1 and the tissues agree.
    index = cut.B0.astype(int)
    x, y, z = index // 10000, index // 100 % 100, index % 100
    fixed = {"axial": z, "coronal": y, "sagittal": x}[applied["orientation"]]
    assert (fixed == plane).all()
    np.testing.assert_array_equal(cut.B1[0], 10000 * x + 100 * y + z + 0.5)
    for name, mask in head(coded=True).tissues.items():
        np.testing.assert_array_equal(cut.tissues[name], mask[x, y, z])


def test_the_cut_is_not_a_copy_of_the_view() -> None:
    cut, _ = cut_phantom(head(), SlicePrescription(position=-35))
    assert cut.PD.flags["C_CONTIGUOUS"] and cut.B0.base is None


def test_a_phantom_that_already_is_one_slice_ignores_the_settings() -> None:
    flat = tubes()
    cut, applied = cut_phantom(flat, SlicePrescription("coronal", 99.0, (5.0, 5.0)))
    assert cut is flat and applied is None
    result = simulate(SEQ, flat, Settings.parse({"slice": 99, "orientation": "sagittal", "fov": 5}), "cpu", lambda d, t: None)
    assert result.slice is None


def test_a_2d_sequence_is_simulated_on_the_slice_and_reports_it() -> None:
    settings = {"resolution": 16}
    default = simulate(SEQ, head(), Settings.parse(settings), "cpu", lambda d, t: None)
    assert default.slice == {"orientation": "axial", "position": -5.0, "thickness": 10.0, "fov": [240.0, 200.0]}
    assert default.stats["imageMax"] > 0
    cropped = simulate(SEQ, head(), Settings.parse({**settings, "fov": 100}), "cpu", lambda d, t: None)
    assert cropped.slice["fov"] == [100.0, 100.0]
    assert cropped.arrays["image"].shape == default.arrays["image"].shape  # the sequence still decides the image grid
    assert cropped.stats["imageMean"] != default.stats["imageMean"]


def test_a_non_square_slice_is_simulated_with_the_slice_in_its_own_axes() -> None:
    result = simulate(SEQ, head(), Settings.parse({"resolution": 16, "orientation": "coronal"}), "cpu", lambda d, t: None)
    assert result.slice == {"orientation": "coronal", "position": 5.0, "thickness": 10.0, "fov": [240.0, 120.0]}
    assert result.stats["imageMax"] > 0
    sagittal = simulate(SEQ, head(), Settings.parse({"resolution": 16, "orientation": "sagittal"}), "cpu", lambda d, t: None)
    assert sagittal.slice["fov"] == [200.0, 120.0] and sagittal.stats["imageMax"] > 0
    assert not np.allclose(np.abs(sagittal.arrays["image"]), np.abs(result.arrays["image"]))


@pytest.mark.parametrize("settings, message", [
    ({"slice": 70}, "slice position 70 mm is outside the phantom: the axial range is -60 to 60 mm"),
    ({"orientation": "sagittal", "slice": -130}, "the sagittal range is -120 to 120 mm"),
    ({"orientation": "oblique"}, "orientation must be one of axial, coronal, sagittal"),
    ({"slice": 55}, "the slice holds no tissue"),
    ({"fov": 0}, "fov must be greater than 0"),
    ({"fov": "wide"}, "fov must be a finite number"),
    ({"slice": "mid"}, "slice must be a finite number"),
])
def test_bad_slice_settings_are_input_errors(settings: dict, message: str) -> None:
    with pytest.raises(SimulationError, match=message):
        simulate(SEQ, head(), Settings.parse(settings), "cpu", lambda d, t: None)


def write_npz(directory: Path) -> None:
    phantom = head()
    directory.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(directory / "brainweb-3d.npz", FOV=np.array(phantom.fov, np.float32), PD_map=phantom.PD, T1_map=phantom.T1,
                        T2_map=phantom.T2, T2dash_map=phantom.T2dash, D_map=phantom.D, B0_map=phantom.B0, B1_map=phantom.B1,
                        **{f"tissue_{n}": m for n, m in phantom.tissues.items()})


def test_the_server_stores_the_slice_in_the_reply_and_meta(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(os.environ, "MRZERO_PHANTOMS", str(tmp_path / "phantoms"))
    write_npz(tmp_path / "phantoms")

    async def body(session):
        ok = await session.call_tool("simulate", {"seqText": SEQ, "seqHash": "h", "phantom": "brainweb-3d", "resultKey": key("s"),
                                                  "settings": {"resolution": 16, "orientation": "coronal", "slice": 12, "fov": 140}})
        bad = await session.call_tool("simulate", {"seqText": SEQ, "seqHash": "h", "phantom": "brainweb-3d", "resultKey": key("t"),
                                                   "settings": {"orientation": "oblique"}})
        info = (await session.call_tool("engine_info", {})).structuredContent
        return ok, bad, info

    ok, bad, info = anyio.run(_session, tmp_path, body)
    assert not ok.isError, ok.content
    expected = ok.structuredContent["slice"]
    assert expected == {"orientation": "coronal", "position": 15.0, "thickness": 10.0, "fov": [140.0, 120.0]}
    assert json.loads((tmp_path / key("s") / "meta.json").read_text())["slice"] == expected
    assert bad.isError and "orientation must be one of" in bad.content[0].text and "engine error" not in bad.content[0].text
    assert info["engineVersion"].endswith("+mrzero-mcp." + info["version"])


def test_a_stack_simulates_each_slice_and_stacks_the_arrays() -> None:
    progress: list[tuple[int, int]] = []
    settings = {"resolution": 16, "slice": -10, "slices": 3, "spacing": 20}
    stack = simulate(SEQ, head(), Settings.parse(settings), "cpu", lambda d, t: progress.append((d, t)))
    # Wanted at -30, -10 and +10 mm; each slab is the 10 mm voxel holding its position.
    assert stack.slice == {"orientation": "axial", "position": -5.0, "thickness": 10.0, "fov": [240.0, 200.0],
                           "slices": 3, "spacing": 20.0, "positions": [-25.0, -5.0, 15.0]}
    ny, nx = stack.grid["ny"], stack.grid["nx"]
    assert stack.arrays["image"].shape == stack.arrays["kspace"].shape == (3, ny, nx)
    assert stack.arrays["signal"].shape == (3, stack.grid["adcCount"], stack.grid["samplesPerAdc"]) and stack.grid["slices"] == 3
    # Each slice is the single-slice simulation at its own position.
    for i, position in enumerate((-25, -5, 15)):
        one = simulate(SEQ, head(), Settings.parse({"resolution": 16, "slice": position}), "cpu", lambda d, t: None)
        np.testing.assert_allclose(stack.arrays["image"][i], one.arrays["image"], rtol=1e-4, atol=1e-6)
    assert progress[-1][0] == progress[-1][1] and progress[-1][1] == 3 * stack.stats["repetitions"]


def test_an_empty_slice_of_a_stack_is_zero_and_warned_about() -> None:
    stack = simulate(SEQ, head(), Settings.parse({"resolution": 16, "slice": 30, "slices": 3, "spacing": 20}), "cpu", lambda d, t: None)
    # Slabs at z planes 7, 9 and 11: the head ends at plane 8.
    assert np.abs(stack.arrays["image"][2]).max() == 0 and np.abs(stack.arrays["image"][1]).max() == 0 and np.abs(stack.arrays["image"][0]).max() > 0
    assert "slices 2, 3 of 3 hold no tissue; their images are 0" in stack.warnings


def test_the_server_offers_a_scout_of_a_3d_phantom(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(os.environ, "MRZERO_PHANTOMS", str(tmp_path / "phantoms"))
    write_npz(tmp_path / "phantoms")

    async def body(session):
        return (await session.call_tool("phantom_scout", {"phantom": "brainweb-3d", "resultKey": key("scout")}),
                await session.call_tool("phantom_scout", {"phantom": "tubes", "resultKey": key("tubes")}))

    scout, flat = anyio.run(_session, tmp_path, body)
    assert not scout.isError, scout.content
    reply = scout.structuredContent
    assert reply["parts"]["scout"]["shape"] == [12, 20, 24] and reply["centres"] == {"axial": -10.0, "coronal": 0.0, "sagittal": 0.0}
    volume = np.fromfile(tmp_path / key("scout") / "scout.f32", "<f4").reshape(12, 20, 24)
    assert volume.max() == 1 and volume[4, 10, 12] > volume[4, 4, 5] > 0  # wm brighter than gm, gm brighter than air
    assert flat.isError and "is one slice" in flat.content[0].text


def test_the_slab_module_is_the_same_in_both_engines() -> None:
    from pathlib import Path

    sims = Path(__file__).parents[2]
    assert (sims / "mrzero-mcp/src/mrzero_mcp/slab.py").read_bytes() == (sims / "bmc-mcp/src/bmc_mcp/slab.py").read_bytes()
