#ifndef DK_PEER_AUDIO_PAYLOAD_H
#define DK_PEER_AUDIO_PAYLOAD_H

#include <stdint.h>

/* The packed voice of the peer voice host (kind "peer.voice", written by `patchkit pack`,
 * packages/patchkit/src/peer_voice.rs; a patchkit test reads the numbers below from this file).
 * Big-endian words: an 88-byte header and the position-independent ColdFire code, which starts at
 * the first byte after it. Both entry offsets are even bytes inside the code. The desc words are
 * those of the module's dk_machine_desc (<dk/gen/machine.h>).
 *
 * Version 2 adds the sample pool of the voice (SampleStore, peer/pool.h): `pool_entries` records of
 * dk_sample_pool_entry (<dk/sample/pool.h>, 32 bytes each) at byte `pool_offset` inside the state of
 * each voice. The table lies outside the bytes that note_on clears (`pool_offset` is at least
 * state_clear_bytes) and inside the state (`pool_offset + 32 * pool_entries` is at most state_bytes);
 * the offset is a multiple of 4. No pool: both words 0. The voice exports the two words as the
 * global const `<prefix>_pool` (`dk_voice_pool`, <dk/host/sample_store.h>) next to its `<prefix>_desc`;
 * patchkit packs them.
 *
 * Version 3 adds the parameter defaults: eight words (`PEER_VOICE_W_DEFAULT` + n for parameter n), each the
 * parameter's default as the peer reads a parameter (the value << 8 of the knob words, after MAIN's
 * inversion) or PEER_VOICE_NO_DEFAULT: that parameter always reads its knob word. A newly chosen
 * machine keeps the knob words of the stock machine it replaced on some devices; the peer reads a
 * parameter's default until the knob word differs from the word it had when the track was bound
 * (host.h, PeerVoice). The voice exports the values as the global const `<prefix>_defaults`
 * (`dk_voice_defaults`, <dk/host/voice_defaults.h>); patchkit packs them. A default is at most 0xffff,
 * a word past n_params is PEER_VOICE_NO_DEFAULT. ABI 2 payloads are refused: the header is 32 bytes longer. */
enum {
    PEER_VOICE_MAGIC = 0x444b5056, /* DKPV */
    PEER_VOICE_ABI = 3,
    PEER_VOICE_HEADER_BYTES = 88,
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
    PEER_VOICE_W_POOL_OFFSET = 12,
    PEER_VOICE_W_POOL_ENTRIES = 13,
    PEER_VOICE_W_DEFAULT = 14, /* eight words */
    PEER_VOICE_DEFAULTS = 8,   /* DK_MAX_PARAMS */
    PEER_VOICE_WORDS = 22,
};
#define PEER_VOICE_NO_DEFAULT 0xffffffffu

/* Word `index` of a staged header. The staging memory holds the 16-bit words as MAIN sent them, so
 * the value does not depend on the byte order of the CPU that reads it. */
static inline __attribute__((always_inline)) uint32_t peer_voice_word(const uint16_t *header,
                                                                      uint32_t index)
{
    return ((uint32_t)header[2 * index] << 16) | header[2 * index + 1];
}

#endif
