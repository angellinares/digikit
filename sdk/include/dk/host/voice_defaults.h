/* <dk/host/voice_defaults.h>: the parameter defaults of a peer voice. Hand-written.

   A voice that wants its parameters to start from their defaults when its machine is chosen exports them as the global const `<prefix>_defaults` (a `dk_voice_defaults`) next to its
   `<prefix>_desc` (<prefix> is the `dsp` of its `[[machine]]`, else its id with `-` as `_`); the same numbers as the `default` of its `dk_page_add_param` calls. patchkit packs them into the
   header of the voice (runtime/platform/peer-audio/src/peer/payload.h, DKPV 3) as the value << 8 that the voice host reads a parameter as. The peer uses a default for a parameter until
   the knob word of the track differs from the word it had when the machine was bound: on a device whose firmware leaves the knob words of the previous machine in place, the new machine
   would otherwise start from them. A voice without the export reads its knob words from the start. */
#ifndef DK_HOST_VOICE_DEFAULTS_H
#define DK_HOST_VOICE_DEFAULTS_H

#include <stdint.h>

#define DK_VOICE_NO_DEFAULT (-1) /* the parameter reads its knob word from the start */
#define DK_VOICE_DEFAULT_MAX 255 /* a default << 8 is a knob halfword */

typedef struct dk_voice_defaults {
    int32_t value
        [8]; /* DK_MAX_PARAMS: parameter n's default, 0 .. DK_VOICE_DEFAULT_MAX, or DK_VOICE_NO_DEFAULT; the entries past n_params are DK_VOICE_NO_DEFAULT */
} dk_voice_defaults;

#endif
