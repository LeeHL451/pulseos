"""The slice prescription and the cut: pure functions, no engine."""
from __future__ import annotations

import numpy as np
import pytest

from bmc_mcp.slab import SlicePrescription, SliceError, cut_slab

FOV = (0.016, 0.012, 0.012)  # 8 x 6 x 6 voxels of 2 mm


def volume() -> np.ndarray:
    """Every voxel holds its own index, so a cut shows where it was taken from."""
    return np.arange(8 * 6 * 6, dtype=np.float32).reshape(8, 6, 6)


def brain() -> np.ndarray:
    mask = np.zeros((8, 6, 6), np.float32)
    mask[1:7, 1:5, 0:4] = 1  # gm + wm in z planes 0-3, y 1-4, x 1-6
    return mask


@pytest.mark.parametrize("orientation, shape, centre", [
    ("axial", (8, 6, 1), -1.0),      # z planes 0-3 -> middle at -2 mm, the slab holding it is centred at -1
    ("coronal", (8, 6, 1), 1.0),     # y planes 1-4 -> middle at 0, the slab above it is centred at +1
    ("sagittal", (6, 6, 1), 1.0),    # x planes 1-6 -> middle at 0
])
def test_default_slab_is_the_middle_of_the_brain(orientation: str, shape: tuple, centre: float) -> None:
    (cut,), applied = cut_slab([volume()], FOV, SlicePrescription(orientation), brain())
    assert cut.shape == shape
    assert applied["orientation"] == orientation and applied["position"] == centre and applied["thickness"] == 2.0
    assert applied["fov"] == [2.0 * shape[0], 2.0 * shape[1]]


def test_the_cut_takes_the_right_voxels_and_puts_the_normal_last() -> None:
    v = volume()
    (axial,), _ = cut_slab([v], FOV, SlicePrescription("axial", position=-5.0))
    np.testing.assert_array_equal(axial[..., 0], v[:, :, 0])
    (coronal,), applied = cut_slab([v], FOV, SlicePrescription("coronal", position=3.5))
    # In-plane axes (x, z); the slab is y = 5 (3.5 mm -> floor(1.75 + 3)), centred at +3 mm.
    np.testing.assert_array_equal(coronal[:, :, 0], v[:, 4, :])
    assert applied["position"] == 3.0
    (sagittal,), _ = cut_slab([v], FOV, SlicePrescription("sagittal", position=-7.0))
    np.testing.assert_array_equal(sagittal[:, :, 0], v[0, :, :])


def test_leading_axes_are_kept_for_every_array() -> None:
    coils = np.stack([volume(), -volume()])
    (cut_coils, cut_plain), _ = cut_slab([coils, volume()], FOV, SlicePrescription(position=1.0))
    assert cut_coils.shape == (2, 8, 6, 1) and cut_plain.shape == (8, 6, 1)
    np.testing.assert_array_equal(cut_coils[1], -cut_plain)


def test_fov_crops_the_centre_and_never_pads() -> None:
    v = volume()
    (cut,), applied = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(8.0, 8.0)))
    assert cut.shape == (4, 4, 1) and applied["fov"] == [8.0, 8.0]
    np.testing.assert_array_equal(cut[:, :, 0], v[2:6, 1:5, 0])
    (whole,), applied = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(500.0, 500.0)))
    assert whole.shape == (8, 6, 1) and applied["fov"] == [16.0, 12.0]
    (thin,), _ = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(0.1, 0.1)))
    assert thin.shape == (2, 2, 1)  # the smallest region that stays centred on an even grid


def test_without_a_brain_the_default_is_the_phantom_centre() -> None:
    (_,), applied = cut_slab([volume()], FOV, SlicePrescription())
    assert applied["position"] == 1.0  # the slab above the centre plane
    (_,), applied = cut_slab([volume()], FOV, SlicePrescription(), brain=np.zeros((8, 6, 6)))
    assert applied["position"] == 1.0


def test_position_outside_the_phantom_names_the_range() -> None:
    with pytest.raises(SliceError, match=r"slice position 9 mm is outside the phantom: the sagittal range is -8 to 8 mm"):
        cut_slab([volume()], FOV, SlicePrescription("sagittal", position=9.0))
    with pytest.raises(SliceError, match="axial range is -6 to 6 mm"):
        cut_slab([volume()], FOV, SlicePrescription(position=-6.5))
    (_,), applied = cut_slab([volume()], FOV, SlicePrescription(position=6.0))  # the edge belongs to the last slab
    assert applied["position"] == 5.0


@pytest.mark.parametrize("raw, message", [
    ({"orientation": "oblique"}, "orientation must be one of axial, coronal, sagittal"),
    ({"orientation": 3}, "orientation must be one of"),
    ({"fov": 0}, "fov must be greater than 0"),
    ({"fov": -5}, "fov must be greater than 0"),
    ({"fov": "wide"}, "fov must be a finite number"),
    ({"slice": "middle"}, "slice must be a finite number"),
    ({"slice": float("nan")}, "slice must be a finite number"),
    ({"fov": True}, "fov must be a finite number"),
    ({"fov": [100]}, "fov must be a number or a pair"),
    ({"fov": [100, 0]}, "fov must be greater than 0"),
    ({"offset": 5}, "offset must be a pair"),
    ({"offset": [5, "x"]}, "offset must be a finite number"),
    ({"slices": 0}, "slices must be a whole number from 1 to 64"),
    ({"slices": 2.5}, "slices must be a whole number"),
    ({"slices": 65}, "slices must be a whole number"),
    ({"spacing": 0}, "spacing must be greater than 0"),
])
def test_bad_settings_are_input_errors(raw: dict, message: str) -> None:
    with pytest.raises(SliceError, match=message):
        SlicePrescription.parse(raw)


def test_settings_parse_to_a_prescription() -> None:
    assert SlicePrescription.parse({}) == SlicePrescription("axial", None, None)
    assert SlicePrescription.parse({"orientation": "coronal", "slice": -3, "fov": 90}) == SlicePrescription("coronal", -3.0, (90.0, 90.0))
    assert SlicePrescription.parse({"fov": [120, 80], "offset": [10, -4], "slices": 5, "spacing": 4}) == \
        SlicePrescription("axial", None, (120.0, 80.0), (10.0, -4.0), 5, 4.0)
    assert not SlicePrescription.given({"slice": None}) and SlicePrescription.given({"fov": 1}) and SlicePrescription.given({"slices": 3})


def test_a_rectangular_fov_crops_each_axis_and_an_offset_moves_the_region() -> None:
    v = volume()
    (cut,), applied = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(8.0, 4.0)))
    assert cut.shape == (4, 2, 1) and applied["fov"] == [8.0, 4.0] and "offset" not in applied
    np.testing.assert_array_equal(cut[:, :, 0], v[2:6, 2:4, 0])
    (moved,), applied = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(8.0, 4.0), offset=(4.0, -2.0)))
    np.testing.assert_array_equal(moved[:, :, 0], v[4:8, 1:3, 0])
    assert applied["offset"] == [4.0, -2.0]
    # A region that would leave the phantom is moved back inside, and the reply says where it went.
    (edge,), applied = cut_slab([v], FOV, SlicePrescription(position=-5.0, fov=(8.0, 4.0), offset=(100.0, -100.0)))
    np.testing.assert_array_equal(edge[:, :, 0], v[4:8, 0:2, 0])
    assert applied["offset"] == [4.0, -4.0]


def test_a_stack_takes_one_plane_per_slice_in_order() -> None:
    v = volume()
    (stack,), applied = cut_slab([v], FOV, SlicePrescription("coronal", position=0.0, slices=3, spacing=4.0))
    # y planes at -4, 0, +4 mm -> voxels 1, 3, 5 (a centre on a boundary belongs to the upper voxel).
    assert stack.shape == (8, 6, 3)
    for i, y in enumerate((1, 3, 5)):
        np.testing.assert_array_equal(stack[:, :, i], v[:, y, :])
    assert applied["slices"] == 3 and applied["spacing"] == 4.0 and applied["positions"] == [-3.0, 1.0, 5.0]
    assert applied["position"] == 1.0 and applied["thickness"] == 2.0
    # Contiguous by default: the spacing is the voxel size.
    (contiguous,), applied = cut_slab([v], FOV, SlicePrescription(position=-1.0, slices=4))
    assert contiguous.shape == (8, 6, 4) and applied["positions"] == [-3.0, -1.0, 1.0, 3.0]
    np.testing.assert_array_equal(contiguous, v[:, :, 1:5])


def test_a_stack_must_fit_in_the_phantom() -> None:
    with pytest.raises(SliceError, match=r"the stack of 4 slices 3 mm apart around 2 mm \(from -2.5 to 6.5 mm\) is outside the phantom"):
        cut_slab([volume()], FOV, SlicePrescription(position=2.0, slices=4, spacing=3.0))


def test_default_centres_follow_the_brain() -> None:
    from bmc_mcp.slab import brain_centres

    assert brain_centres(brain(), FOV) == {"axial": -2.0, "coronal": 0.0, "sagittal": 0.0}
    assert brain_centres(None, FOV) == {"axial": 0.0, "coronal": 0.0, "sagittal": 0.0}


def test_the_scout_is_stored_once_as_float32_z_y_x(tmp_path) -> None:
    import json

    from bmc_mcp.slab import write_scout

    v = volume()
    parts = write_scout(tmp_path, "k" * 64, v, {"centres": {"axial": 1.0}})
    assert parts == {"scout": {"file": "scout.f32", "shape": [6, 6, 8], "dtype": "float32"}}
    stored = np.fromfile(tmp_path / ("k" * 64) / "scout.f32", "<f4").reshape(6, 6, 8)
    np.testing.assert_allclose(stored, v.transpose(2, 1, 0) / v.max())
    assert json.loads((tmp_path / ("k" * 64) / "meta.json").read_text())["centres"] == {"axial": 1.0}
    assert write_scout(tmp_path, "k" * 64, v * 0, {}) == parts  # an existing entry is kept


def test_the_slab_module_is_the_same_in_both_engines() -> None:
    from pathlib import Path

    sims = Path(__file__).parents[2]
    assert (sims / "bmc-mcp/src/bmc_mcp/slab.py").read_bytes() == (sims / "mrzero-mcp/src/mrzero_mcp/slab.py").read_bytes()


def test_duplicate_planes_are_not_a_stack() -> None:
    with pytest.raises(SliceError, match="same voxel plane"):
        cut_slab([volume()], FOV, SlicePrescription(position=0, slices=3, spacing=0.5))
