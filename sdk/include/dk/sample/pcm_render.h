#ifndef DK_SAMPLE_PCM_RENDER_H
#define DK_SAMPLE_PCM_RENDER_H

#include <stdint.h>

/* Mono PCM block renderer, ABI 1. The caller owns voice state and passes disjoint
 * buffers for exactly `frames` samples. Add to the Q31 output with saturation.
 * Gain is 0 through 256, with unity at 256. Both pointers are valid only for this call. */
#define DK_PCM_RENDER_ABI 1u

typedef void dk_pcm_render_fn(const int16_t *pcm, int32_t *output, uint32_t frames,
                              uint32_t gain_q8);

static inline void dk_pcm_mix_mono(const int16_t *pcm, int32_t *output, uint32_t frames,
                                   uint32_t gain_q8)
{
    int32_t scale = (int32_t)(gain_q8 << 8);
    for (uint32_t i = 0; i < frames; ++i) {
        int32_t sample = pcm[i] * scale;
        int32_t mixed;
        if (__builtin_add_overflow(output[i], sample, &mixed))
            mixed = sample < 0 ? INT32_MIN : INT32_MAX;
        output[i] = mixed;
    }
}

#endif
