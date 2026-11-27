#ifndef DK_PEER_AUDIO_WIRE_H
#define DK_PEER_AUDIO_WIRE_H

#include <stdint.h>
#include "../build/gen/layout.h"

enum {
    PEER_AUDIO_V3 = 0x44504103,
    PEER_AUDIO_BANKS = 2,
    PEER_AUDIO_BANK_FRAMES = PA_BANK_FRAMES,
    PEER_AUDIO_CHUNK_FRAMES = 224,
    PEER_AUDIO_BLOCK_FRAMES = 32,
    PEER_AUDIO_TRACKS = PA_DIGITAL_TRACKS,
    PEER_AUDIO_GAIN_ONE = 256,
    PEER_AUDIO_RENDERER_WORDS = PA_RENDERER_SLOT_BYTES / 2,
};

enum PeerAudioCommand {
    PEER_AUDIO_WRITE = 1,
    PEER_AUDIO_PUBLISH,
    PEER_AUDIO_TRIGGER,
    PEER_AUDIO_SELECT_TRACK,
    PEER_AUDIO_WRITE_RENDERER,
    PEER_AUDIO_ACTIVATE_RENDERER,
    PEER_AUDIO_RETIRE_RENDERER,
    PEER_AUDIO_CLEAR_SAMPLE,
    PEER_AUDIO_SUSPEND_NOTES,
};

enum PeerAudioReply {
    PEER_AUDIO_OK = 0,
    PEER_AUDIO_INVALID = -1,
    PEER_AUDIO_IN_USE = -2,
};

/* MAIN writes request last. The peer writes response last. MAIN leaves the command and PCM alone
 * until both words match. All words have the native big-endian representation on both CPUs. */
typedef struct PeerAudioWire {
    uint32_t version;
    uint32_t request;
    uint32_t response;
    uint32_t command;
    uint32_t bank;
    uint32_t generation;
    uint32_t offset;
    uint32_t count;
    int32_t result;
    uint32_t published;
    uint32_t playing;
    uint32_t published_generation;
    uint32_t frames;
    int16_t pcm[PEER_AUDIO_CHUNK_FRAMES];
    uint32_t selected_track;
    uint32_t note_starts;
    uint32_t renderer_generation;
} PeerAudioWire;

_Static_assert(sizeof(PeerAudioWire) == 512, "peer audio mailbox fits in window 0x600..0x7ff");

#endif
