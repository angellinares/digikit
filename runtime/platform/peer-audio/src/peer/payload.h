#ifndef DK_PEER_AUDIO_PAYLOAD_H
#define DK_PEER_AUDIO_PAYLOAD_H

#include <stdint.h>

/* The packed voice of the peer voice host (kind "peer.voice", written by `patchkit pack`,
 * packages/patchkit/src/peer_voice.rs; a patchkit test reads the numbers below from this file).
 * Big-endian words: a 48-byte header and the position-independent ColdFire code, which starts at
 * the first byte after it. Both entry offsets are even bytes inside the code. The desc words are
 * those of the module's dk_machine_desc (<dk/gen/machine.h>). */
enum {
    PEER_VOICE_MAGIC = 0x444b5056, /* DKPV */
    PEER_VOICE_ABI = 1,
    PEER_VOICE_HEADER_BYTES = 48,
    PEER_VOICE_W_MAGIC = 0,
    PEER_VOICE_W_ABI = 1,
    PEER_VOICE_W_DEVICE = 2,
    PEER_VOICE_W_MACHINE_KEY = 3,
    PEER_VOICE_W_NOTE_ON = 4,
    PEER_VOICE_W_RENDER = 5,
    PEER_VOICE_W_CONTRACT = 6,
    PEER_VOICE_W_N_PARAMS = 7,
    PEER_VOICE_W_VOICES = 8,
    PEER_VOICE_W_STATE_BYTES = 9,
    PEER_VOICE_W_STATE_CLEAR_BYTES = 10,
    PEER_VOICE_W_CODE_BYTES = 11,
    PEER_VOICE_WORDS = 12,
};

/* Word `index` of a staged header. The staging memory holds the 16-bit words as MAIN sent them, so
 * the value does not depend on the byte order of the CPU that reads it. */
static inline __attribute__((always_inline)) uint32_t peer_voice_word(const uint16_t *header,
                                                                      uint32_t index)
{
    return ((uint32_t)header[2 * index] << 16) | header[2 * index + 1];
}

#endif
