#include "stored_defaults.h"
#include "transport.h"
#include "../peer/payload.h"
#include "dk_fw_param.h"

static uint8_t *firmware_kit(void)
{
    return (uint8_t *)(uintptr_t)*(volatile const uint32_t *)PA_KIT_SOUNDS;
}

uint8_t *(*stored_defaults_kit)(void) = firmware_kit;

/* The parameter table index of knob position `j` ([modules.frame]). */
static uint32_t stored_index(uint32_t j)
{
    return PA_MIRROR_BASE + j + (PA_KNOB_GROUP ? (j / PA_KNOB_GROUP) * PA_KNOB_GAP : 0);
}

void stored_defaults_write(uint32_t track, const uint32_t *defaults)
{
    for (uint32_t n = 0; n < PA_PARAM_COUNT && n < PEER_VOICE_DEFAULTS; ++n) {
        uint32_t d = defaults[n];
        if (d == PEER_VOICE_NO_DEFAULT)
            continue;
        uint32_t index = stored_index(PA_PARAM_FIRST + n);
        /* the firmware's setter: the stored parameters that the frame is built from, a 16-bit store */
        dk_fw_param_set_stored((int32_t)(int16_t)d, track, index);
        /* a kit load or a trig that changes the sound copies the parameters back from the kit's sound: give it the default too */
        uint8_t *kit = stored_defaults_kit();
        if (kit) {
            volatile uint8_t *word = kit + PA_KIT_SOUND_FIRST + PA_KIT_SOUND_STRIDE * track +
                                     PA_KIT_SOUND_PARAMS + 2 * index;
            word[0] = (uint8_t)(d >> 8);
            word[1] = (uint8_t)d;
        }
    }
}
