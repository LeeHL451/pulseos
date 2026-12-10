"""End-to-end: the server over real MCP stdio, with progress and cancellation."""
from __future__ import annotations

import json
from pathlib import Path

import anyio
import numpy as np
import pytest
from mcp import ClientSession, McpError, types

from conftest import OFFSETS, PARAMS, PARAMS_NO_AMIDE, cest_seq, key, session, voxel_params


def spectrum(out: Path, result_key: str) -> np.ndarray:
    meta = json.loads((out / result_key / "meta.json").read_text())
    part = meta["parts"]["spectrum"]
    assert part["dtype"] == "float32"
    return np.fromfile(out / result_key / part["file"], "<f4").reshape(part["shape"])


def test_tools_and_z_spectrum(tmp_path: Path, seq_text: str) -> None:
    seen: list[tuple[float, float | None]] = []

    async def body(client: ClientSession):
        assert {t.name for t in (await client.list_tools()).tools} == {"engine_info", "list_phantoms", "simulate"}
        info = (await client.call_tool("engine_info", {})).structuredContent
        phantoms = (await client.call_tool("list_phantoms", {})).structuredContent["phantoms"]

        async def on_progress(progress: float, total: float | None, message: str | None) -> None:
            seen.append((progress, total))

        result = await client.call_tool("simulate", {"seqText": seq_text, "seqHash": "sha256:x", "phantom": "voxel",
                                                     "resultKey": key("a"), "params": voxel_params(PARAMS)}, progress_callback=on_progress)
        assert not result.isError, result.content
        plain = await client.call_tool("simulate", {"seqText": seq_text, "seqHash": "sha256:x", "phantom": "voxel",
                                                    "resultKey": key("b"), "params": voxel_params(PARAMS_NO_AMIDE)})
        return info, phantoms, result.structuredContent, plain.structuredContent

    info, phantoms, reply, plain = anyio.run(session, tmp_path, body)
    assert info["protocol"] == "pulseos.sim/1" and info["engine"] == "bmc" and info["license"] == "MIT"
    assert [p["id"] for p in phantoms] == ["voxel"]
    # One progress step per measured offset, the M0 scan included.
    assert [done for done, _ in seen][-1] == len(OFFSETS) and seen[-1][1] == len(OFFSETS)
    assert len(seen) >= len(OFFSETS)

    offsets, z, asym = spectrum(tmp_path, key("a"))
    assert reply["kind"] == "spectrum" and reply["parts"]["spectrum"]["shape"] == [3, len(OFFSETS) - 1]
    np.testing.assert_allclose(offsets, OFFSETS[1:])
    assert (z > 0).all() and (z < 1).all()
    stats = reply["spectrum"]
    # Direct water saturation puts the minimum on resonance.
    assert stats["min"]["ppm"] == 0 and stats["min"]["z"] == pytest.approx(float(z.min()), rel=1e-6)
    assert stats["pools"] == ["water", "mt", "amide"] and stats["m0Scans"] == 1
    markers = {m["name"]: m for m in stats["markers"]}
    # The offsets end at 4 ppm, too close to water for an MT reading, so no MT point is reported.
    assert markers["APT"]["ppm"] == 3.5 and markers["NOE"]["ppm"] == -3.5 and "MT" not in markers
    # The amide pool at +3.5 ppm lowers Z there, so MTRasym is positive; without it the spectrum is symmetric.
    assert markers["APT"]["mtrAsym"] > 0.005
    assert markers["NOE"]["mtrAsym"] is None and np.isnan(asym[offsets < 0]).all()
    assert abs({m["name"]: m for m in plain["spectrum"]["markers"]}["APT"]["mtrAsym"]) < 1e-4
    assert stats["mtrAsymPeak"]["ppm"] == 3.5


def test_rejects_bad_inputs(tmp_path: Path, seq_text: str) -> None:
    base = {"seqText": seq_text, "seqHash": "h", "phantom": "voxel", "params": voxel_params(PARAMS)}
    cases = {
        "hex": {**base, "resultKey": "../x"},
        "unknown phantom": {**base, "resultKey": key("c"), "phantom": "tubes"},
        "needs a parameter set": {k: v for k, v in base.items() if k != "params"} | {"resultKey": key("d")},
        "no water_pool": {**base, "resultKey": key("e"), "params": voxel_params("b0: 3\n")},
        "not valid YAML": {**base, "resultKey": key("f"), "params": voxel_params("water_pool: {f: 1")},
        "could not read the .seq": {**base, "resultKey": key("g"), "seqText": "not a seq"},
        "unknown settings": {**base, "resultKey": key("h"), "settings": {"resolution": 64}},
        "names several tissues": {**base, "resultKey": key("n"), "params": {**voxel_params(PARAMS), "tissues": {"wm": {"id": "a", "yaml": PARAMS}, "gm": {"id": "b", "yaml": PARAMS}}}},
        "it has no water_pool": {**base, "resultKey": key("o"), "params": voxel_params("b0: 3\n", tissue="wm")},
        "written for 3 T but the parameter set is for 7 T": {**base, "resultKey": key("k"), "params": voxel_params(PARAMS.replace("b0: 3", "b0: 7"))},
    }

    async def body(client: ClientSession):
        return {expected: await client.call_tool("simulate", args) for expected, args in cases.items()}

    for expected, result in anyio.run(session, tmp_path, body).items():
        assert result.isError and expected in result.content[0].text, (expected, result.content)
        assert "engine error:" not in result.content[0].text
    assert list(tmp_path.iterdir()) == []


def test_rejects_a_sequence_without_offsets(tmp_path: Path, seq_text: str) -> None:
    imaging = "\n".join(line for line in seq_text.splitlines() if not line.startswith(("offsets_ppm", "M0_offset")))

    async def body(client: ClientSession):
        return await client.call_tool("simulate", {"seqText": imaging, "seqHash": "h", "phantom": "voxel", "resultKey": key("i"), "params": voxel_params(PARAMS)})

    result = anyio.run(session, tmp_path, body)
    assert result.isError and "no offsets_ppm definition" in result.content[0].text


def test_cancel_stops_between_offsets(tmp_path: Path, seq_text: str) -> None:
    seen: list[float] = []

    async def body(client: ClientSession):
        started = anyio.Event()
        # The Python client does not cancel on its own; send the notification the TypeScript client sends on abort.
        request_id = client._request_id  # noqa: SLF001

        async def on_progress(progress: float, total: float | None, message: str | None) -> None:
            seen.append(progress)
            if progress >= 1:
                started.set()

        async def call():
            with pytest.raises(McpError, match="cancelled"):
                await client.call_tool("simulate", {"seqText": seq_text, "seqHash": "h", "phantom": "voxel", "resultKey": key("j"),
                                                    "params": voxel_params(PARAMS)}, progress_callback=on_progress)

        async with anyio.create_task_group() as group:
            group.start_soon(call)
            await started.wait()
            await client.send_notification(types.ClientNotification(types.CancelledNotification(
                params=types.CancelledNotificationParams(requestId=request_id))))
        # The server still answers after a cancelled call.
        return (await client.call_tool("engine_info", {})).structuredContent

    assert anyio.run(session, tmp_path, body)["engine"] == "bmc"
    assert max(seen) < len(OFFSETS)
    assert not (tmp_path / key("j")).exists()


def test_mt_point_needs_an_offset_far_from_water(tmp_path: Path) -> None:
    wide = cest_seq(tmp_path / "wide.seq", offsets=[-300.0, -20.0, -3.5, 0.0, 3.5, 20.0])

    async def body(client: ClientSession):
        with_mt = await client.call_tool("simulate", {"seqText": wide, "seqHash": "h", "phantom": "voxel", "resultKey": key("m"), "params": voxel_params(PARAMS)})
        without = await client.call_tool("simulate", {"seqText": wide, "seqHash": "h", "phantom": "voxel", "resultKey": key("n"),
                                                      "params": voxel_params(PARAMS.replace("mt_pool: {f: 0.05, t1: 1.3, t2: 1.0e-5, k: 23, dw: 0, lineshape: Lorentzian}\n", ""))})
        return with_mt.structuredContent, without.structuredContent

    with_mt, without = anyio.run(session, tmp_path / "out", body)
    markers = {m["name"]: m for m in with_mt["spectrum"]["markers"]}
    # Both sides reach 20 ppm; the negative one is reported. The MT pool lowers Z there.
    assert markers["MT"]["ppm"] == -20
    assert "MT" not in {m["name"] for m in without["spectrum"]["markers"]}
    plain_z = np.fromfile(tmp_path / "out" / key("n") / "spectrum.f32", "<f4").reshape(3, 5)[1][0]
    assert markers["MT"]["z"] < plain_z - 0.01
