#ifndef DK_PEER_AUDIO_FRAME_H
#define DK_PEER_AUDIO_FRAME_H

#include "../wire.h"
#include "host.h"
#include "renderer.h"

typedef struct PeerAudioBank {
    uint32_t generation;
    uint32_t frames;
} PeerAudioBank;

typedef struct PeerAudioState {
    PeerAudioBank banks[PEER_AUDIO_BANKS];
    uint32_t published;
    uint32_t ready;
    PeerRenderer renderer;
    PeerVoiceHost voices;
    PeerPool pool;
} PeerAudioState;

_Static_assert(sizeof(PeerAudioState) <= PA_STATE_BYTES,
               "peer audio state fits its DDR reservation");

/* The peer's frame hook, called after the stock render. It takes the mailbox command, if any, and
 * lets the voice host play the bound tracks. The pointers are the layout constants (build/gen/layout.h):
 * `stock` the peer's copy of the MAIN-to-peer frame, `stats` the statistics block, `timer` the
 * counter, `arena` the voice arena. `pcm` is the PCM memory: the two banks of the old sample commands
 * and the sample pool's heap (pool.h) are the same bytes. */
void peer_audio_frame(volatile PeerAudioWire *wire, PeerAudioState *state, int32_t *output,
                      int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES],
                      PeerRendererSlots *slots, const PeerFrame *stock,
                      volatile PeerAudioStats *stats, volatile const uint32_t *timer,
                      uint8_t *arena);

#endif
