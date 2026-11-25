#include <dk/sample/pcm_render.h>

void dk_pcm_render(const int16_t *pcm, int32_t *output, uint32_t frames, uint32_t gain_q8)
{
    dk_pcm_mix_mono(pcm, output, frames, gain_q8);
}
