#include "frame.h"
#include "host_body.h"

/* The mailbox commands that stage sample banks and renderer code, then the voice host and the sample pool. Bank
 * references are one-based. Zero means that no bank is published. */
static inline __attribute__((always_inline)) int32_t
command(volatile PeerAudioWire *wire, PeerAudioState *state,
        int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES], PeerRendererSlots *slots,
        uint8_t *arena, volatile PeerAudioStats *stats)
{
    uint32_t op = wire->command;
    if (op >= PEER_AUDIO_VOICE_WRITE && op <= PEER_AUDIO_VOICE_COUNT)
        return peer_voice_command(&state->voices, &state->pool, wire, arena, stats);
    if (op >= PEER_AUDIO_POOL_RESERVE && op <= PEER_AUDIO_POOL_CLEAR)
        return peer_pool_command(&state->voices, &state->pool, wire, arena, (uint8_t *)pcm,
                                 state->banks[0].generation | state->banks[1].generation |
                                     state->published);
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
    if (op == PEER_AUDIO_SUSPEND_NOTES) {
        state->voices.notes_suspended = 1;
        return PEER_AUDIO_OK;
    }
    /* The old sample commands share their memory with the pool heap. */
    if (state->pool.used &&
        (op == PEER_AUDIO_WRITE || op == PEER_AUDIO_PUBLISH || op == PEER_AUDIO_CLEAR_SAMPLE))
        return PEER_AUDIO_INVALID;
    if (op == PEER_AUDIO_CLEAR_SAMPLE) {
        if (!state->published || wire->generation != wire->published_generation)
            return PEER_AUDIO_INVALID;
        state->published = 0;
        wire->published_generation = 0;
        wire->frames = 0;
        return PEER_AUDIO_OK;
    }
    uint32_t count = wire->count;
    uint32_t bank = wire->bank;
    uint32_t generation = wire->generation;
    uint32_t offset = wire->offset;
    if ((op != PEER_AUDIO_WRITE && op != PEER_AUDIO_PUBLISH) || bank >= PEER_AUDIO_BANKS ||
        generation == 0)
        return PEER_AUDIO_INVALID;
    PeerAudioBank *slot = &state->banks[bank];
    uint32_t ref = bank + 1;
    if (ref == state->published)
        return PEER_AUDIO_IN_USE;
    if (op == PEER_AUDIO_WRITE) {
        if (count == 0 || count > PEER_AUDIO_CHUNK_FRAMES || offset > PEER_AUDIO_BANK_FRAMES ||
            count > PEER_AUDIO_BANK_FRAMES - offset)
            return PEER_AUDIO_INVALID;
        if (offset != 0 && (slot->frames != offset || slot->generation != generation))
            return PEER_AUDIO_INVALID;
        for (uint32_t i = 0; i < count; ++i)
            pcm[bank][offset + i] = wire->pcm[i];
        slot->generation = generation;
        slot->frames = offset + count;
        return PEER_AUDIO_OK;
    }
    if (slot->generation != generation || !count || slot->frames != count)
        return PEER_AUDIO_INVALID;
    state->published = ref;
    state->voices.notes_suspended = 0;
    wire->published_generation = generation;
    wire->frames = count;
    return PEER_AUDIO_OK;
}

/* The image loader copies this section to peer DDR. This entry has no absolute code or data
 * references. Its arguments provide all the memory it needs. */
void PEER_TEXT peer_audio_frame(volatile PeerAudioWire *wire, PeerAudioState *state,
                                int32_t *output,
                                int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES],
                                PeerRendererSlots *slots, const PeerFrame *stock,
                                volatile PeerAudioStats *stats, volatile const uint32_t *timer,
                                uint8_t *arena)
{
    if (!state->ready) {
        wire->request = 0;
        wire->response = 0;
        wire->published = 0;
        wire->playing = 0;
        wire->published_generation = 0;
        wire->frames = 0;
        wire->voice_types = 0;
        wire->voice_starts = 0;
        wire->renderer_generation = 0;
        wire->version = PEER_AUDIO_V5;
        state->ready = 1;
    }
    uint32_t request = wire->request;
    uint32_t response = wire->response;
    if (request != response)
        wire->result = command(wire, state, pcm, slots, arena, stats);

    peer_voice_frame(&state->voices, wire, stock, output, arena, stats, timer);
    peer_pool_commit(&state->voices, &state->pool, arena, (const uint8_t *)pcm);

    if (request != response) {
        wire->published = state->published;
        wire->renderer_generation = state->renderer.active ? state->renderer.last_generation : 0;
        wire->response = request;
    }
}
