#include "sample_store.h"
#include "owner_map.h"
#include <dk/core/status.h>

/* SampleStore 1.0 of the peer (see sample_store.h). reserve, publish and clear are small state machines like the voice host's: the first call submits one mailbox command, a repeat of the
 * same call polls its ticket, and the call answers DK_SS_LOADING until the peer answered. The ticket belongs to the entry: a caller that stops repeating does not block another entry (the transport keeps the answer, transport.c). A write copies its frames into the mailbox, answers DK_OK and abandons its ticket, so the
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

/* The calls name a type by its owner (the consumer id the installer gave the voice host). DK_E_FORMAT: owner 0 (no pool) or an index at or past the pool. DK_E_NOT_FOUND: no installed type
 * has this owner. DK_SS_LOADING: the owner's install is still in flight. DK_OK: `*type` is the type. */
static int32_t check_slot(uint32_t owner, uint32_t index, uint32_t *type)
{
    int32_t status = owner_map_resolve(&owner_map, owner, type);
    if (status != DK_OK)
        return status;
    if (*type > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    if (index >= PEER_AUDIO_POOL_ENTRIES)
        return DK_E_FORMAT;
    return DK_OK;
}

/* The command of a call that waits: submit it, then poll its ticket on the repeats. DK_OK: the peer answered. DK_SS_LOADING: not yet, or the mailbox is another client's. Anything else
 * is the peer's refusal (or DK_E_NOT_FOUND: the transport lost the answer). A call of the entry that differs from the one in flight replaces it: its ticket is abandoned. */
static int32_t wait_for(SampleStoreEntry *e, uint32_t op, uint32_t arg,
                        const PeerAudioRequest *request)
{
    if (e->have_ticket) {
        if (e->op == op && e->arg == arg) {
            int32_t status = peer_audio_info.poll(e->ticket);
            if (status == PEER_AUDIO_PENDING)
                return DK_SS_LOADING;
            e->have_ticket = 0;
            e->op = SS_OP_NONE;
            return status;
        }
        peer_audio_info.abandon(e->ticket);
        e->have_ticket = 0;
        e->op = SS_OP_NONE;
    }
    int32_t status = peer_audio_info.submit(request, 0, 0, &e->ticket);
    if (status == DK_E_BUSY)
        return DK_SS_LOADING;
    if (status != DK_OK)
        return status;
    e->have_ticket = 1;
    e->op = (uint8_t)op;
    e->arg = arg;
    return DK_SS_LOADING;
}

int32_t sample_store_reserve(void *ctx, uint32_t owner, uint32_t index, uint32_t frames,
                             uint32_t rate, uint32_t channels, uint32_t *token_out)
{
    SampleStoreState *h = ctx;
    if (!h || !token_out)
        return DK_E_FORMAT;
    uint32_t type = 0;
    int32_t status = check_slot(owner, index, &type);
    if (status != DK_OK)
        return status;
    if (frames == 0 || rate == 0 || (channels != 1 && channels != 2))
        return DK_E_FORMAT;
    if (frames > PEER_AUDIO_HEAP_BYTES / 2)
        return DK_E_NOMEM;
    PeerAudioRequest request = {PEER_AUDIO_POOL_RESERVE, type << 16 | index, rate, 0, frames};
    SampleStoreEntry *e = &h->entry[type - 1][index];
    status = wait_for(e, SS_OP_RESERVE, frames, &request);
    if (status != DK_OK)
        return status;
    e->token = peer_audio_reply_token();
    e->frames = frames;
    e->written = 0;
    e->channels = (uint8_t)channels;
    *token_out = e->token;
    return DK_OK;
}

int32_t sample_store_write(void *ctx, uint32_t owner, uint32_t index, uint32_t token,
                           uint32_t frame_offset, const int16_t *pcm, uint32_t frames)
{
    SampleStoreState *h = ctx;
    if (!h || !pcm)
        return DK_E_FORMAT;
    uint32_t type = 0;
    int32_t status = check_slot(owner, index, &type);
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

int32_t sample_store_publish(void *ctx, uint32_t owner, uint32_t index, uint32_t token)
{
    SampleStoreState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    uint32_t type = 0;
    int32_t status = check_slot(owner, index, &type);
    if (status != DK_OK)
        return status;
    SampleStoreEntry *e = &h->entry[type - 1][index];
    if (e->channels == 0 || token == 0 || token != e->token || e->written != e->frames)
        return DK_E_FORMAT;
    PeerAudioRequest request = {PEER_AUDIO_POOL_PUBLISH, type << 16 | index, token, 0, 0};
    return wait_for(e, SS_OP_PUBLISH, token, &request);
}

int32_t sample_store_clear(void *ctx, uint32_t owner, uint32_t index)
{
    SampleStoreState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    uint32_t type = 0;
    int32_t status = check_slot(owner, index, &type);
    if (status != DK_OK)
        return status;
    SampleStoreEntry *e = &h->entry[type - 1][index];
    PeerAudioRequest request = {PEER_AUDIO_POOL_CLEAR, type << 16 | index, 0, 0, 0};
    status = wait_for(e, SS_OP_CLEAR, 0, &request);
    if (status == DK_OK) {
        /* field by field: a struct copy of zeros would call memset, which the image does not link */
        e->token = e->frames = e->written = 0;
        e->channels = 0;
    }
    return status;
}

void sample_store_forget_type(SampleStoreState *state, uint32_t type)
{
    if (!state || type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return;
    for (uint32_t index = 0; index < PEER_AUDIO_POOL_ENTRIES; ++index) {
        SampleStoreEntry *e = &state->entry[type - 1][index];
        if (e->have_ticket)
            peer_audio_info.abandon(e->ticket);
        e->have_ticket = 0;
        e->op = SS_OP_NONE;
        e->token = e->frames = e->written = 0;
        e->channels = 0;
    }
}
