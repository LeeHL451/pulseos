"""2D sequences are simulated on one slice of the brain phantom; 3D sequences on the whole volume."""
from __future__ import annotations

import json
from pathlib import Path

import anyio
import numpy as np
import pytest

from bmc_mcp.simulate import _sequence, is_3d
from conftest import PARAMS, PARAMS_NO_AMIDE, cest_seq, key, layered_brain, readout_seq, session

WATER = (PARAMS_NO_AMIDE.replace("f: 1.0, t1: 1.3, t2: 0.075", "f: 0.5, t1: 4.0, t2: 2.0")
         .replace("mt_pool: {f: 0.05, t1: 1.3, t2: 1.0e-5, k: 23, dw: 0, lineshape: Lorentzian}\n", ""))
BRAIN_PARAMS = {"set": "brain", "hash": "sha256:" + "0" * 64,
                "tissues": {t: {"id": t, "yaml": y} for t, y in {"wm": PARAMS, "gm": PARAMS_NO_AMIDE, "csf": WATER, "vessels": WATER, "fat": WATER}.items()}}
KZ = [0, 1, -1, 2]


@pytest.fixture(scope="module")
def sequences(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    d = tmp_path_factory.mktemp("seqs")
    return {
        "2d": readout_seq(d / "2d.seq"),
        "multislice": readout_seq(d / "ms.seq", slices=3),
        "3d": readout_seq(d / "3d.seq", kz=KZ),
        "3d-arbitrary": readout_seq(d / "3da.seq", kz=KZ, arbitrary_blip=True),
        "constant-kz": readout_seq(d / "const.seq", kz=[1, 1, 1, 1]),
        "3d-single-shot": readout_seq(d / "3dss.seq", single_shot_kz=True),
        "spoiler-after-adc": readout_seq(d / "spoil.seq", z_spoiler_after_adc=True),
        "cest": cest_seq(d / "cest.seq"),
    }


@pytest.mark.parametrize("name, expected", [
    ("2d", False), ("multislice", False), ("3d", True), ("3d-arbitrary", True), ("constant-kz", False), ("cest", False),
    ("3d-single-shot", True), ("spoiler-after-adc", False)])
def test_a_sequence_is_3d_when_kz_is_phase_encoded(sequences: dict[str, str], name: str, expected: bool) -> None:
    assert is_3d(_sequence(sequences[name])) is expected


def run(tmp_path: Path, seq: str, settings: dict | None, params: dict = BRAIN_PARAMS, phantom: str = "brainweb-3d", tag: str = "a"):
    phantoms = layered_brain(tmp_path / "phantoms")
    args = {"seqText": seq, "seqHash": "h", "phantom": phantom, "resultKey": key(tag + json.dumps(settings)), "params": params}
    if settings is not None:
        args["settings"] = settings

    async def body(client):
        return await client.call_tool("simulate", args)

    result = anyio.run(session, tmp_path / "out", body, phantoms)
    return result, tmp_path / "out" / args["resultKey"]


def part(folder: Path, name: str, shape: list[int]) -> np.ndarray:
    return np.fromfile(folder / f"{name}.f32", "<f4").reshape(shape)


def test_a_2d_sequence_defaults_to_the_middle_of_the_brain(tmp_path: Path, sequences: dict[str, str]) -> None:
    result, folder = run(tmp_path, sequences["2d"], None)
    assert not result.isError, result.content
    reply = result.structuredContent
    # gm + wm fill z planes 0-3 of the six: the middle is -2 mm; the 2 mm slab holding it is centred at -1 mm.
    assert reply["slice"] == {"orientation": "axial", "position": -1.0, "thickness": 2.0, "fov": [16.0, 12.0]}
    assert reply["parts"]["maps"]["shape"] == [5, 1, 6, 8]
    assert json.loads((folder / "meta.json").read_text())["slice"] == reply["slice"]
    maps = part(folder, "maps", [5, 1, 6, 8])
    assert maps[4].max() == 1 and maps[2].max() == 0  # wm only: plane z = 2 holds no gm
    assert reply["spectrum"]["meanOf"] == ["gm", "wm"] and reply["warnings"] == []


def test_two_slice_positions_give_different_spectra(tmp_path: Path, sequences: dict[str, str]) -> None:
    (wm, wm_folder), (gm, gm_folder) = (run(tmp_path, sequences["2d"], {"slice": z}) for z in (-5.0, 1.0))
    assert wm.structuredContent["slice"]["position"] == -5.0 and gm.structuredContent["slice"]["position"] == 1.0
    mean_wm, mean_gm = (part(f, "spectrum", [3, 3])[1] for f in (wm_folder, gm_folder))
    assert not np.allclose(mean_wm, mean_gm, atol=1e-3)
    # wm carries the amide pool and gm does not: the +3.5 ppm point (last) is lower in the wm slice.
    assert mean_wm[-1] < mean_gm[-1] - 0.005


@pytest.mark.parametrize("settings, maps_shape, expected", [
    ({"orientation": "coronal"}, [5, 1, 6, 8], {"orientation": "coronal", "position": 1.0, "thickness": 2.0, "fov": [16.0, 12.0]}),
    ({"orientation": "sagittal"}, [5, 1, 6, 6], {"orientation": "sagittal", "position": 1.0, "thickness": 2.0, "fov": [12.0, 12.0]}),
    ({"fov": 8}, [5, 1, 4, 4], {"orientation": "axial", "position": -1.0, "thickness": 2.0, "fov": [8.0, 8.0]}),
    ({"fov": 500, "slice": 0}, [5, 1, 6, 8], {"orientation": "axial", "position": 1.0, "thickness": 2.0, "fov": [16.0, 12.0]}),
])
def test_orientation_and_fov_shape_the_slab(tmp_path: Path, sequences: dict[str, str], settings: dict, maps_shape: list[int], expected: dict) -> None:
    result, folder = run(tmp_path, sequences["2d"], settings)
    assert not result.isError, result.content
    assert result.structuredContent["slice"] == expected
    assert result.structuredContent["parts"]["maps"]["shape"] == maps_shape
    assert part(folder, "maps", maps_shape).shape == tuple(maps_shape)


def test_a_cest_sequence_without_a_readout_is_2d(tmp_path: Path, sequences: dict[str, str]) -> None:
    result, _ = run(tmp_path, sequences["cest"], None)
    assert not result.isError, result.content
    assert result.structuredContent["slice"]["position"] == -1.0
    assert result.structuredContent["parts"]["maps"]["shape"] == [5, 1, 6, 8]


@pytest.mark.parametrize("name", ["3d", "3d-arbitrary"])
def test_a_3d_sequence_keeps_the_whole_volume(tmp_path: Path, sequences: dict[str, str], name: str) -> None:
    result, folder = run(tmp_path, sequences[name], None)
    assert not result.isError, result.content
    reply = result.structuredContent
    assert "slice" not in reply and reply["parts"]["maps"]["shape"] == [5, 6, 6, 8] and reply["warnings"] == []
    assert "slice" not in json.loads((folder / "meta.json").read_text())
    maps = part(folder, "maps", [5, 6, 6, 8])
    assert maps[4].sum() == 6 * 4 * 3 and maps[2].sum() == 6 * 4


def test_a_3d_sequence_warns_that_the_slice_settings_were_not_used(tmp_path: Path, sequences: dict[str, str]) -> None:
    result, _ = run(tmp_path, sequences["3d"], {"slice": 2, "orientation": "coronal", "fov": 8})
    assert not result.isError, result.content
    reply = result.structuredContent
    assert "slice" not in reply and reply["parts"]["maps"]["shape"] == [5, 6, 6, 8]
    assert reply["warnings"] == ["slice, orientation and fov apply to 2D sequences only; this 3D sequence is simulated on the whole phantom"]


@pytest.mark.parametrize("settings, message", [
    ({"slice": 30}, "slice position 30 mm is outside the phantom: the axial range is -6 to 6 mm"),
    ({"orientation": "coronal", "slice": -7}, "the coronal range is -6 to 6 mm"),
    ({"orientation": "oblique"}, "orientation must be one of axial, coronal, sagittal"),
    ({"fov": 0}, "fov must be greater than 0"),
    ({"fov": "wide"}, "fov must be a finite number"),
    ({"thickness": 3}, "unknown settings: thickness"),
    ({"slice": 4.5}, "the simulated region holds no proton density in its gm or wm"),
])
def test_bad_slice_settings_are_input_errors(tmp_path: Path, sequences: dict[str, str], settings: dict, message: str) -> None:
    result, _ = run(tmp_path, sequences["2d"], settings)
    assert result.isError and message in result.content[0].text and "engine error" not in result.content[0].text
    assert not (tmp_path / "out").exists() or list((tmp_path / "out").iterdir()) == []


def test_a_3d_sequence_takes_bad_slice_settings_as_input_errors_too(tmp_path: Path, sequences: dict[str, str]) -> None:
    result, _ = run(tmp_path, sequences["3d"], {"orientation": "oblique"})
    assert result.isError and "orientation must be one of" in result.content[0].text


def test_the_voxel_phantom_has_no_slice_to_choose(tmp_path: Path, sequences: dict[str, str]) -> None:
    from conftest import voxel_params
    for settings in ({"slice": 0}, {"orientation": "axial"}, {"fov": 5}, {"resolution": 64}):
        result, _ = run(tmp_path, sequences["cest"], settings, params=voxel_params(PARAMS), phantom="voxel")
        assert result.isError, settings
    assert "no slice to choose" in result.content[0].text or "unknown settings" in result.content[0].text


def test_a_stack_of_slices_keeps_one_map_plane_per_slice(tmp_path: Path, sequences: dict[str, str]) -> None:
    result, folder = run(tmp_path, sequences["2d"], {"slice": -3, "slices": 3, "spacing": 2, "fov": [8, 4], "offset": [2, 0]})
    assert not result.isError, result.content
    reply = result.structuredContent
    assert reply["slice"] == {"orientation": "axial", "position": -3.0, "thickness": 2.0, "fov": [8.0, 4.0], "offset": [2.0, 0.0],
                              "slices": 3, "spacing": 2.0, "positions": [-5.0, -3.0, -1.0]}
    assert reply["parts"]["maps"]["shape"] == [5, 3, 2, 4]
    maps = part(folder, "maps", [5, 3, 2, 4])
    assert maps[:, :, :, :].sum() > 0 and reply["spectrum"]["meanOf"] == ["gm", "wm"]


def test_the_scout_of_the_brain_marks_tissue_and_names_the_default_centres(tmp_path: Path) -> None:
    phantoms = layered_brain(tmp_path / "phantoms")

    async def body(client):
        return (await client.call_tool("phantom_scout", {"phantom": "brainweb-3d", "resultKey": key("scout")}),
                await client.call_tool("phantom_scout", {"phantom": "voxel", "resultKey": key("voxel")}))

    scout, voxel = anyio.run(session, tmp_path / "out", body, phantoms)
    assert not scout.isError, scout.content
    reply = scout.structuredContent
    assert reply["parts"]["scout"] == {"file": "scout.f32", "shape": [6, 6, 8], "dtype": "float32"}
    assert reply["centres"] == {"axial": -2.0, "coronal": 0.0, "sagittal": 0.0}
    volume = part(tmp_path / "out" / key("scout"), "scout", [6, 6, 8])
    assert volume.max() == 1 and volume.min() >= 0
    assert voxel.isError and "no volume to plan on" in voxel.content[0].text
