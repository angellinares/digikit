#include "sample_store.h"
#include <dk/core/status.h>

/* SampleStore 1.0 of the peer (see sample_store.h). reserve, publish and clear are small state machines like the voice host's: the first call submits one mailbox command, a repeat of the
 * same call polls its ticket, and the call answers DK_SS_LOADING until the peer answered. A write copies its frames into the mailbox, answers DK_OK and abandons its ticket, so the
 * next call of any client finds the mailbox busy (DK_SS_LOADING) until the peer has taken the chunk. A peer that refused a chunk is only heard at publish: the peer holds the number of frames it
 * took, so the publish of an entry with a lost chunk is refused. */

SampleStoreState sample_store_state;

const dk_sample_store_v1 sample_store_info = {
    .magic = DK_SS_MAGIC,
    .major = DK_SS_MAJOR,
    .minor = DK_SS_MINOR,
    .size = sizeof(dk_sample_store_v1),
    .entries = PEER_AUDIO_POOL_ENTRIES,
    .flags = 0, /* the peer plays mono: a write folds stereo */
    .heap_bytes = PEER_AUDIO_HEAP_BYTES,
    .chunk_frames = PEER_AUDIO_CHUNK_FRAMES,
    .ctx = &sample_store_state,
    .reserve = sample_store_reserve,
    .write = sample_store_write,
    .publish = sample_store_publish,
    .clear = sample_store_clear,
};

_Static_assert(DK_SS_LOADING == PEER_AUDIO_PENDING, "the transport's pending is LOADING");

static int32_t check_slot(uint32_t type, uint32_t index)
{
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    if (index >= PEER_AUDIO_POOL_ENTRIES)
        return DK_E_FORMAT;
    return DK_OK;
}

static int same_call(const SampleStoreState *h, uint32_t op, uint32_t type, uint32_t index,
                     uint32_t arg)
{
    return h->op == op && h->type == type && h->index == index && h->arg == arg;
}

/* The command of a call that waits: submit it, then poll its ticket on the repeats. DK_OK: the peer
 * answered. DK_SS_LOADING: not yet, or the mailbox is another client's, or the peer holds the entry still
 * (its in-use answer: the repeat submits the command again). Anything else is the peer's refusal. */
static int32_t wait_for(SampleStoreState *h, uint32_t op, uint32_t type, uint32_t index,
                        uint32_t arg, const PeerAudioRequest *request)
{
    if (h->have_ticket) {
        if (!same_call(h, op, type, index, arg))
            return DK_SS_LOADING; /* another call is in flight */
        int32_t status = peer_audio_info.poll(h->ticket);
        if (status == PEER_AUDIO_PENDING)
            return DK_SS_LOADING;
        h->have_ticket = 0;
        h->op = SS_OP_NONE;
        if (status == DK_E_BUSY)
            return DK_SS_LOADING; /* IN_USE: a voice of the type still plays; ask again */
        return status;
    }
    int32_t status = peer_audio_info.submit(request, 0, 0, &h->ticket);
    if (status == DK_E_BUSY)
        return DK_SS_LOADING;
    if (status != DK_OK)
        return status;
    h->have_ticket = 1;
    h->op = (uint8_t)op;
    h->type = type;
    h->index = index;
    h->arg = arg;
    return DK_SS_LOADING;
}

int32_t sample_store_reserve(void *ctx, uint32_t type, uint32_t index, uint32_t frames,
                             uint32_t rate, uint32_t channels, uint32_t *token_out)
{
    SampleStoreState *h = ctx;
    if (!h || !token_out)
        return DK_E_FORMAT;
    int32_t status = check_slot(type, index);
    if (status != DK_OK)
        return status;
    if (frames == 0 || rate == 0 || (channels != 1 && channels != 2))
        return DK_E_FORMAT;
    if (frames > PEER_AUDIO_HEAP_BYTES / 2)
        return DK_E_NOMEM;
    PeerAudioRequest request = {PEER_AUDIO_POOL_RESERVE, type << 16 | index, rate, 0, frames};
    status = wait_for(h, SS_OP_RESERVE, type, index, frames, &request);
    if (status != DK_OK)
        return status;
    SampleStoreEntry *e = &h->entry[type - 1][index];
    e->token = peer_audio_reply_token();
    e->frames = frames;
    e->written = 0;
    e->channels = (uint8_t)channels;
    *token_out = e->token;
    return DK_OK;
}

int32_t sample_store_write(void *ctx, uint32_t type, uint32_t index, uint32_t token,
                           uint32_t frame_offset, const int16_t *pcm, uint32_t frames)
{
    SampleStoreState *h = ctx;
    if (!h || !pcm)
        return DK_E_FORMAT;
    int32_t status = check_slot(type, index);
    if (status != DK_OK)
        return status;
    SampleStoreEntry *e = &h->entry[type - 1][index];
    if (e->channels == 0 || token == 0 || token != e->token || frames == 0 ||
        frames > PEER_AUDIO_CHUNK_FRAMES || frame_offset != e->written ||
        frames > e->frames - e->written)
        return DK_E_FORMAT;
    /* The words are copied (and folded to mono) before anything else: no pointer is kept. */
    for (uint32_t i = 0; i < frames; ++i) {
        int32_t sample = pcm[i];
        if (e->channels == 2)
            sample = (pcm[2 * i] + pcm[2 * i + 1]) >> 1;
        h->staging[2 * i] = (uint8_t)((uint32_t)sample >> 8);
        h->staging[2 * i + 1] = (uint8_t)sample;
    }
    PeerAudioRequest request = {PEER_AUDIO_POOL_WRITE, type << 16 | index, token, frame_offset,
                                frames};
    uint32_t ticket;
    status = peer_audio_info.submit(&request, h->staging, 2 * frames, &ticket);
    if (status == DK_E_BUSY)
        return DK_SS_LOADING;
    if (status != DK_OK)
        return status;
    peer_audio_info.abandon(
        ticket); /* the peer takes the chunk in its next frame; the mailbox stays busy until then */
    e->written += frames;
    return DK_OK;
}

int32_t sample_store_publish(void *ctx, uint32_t type, uint32_t index, uint32_t token)
{
    SampleStoreState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    int32_t status = check_slot(type, index);
    if (status != DK_OK)
        return status;
    SampleStoreEntry *e = &h->entry[type - 1][index];
    if (e->channels == 0 || token == 0 || token != e->token || e->written != e->frames)
        return DK_E_FORMAT;
    PeerAudioRequest request = {PEER_AUDIO_POOL_PUBLISH, type << 16 | index, token, 0, 0};
    return wait_for(h, SS_OP_PUBLISH, type, index, token, &request);
}

int32_t sample_store_clear(void *ctx, uint32_t type, uint32_t index)
{
    SampleStoreState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    int32_t status = check_slot(type, index);
    if (status != DK_OK)
        return status;
    if (h->have_ticket && h->op != SS_OP_CLEAR && h->type == type && h->index == index) {
        /* A clear gives up a reserve or publish of the same entry that is still in flight (its caller stopped repeating it). */
        peer_audio_info.abandon(h->ticket);
        h->have_ticket = 0;
        h->op = SS_OP_NONE;
    }
    PeerAudioRequest request = {PEER_AUDIO_POOL_CLEAR, type << 16 | index, 0, 0, 0};
    status = wait_for(h, SS_OP_CLEAR, type, index, 0, &request);
    if (status == DK_OK) {
        /* field by field: a struct copy of zeros would call memset, which the image does not link */
        SampleStoreEntry *e = &h->entry[type - 1][index];
        e->token = e->frames = e->written = 0;
        e->channels = 0;
    }
    return status;
}
