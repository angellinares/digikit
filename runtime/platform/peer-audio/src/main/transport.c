#include "transport.h"
#include <dk/core/status.h>
#include <stdbool.h>

extern volatile PeerAudioWire *const peer_audio_mailbox;

static uint32_t outstanding;

/* The answers of commands whose owner did not poll them. A command stays `outstanding` until its owner polls it, and the mailbox is reused only after that, so an owner that never
 * comes back would block every other client. Instead, the next submit settles an answered command: its status and reply token wait here under its ticket for the owner's poll. The
 * table holds the answers of the owners that may be away at once (the sample store's entries, the voice host); when it is full the oldest answer is dropped, and its owner's poll then
 * finds no such ticket (DK_E_NOT_FOUND). */
enum { DONE_SLOTS = 8 };
typedef struct Done {
    uint32_t ticket; /* 0: empty */
    int32_t status;
    uint32_t token;
} Done;
static Done done[DONE_SLOTS];
static uint32_t done_next;
static uint32_t reply_token;

static int32_t check_version(volatile PeerAudioWire *wire)
{
    uint32_t version = wire->version;
    /* No frames yet is not an incompatible peer. Leave the request queued. */
    return version == PEER_AUDIO_V5 ? 0 : version == 0 ? DK_E_BUSY : DK_E_CONTRACT;
}

/* The status a poll gives for the result word the peer answered. */
static int32_t status_of(int32_t result)
{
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

/* The outstanding command was answered but its owner has not polled: keep the answer for it and free the mailbox. */
static void settle(volatile PeerAudioWire *wire)
{
    if (!outstanding || wire->version != PEER_AUDIO_V5 || wire->response != outstanding)
        return;
    Done *slot = &done[done_next++ % DONE_SLOTS];
    slot->ticket = outstanding;
    slot->status = status_of(wire->result);
    slot->token = wire->generation;
    outstanding = 0;
}

static int32_t submit(const PeerAudioRequest *request, const uint8_t *data, uint32_t bytes,
                      uint32_t *ticket)
{
    volatile PeerAudioWire *wire = peer_audio_mailbox;
    int32_t ready = check_version(wire);
    if (ready != 0)
        return ready;
    settle(wire);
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
    for (uint32_t i = 0; i < DONE_SLOTS; ++i) {
        if (ticket && done[i].ticket == ticket) {
            done[i].ticket = 0;
            reply_token = done[i].token;
            return done[i].status;
        }
    }
    if (!outstanding || outstanding != ticket)
        return DK_E_NOT_FOUND;
    if (wire->version != PEER_AUDIO_V5) {
        outstanding = 0;
        return DK_E_LOST;
    }
    if (wire->response != ticket)
        return PEER_AUDIO_PENDING;
    reply_token = wire->generation;
    outstanding = 0;
    return status_of(wire->result);
}

uint32_t peer_audio_reply_token(void)
{
    return reply_token;
}

static void abandon(uint32_t ticket)
{
    for (uint32_t i = 0; i < DONE_SLOTS; ++i)
        if (ticket && done[i].ticket == ticket)
            done[i].ticket = 0;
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
