"""Build a recipe and print its model with pypulseq's calculate_kspace ADC trajectory (1/m).

Usage: python kspace_reference.py <recipe.py | bundled name> [JSON params]
"""

import json
import sys
import tempfile
import warnings
from pathlib import Path

import pypulseq as pp

from pulseos_seq.recipe import build_sequence, bundled_recipe, load_recipe
from pulseos_seq.scanner import load_profile

target = sys.argv[1]
params = json.loads(sys.argv[2]) if len(sys.argv) > 2 else None
if target.endswith(".py"):
    source, filename = Path(target).read_text(encoding="utf-8"), target
else:
    source, filename = bundled_recipe(target)
with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
    warnings.simplefilter("ignore")
    path = Path(tmp) / "out.seq"
    model = build_sequence(load_recipe(source, filename), load_profile("generic"), params, path)
    seq = pp.Sequence()
    seq.read(str(path))
    k_adc = seq.calculate_kspace()[0]
json.dump({"model": model, "kAdc": k_adc.tolist()}, sys.stdout, allow_nan=False)
