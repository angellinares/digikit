/* shot_voice.h: what the voices of SHOT share. The peer voice (src/voice/peer/shot.c, C on the ColdFire of a device without a SHARC DSP) and the
   SHARC voice (src/voice/dsp/shot.s) implement the same playback; one case table (tests/rig/shot.toml) checks both: the SHARC voice on the
   rig, the peer voice on the host (the peer voice host test, tests/voice-*.test.ts).

   The parameter words are those of src/shot_params.h, in the order SMP, START, END, PLAY, PITCH (unit << 8: 0 .. 0x7f00 is UI 0 .. 127).
   The decoding below is the contract; shot.s writes the same numbers as literals, because assembly cannot read a C header:
     SMP    pool index = word >> 8, clamped to 15 (a modulated word above the last slot selects it). An unpublished entry plays the nearest
            published one below it, else the nearest above; silent only when none is published. Latched at note-on.
     START, END  frame = round(frames * word / SHOT_WORD_SPAN), at most `frames`. Read every block.
     PLAY   mode = word >> 8, at most 3: 0 REV, 1 REV.L, 2 FWD.L, 3 FWD. Read every block; a change flips the direction at the cursor.
     PITCH  SHOT_PITCH_NEUTRAL plays the note unchanged, each unit is 3/8 semitone.
   The cursor rate in frames per output sample, Q16.16, is srcrate / 48000 * 2^((note - 60 + (PITCH - NEUTRAL) * 3 / 2048) / 12), limited to
   1 .. SHOT_RATE_MAX. Every block is scaled by the stock gain; the block in which the voice ends falls by gain / 31 per sample (the end ramp).
   Differences: the SHARC voice is stereo (the SDK stereo kernel), the peer voice mono (the pool entry's one plane: the sample store of the peer folds stereo to (L + R) / 2; base_r is not read). */
#ifndef SHOT_VOICE_H
#define SHOT_VOICE_H
#include <dk/gen/machine.h>
#include <dk/host/sample_store.h> /* dk_voice_pool */
#include <dk/host/voice_defaults.h>
#include <dk/sample/pool.h>
#include <stddef.h>
#include <stdint.h>
#include "shot_params.h"

#define SHOT_POOL_ENTRIES 16
#define SHOT_WORD_SPAN 0x7f00u /* START and END: the word of the last frame boundary */
#define SHOT_PITCH_NEUTRAL 0x4000
#define SHOT_PLAY_REV 0
#define SHOT_PLAY_REV_LOOP 1
#define SHOT_PLAY_FWD_LOOP 2
#define SHOT_PLAY_FWD 3
#define SHOT_RATE_MAX (64u << 16)       /* 64 frames per sample */
#define SHOT_GAIN_BITS 0x3ECF1AA0u      /* DK_SAMPLE_STOCK_GAIN as float32 (0.4045) */
#define SHOT_RAMP_STEP_BITS 0x3C55C8E7u /* gain / 31 as float32 */

/* The packer takes one text section and one data section: -ffunction-sections and -fdata-sections would give each symbol its own. */
#ifdef __m68k__
#define SHOT_TEXT __attribute__((section(".text.voice")))
#define SHOT_DATA __attribute__((section(".rodata.voice")))
/* The pool record holds the address of the PCM in the address space of the peer CPU. */
#define SHOT_PCM(base) ((const int16_t *)(uintptr_t)(base))
#else
#define SHOT_TEXT
#define SHOT_DATA
/* The host test keeps the PCM in tables: `base` is a handle (tests/voice-host.c). */
const int16_t *shot_host_pcm(uint32_t base);
#define SHOT_PCM(base) shot_host_pcm(base)
#endif

/* The state of a peer voice. Everything before `pool` is cleared at note-on; the pool records are written by the host and stay. */
typedef struct shot_state {
    uint32_t token; /* the token of the record at note-on; 0: nothing to play */
    uint32_t entry; /* the pool index */
    uint32_t done;
    int32_t index; /* the cursor: frame ... */
    uint32_t frac; /* ... and fraction, 0 .. 65535 */
    dk_sample_pool_entry pool[SHOT_POOL_ENTRIES];
} shot_state;

SHOT_TEXT int32_t shot_note_on(void *state, const dk_voice_in *in, const int32_t *params);
SHOT_TEXT int32_t shot_render(void *state, const dk_voice_in *in, const int32_t *params);
#endif
