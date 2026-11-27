#include "frame.h"

/* Bank references are one-based. Zero means that no bank is published or playing. */
static inline __attribute__((always_inline)) int32_t
command(volatile PeerAudioWire *wire, PeerAudioState *state,
        int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES], PeerRendererSlots *slots)
{
    uint32_t op = wire->command;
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
        state->playing = 0;
        state->selected_track = 0;
        wire->selected_track = 0;
        return PEER_AUDIO_OK;
    }
    if (op == PEER_AUDIO_SUSPEND_NOTES) {
        state->notes_suspended = 1;
        return PEER_AUDIO_OK;
    }
    if (op == PEER_AUDIO_CLEAR_SAMPLE) {
        if (!state->published || wire->generation != wire->published_generation)
            return PEER_AUDIO_INVALID;
        state->published = 0;
        state->playing = 0;
        wire->published_generation = 0;
        wire->frames = 0;
        return PEER_AUDIO_OK;
    }
    uint32_t count = wire->count;
    if (op == PEER_AUDIO_SELECT_TRACK) {
        if (count > PEER_AUDIO_TRACKS ||
            (wire->generation &&
             (!state->renderer.active || wire->generation != state->renderer.last_generation)))
            return PEER_AUDIO_INVALID;
        if (state->selected_track != count) {
            state->selected_track = count;
            state->playing = 0;
            wire->selected_track = count;
        }
        return PEER_AUDIO_OK;
    }
    uint32_t bank = wire->bank;
    uint32_t generation = wire->generation;
    uint32_t offset = wire->offset;
    if (bank >= PEER_AUDIO_BANKS || generation == 0)
        return PEER_AUDIO_INVALID;
    PeerAudioBank *slot = &state->banks[bank];
    uint32_t ref = bank + 1;
    if (op == PEER_AUDIO_TRIGGER) {
        if (state->selected_track)
            return PEER_AUDIO_IN_USE;
        if (ref != state->published || slot->generation != generation ||
            count > PEER_AUDIO_GAIN_ONE)
            return PEER_AUDIO_INVALID;
        state->playing = ref;
        state->cursor = 0;
        state->gain = count;
        return PEER_AUDIO_OK;
    }
    if (ref == state->published || ref == state->playing)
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
    if (op != PEER_AUDIO_PUBLISH || slot->generation != generation || !count ||
        slot->frames != count)
        return PEER_AUDIO_INVALID;
    state->published = ref;
    state->notes_suspended = 0;
    wire->published_generation = generation;
    wire->frames = count;
    return PEER_AUDIO_OK;
}

/* The image loader copies this section to peer DDR. This entry has no absolute code or data
 * references. Its arguments provide all the memory it needs. */
#ifdef __m68k__
__attribute__((section(".text.peer_audio"),
               optimize("no-jump-tables", "no-tree-loop-distribute-patterns")))
#endif
void peer_audio_frame(volatile PeerAudioWire *wire, PeerAudioState *state, int32_t *output,
                      int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES], uint32_t notes,
                      PeerRendererSlots *slots)
{
    if (!state->ready) {
        wire->request = 0;
        wire->response = 0;
        wire->published = 0;
        wire->playing = 0;
        wire->published_generation = 0;
        wire->frames = 0;
        wire->selected_track = 0;
        wire->note_starts = 0;
        wire->renderer_generation = 0;
        wire->version = PEER_AUDIO_V3;
        state->ready = 1;
    }
    uint32_t request = wire->request;
    uint32_t response = wire->response;
    if (request != response)
        wire->result = command(wire, state, pcm, slots);

    uint32_t previous_playing = state->playing;
    uint32_t selected = state->selected_track;
    if (selected) {
        uint32_t lane = selected - 1;
        output += lane * PEER_AUDIO_BLOCK_FRAMES;
        for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
            output[i] = 0;
        if (state->published && !state->notes_suspended && (notes & (1u << lane))) {
            state->playing = state->published;
            state->cursor = 0;
            state->gain = PEER_AUDIO_GAIN_ONE;
            wire->note_starts++;
        }
    }
    uint32_t playing = state->playing;
    if (playing) {
        uint32_t cursor = state->cursor;
        uint32_t limit = state->banks[playing - 1].frames;
        uint32_t n = limit - cursor;
        if (n > PEER_AUDIO_BLOCK_FRAMES)
            n = PEER_AUDIO_BLOCK_FRAMES;
        const int16_t *source = &pcm[playing - 1][cursor];
        if (state->renderer.active) {
            dk_pcm_render_fn *render =
                (dk_pcm_render_fn *)(uintptr_t)(*slots)[state->renderer.active - 1];
            render(source, output, n, state->gain);
        } else {
            dk_pcm_mix_mono(source, output, n, state->gain);
        }
        state->cursor = cursor + n;
        if (state->cursor == limit)
            state->playing = 0;
    }
    if (previous_playing != state->playing || request != response)
        wire->playing = state->playing;
    if (request != response) {
        wire->published = state->published;
        wire->renderer_generation = state->renderer.active ? state->renderer.last_generation : 0;
        wire->response = request;
    }
}
