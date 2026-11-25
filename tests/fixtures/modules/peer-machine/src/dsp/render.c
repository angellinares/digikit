#include <dk/sample/pcm_render.h>

void dk_pcm_render(const int16_t *pcm, int32_t *output, uint32_t frames, uint32_t gain_q8)
{
    /* Full-wave rectification identifies this renderer in the capture. */
    for (uint32_t i = 0; i < frames; ++i) {
        int32_t magnitude = pcm[i];
        if (magnitude < 0)
            magnitude = -magnitude;
        const int16_t sample = magnitude > INT16_MAX ? INT16_MAX : (int16_t)magnitude;
        dk_pcm_mix_mono(&sample, &output[i], 1, gain_q8);
    }
}
