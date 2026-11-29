#ifndef DK_PEER_AUDIO_STORED_DEFAULTS_H
#define DK_PEER_AUDIO_STORED_DEFAULTS_H

#include <stdint.h>

/* The parameter defaults of a machine, written where the firmware keeps the parameters of a track. MAIN rebuilds the knob words of the MAIN-to-peer frame from the
 * stored parameters of each track every audio tick (slew, mod-matrix terms and LFOs on top), so a default that is stored is what the peer reads, as a stock machine's knob
 * (docs/findings/173-syntakt-peer-frame-layout.md). `defaults` holds PEER_VOICE_DEFAULTS words, one for each parameter of the voice (peer/payload.h): the value in the
 * frame's knob units, after the inversion MAIN applies to one word, or PEER_VOICE_NO_DEFAULT (that parameter keeps the value the track has). Called in the UI task. */
void stored_defaults_write(uint32_t track, const uint32_t *defaults);

/* The kit that MAIN reloads the stored parameters from at a kit load or a sound change (`kit_sounds` of [adapter.peer_audio]): the address in the word of the firmware, or 0. A host
 * test replaces the function with one that answers its own memory. */
extern uint8_t *(*stored_defaults_kit)(void);

#endif
