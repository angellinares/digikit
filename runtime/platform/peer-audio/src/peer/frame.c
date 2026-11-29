#include "frame.h"
#include "host_body.h"

/* The mailbox commands that stage renderer code, then the voice host and the sample pool. */
static inline __attribute__((always_inline)) int32_t
command(volatile PeerAudioWire *wire, PeerAudioState *state, int16_t pcm[PEER_AUDIO_HEAP_BYTES / 2],
        PeerRendererSlots *slots, uint8_t *arena, volatile PeerAudioStats *stats,
        const PeerFrame *stock)
{
    uint32_t op = wire->command;
    if (op >= PEER_AUDIO_VOICE_WRITE && op <= PEER_AUDIO_VOICE_COUNT)
        return peer_voice_command(&state->voices, &state->pool, wire, arena, (uint8_t *)pcm, stats,
                                  stock);
    if (op >= PEER_AUDIO_POOL_RESERVE && op <= PEER_AUDIO_POOL_CLEAR)
        return peer_pool_command(&state->voices, &state->pool, wire, arena, (uint8_t *)pcm);
    if (op == PEER_AUDIO_WRITE_RENDERER)
        return renderer_write(&state->renderer, slots, wire);
    if (op == PEER_AUDIO_ACTIVATE_RENDERER)
        return renderer_activate(&state->renderer, slots, wire);
    if (op == PEER_AUDIO_RETIRE_RENDERER) {
        if (!state->renderer.active || wire->generation != state->renderer.last_generation)
            return PEER_AUDIO_INVALID;
        state->renderer.active = 0;
        state->renderer.staged_generation = 0;
        state->renderer.staged_words = 0;
        return PEER_AUDIO_OK;
    }
    return PEER_AUDIO_INVALID;
}

/* The image loader copies this section to peer DDR. This entry has no absolute code or data
 * references. Its arguments provide all the memory it needs. */
void PEER_TEXT peer_audio_frame(volatile PeerAudioWire *wire, PeerAudioState *state,
                                int32_t *output, int16_t pcm[PEER_AUDIO_HEAP_BYTES / 2],
                                PeerRendererSlots *slots, const PeerFrame *stock,
                                volatile PeerAudioStats *stats, volatile const uint32_t *timer,
                                uint8_t *arena)
{
    if (!state->ready) {
        wire->request = 0;
        wire->response = 0;
        for (uint32_t i = 0; i < 4; ++i)
            wire->reserved[i] = 0;
        wire->voice_types = 0;
        wire->voice_starts = 0;
        wire->renderer_generation = 0;
        wire->version = PEER_AUDIO_V6;
        state->ready = 1;
    }
    uint32_t request = wire->request;
    uint32_t response = wire->response;
    if (request != response)
        wire->result = command(wire, state, pcm, slots, arena, stats, stock);

    peer_voice_frame(&state->voices, wire, stock, output, arena, stats, timer);
    peer_pool_commit(&state->voices, &state->pool, arena, (const uint8_t *)pcm);

    if (request != response) {
        wire->renderer_generation = state->renderer.active ? state->renderer.last_generation : 0;
        wire->response = request;
    }
}
