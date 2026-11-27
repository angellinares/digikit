/* <dk/host/sample_store.h>: SampleStore v1, the table of a platform host that keeps sample PCM for the voices it plays. Hand-written.

   A platform host (core/peer-audio first) offers this table as the `samples` part of its `dsp_host` table (<dk/host/dsp_host.h>); it is no `[[info]]` table of its own. The samples service finds it with
   `CoreApi::info(name_hash("dsp_host"))` and owns the policy: which file goes into which pool index, card reads and conversion. The host owns placement: one PCM heap
   shared by all voice types and one pool table of `entries` records for each voice type (as SHARC has one table per module). The Rust mirror is
   `dkrt_sdk::sample_store` (runtime/core/sdk), and a host test checks that both layouts agree.

   Rules:
   - Every call runs in the UI task and does not block. A call returns DK_OK, DK_SS_LOADING (not finished or the host is busy: call again with the same arguments) or a negative DK_E_* code.
   - The calls name the voice type by its owner: the consumer id (module record id) the installer passed in `dk_voice_install.owner` (<dk/host/voice_host.h>). The host resolves it to the type; the owner is valid only while that type is installed.
     Owner 0 is refused with DK_E_FORMAT (no pool). An owner no installed type has is refused with DK_E_NOT_FOUND. While the owner's install is in flight the call answers DK_SS_LOADING and changes nothing (call again). After `retire` of the type returned DK_OK the owner is unknown again, and an owner that installs again maps to the new type only.
   - The host has one command in flight, shared with the voice host and other traffic of the same transport. A call made while another client's command is in flight answers DK_SS_LOADING and changes nothing.
   - `reserve` claims heap space for the sample (owner, index) and answers its token: the `dk_sample_pool_entry.token` the entry will carry (an epoch of the entry: non-zero, changes on every
     reserve, never repeats). DK_E_NOMEM when the heap has no room, DK_E_FORMAT for a type that has no pool or an index at
     or past its pool, or frames or rate 0. The heap is placed first-fit with no compaction: a reserve can answer DK_E_NOMEM although the free space in total is enough (it is split into holes that are each too small).
     An entry that is published or loading is replaced: it is hidden at once (see the read rule below) and the new sample takes its space; `reserve` answers DK_SS_LOADING only until the host answered.
     `channels` is 1 or 2, the layout of the PCM the later `write` calls pass.
   - `write` copies `frames` frames (at most `chunk_frames`) of PCM16 at `frame_offset` into the reserved space. Frames go in order: `frame_offset` is the number of frames written so far.
     `pcm` is `frames * channels` int16 values, interleaved when stereo. A host without DK_SS_STEREO folds stereo to mono ((l + r) / 2) as it copies. The host copies the data before the call returns
     DK_OK; on DK_SS_LOADING it may have copied it already, and the caller repeats the same call (a repeat that matches the call in flight only waits for its answer). No pointer is kept after any call returns.
   - `publish` makes the complete sample visible to the voices of the type, from the next block; DK_SS_LOADING until the host confirms. DK_E_FORMAT when the token is stale or fewer than the reserved frames were written. A write the host refused (a lost chunk) is heard here
     as DK_E_FORMAT: the host takes a chunk only at the offset it has written so far, and the host publishes only when it has all the frames, so no sample with a hole can be published.
   - `clear` empties the entry and gives its space back. The entry is hidden at once and its space is released at the end of the frame, however long a voice of the type plays (a looping voice does not hold it);
     `clear` answers DK_SS_LOADING only until the host answered. Clearing an entry that holds nothing answers DK_OK.
   - The read rule for voices: A voice that reads sample PCM from its pool table reads `ready` and `token` of its record again before every read of the PCM (once per block at least) and never reads from a base it latched in an earlier block without that check; a record that is not ready, or whose token is not the one the voice started with, ends the voice without a read. The host relies on it: it hides a cleared or replaced entry at once (ready 0, the next epoch's token) and releases or reuses the space without waiting for any voice.
   - A call that waits (reserve, publish, clear) is finished by the repeat with the same arguments, but a caller that stops repeating does not block anything: the host settles its command when the peer answered,
     the mailbox is free for every other call at once, and the call that comes back later (or a clear of the entry) sees the stored answer.
   - A voice reads its pool from a table in its own data, as on SHARC (`_shot_sample_rec`): the payload header of the voice host names the table (docs: runtime/platform/peer-audio/src/peer/payload.h)
     and the host writes `dk_sample_pool_entry` records there (<dk/sample/pool.h>); `ready` is written last. The peer plays mono for now.
   - New fields go only at the end of dk_sample_store_v1; `size` says how many bytes the host wrote. A consumer needs the same major and at least the minor it knows.

   Layout, with P the size of a pointer (4 on the ColdFire):
   dk_sample_store_v1: magic 0, major 4, minor 6, size 8, entries 12, flags 14, heap_bytes 16, chunk_frames 20, ctx 24, reserve 24+P, write 24+2P, publish 24+3P, clear 24+4P, size 24+5P. */
#ifndef DK_HOST_SAMPLE_STORE_H
#define DK_HOST_SAMPLE_STORE_H

#include <stdint.h>
#include <dk/core/status.h>

#define DK_SAMPLE_STORE_NAME                                                                       \
    "sample_store" /* the name of the info table; its hash is the FNV-1a of these bytes */
#define DK_SS_MAGIC 0x444b5353u /* 'DKSS' */
#define DK_SS_MAJOR 1
#define DK_SS_MINOR 0
#define DK_SS_LOADING                                                                              \
    1 /* the status of a call that is not finished (the value of DKRT_LOADING in <dkrt.h>) */

/* dk_sample_store_v1.flags */
#define DK_SS_STEREO 0x1u /* the host keeps stereo; without it a write folds stereo to mono */

/* The sample pool of a peer voice (the voice host's payload, runtime/platform/peer-audio/src/peer/payload.h). A voice that reads samples exports one as the global const
   `<prefix>_pool` next to its `<prefix>_desc` (<prefix> is the `dsp` of its `[[machine]]`, else its id with `-` as `_`); patchkit packs both words into the header. The host writes
   `entries` records of dk_sample_pool_entry (<dk/sample/pool.h>) at byte `state_offset` of the state of each voice. The table lies after the first `state_clear_bytes` bytes of
   the state (note_on clears only those) and inside `state_bytes` (<dk/gen/machine.h>); patchkit refuses a voice whose table does not fit. A voice without samples exports none. */
typedef struct dk_voice_pool {
    uint32_t state_offset; /* a multiple of 4 */
    uint32_t entries;      /* at most the `entries` of the host's table */
} dk_voice_pool;

typedef struct dk_sample_store_v1 {
    uint32_t magic;        /* DK_SS_MAGIC */
    uint16_t major, minor; /* DK_SS_MAJOR, DK_SS_MINOR */
    uint32_t size;         /* bytes of this table */
    uint16_t entries;      /* pool entries of each voice type */
    uint16_t flags;        /* DK_SS_STEREO, ... */
    uint32_t heap_bytes;   /* PCM heap shared by all voice types */
    uint32_t chunk_frames; /* most frames of one write call */
    void *ctx;             /* the first argument of every call */
    int32_t (*reserve)(void *ctx, uint32_t owner, uint32_t index, uint32_t frames, uint32_t rate,
                       uint32_t channels, uint32_t *token_out);
    int32_t (*write)(void *ctx, uint32_t owner, uint32_t index, uint32_t token,
                     uint32_t frame_offset, const int16_t *pcm, uint32_t frames);
    int32_t (*publish)(void *ctx, uint32_t owner, uint32_t index, uint32_t token);
    int32_t (*clear)(void *ctx, uint32_t owner, uint32_t index);
} dk_sample_store_v1;

#endif
