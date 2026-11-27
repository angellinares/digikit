#include "transport.h"
#include <dk/core/status.h>
#include <stdbool.h>

extern volatile PeerAudioWire *const peer_audio_mailbox;

static uint32_t outstanding;

static int32_t check_version(volatile PeerAudioWire *wire)
{
    uint32_t version = wire->version;
    /* No frames yet is not an incompatible peer. Leave the request queued. */
    return version == PEER_AUDIO_V5 ? 0 : version == 0 ? DK_E_BUSY : DK_E_CONTRACT;
}

static int32_t submit(const PeerAudioRequest *request, const uint8_t *data, uint32_t bytes,
                      uint32_t *ticket)
{
    volatile PeerAudioWire *wire = peer_audio_mailbox;
    int32_t ready = check_version(wire);
    if (ready != 0)
        return ready;
    if (outstanding || wire->request != wire->response)
        return DK_E_BUSY;
    if (request->command < PEER_AUDIO_WRITE || request->command > PEER_AUDIO_POOL_CLEAR)
        return DK_E_FORMAT;

    /* The data words go into pcm[]: a sample, renderer, voice or pool chunk as many as
     * `count`, the install of a voice the 16 range words (`count` is then the words of the voice). */
    uint32_t words = 0;
    switch (request->command) {
    case PEER_AUDIO_WRITE:
    case PEER_AUDIO_WRITE_RENDERER:
    case PEER_AUDIO_VOICE_WRITE:
    case PEER_AUDIO_POOL_WRITE:
        words = request->count;
        if (!data || !words || words > PEER_AUDIO_CHUNK_FRAMES || bytes != words * 2)
            return DK_E_FORMAT;
        break;
    case PEER_AUDIO_VOICE_INSTALL:
        words = 2 * PEER_AUDIO_VOICE_RANGES;
        if (!data || bytes != words * 2)
            return DK_E_FORMAT;
        break;
    default:
        if (bytes)
            return DK_E_FORMAT;
        break;
    }
    for (uint32_t i = 0; i < words; ++i)
        wire->pcm[i] = (int16_t)((uint16_t)data[2 * i] << 8 | data[2 * i + 1]);

    uint32_t seq = wire->request + 1;
    if (!seq)
        seq = 1;
    wire->command = request->command;
    wire->bank = request->bank;
    wire->generation = request->generation;
    wire->offset = request->offset;
    wire->count = request->count;
    wire->request = seq;
    outstanding = seq;
    *ticket = seq;
    return 0;
}

static int32_t poll(uint32_t ticket)
{
    volatile PeerAudioWire *wire = peer_audio_mailbox;
    if (!outstanding || outstanding != ticket)
        return DK_E_NOT_FOUND;
    if (wire->version != PEER_AUDIO_V5) {
        outstanding = 0;
        return DK_E_LOST;
    }
    if (wire->response != ticket)
        return PEER_AUDIO_PENDING;
    int32_t result = wire->result;
    outstanding = 0;
    switch (result) {
    case PEER_AUDIO_OK:
        return 0;
    case PEER_AUDIO_IN_USE:
        return DK_E_BUSY;
    case PEER_AUDIO_NO_SPACE:
        return DK_E_NOMEM;
    default:
        return DK_E_FORMAT;
    }
}

uint32_t peer_audio_reply_token(void)
{
    return peer_audio_mailbox->generation;
}

static void abandon(uint32_t ticket)
{
    if (outstanding == ticket)
        outstanding = 0;
}

static int32_t snapshot(PeerAudioSnapshot *out)
{
    volatile PeerAudioWire *wire = peer_audio_mailbox;
    int32_t ready = check_version(wire);
    if (ready != 0)
        return ready;
    if (wire->request != wire->response)
        return DK_E_BUSY;
    *out = (PeerAudioSnapshot){
        .published = wire->published,
        .playing = wire->playing,
        .sample_generation = wire->published_generation,
        .selected_track = 0, /* no track is selected: voices bind through VOICE_BIND */
        .renderer_generation = wire->renderer_generation,
        .sequence = wire->request,
    };
    return 0;
}

const PeerAudioInfo peer_audio_info = {
    .magic = PEER_AUDIO_INFO_MAGIC,
    .version = PEER_AUDIO_INFO_VERSION,
    .bank_frames = PEER_AUDIO_BANK_FRAMES,
    .chunk_words = PEER_AUDIO_CHUNK_FRAMES,
    .renderer_bytes = PEER_AUDIO_RENDERER_WORDS * sizeof(uint16_t),
    .tracks = PEER_AUDIO_TRACKS,
    .submit = submit,
    .poll = poll,
    .snapshot = snapshot,
    .abandon = abandon,
};
