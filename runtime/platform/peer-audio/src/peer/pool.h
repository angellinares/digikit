#ifndef DK_PEER_AUDIO_POOL_H
#define DK_PEER_AUDIO_POOL_H

#include <dk/sample/pool.h>
#include "../wire.h"

/* The sample pool of the peer: the peer side of SampleStore 1.0 (<dk/host/sample_store.h>).
 *
 * Space. The heap is the PCM memory of the device (PA_HEAP_BYTES from PA_PCM, shared by all voice types); an entry (type, index) holds one mono PCM16 sample in an extent
 * of it, found first-fit among the extents of all entries (`order` keeps their ids sorted by start, so a search walks at most one extent per entry).
 *
 * Tables. A voice type with a pool (PEER_VOICE_W_POOL_ENTRIES of its payload) has one `dk_sample_pool_entry` table in the state of each of its voices, at the byte offset
 * PEER_VOICE_W_POOL_OFFSET (outside the bytes that note_on clears); publish writes the same record into every voice's table, `ready` last, and the voices see it from the next frame.
 *
 * Life of an entry (`state`):
 *   FREE       no space, ready 0.
 *   LOADING    reserved: space held, token = `epoch` handed out, frames written in order; not visible.
 *   PUBLISHED  visible to the voices (ready 1, token, frames, rate, channels 1, fmt PCM16, base_l = base_r = the address of the PCM in the peer's address space).
 *   CLEARING   ready 0 written, space still held.
 * reserve of an entry that is not FREE (a replacement) and clear both write ready 0 at once and take the entry to CLEARING. The space of a CLEARING entry is released only when
 * no voice of the type is running: a running voice may be reading any entry of its type (the host does not know which one), so the command answers PEER_AUDIO_IN_USE and MAIN
 * repeats it; the repeat frees the entry as soon as the last voice of the type has ended. A voice that starts while the entry is CLEARING sees ready 0.
 * `epoch` is the token of the entry's current load: a counter of the entry that reserve increments (skipping 0). It is kept when the entry is freed or its type is retired, so a token never repeats.
 */

enum {
    PEER_POOL_FREE = 0,
    PEER_POOL_LOADING = 1,
    PEER_POOL_PUBLISHED = 2,
    PEER_POOL_CLEARING = 3,
    PEER_POOL_IDS =
        PA_VOICE_TYPES *
        PA_POOL_ENTRIES, /* entries of all types: id = (type - 1) * PA_POOL_ENTRIES + index */
    PEER_POOL_NOT_PENDING = 0,
};

typedef struct PeerPoolEntry {
    uint32_t state;
    uint32_t start;   /* byte offset in the heap, a multiple of 4 */
    uint32_t frames;  /* reserved */
    uint32_t written; /* frames written so far */
    uint32_t rate;
    uint32_t epoch;
} PeerPoolEntry;

typedef struct PeerPool {
    uint32_t used; /* entries in `order` */
    uint32_t
        pending; /* the id + 1 of an entry whose publish waits for the end of the frame, else 0 */
    uint16_t order[PEER_POOL_IDS];
    PeerPoolEntry entry[PEER_POOL_IDS];
} PeerPool;

_Static_assert(PEER_POOL_IDS <= 0xffff, "an extent id is 16 bits");
_Static_assert(PA_HEAP_BYTES / 2 < 0x80000000u, "the frames of an entry are bounded by the heap");

#endif
