#ifndef PEER_VOICE_FIXTURE_H
#define PEER_VOICE_FIXTURE_H

#include <dk/gen/machine.h>

/* A mono square wave of the SDK machine contract, written to run on the peer voice host: integer
 * arithmetic only (the floats of the block are built from their bits), no table, no library call.
 *
 * note_on keeps the velocity (0 .. 127) and a half period of 2 + (semitone & 15) samples.
 * render writes +-v / 2^(8 + shift) with shift = params[0] >> 12 (0 .. 7), the sign changing every
 * half period, and ends the voice (DK_DONE) on the first block after the gate went low.
 * params[1] >= FAULT_RENDER makes render write a sample above the level bound, params[2] >=
 * FAULT_NOTE_ON makes note_on fail: the triggers of the guard tests. */
/* The packer takes one text section: -ffunction-sections would give each function its own. */
#ifdef __m68k__
#define VOICE_TEXT __attribute__((section(".text.voice")))
#else
#define VOICE_TEXT
#endif
#define VOICE_FAULT_RENDER 0x7000
#define VOICE_FAULT_NOTE_ON 0x7000

typedef struct voice_state {
    uint32_t phase; /* samples since the sign changed */
    uint32_t negative;
    uint32_t level;
    uint32_t half_period;
} voice_state;

VOICE_TEXT int32_t voice_note_on(void *state, const dk_voice_in *in, const int32_t *params);
VOICE_TEXT int32_t voice_render(void *state, const dk_voice_in *in, const int32_t *params);

#endif
