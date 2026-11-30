/* The layout of <dk/host/dsp_host.h> as the header comment states it, for any pointer size P (4 on the ColdFire). The Rust mirror
   (runtime/core/sdk/src/dsp_host/tests.rs) asserts the same formulas. */
#include <dk/host/dsp_host.h>
#include <stddef.h>

#define P sizeof(void *)

_Static_assert(offsetof(dk_dsp_host_v1, major) == 4, "major");
_Static_assert(offsetof(dk_dsp_host_v1, minor) == 6, "minor");
_Static_assert(offsetof(dk_dsp_host_v1, size) == 8, "size");
_Static_assert(offsetof(dk_dsp_host_v1, kind) == 12, "kind");
_Static_assert(offsetof(dk_dsp_host_v1, voices) == 16, "voices");
_Static_assert(offsetof(dk_dsp_host_v1, samples) == 16 + P, "samples");
_Static_assert(offsetof(dk_dsp_host_v1, effects) == 16 + 2 * P, "effects");
_Static_assert(sizeof(dk_dsp_host_v1) == 16 + 3 * P, "table size");

int main(void)
{
    return 0;
}
