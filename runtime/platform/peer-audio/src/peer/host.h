#ifndef DK_PEER_AUDIO_HOST_H
#define DK_PEER_AUDIO_HOST_H

/* The voice host of the peer: plays digikit machine voices (the SDK contract of
 * <dk/gen/machine.h>) on the digital tracks that MAIN has bound to an installed voice type. It runs
 * after the stock render, reads the notes, masks and knob words from the stock frame
 * (`PeerFrame`, ports/fw/peer.toml) and writes a bound track's lane. The code is copied to peer DDR
 * with the rest of the receiver: no absolute references, no tables, no library calls, and every
 * function in the receiver section (PEER_TEXT).*/

#include <dk/gen/machine.h>
#include <dk_fw_peer.h>
#include "../wire.h"
#include "payload.h"
#include "pool.h"

#ifdef __m68k__
#define PEER_TEXT                                                                                  \
    __attribute__((section(".text.peer_audio"),                                                    \
                   optimize("no-jump-tables", "no-tree-loop-distribute-patterns")))
#else
#define PEER_TEXT
#endif

enum {
    /* The guard of core/dsp-voice: a type that faults this often within this many frames is silent
     * until it is installed again. dsp-voice disables a machine "until the next start";
     * a machine is installed again at every load, so the two match. */
    PEER_VOICE_FAULT_LIMIT = 8,
    PEER_VOICE_FAULT_WINDOW = 1500,
    /* The voice states of a type follow its packed voice in its slot. */
    PEER_VOICE_STATE_OFFSET = (PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES + 15) & ~15,
    PEER_VOICE_STATE_CAPACITY = PA_VOICE_STRIDE - PEER_VOICE_STATE_OFFSET,
    /* Frames, the stock frame's own note scale: note 127 << 16. */
    PEER_VOICE_NOTE_MAX = 127 << 16,
    PEER_VOICE_VELOCITY_MAX = 127 << 8,
};

_Static_assert(PEER_VOICE_STATE_CAPACITY > 0, "a voice slot holds the packed voice and a state");
_Static_assert(PA_PARAM_COUNT <= DK_MAX_PARAMS,
               "the machine contract takes DK_MAX_PARAMS parameters");
_Static_assert(PA_PARAM_FIRST + PA_PARAM_COUNT <= 8, "a track has eight knob positions");
_Static_assert(PA_KNOB_STRIDE * 2 == sizeof(PeerVoiceWords),
               "[modules.frame] stride is the size of a PeerVoiceWords");
_Static_assert(PEER_VOICE_DEFAULTS == DK_MAX_PARAMS,
               "the header holds a default for each parameter");
_Static_assert(PA_DIGITAL_TRACKS <= 8, "the frame masks are bytes");
_Static_assert(sizeof(((PeerFrame *)0)->voice) / sizeof(PeerVoiceWords) >= PA_DIGITAL_TRACKS,
               "the frame holds a PeerVoiceWords for each digital track");

typedef int32_t peer_voice_note_on_fn(void *state, const dk_voice_in *in, const int32_t *params);
typedef int32_t peer_voice_render_fn(void *state, const dk_voice_in *in, const int32_t *params);

typedef struct PeerVoiceType {
    uint32_t active;
    uint32_t disabled; /* the guard has silenced the type */
    uint32_t silent;   /* installed with no code: no call is made, the bound tracks play silence */
    uint32_t staged_generation;
    uint32_t staged_words;
    uint32_t note_on; /* byte offsets of the entries from the first byte of the code */
    uint32_t render;
    uint32_t voices;
    uint32_t state_bytes;
    uint32_t state_clear_bytes;
    uint32_t n_params;
    uint32_t pool_offset;  /* byte offset of the pool table in each voice state (payload.h) */
    uint32_t pool_entries; /* its entries: 0 for a type without a pool */
    uint32_t
        keep_offset; /* the geometry of the pool that a retire kept for its owner's next install (0 entries: none) */
    uint32_t keep_entries;
    uint32_t window_start; /* the guard window: the frame of its first fault and the faults in it */
    uint32_t window_faults;
    uint16_t range_min[PEER_AUDIO_VOICE_RANGES];
    uint16_t range_max[PEER_AUDIO_VOICE_RANGES];
    uint32_t default_word
        [PEER_VOICE_DEFAULTS]; /* the parameter defaults (payload.h): a value or PEER_VOICE_NO_DEFAULT */
} PeerVoiceType;

typedef struct PeerVoice {
    uint32_t running;
    uint32_t gate;
    uint32_t block; /* blocks since note_on */
    /* The knob words of the track when it was bound, and the parameters whose word has differed since (bit n: parameter n is read from its knob word, not from the type's default). */
    uint32_t turned;
    uint16_t bound_word[PEER_VOICE_DEFAULTS];
} PeerVoice;

typedef struct PeerVoiceHost {
    uint32_t frame;                   /* frames since the receiver started, for the guard window */
    uint32_t counting;                /* VOICE_COUNT */
    uint32_t overrun_ticks;           /* VOICE_COUNT threshold */
    uint32_t bound_mask;              /* bit t is set while track t plays an installed type */
    uint8_t bound[PEER_AUDIO_TRACKS]; /* the type of each track: 0 is the stock machine */
    PeerVoice voice[PEER_AUDIO_TRACKS];
    PeerVoiceType type[PEER_AUDIO_VOICE_TYPES];
} PeerVoiceHost;

/* host_body.h is part of frame.c's translation unit (frame.c includes it; it is header-only, no unit of its own): the receiver is one
 * section that is copied to peer DDR, and a call between two translation units would be an absolute
 * jsr. It defines two functions, both inlined into peer_audio_frame:
 *
 *   peer_voice_command(host, pool, wire, arena, heap, stats, stock)  one voice command of the mailbox
 *                                                 (PEER_AUDIO_VOICE_*): a PeerAudioReply;
 *                                                 `stock` is the frame (a bind snapshots the knob
 *                                                 words of its track); `arena` is the voice arena (PA_VOICE_BASE),
 *                                                 `heap` the PCM memory; an install or retire
 *                                                 also resets the type's `pool` entries, unless
 *                                                 MAIN keeps the pool for the same owner's next
 *                                                 install (wire.h, `offset` of RETIRE and INSTALL)
 *   peer_voice_frame(host, wire, stock, output, arena, stats, timer)
 *                                                 one frame, after the stock render: `output` is
 *                                                 the stock lanes (PEER_AUDIO_TRACKS lanes of
 *                                                 PEER_AUDIO_BLOCK_FRAMES words); `timer` is read
 *                                                 only while the counters run */

#ifdef PEER_AUDIO_HOST_TEST
/* The host tests cannot run ColdFire code: the test maps an entry offset to a native function. */
void *peer_voice_entry(const uint8_t *code, uint32_t offset);
#else
static inline
    __attribute__((always_inline)) void *peer_voice_entry(const uint8_t *code, uint32_t offset)
{
    return (void *)(code + offset);
}
#endif

#endif
