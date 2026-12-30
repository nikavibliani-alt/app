"""The live runner and its helpers must load on an older Python than the one the tests run on: the MacBook helper started a price run with `python`, and a line that
only compiles on Python 3.12 (quotes of the same kind inside an f-string) stopped every run before it began, with no failed-run record to show for it."""
import os
import shutil
import subprocess

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FILES = ["pricing_calm_live.py", "pricing_shadow.py", "calm_pricing/engine.py", "calm_pricing/config.py", "calm_pricing/watchdog.py", "scripts/price_watchdog.py", "minihotel_auth.py"]


@pytest.mark.parametrize("py", ["python3.11", "python3.10"])
def test_the_live_files_compile_on_an_older_python(py):
    exe = shutil.which(py)
    if not exe:
        pytest.skip(f"{py} is not installed here")
    for f in FILES:
        r = subprocess.run([exe, "-m", "py_compile", os.path.join(ROOT, f)], capture_output=True, text=True)
        assert r.returncode == 0, f"{f} does not compile on {py}: {r.stderr[-300:]}"
