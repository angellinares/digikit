#ifndef DK_PEER_AUDIO_RENDERER_H
#define DK_PEER_AUDIO_RENDERER_H

#include <dk/sample/pcm_render.h>
#include "../wire.h"

typedef uint16_t PeerRendererSlots[2][PEER_AUDIO_RENDERER_WORDS];

typedef struct PeerRenderer {
    uint32_t active; /* One-based slot, zero uses the resident renderer. */
    uint32_t last_generation;
    uint32_t staged_generation;
    uint32_t staged_words;
} PeerRenderer;

static inline __attribute__((always_inline)) uint32_t renderer_spare(const PeerRenderer *state)
{
    return state->active == 1 ? 1u : 0u;
}

static inline __attribute__((always_inline)) enum PeerAudioReply
renderer_write(PeerRenderer *state, PeerRendererSlots *slots, const volatile PeerAudioWire *wire)
{
    uint32_t generation = wire->generation;
    uint32_t offset = wire->offset;
    uint32_t count = wire->count;
    if (generation <= state->last_generation || offset > PEER_AUDIO_RENDERER_WORDS || count == 0 ||
        count > PEER_AUDIO_CHUNK_FRAMES || count > PEER_AUDIO_RENDERER_WORDS - offset)
        return PEER_AUDIO_INVALID;
    if (offset != 0 && (offset != state->staged_words || generation != state->staged_generation))
        return PEER_AUDIO_INVALID;

    uint16_t *dest = (*slots)[renderer_spare(state)] + offset;
    for (uint32_t i = 0; i < count; ++i)
        dest[i] = (uint16_t)wire->pcm[i];
    state->staged_words = offset + count;
    state->staged_generation = generation;
    return PEER_AUDIO_OK;
}

static inline __attribute__((always_inline)) enum PeerAudioReply
renderer_activate(PeerRenderer *state, PeerRendererSlots *slots, const volatile PeerAudioWire *wire)
{
    uint32_t generation = wire->generation;
    if (wire->offset != DK_PCM_RENDER_ABI || generation == 0 ||
        generation != state->staged_generation || wire->count != state->staged_words)
        return PEER_AUDIO_INVALID;

    uint32_t slot = renderer_spare(state);
#if defined(__m68k__)
    /* Peer OS 1.42 uses CACR 0xa50ce100. Push and invalidate both caches
     * before selecting the new slot. Each slot begins on a full cache line. */
    uintptr_t begin = (uintptr_t)(*slots)[slot];
    uintptr_t end = begin + state->staged_words * sizeof(uint16_t);
    for (uintptr_t line = begin; line < end; line += 16)
        __asm__ volatile("cpushl %%bc,(%0)" : : "a"(line) : "memory");
#else
    (void)slots;
#endif
    state->active = slot + 1;
    state->last_generation = generation;
    state->staged_generation = 0;
    state->staged_words = 0;
    return PEER_AUDIO_OK;
}

#endif
