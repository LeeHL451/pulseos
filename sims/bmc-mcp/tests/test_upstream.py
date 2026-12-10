"""Opt-in (network): the upstream APTw case matches the reference stored in pulseq-cest-library."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))


@pytest.mark.skipif(os.environ.get("BMC_TEST_UPSTREAM") != "1", reason="set BMC_TEST_UPSTREAM=1 to fetch pulseq-cest-library")
def test_aptw_3t_000_matches_the_upstream_reference() -> None:
    from validate_upstream import validate

    report = validate()
    assert report["offsets"] == 33
    # float32 storage limits the agreement to about 1e-7.
    assert report["maxAbsDifference"] < 1e-6
