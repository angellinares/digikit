#ifndef PEER_VOICE_FIXTURE_H
#define PEER_VOICE_FIXTURE_H

#include <dk/gen/machine.h>
#include <dk/host/sample_store.h> /* dk_voice_pool */
#include <dk/sample/pool.h>
#include <stddef.h>

/* A mono square wave of the SDK machine contract, written to run on the peer voice host: integer
 * arithmetic only (the floats of the block are built from their bits), no table, no library call.
 *
 * note_on keeps the velocity (0 .. 127) and a half period of 2 + (semitone & 15) samples.
 * render writes +-v / 2^(8 + shift) with shift = params[0] >> 12 (0 .. 7), the sign changing every
 * half period, and ends the voice (DK_DONE) on the first block after the gate went low.
 * params[1] >= FAULT_RENDER makes render write a sample above the level bound, params[2] >=
 * FAULT_NOTE_ON makes note_on fail: the triggers of the guard tests.
 *
 * The sample pool (SampleStore, `voice_pool`): the state ends with VOICE_POOL_ENTRIES pool records that the host writes (they are not cleared by note_on). params[3] selects one by
 * number (1 .. VOICE_POOL_ENTRIES; 0: no sample). note_on notes the token and frames of the selected record when it is ready (`seen_token`, `seen_frames`, else 0), and a voice
 * that selected a record plays only when it was ready at note_on: a test sees that a published sample reaches the voice from the next block.
 * The voice follows the pool rule of <dk/sample/pool.h>: render reads `ready` and `token` of the record again in every block and ends the voice (silence, DK_DONE) when the record is not ready or its token is not the one note_on saw. */
/* The packer takes one text section: -ffunction-sections would give each function its own. */
#ifdef __m68k__
#define VOICE_TEXT __attribute__((section(".text.voice")))
/* -fdata-sections would give `voice_desc` and `voice_pool` a section each: the packer takes one data section. */
#define VOICE_DATA __attribute__((section(".rodata.voice")))
#else
#define VOICE_TEXT
#define VOICE_DATA
#endif
#define VOICE_FAULT_RENDER 0x7000
#define VOICE_FAULT_NOTE_ON 0x7000
#define VOICE_POOL_ENTRIES 4

typedef struct voice_state {
    uint32_t phase; /* samples since the sign changed */
    uint32_t negative;
    uint32_t level;
    uint32_t half_period;
    uint32_t seen_token;  /* of the selected pool record at note_on, 0 when none or not ready */
    uint32_t seen_frames; /* likewise */
    dk_sample_pool_entry pool[VOICE_POOL_ENTRIES];
} voice_state;

VOICE_TEXT int32_t voice_note_on(void *state, const dk_voice_in *in, const int32_t *params);
VOICE_TEXT int32_t voice_render(void *state, const dk_voice_in *in, const int32_t *params);

#endif
