/* The layout of <dk/host/sample_store.h> as the header comment states it, for any pointer size P (4 on the ColdFire). The Rust mirror
   (runtime/core/sdk/src/sample_store/tests.rs) asserts the same formulas. */
#include <dk/host/sample_store.h>
#include <stddef.h>

#define P sizeof(void *)

_Static_assert(offsetof(dk_sample_store_v1, major) == 4, "major");
_Static_assert(offsetof(dk_sample_store_v1, minor) == 6, "minor");
_Static_assert(offsetof(dk_sample_store_v1, size) == 8, "size");
_Static_assert(offsetof(dk_sample_store_v1, entries) == 12, "entries");
_Static_assert(offsetof(dk_sample_store_v1, flags) == 14, "flags");
_Static_assert(offsetof(dk_sample_store_v1, heap_bytes) == 16, "heap_bytes");
_Static_assert(offsetof(dk_sample_store_v1, chunk_frames) == 20, "chunk_frames");
_Static_assert(offsetof(dk_sample_store_v1, ctx) == 24, "ctx");
_Static_assert(offsetof(dk_sample_store_v1, reserve) == 24 + P, "reserve");
_Static_assert(offsetof(dk_sample_store_v1, write) == 24 + 2 * P, "write");
_Static_assert(offsetof(dk_sample_store_v1, publish) == 24 + 3 * P, "publish");
_Static_assert(offsetof(dk_sample_store_v1, clear) == 24 + 4 * P, "clear");
_Static_assert(sizeof(dk_sample_store_v1) == 24 + 5 * P, "table size");

_Static_assert(sizeof(dk_voice_pool) == 8, "voice pool size");
_Static_assert(offsetof(dk_voice_pool, entries) == 4, "voice pool entries");

int main(void)
{
    return 0;
}
