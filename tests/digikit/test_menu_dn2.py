"""Menu scenarios: a set ticked in SETTINGS > DIGIKIT, applied and restarted, against the patched-in set, Digitone II (tests/digikit/scenarios/*.toml): one test per scenario and image, tier DIGIKIT_TIER. One file per group, so that verify runs them in parallel."""

import pytest
from scen_cases import cases, run

pytestmark = pytest.mark.integration


# Known failure (#819): run_dkrun stops on `UploadError: log: E_PROTO`; the runtime answers LOG only with a debug
# log sink (runtime/core/src/rs/src/admin_cmds.rs:44), which this scenario does not set up. Not strict: a fix passes.
@pytest.mark.xfail(
    reason="#819: LOG answers E_PROTO without a debug log sink", strict=False
)
@pytest.mark.parametrize(("scen", "image"), cases(("menu",), "dn2"))
def test_scenario(scen, image, tmp_path_factory, request):
    run(scen, image, tmp_path_factory, request)
