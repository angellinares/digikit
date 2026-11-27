#include "square-voice.h"

VOICE_DATA const dk_machine_desc voice_desc = {
    .magic = DK_MAGIC,
    .contract = DK_MACHINE_V1 | DK_MACHINE_GATE,
    .n_params = 0,
    .voices = 1,
    .state_bytes = sizeof(voice_state),
    .state_clear_bytes =
        offsetof(voice_state, pool), /* the pool records stay when note_on clears the state */
    .max_call_depth = 0,
    .stack_bytes = 64,
};

VOICE_DATA const dk_voice_pool voice_pool = {
    .state_offset = offsetof(voice_state, pool),
    .entries = VOICE_POOL_ENTRIES,
};

/* n * 2^-exponent as float bits, for 0 < n < 2^24 and exponent from 0 to 30. */
static VOICE_TEXT uint32_t float_bits(uint32_t n, uint32_t exponent)
{
    uint32_t top = 23;
    while (!(n >> top))
        --top;
    return ((127 + top - exponent) << 23) | ((n << (23 - top)) & 0x7fffff);
}

VOICE_TEXT int32_t voice_note_on(void *state, const dk_voice_in *in, const int32_t *params)
{
    voice_state *s = state;
    if (params[2] >= VOICE_FAULT_NOTE_ON)
        return -1;
    s->level = (uint32_t)in->velocity >> 8;
    s->half_period = 2 + (((uint32_t)in->pitch >> 8) & 15);
    s->seen_token = s->seen_frames = 0;
    if (params[3] >= 1 && params[3] <= VOICE_POOL_ENTRIES) {
        const dk_sample_pool_entry *e = &s->pool[params[3] - 1];
        if (e->ready) {
            s->seen_token = e->token;
            s->seen_frames = e->frames;
        }
    }
    return 0;
}

VOICE_TEXT int32_t voice_render(void *state, const dk_voice_in *in, const int32_t *params)
{
    voice_state *s = state;
    uint32_t *out = (uint32_t *)in->out;
    uint32_t shift = ((uint32_t)params[0] >> 12) & 7;
    int selected = params[3] >= 1 && params[3] <= VOICE_POOL_ENTRIES;
    /* The pool rule (<dk/sample/pool.h>): ready and token are read again before every read of the sample, here once per block. A sample that was cleared or replaced since note_on
     * (ready 0, or another token) ends the voice without a read. */
    if (selected) {
        const volatile dk_sample_pool_entry *e = &s->pool[params[3] - 1];
        if (!s->seen_token || !e->ready || e->token != s->seen_token) {
            for (uint32_t i = 0; i < DK_BLOCK; ++i)
                out[i] = 0;
            return DK_DONE;
        }
    }
    uint32_t magnitude = s->level ? float_bits(s->level, 8 + shift) : 0;
    for (uint32_t i = 0; i < DK_BLOCK; ++i) {
        out[i] = in->gate ? magnitude | (s->negative << 31) : 0;
        if (++s->phase >= s->half_period) {
            s->phase = 0;
            s->negative ^= 1;
        }
    }
    if (params[1] >= VOICE_FAULT_RENDER)
        out[0] = 0x501502f9; /* 1e10 */
    return in->gate ? DK_OK : DK_DONE;
}
