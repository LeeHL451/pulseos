"""Sequences the engine cannot simulate fail with a message that says what it found and what it supports."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from mrzero_mcp.phantoms import tubes
from mrzero_mcp.simulate import Settings, SimulationError, simulate

DATA = Path(__file__).parent / "data"
GRE2D = (DATA / "gre2d.seq").read_text()


def fail(seq_text: str) -> str:
    with pytest.raises(SimulationError) as raised:
        simulate(seq_text, tubes(), Settings(), "cpu", lambda done, total: None)
    return str(raised.value)


def blocks(seq_text: str, **zero: int) -> str:
    """Zero a column of every block: RF (index 2) or ADC (index 6)."""
    columns = {"rf": 2, "adc": 6}
    out, inside = [], False
    for line in seq_text.splitlines():
        if line.startswith("["):
            inside = line.strip() == "[BLOCKS]"
        elif inside and re.match(r"\s*\d+\s", line):
            fields = line.split()
            for name in zero:
                fields[columns[name]] = "0"
            line = "  ".join(fields)
        out.append(line)
    return "\n".join(out) + "\n"


def test_no_adc() -> None:
    assert fail(blocks(GRE2D, adc=0)) == "the sequence has no ADC samples, so nothing is acquired to reconstruct"


def test_no_rf() -> None:
    assert "has no RF pulse" in fail(blocks(GRE2D, rf=0))


def test_adc_events_with_different_sample_counts() -> None:
    uneven = GRE2D.replace("\n2 64 50000", "\n2 32 100000", 1)
    assert uneven != GRE2D
    message = fail(uneven)
    assert re.search(r"different sample counts \(32 samples x \d+, 64 samples x \d+\)", message)


def test_three_dimensional_encoding() -> None:
    message = fail((DATA / "gre3d.seq").read_text())
    assert message == "the ADC trajectory covers 3 kz planes; the MRzero engine reconstructs single-slice 2D Cartesian sequences only"


def test_radial_trajectory() -> None:
    message = fail((DATA / "radial.seq").read_text())
    assert "not a set of readout lines along kx" in message and "16 readouts" in message and "radial" in message


def test_repeated_lines_from_several_slices() -> None:
    message = fail((DATA / "gre2d_2slices.seq").read_text())
    assert "32 readout lines at only 16 distinct ky positions" in message and "several slices" in message


def test_phantom_larger_than_the_field_of_view_simulates_with_a_wrap_warning() -> None:
    result = simulate((DATA / "gre2d_fov100.seq").read_text(), tubes(), Settings(), "cpu", lambda done, total: None)
    assert any('phantom "tubes" fills 144 x 134 mm' in w and "field of view is 100 x 100 mm" in w and "wraps around" in w
               for w in result.warnings)
    fits = simulate(GRE2D, tubes(), Settings(), "cpu", lambda done, total: None)
    assert not any("wraps around" in w for w in fits.warnings)


@pytest.mark.parametrize("edit,expected", [
    (lambda t: t.replace("minor 5", "minor 6"), "declares Pulseq version 1.6.0"),
    (lambda t: t.replace("major 1", "major 2"), "declares Pulseq version 2.5.0"),
    (lambda t: "[VERSION]\nmajor 1\nminor 5\nrevision 0\n[BLOCKS]\n1 2 3\n", "MRzero could not read the .seq file"),
    (lambda t: "not a seq", "MRzero could not read the .seq file:"),
])
def test_unreadable_files_name_the_problem(edit, expected: str) -> None:
    message = fail(edit(GRE2D))
    assert expected in message and not message.startswith("engine error")


def test_valid_sequence_still_simulates() -> None:
    result = simulate(GRE2D, tubes(), Settings(), "cpu", lambda done, total: None)
    assert result.grid["cartesian"] and result.warnings == []
