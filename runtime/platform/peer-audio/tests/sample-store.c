#include "../src/main/owner_map.h"
#include "../src/main/sample_store.h"
#include <dk/core/status.h>
#include <assert.h>
#include <stdbool.h>
#include <string.h>

/* Host test of the MAIN side of the sample store (src/main/sample_store.c) over a fake transport. The fake keeps a log of the commands it was given, holds a command until the peer
 * "answers" it (`peer_acks`) and gives one canned reply per command: what `poll` says and the token the peer would put in `generation`. */

typedef struct Logged {
    uint32_t command, bank, generation, offset, count, bytes;
    uint8_t data[512];
} Logged;

static Logged log_[64];
static unsigned logged, abandons;
static uint32_t outstanding, next_ticket = 100, abandoned_ticket;
static bool peer_acks;
static int32_t reply =
    DK_OK; /* what poll answers: DK_OK, DK_E_BUSY (IN_USE), DK_E_NOMEM or DK_E_FORMAT */
static uint32_t reply_token = 41;
static uint32_t foreign_ticket; /* another client's command in flight */

/* The answers the real transport keeps for owners that did not poll (transport.c). */
typedef struct Done {
    uint32_t ticket;
    int32_t status;
    uint32_t token;
} Done;
static Done done[8];
static unsigned done_count;

static int32_t fake_submit(const PeerAudioRequest *r, const uint8_t *data, uint32_t bytes,
                           uint32_t *ticket)
{
    if (foreign_ticket)
        return DK_E_BUSY;
    if (outstanding) {
        if (!peer_acks)
            return DK_E_BUSY;
        if (abandoned_ticket != outstanding) /* the peer answered, the owner is away: keep it */
            done[done_count++] = (Done){outstanding, reply, reply_token};
        outstanding = abandoned_ticket = 0;
    }
    Logged *l = &log_[logged++];
    l->command = r->command;
    l->bank = r->bank;
    l->generation = r->generation;
    l->offset = r->offset;
    l->count = r->count;
    l->bytes = bytes;
    assert(bytes <= sizeof(l->data));
    if (bytes)
        memcpy(l->data, data, bytes);
    outstanding = *ticket = next_ticket++;
    return DK_OK;
}

static uint32_t polled_token;

static int32_t fake_poll(uint32_t ticket)
{
    for (unsigned i = 0; i < done_count; ++i) {
        if (done[i].ticket == ticket) {
            int32_t status = done[i].status;
            polled_token = done[i].token;
            done[i] = done[--done_count];
            return status;
        }
    }
    if (!outstanding || ticket != outstanding)
        return DK_E_NOT_FOUND;
    if (!peer_acks)
        return PEER_AUDIO_PENDING;
    outstanding = 0;
    polled_token = reply_token;
    return reply;
}

static void fake_abandon(uint32_t ticket)
{
    ++abandons;
    for (unsigned i = 0; i < done_count; ++i)
        if (done[i].ticket == ticket)
            done[i] = done[--done_count];
    if (ticket == outstanding)
        abandoned_ticket = ticket;
}

static int32_t fake_snapshot(PeerAudioSnapshot *out)
{
    (void)out;
    return DK_E_BUSY;
}

const PeerAudioInfo peer_audio_info = {
    .magic = PEER_AUDIO_INFO_MAGIC,
    .version = PEER_AUDIO_INFO_VERSION,
    .chunk_words = PEER_AUDIO_CHUNK_FRAMES,
    .tracks = PEER_AUDIO_TRACKS,
    .submit = fake_submit,
    .poll = fake_poll,
    .snapshot = fake_snapshot,
    .abandon = fake_abandon,
};

uint32_t peer_audio_reply_token(void)
{
    return polled_token;
}

static void reset(void)
{
    memset(&sample_store_state, 0, sizeof(sample_store_state));
    memset(&owner_map, 0, sizeof(owner_map));
    /* Owners 1 and 2 hold the types 1 and 2, so most calls below read as `type, index`; the owner tests use other ids. */
    owner_map.owner[0] = 1;
    owner_map.owner[1] = 2;
    memset(log_, 0, sizeof(log_));
    logged = abandons = done_count = 0;
    polled_token = 0;
    outstanding = abandoned_ticket = foreign_ticket = 0;
    peer_acks = false;
    reply = DK_OK;
    reply_token = 41;
}

static const dk_sample_store_v1 *const store = &sample_store_info;
static void *const ctx = &sample_store_state;

static int32_t reserve(uint32_t type, uint32_t index, uint32_t frames, uint32_t channels,
                       uint32_t *token)
{
    return store->reserve(ctx, type, index, frames, 44100, channels, token);
}

/* A reserve that finishes: one call submits, the repeat with the peer's answer returns it. */
static uint32_t reserved(uint32_t type, uint32_t index, uint32_t frames, uint32_t channels)
{
    uint32_t token = 0;
    peer_acks = false;
    assert(reserve(type, index, frames, channels, &token) == DK_SS_LOADING);
    peer_acks = true;
    assert(reserve(type, index, frames, channels, &token) == DK_OK);
    peer_acks = false;
    return token;
}

static void test_the_table_states_the_store(void)
{
    assert(store->magic == DK_SS_MAGIC && store->major == DK_SS_MAJOR &&
           store->minor == DK_SS_MINOR);
    assert(store->size == sizeof(dk_sample_store_v1));
    assert(store->entries == PA_POOL_ENTRIES && store->heap_bytes == PA_HEAP_BYTES);
    assert(store->chunk_frames == PEER_AUDIO_CHUNK_FRAMES && !(store->flags & DK_SS_STEREO));
    assert(store->ctx == &sample_store_state);
}

static void test_reserve_waits_for_the_peer_and_gives_its_token(void)
{
    reset();
    uint32_t token = 0;
    assert(reserve(1, 2, 3000, 1, &token) == DK_SS_LOADING);
    assert(logged == 1 && log_[0].command == PEER_AUDIO_POOL_RESERVE);
    assert(log_[0].bank == (1u << 16 | 2) && log_[0].generation == 44100 && log_[0].count == 3000);
    assert(reserve(1, 2, 3000, 1, &token) == DK_SS_LOADING); /* the peer has not answered */
    assert(logged == 1);
    /* another call does not disturb the one in flight */
    uint32_t other = 0;
    assert(reserve(1, 3, 10, 1, &other) == DK_SS_LOADING && logged == 1);
    assert(store->publish(ctx, 1, 2, 41) == DK_E_FORMAT || logged == 1);
    peer_acks = true;
    reply_token = 77;
    assert(reserve(1, 2, 3000, 1, &token) == DK_OK && token == 77);
    assert(sample_store_state.entry[0][2].token == 77 &&
           sample_store_state.entry[0][2].frames == 3000);

    /* refusals before the mailbox: nothing is submitted */
    unsigned before = logged;
    assert(reserve(0, 0, 10, 1, &token) == DK_E_FORMAT); /* owner 0 */
    assert(reserve(PEER_AUDIO_VOICE_TYPES + 1, 0, 10, 1, &token) ==
           DK_E_NOT_FOUND); /* no such owner */
    assert(reserve(1, PEER_AUDIO_POOL_ENTRIES, 10, 1, &token) == DK_E_FORMAT);
    assert(reserve(1, 0, 0, 1, &token) == DK_E_FORMAT);
    assert(reserve(1, 0, 10, 3, &token) == DK_E_FORMAT);
    assert(store->reserve(ctx, 1, 0, 10, 0, 1, &token) == DK_E_FORMAT);
    assert(store->reserve(ctx, 1, 0, 10, 44100, 1, 0) == DK_E_FORMAT);
    assert(reserve(1, 0, PA_HEAP_BYTES / 2 + 1, 1, &token) == DK_E_NOMEM);
    assert(logged == before);
}

static void test_the_peers_refusals_come_back(void)
{
    reset();
    uint32_t token = 0;
    assert(reserve(1, 0, 10, 1, &token) == DK_SS_LOADING);
    peer_acks = true;
    reply = DK_E_NOMEM; /* the heap is full */
    assert(reserve(1, 0, 10, 1, &token) == DK_E_NOMEM);
    assert(sample_store_state.entry[0][0].channels == 0);
    /* the call is over: the next one submits again */
    peer_acks = false;
    reply = DK_OK;
    assert(reserve(1, 0, 10, 1, &token) == DK_SS_LOADING && logged == 2);
}

static void put16be(const uint8_t *p, int16_t *out)
{
    *out = (int16_t)((unsigned)p[0] << 8 | p[1]);
}

static void test_write_copies_chunks_and_never_keeps_the_pointer(void)
{
    reset();
    uint32_t token = reserved(1, 0, 600, 1);
    int16_t pcm[PEER_AUDIO_CHUNK_FRAMES];
    for (unsigned i = 0; i < PEER_AUDIO_CHUNK_FRAMES; ++i)
        pcm[i] = (int16_t)(i * 3 - 100);
    unsigned before = logged;
    assert(store->write(ctx, 1, 0, token, 0, pcm, PEER_AUDIO_CHUNK_FRAMES) == DK_OK);
    assert(logged == before + 1 && log_[before].command == PEER_AUDIO_POOL_WRITE);
    assert(log_[before].bank == (1u << 16) && log_[before].generation == token);
    assert(log_[before].offset == 0 && log_[before].count == PEER_AUDIO_CHUNK_FRAMES);
    assert(log_[before].bytes == 2 * PEER_AUDIO_CHUNK_FRAMES);
    assert(abandons == 1); /* the ticket is not kept: the peer takes the chunk by itself */
    /* the words were copied before the call returned: change the caller's buffer */
    memset(pcm, 0x55, sizeof(pcm));
    for (unsigned i = 0; i < PEER_AUDIO_CHUNK_FRAMES; ++i) {
        int16_t v;
        put16be(log_[before].data + 2 * i, &v);
        assert(v == (int16_t)(i * 3 - 100));
    }

    /* the mailbox is busy until the peer took the chunk: LOADING, nothing is copied or counted */
    assert(store->write(ctx, 1, 0, token, PEER_AUDIO_CHUNK_FRAMES, pcm, 100) == DK_SS_LOADING);
    assert(logged == before + 1 &&
           sample_store_state.entry[0][0].written == PEER_AUDIO_CHUNK_FRAMES);
    peer_acks = true;
    assert(store->write(ctx, 1, 0, token, PEER_AUDIO_CHUNK_FRAMES, pcm, 100) == DK_OK);
    assert(logged == before + 2 && log_[before + 1].offset == PEER_AUDIO_CHUNK_FRAMES);
    assert(sample_store_state.entry[0][0].written == PEER_AUDIO_CHUNK_FRAMES + 100);

    /* another client's command in flight: LOADING too */
    peer_acks = true;
    foreign_ticket = 9;
    assert(store->write(ctx, 1, 0, token, 324, pcm, 10) == DK_SS_LOADING);
    foreign_ticket = 0;

    /* what MAIN can see is wrong never reaches the mailbox */
    before = logged;
    assert(store->write(ctx, 1, 0, token, 0, pcm, 10) == DK_E_FORMAT);       /* not in order */
    assert(store->write(ctx, 1, 0, token + 1, 324, pcm, 10) == DK_E_FORMAT); /* stale token */
    assert(store->write(ctx, 1, 0, 0, 324, pcm, 10) == DK_E_FORMAT);         /* no token */
    assert(store->write(ctx, 1, 0, token, 324, pcm, 0) == DK_E_FORMAT);      /* no frames */
    assert(store->write(ctx, 1, 0, token, 324, pcm, PEER_AUDIO_CHUNK_FRAMES + 1) == DK_E_FORMAT);
    assert(store->write(ctx, 1, 0, token, 324, pcm, 277) ==
           DK_E_FORMAT); /* past the 600 (and a chunk) */
    assert(store->write(ctx, 1, 1, token, 0, pcm, 10) ==
           DK_E_FORMAT); /* an entry that holds nothing */
    assert(store->write(ctx, 1, 0, token, 324, 0, 10) == DK_E_FORMAT);
    assert(logged == before);
    assert(store->write(ctx, 1, 0, token, 324, pcm, 224) == DK_OK);
    assert(store->write(ctx, 1, 0, token, 548, pcm, 53) == DK_E_FORMAT); /* past the 600 */
    peer_acks = false;
    assert(store->write(ctx, 1, 0, token, 548, pcm, 52) == DK_SS_LOADING); /* the mailbox is busy */
    assert(sample_store_state.entry[0][0].written == 548);
}

static void test_stereo_folds_to_mono_as_it_is_copied(void)
{
    reset();
    uint32_t token = reserved(1, 4, 3, 2);
    int16_t pcm[6] = {1000, 3000, -5, 2, 32767, 32767};
    assert(store->write(ctx, 1, 4, token, 0, pcm, 3) == DK_OK);
    assert(log_[1].count == 3 && log_[1].bytes == 6);
    int16_t v[3];
    for (unsigned i = 0; i < 3; ++i)
        put16be(log_[1].data + 2 * i, &v[i]);
    assert(v[0] == 2000 && v[1] == -2 && v[2] == 32767); /* (l + r) >> 1 */
    assert(sample_store_state.entry[0][4].written == 3);
}

static void test_publish_and_clear_wait_for_the_peer(void)
{
    reset();
    uint32_t token = reserved(2, 1, 4, 1);
    int16_t pcm[4] = {1, 2, 3, 4};
    peer_acks = true;
    assert(store->write(ctx, 2, 1, token, 0, pcm, 2) == DK_OK);
    /* not all frames are written: refused before the mailbox */
    unsigned before = logged;
    assert(store->publish(ctx, 2, 1, token) == DK_E_FORMAT && logged == before);
    assert(store->write(ctx, 2, 1, token, 2, pcm + 2, 2) == DK_OK);
    assert(store->publish(ctx, 2, 1, token + 1) == DK_E_FORMAT &&
           logged == before + 1 /* the write */);
    assert(store->publish(ctx, 2, 1, token) == DK_SS_LOADING);
    assert(log_[logged - 1].command == PEER_AUDIO_POOL_PUBLISH &&
           log_[logged - 1].generation == token);
    peer_acks = false;
    assert(store->publish(ctx, 2, 1, token) == DK_SS_LOADING); /* not answered yet */
    peer_acks = true;
    assert(store->publish(ctx, 2, 1, token) == DK_OK);

    /* clear: LOADING until the peer answered, then OK (no voice holds it) */
    assert(store->clear(ctx, 2, 1) == DK_SS_LOADING);
    assert(log_[logged - 1].command == PEER_AUDIO_POOL_CLEAR &&
           log_[logged - 1].bank == (2u << 16 | 1));
    peer_acks = false;
    assert(store->clear(ctx, 2, 1) == DK_SS_LOADING);
    peer_acks = true;
    assert(store->clear(ctx, 2, 1) == DK_OK);
    assert(sample_store_state.entry[1][1].channels == 0);
    /* an entry that holds nothing: the peer says OK */
    peer_acks = false;
    assert(store->clear(ctx, 2, 3) == DK_SS_LOADING);
    peer_acks = true;
    assert(store->clear(ctx, 2, 3) == DK_OK);
    assert(store->clear(ctx, 0, 0) == DK_E_FORMAT);
    assert(store->clear(ctx, 1, PEER_AUDIO_POOL_ENTRIES) == DK_E_FORMAT);
}

static void test_a_call_in_flight_holds_the_mailbox_until_the_peer_answers(void)
{
    reset();
    uint32_t token = 0;
    assert(reserve(1, 0, 10, 1, &token) == DK_SS_LOADING);
    /* the peer has not answered: a call for another entry finds the mailbox taken */
    assert(store->clear(ctx, 1, 1) == DK_SS_LOADING && logged == 1);
    assert(store->publish(ctx, 1, 0, 5) == DK_E_FORMAT);
}

static void test_an_abandoned_call_blocks_no_other_entry_and_its_owner_sees_the_answer(void)
{
    reset();
    uint32_t token = 0;
    assert(reserve(1, 0, 10, 1, &token) == DK_SS_LOADING); /* the caller never repeats it */
    peer_acks = true;
    reply_token = 55;
    /* the peer answered: another entry and the other call kinds go on at once */
    assert(reserve(1, 1, 20, 1, &token) == DK_SS_LOADING && logged == 2);
    assert(log_[1].bank == (1u << 16 | 1));
    reply_token = 66;
    assert(reserve(1, 1, 20, 1, &token) == DK_OK && token == 66);
    assert(store->clear(ctx, 2, 0) == DK_SS_LOADING && logged == 3);
    assert(store->clear(ctx, 2, 0) == DK_OK);
    /* the owner comes back later and gets its own answer and token, not the later ones */
    assert(reserve(1, 0, 10, 1, &token) == DK_OK && token == 55);
    assert(sample_store_state.entry[0][0].token == 55 &&
           sample_store_state.entry[0][0].frames == 10);
    assert(logged == 3);

    /* a refusal is kept too */
    peer_acks = false;
    reply = DK_E_NOMEM;
    assert(reserve(1, 2, 5, 1, &token) == DK_SS_LOADING);
    peer_acks = true;
    assert(store->clear(ctx, 2, 1) == DK_SS_LOADING); /* settles the reserve of entry 2 (NOMEM) */
    reply = DK_OK;
    assert(reserve(1, 2, 5, 1, &token) == DK_E_NOMEM);
    assert(sample_store_state.entry[0][2].channels == 0);
}

static void test_another_call_of_the_entry_replaces_the_one_in_flight(void)
{
    reset();
    uint32_t token = 0;
    assert(reserve(1, 0, 10, 1, &token) == DK_SS_LOADING);
    assert(abandons == 0);
    /* a clear of the same entry gives the reserve up (its caller stopped repeating it) and goes on */
    assert(store->clear(ctx, 1, 0) == DK_SS_LOADING);
    assert(abandons == 1);
    peer_acks = true;
    assert(store->clear(ctx, 1, 0) ==
           DK_SS_LOADING); /* the abandoned command is taken, then the clear goes */
    assert(logged == 2 && log_[1].command == PEER_AUDIO_POOL_CLEAR);
    assert(store->clear(ctx, 1, 0) == DK_OK);
    /* a reserve with other frames is another call too */
    peer_acks = false;
    assert(reserve(1, 3, 10, 1, &token) == DK_SS_LOADING);
    assert(reserve(1, 3, 12, 1, &token) == DK_SS_LOADING);
    assert(abandons == 2);
}

static void test_the_calls_name_the_type_by_its_owner(void)
{
    reset();
    memset(&owner_map, 0, sizeof(owner_map));
    owner_map.owner[1] = 70; /* owner 70 holds type 2; owner 1 and 2 hold nothing now */
    uint32_t token = 0;
    unsigned before = logged;
    assert(reserve(2, 0, 10, 1, &token) == DK_E_NOT_FOUND); /* a type number is not an owner */
    assert(store->write(ctx, 2, 0, 1, 0, (const int16_t[]){0}, 1) == DK_E_NOT_FOUND);
    assert(store->publish(ctx, 2, 0, 1) == DK_E_NOT_FOUND);
    assert(store->clear(ctx, 2, 0) == DK_E_NOT_FOUND);
    assert(reserve(0, 0, 10, 1, &token) == DK_E_FORMAT);
    assert(logged == before);
    assert(reserve(70, 1, 10, 1, &token) == DK_SS_LOADING);
    assert(log_[0].bank == (2u << 16 | 1)); /* the peer is keyed by the type */
    peer_acks = true;
    reply_token = 12;
    assert(reserve(70, 1, 10, 1, &token) == DK_OK && token == 12);
    assert(sample_store_state.entry[1][1].token == 12);
    /* the install of an owner is in flight: LOADING, nothing submitted */
    before = logged;
    owner_map_begin(&owner_map, 71, 3);
    assert(reserve(71, 0, 10, 1, &token) == DK_SS_LOADING);
    assert(store->clear(ctx, 71, 0) == DK_SS_LOADING && logged == before);
    owner_map_commit(&owner_map);
    assert(owner_map.owner[2] == 71);
    assert(reserve(71, 0, 10, 1, &token) == DK_SS_LOADING && log_[logged - 1].bank == (3u << 16));
}

int main(void)
{
    test_the_table_states_the_store();
    test_reserve_waits_for_the_peer_and_gives_its_token();
    test_the_peers_refusals_come_back();
    test_write_copies_chunks_and_never_keeps_the_pointer();
    test_stereo_folds_to_mono_as_it_is_copied();
    test_publish_and_clear_wait_for_the_peer();
    test_the_calls_name_the_type_by_its_owner();
    test_a_call_in_flight_holds_the_mailbox_until_the_peer_answers();
    test_an_abandoned_call_blocks_no_other_entry_and_its_owner_sees_the_answer();
    test_another_call_of_the_entry_replaces_the_one_in_flight();
    return 0;
}
