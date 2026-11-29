#include "../../../../../runtime/platform/peer-audio/src/main/dsp_host.h"
#include "../../../../../runtime/platform/peer-audio/src/main/voice_host.h"
#include "../../../../../runtime/platform/peer-audio/src/main/owner_map.h"
#include "../../../../../runtime/platform/peer-audio/src/main/sample_store.h"
#include "../../../../../runtime/platform/peer-audio/src/main/stored_defaults.h"
#include "dk_fw_param.h"
#include <dk/core/status.h>
#include <dk/sample/pool.h>
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

/* Host test of the MAIN side of the voice host (src/main/voice_host.c) over a fake transport and a
 * fake statistics window. The fake transport keeps a log of the commands it was given and a peer
 * that answers a ticket only while `peer_acks` is set. */

typedef struct Logged {
    uint32_t command, bank, generation, offset, count, bytes;
    uint8_t data[512];
} Logged;

static Logged log_[64];
static unsigned logged;
static uint32_t outstanding, next_ticket = 100, abandoned_ticket;
static bool peer_acks;
static int32_t reply =
    DK_OK; /* what poll answers for the ticket: DK_OK, DK_E_BUSY (IN_USE) or DK_E_FORMAT */
static uint32_t polled_foreign;
static uint32_t foreign_ticket; /* another client's command in flight */
static unsigned abandons;

static int32_t fake_submit(const PeerAudioRequest *r, const uint8_t *data, uint32_t bytes,
                           uint32_t *ticket)
{
    if (foreign_ticket)
        return DK_E_BUSY;
    if (outstanding) {
        if (abandoned_ticket == outstanding && peer_acks) {
            outstanding = abandoned_ticket = 0; /* the peer answered the abandoned command */
        } else {
            return DK_E_BUSY;
        }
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

static int32_t fake_poll(uint32_t ticket)
{
    if (ticket == foreign_ticket)
        ++polled_foreign;
    if (!outstanding || ticket != outstanding)
        return DK_E_NOT_FOUND;
    if (!peer_acks)
        return PEER_AUDIO_PENDING;
    outstanding = 0;
    return reply;
}

static void fake_abandon(uint32_t ticket)
{
    ++abandons;
    if (ticket == outstanding)
        abandoned_ticket = ticket;
}

const PeerAudioInfo peer_audio_info = {
    .magic = PEER_AUDIO_INFO_MAGIC,
    .version = PEER_AUDIO_INFO_VERSION,
    .chunk_words = PEER_AUDIO_CHUNK_FRAMES,
    .tracks = PEER_AUDIO_TRACKS,
    .submit = fake_submit,
    .poll = fake_poll,
    .abandon = fake_abandon,
};

uint32_t peer_audio_reply_token(void)
{
    return 0;
}

static PeerAudioStats window;
volatile const PeerAudioStats *const peer_audio_stats = &window;

static VoiceHostState *const host = &voice_host_state;

/* The type of the API is the machine type that the track's frame carries (the kit's type id): K(n) is the nth machine type of these tests. The peer holds each in a slot of its own (1 ..
 * PA_VOICE_TYPES, the `bank` of its commands), the first free one: the tests install K(1), K(2) ... in turn, so K(n) is in slot n. */
#define K(n) (63u + (n))

/* The firmware's setter of the stored parameters (cf.param.fn.set_stored) and the kit that MAIN reloads them from. */
typedef struct Stored {
    int32_t value;
    uint32_t track, index;
} Stored;
static Stored stored[64];
static unsigned stores;
static uint8_t kit_memory[PA_KIT_SOUND_FIRST + PA_KIT_SOUND_STRIDE * PA_DIGITAL_TRACKS + 0x100];
static bool kit_loaded;

void dk_fw_param_set_stored(int32_t value, uint32_t track, uint32_t index)
{
    assert(stores < 64);
    stored[stores++] = (Stored){value, track, index};
}

static uint8_t *fake_kit(void)
{
    return kit_loaded ? kit_memory : 0;
}

static void reset(void)
{
    memset(&voice_host_state, 0, sizeof(voice_host_state));
    memset(&sample_store_state, 0, sizeof(sample_store_state));
    memset(&owner_map, 0, sizeof(owner_map));
    memset(log_, 0, sizeof(log_));
    memset(&window, 0, sizeof(window));
    logged = abandons = polled_foreign = 0;
    outstanding = abandoned_ticket = foreign_ticket = 0;
    peer_acks = false;
    reply = DK_OK;
    stores = 0;
    kit_loaded = false;
    stored_defaults_kit = fake_kit;
}

/* A packed voice (peer/payload.h) of `code_bytes` bytes of code; its header is the only description of the voice. */
typedef struct Voice {
    uint8_t bytes[PEER_VOICE_HEADER_BYTES + 2048];
    dk_voice_install req;
} Voice;

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = v >> 24;
    p[1] = v >> 16;
    p[2] = v >> 8;
    p[3] = v;
}

static void make_voice(Voice *v, uint32_t code_bytes, uint32_t voices, uint32_t state_bytes)
{
    memset(v, 0, sizeof(*v));
    uint32_t words[PEER_VOICE_WORDS] = {
        [PEER_VOICE_W_MAGIC] = PEER_VOICE_MAGIC,
        [PEER_VOICE_W_ABI] = PEER_VOICE_ABI,
        [PEER_VOICE_W_DEVICE] = PA_DEVICE_ID,
        [PEER_VOICE_W_MACHINE_KEY] = 0x1234,
        [PEER_VOICE_W_NOTE_ON] = 0,
        [PEER_VOICE_W_RENDER] = 2,
        [PEER_VOICE_W_CONTRACT] = DK_MACHINE_V1,
        [PEER_VOICE_W_N_PARAMS] = 2,
        [PEER_VOICE_W_VOICES] = voices,
        [PEER_VOICE_W_STATE_BYTES] = state_bytes,
        [PEER_VOICE_W_STATE_CLEAR_BYTES] = state_bytes / 2,
        [PEER_VOICE_W_CODE_BYTES] = code_bytes,
    };
    for (unsigned i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        words[PEER_VOICE_W_DEFAULT + i] = PEER_VOICE_NO_DEFAULT;
    for (unsigned i = 0; i < PEER_VOICE_WORDS; ++i)
        put32(v->bytes + 4 * i, words[i]);
    for (uint32_t i = 0; i < code_bytes; ++i)
        v->bytes[PEER_VOICE_HEADER_BYTES + i] = (uint8_t)(i * 7 + 1);
    v->req.payload = v->bytes;
    v->req.payload_bytes = PEER_VOICE_HEADER_BYTES + code_bytes;
    for (unsigned i = 0; i < DK_VH_RANGES; ++i) {
        v->req.range_min[i] = (int32_t)i;
        v->req.range_max[i] = 1000 + (int32_t)i;
    }
    v->req.cost = 100;
}

/* The same request again until it finishes. A call that answers LOADING is polled once with the
 * peer silent, then with the peer answering. */
static int32_t install_until_done(dk_voice_install *req, uint32_t *type, unsigned *calls)
{
    dk_voice_install again = *req;
    again.payload = 0;
    for (*calls = 1; *calls < 200; ++*calls) {
        peer_acks = false;
        int32_t status = voice_host_install(host, &again, type);
        if (status != DK_VH_LOADING)
            return status;
        peer_acks = true;
        status = voice_host_install(host, &again, type);
        if (status != DK_VH_LOADING)
            return status;
    }
    assert(!"install never finished");
    return 0;
}

static int32_t install_first(dk_voice_install *req, uint32_t *type)
{
    peer_acks = false;
    return voice_host_install(host, req, type);
}

static int32_t until_done(int32_t (*call)(void *, uint32_t, uint32_t), uint32_t a, uint32_t b)
{
    for (unsigned i = 0; i < 50; ++i) {
        peer_acks = false;
        int32_t status = call(host, a, b);
        if (status != DK_VH_LOADING)
            return status;
        peer_acks = true;
        status = call(host, a, b);
        if (status != DK_VH_LOADING)
            return status;
    }
    assert(!"call never finished");
    return 0;
}

/* `want`: the machine type to install (K(n)); 0 takes the first K(n) that no slot holds. Returns the machine type. */
static int32_t install_ok(Voice *v, uint32_t want)
{
    uint32_t type = want;
    for (uint32_t n = 1; type == 0; ++n) {
        bool held = false;
        for (unsigned t = 0; t < PEER_AUDIO_VOICE_TYPES; ++t)
            held |= host->kit[t] == K(n) && host->type_state[t] != VH_FREE;
        if (!held)
            type = K(n);
    }
    unsigned calls;
    int32_t status = install_first(&v->req, &type);
    if (status == DK_VH_LOADING) {
        v->req.payload = 0;
        status = install_until_done(&v->req, &type, &calls);
        v->req.payload = v->bytes;
    }
    assert(status == DK_OK);
    return (int32_t)type;
}

static void test_install_streams_the_payload_and_copies_it_on_the_first_call(void)
{
    reset();
    static Voice v;
    make_voice(&v, 1056 - PEER_VOICE_HEADER_BYTES, 4, 64); /* 1056 bytes: 528 words, three chunks */
    uint8_t expected[sizeof(v.bytes)];
    memcpy(expected, v.bytes, v.req.payload_bytes);
    uint32_t type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    assert(type == K(1)); /* accepted: the request occupies its machine type */
    assert(logged == 1 && log_[0].command == PEER_AUDIO_VOICE_WRITE);
    /* The caller's memory is reused: the host held a copy. */
    memset(v.bytes, 0xee, sizeof(v.bytes));
    v.req.payload = 0;
    unsigned calls;
    assert(install_until_done(&v.req, &type, &calls) == DK_OK);
    assert(type == K(1) && host->op == VH_OP_NONE && !host->have_ticket);

    assert(logged == 4);
    uint32_t offset = 0;
    for (unsigned i = 0; i < 3; ++i) {
        uint32_t chunk = i < 2 ? 224 : 528 - 448;
        assert(log_[i].command == PEER_AUDIO_VOICE_WRITE && log_[i].bank == 1);
        assert(log_[i].generation != 0 && log_[i].generation == log_[0].generation);
        assert(log_[i].offset == offset && log_[i].count == chunk && log_[i].bytes == 2 * chunk);
        assert(memcmp(log_[i].data, expected + 2 * offset, 2 * chunk) == 0);
        offset += chunk;
    }
    Logged *install = &log_[3];
    assert(install->command == PEER_AUDIO_VOICE_INSTALL && install->bank == 1);
    assert(install->generation == log_[0].generation && install->count == 528);
    assert(install->bytes == 32);
    assert(
        install->offset ==
        (K(1)
         << 8)); /* bit 0: no pool to keep; bits 8 .. 15: the machine type the frame selects the voice by */
    for (unsigned i = 0; i < 8; ++i) {
        assert((uint32_t)(install->data[2 * i] << 8 | install->data[2 * i + 1]) == i);
        assert((uint32_t)(install->data[16 + 2 * i] << 8 | install->data[17 + 2 * i]) == 1000 + i);
    }
    assert(host->type_state[0] == VH_VOICE && host->type_voices[0] == 4);
}

static void test_the_type_is_the_machine_type_exact_or_refused(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    /* the machine type K(3) in the first free slot: the slot is the peer's own number, the type is the machine type */
    assert(install_ok(&v, K(3)) == (int32_t)K(3));
    assert(host->type_state[0] == VH_VOICE && host->kit[0] == K(3));
    uint32_t type = K(3);
    unsigned before = logged;
    assert(install_first(&v.req, &type) == DK_E_TYPE_USED && type == K(3));
    /* the host cannot choose a machine type; 0 and a type that no frame byte holds are out of range */
    type = 0;
    assert(install_first(&v.req, &type) == DK_E_TYPE_RANGE);
    type = 256;
    assert(install_first(&v.req, &type) == DK_E_TYPE_RANGE);
    assert(logged == before && host->op == VH_OP_NONE);
    /* as many machine types as slots */
    for (unsigned n = 1; n < PA_VOICE_TYPES; ++n)
        assert(install_ok(&v, K(10 + n)) == (int32_t)K(10 + n));
    type = K(20);
    assert(install_first(&v.req, &type) == DK_E_NOMEM && host->op == VH_OP_NONE);
    /* a retired machine type frees its slot */
    assert(voice_host_retire(host, K(3)) == DK_VH_LOADING);
    peer_acks = true;
    assert(voice_host_retire(host, K(3)) == DK_OK);
    assert(install_ok(&v, K(20)) == (int32_t)K(20) && host->kit[0] == K(20));
}

static void test_silent_voice_reserves_parks_and_is_taken_over(void)
{
    reset();
    dk_voice_install silent = {0};
    uint32_t type = K(1);
    unsigned calls;
    assert(install_first(&silent, &type) == DK_VH_LOADING);
    assert(install_until_done(&silent, &type, &calls) == DK_OK && type == K(1));
    assert(host->type_state[0] == VH_SILENT);
    /* The silent type has no code: one INSTALL with no words, and no WRITE. */
    assert(logged == 1 && log_[0].command == PEER_AUDIO_VOICE_INSTALL && log_[0].bank == 1 &&
           log_[0].count == 0);
    unsigned commands = logged;
    type = K(1);
    assert(install_first(&silent, &type) == DK_OK && logged == commands); /* reserved already */

    /* A real voice, then park the type in place: the peer selects by the track's machine type, so no track is rebound. */
    static Voice v;
    make_voice(&v, 16, 2, 16);
    assert(install_ok(&v, K(2)) == (int32_t)K(2));
    peer_acks = true;
    logged = 0;
    type = K(2);
    assert(install_first(&silent, &type) == DK_VH_LOADING);
    assert(install_until_done(&silent, &type, &calls) == DK_OK && type == K(2));
    assert(host->type_state[1] == VH_SILENT && host->type_voices[1] == PA_DIGITAL_TRACKS);
    assert(log_[0].command == PEER_AUDIO_VOICE_RETIRE && log_[0].bank == 2);
    assert(log_[1].command == PEER_AUDIO_VOICE_INSTALL && log_[1].count == 0);
    assert(log_[1].offset == (K(2) << 8) &&
           logged == 2); /* no bind follows: the track's frame names the type */

    /* A payload takes the parked type over. */
    logged = 0;
    type = K(2);
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    assert(install_until_done(&v.req, &type, &calls) == DK_OK && type == K(2));
    assert(host->type_state[1] == VH_VOICE && host->type_voices[1] == 2);
    assert(log_[0].command == PEER_AUDIO_VOICE_RETIRE);
    assert(log_[1].command == PEER_AUDIO_VOICE_WRITE);
    assert(log_[logged - 1].command == PEER_AUDIO_VOICE_INSTALL &&
           log_[logged - 1].offset == (K(2) << 8));
}

static const Logged *logged_command(uint32_t command)
{
    for (unsigned i = 0; i < logged; ++i)
        if (log_[i].command == command)
            return &log_[i];
    assert(!"command not sent");
    return 0;
}

static void with_pool(Voice *v, uint32_t entries)
{
    put32(v->bytes + 4 * PEER_VOICE_W_POOL_OFFSET, 64);
    put32(v->bytes + 4 * PEER_VOICE_W_POOL_ENTRIES, entries);
}

static void park(uint32_t owner, uint32_t type)
{
    dk_voice_install silent = {.owner = owner};
    unsigned calls;
    assert(install_first(&silent, &type) == DK_VH_LOADING);
    assert(install_until_done(&silent, &type, &calls) == DK_OK);
}

/* The pool belongs to the owner of the type, not to one install: MAIN keeps the sample store entries of the type, and has the peer keep the pool (offset 1 of RETIRE and INSTALL),
 * when the same owner takes the type over with the same pool geometry; another owner, another geometry or no owner empties both. */
static void test_the_pool_stays_for_the_same_owner_and_geometry(void)
{
    static Voice v;
    SampleStoreEntry *entry = &sample_store_state.entry[0][0];
    reset();
    make_voice(&v, 16, 2, 128);
    with_pool(&v, 1);
    v.req.owner = 50;
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    entry->token = 7;
    entry->frames = 8;

    /* parked and taken over by the same owner: kept */
    logged = 0;
    park(50, K(1));
    assert(logged_command(PEER_AUDIO_VOICE_RETIRE)->offset == 1);
    assert(logged_command(PEER_AUDIO_VOICE_INSTALL)->offset == ((K(1) << 8) | 1));
    assert(entry->token == 7 && owner_map.owner[0] == 50);
    logged = 0;
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(logged_command(PEER_AUDIO_VOICE_RETIRE)->offset == 1);
    assert(logged_command(PEER_AUDIO_VOICE_INSTALL)->offset == ((K(1) << 8) | 1));
    assert(entry->token == 7 && entry->frames == 8 && owner_map.owner[0] == 50);

    /* another pool geometry: emptied */
    park(50, K(1));
    with_pool(&v, 2);
    logged = 0;
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(logged_command(PEER_AUDIO_VOICE_RETIRE)->offset == 0);
    assert(logged_command(PEER_AUDIO_VOICE_INSTALL)->offset == (K(1) << 8));
    assert(entry->token == 0 && entry->frames == 0);
    entry->token = 9;

    /* another owner after the retire: emptied, and the new owner owns the type */
    park(50, K(1));
    v.req.owner = 51;
    logged = 0;
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(logged_command(PEER_AUDIO_VOICE_RETIRE)->offset == 0);
    assert(logged_command(PEER_AUDIO_VOICE_INSTALL)->offset == (K(1) << 8));
    assert(entry->token == 0 && owner_map.owner[0] == 51);

    /* no owner: nothing is kept */
    entry->token = 9;
    park(51, K(1));
    v.req.owner = 0;
    logged = 0;
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(logged_command(PEER_AUDIO_VOICE_RETIRE)->offset == 0);
    assert(entry->token == 0);
}

static void test_refusals_send_nothing(void)
{
    reset();
    static Voice v;
    uint32_t type = K(1);
    make_voice(&v, 16, 2, 16);
    v.req.cost = PA_VOICE_BUDGET / 2 + 1; /* two voices do not fit */
    assert(install_first(&v.req, &type) == DK_E_NOMEM);
    v.req.cost = PA_VOICE_BUDGET / 2; /* just fit */
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    reset();
    make_voice(&v, 16, 2, VOICE_HOST_STATE_MAX); /* two states do not fit the slot */
    assert(install_first(&v.req, &type) == DK_E_NOMEM);
    make_voice(&v, 16, 2, VOICE_HOST_STATE_MAX / 2); /* two fit exactly */
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    reset();
    make_voice(&v, 16, PEER_AUDIO_TRACKS + 1, 16);
    assert(install_first(&v.req, &type) == DK_E_NOMEM);

    /* Bad payloads: DK_E_FORMAT, nothing is sent and the host stays idle. */
    reset();
    make_voice(&v, 16, 2, 16);
    uint8_t good[sizeof(v.bytes)];
    memcpy(good, v.bytes, sizeof(good));
    struct {
        unsigned offset;
        uint8_t value;
    } damage[] = {
        {0, 0x00},               /* magic */
        {7, PEER_VOICE_ABI + 1}, /* abi */
        {7, 2},                  /* DKPV 2: the header has no defaults */
        {11, 0x09},              /* device */
        {19, 0x01},              /* note_on at 1: odd */
        {23, 0x03},              /* render at 3: odd */
        {27, 0x03},              /* contract: another major */
        {31, DK_MAX_PARAMS + 1}, /* more parameters than a machine has */
        {35, 0x00},              /* no voice */
        {39, 0x13},              /* state bytes not in whole words */
        {43, 0x20},              /* more cleared bytes than state */
        {47, 0x20},              /* code length differs from the payload */
        {51, 0x04},              /* a pool offset without entries */
        {55, 0x11},              /* more pool entries than the host keeps */
        {59, 0x01},              /* a default that is neither none nor a knob word */
    };
    for (unsigned i = 0; i < sizeof(damage) / sizeof(damage[0]); ++i) {
        memcpy(v.bytes, good, sizeof(good));
        v.bytes[damage[i].offset] = damage[i].value;
        type = K(1);
        assert(install_first(&v.req, &type) == DK_E_FORMAT);
        assert(logged == 0 && host->op == VH_OP_NONE);
    }
    /* The pool table must lie in the state after the cleared bytes (state 16, cleared 8). */
    memcpy(v.bytes, good, sizeof(good));
    v.bytes[51] = 4;
    v.bytes[55] = 1; /* inside the cleared bytes */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    v.bytes[51] = 8; /* 32 bytes from 8 do not fit 16 */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    v.bytes[51] = 10; /* unaligned */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    assert(logged == 0 && host->op == VH_OP_NONE);
    memcpy(v.bytes, good, sizeof(good));
    v.req.payload_bytes -= 2; /* shorter than the header says */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    v.req.payload_bytes += 2;
    v.req.range_min[3] = 2000; /* above its maximum */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    v.req.range_min[3] = -1;
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    v.req.range_min[3] = 0;
    v.req.payload_bytes = 0; /* a payload pointer with no bytes */
    assert(install_first(&v.req, &type) == DK_E_FORMAT);
    assert(logged == 0 && host->op == VH_OP_NONE);

    /* A table that fits: the voice has 64 bytes of state, 32 of them cleared, and one entry after them. */
    reset();
    make_voice(&v, 16, 2, 64);
    v.bytes[51] = 32;
    v.bytes[55] = 1;
    type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING && type == K(1));
    assert(voice_host_retire(host, K(1)) == DK_VH_LOADING);

    /* More than the host holds. */
    reset();
    make_voice(&v, 16, 2, 16);
    static uint8_t big[PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES + 2];
    memcpy(big, v.bytes, PEER_VOICE_HEADER_BYTES);
    put32(big + 4 * PEER_VOICE_W_CODE_BYTES, PA_VOICE_CODE_BYTES + 2);
    v.req.payload = big;
    v.req.payload_bytes = sizeof(big);
    assert(install_first(&v.req, &type) == DK_E_NOMEM);
    assert(logged == 0);
}

static void test_a_refusal_of_the_peer_frees_the_type_and_the_host(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    uint32_t type = K(1);
    unsigned calls;
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    reply = DK_E_FORMAT; /* the peer says INVALID */
    v.req.payload = 0;
    assert(install_until_done(&v.req, &type, &calls) == DK_E_FORMAT);
    assert(host->op == VH_OP_NONE && host->type_state[0] == VH_FREE);
    reply = DK_OK;
    v.req.payload = v.bytes;
    assert(install_ok(&v, K(1)) == (int32_t)K(1)); /* the type and the host are usable again */
}

static void test_retire_is_loading_until_the_peer_answers_and_then_frees(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    logged = 0;
    peer_acks = false;
    assert(voice_host_retire(host, K(1)) == DK_VH_LOADING);
    assert(host->type_state[0] == VH_VOICE && host->kit[0] == K(1)); /* not freed before OK */
    assert(voice_host_retire(host, K(1)) == DK_VH_LOADING);
    assert(logged == 1 && log_[0].command == PEER_AUDIO_VOICE_RETIRE && log_[0].bank == 1);
    peer_acks = true;
    assert(voice_host_retire(host, K(1)) == DK_OK);
    assert(host->type_state[0] == VH_FREE && host->kit[0] == 0 && host->op == VH_OP_NONE);
    assert(voice_host_retire(host, K(1)) == DK_E_NOT_FOUND);
    assert(voice_host_retire(host, 0) == DK_E_TYPE_RANGE);
    dk_voice_stats stats;
    assert(voice_host_stats(host, K(1), &stats) == DK_E_NOT_FOUND);

    /* The peer's refusal ends the call with an error and keeps the type. */
    assert(install_ok(&v, K(2)) == (int32_t)K(2));
    reply = DK_E_FORMAT;
    peer_acks = false;
    assert(voice_host_retire(host, K(2)) == DK_VH_LOADING);
    peer_acks = true;
    assert(voice_host_retire(host, K(2)) == DK_E_FORMAT);
    assert(host->type_state[0] == VH_VOICE && host->op == VH_OP_NONE);
}

/* The one published table: ready (magic set), a peer, and the two parts the readers check themselves. */
static void test_the_dsp_host_offers_both_parts(void)
{
    assert(dsp_host_info.magic == DK_DH_MAGIC && dsp_host_info.major == DK_DH_MAJOR);
    assert(dsp_host_info.size == sizeof(dk_dsp_host_v1) && dsp_host_info.kind == DK_DH_KIND_PEER);
    assert(dsp_host_info.voices == &voice_host_info && dsp_host_info.voices->magic == DK_VH_MAGIC);
    assert(dsp_host_info.samples == &sample_store_info &&
           dsp_host_info.samples->magic == DK_SS_MAGIC);
    assert(dsp_host_info.effects == 0);
}

/* The peer selects a voice by the machine type of the track's frame: bind checks its arguments and sends nothing. */
static void test_bind_checks_and_sends_nothing(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 3, 16);
    assert(voice_host_bind(host, 0, K(1)) == DK_E_NOT_FOUND); /* not installed */
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    logged = 0;
    assert(voice_host_bind(host, PEER_AUDIO_TRACKS, K(1)) == DK_E_FORMAT);
    assert(voice_host_bind(host, 0, 256) == DK_E_TYPE_RANGE);
    assert(voice_host_bind(host, 3, K(1)) ==
           DK_E_FORMAT); /* the voice index is the track: 3 voices */
    assert(voice_host_bind(host, 2, K(1)) == DK_OK);
    assert(voice_host_bind(host, 2, 0) == DK_OK); /* the stock machine */
    assert(logged == 0 && host->op == VH_OP_NONE);
}

/* The parameter defaults of a voice (header words) are written into the stored parameters of a track when the track binds the type, through the firmware's setter at the table index of
 * each knob position: nothing for a parameter without a default, no other track, no TUNE knob, no write for the stock machine, and the kit's copy gets them too. */
static void test_a_bind_stores_the_defaults_of_the_voice_in_the_track(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 4, 16);
    put32(v.bytes + 4 * PEER_VOICE_W_N_PARAMS, 3);
    put32(v.bytes + 4 * (PEER_VOICE_W_DEFAULT + 0), 0x2000);
    put32(v.bytes + 4 * (PEER_VOICE_W_DEFAULT + 2), 0xffff);
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(stores == 0); /* an install writes nothing */
    kit_loaded = true;
    memset(kit_memory, 0x55, sizeof(kit_memory));

    assert(voice_host_bind(host, 2, K(1)) == DK_OK);
    /* parameter n sits at knob position PA_PARAM_FIRST + n ([modules.frame]): the TUNE position is not one */
    assert(stores == 2);
    const unsigned first = PA_PARAM_FIRST;
    assert(first > PA_TUNE_SLOT);
    assert(stored[0].value == 0x2000 && stored[0].track == 2 &&
           stored[0].index == PA_MIRROR_BASE + first + (first / PA_KNOB_GROUP) * PA_KNOB_GAP);
    const unsigned third = PA_PARAM_FIRST + 2;
    assert(stored[1].value == -1 && stored[1].track == 2 &&
           stored[1].index == PA_MIRROR_BASE + third + (third / PA_KNOB_GROUP) * PA_KNOB_GAP);
    /* the sound that a reload copies from holds the same words, big-endian; its other words are untouched */
    uint8_t *sound =
        kit_memory + PA_KIT_SOUND_FIRST + PA_KIT_SOUND_STRIDE * 2 + PA_KIT_SOUND_PARAMS;
    assert(sound[2 * (stored[0].index)] == 0x20 && sound[2 * stored[0].index + 1] == 0x00);
    assert(sound[2 * stored[1].index] == 0xff && sound[2 * stored[1].index + 1] == 0xff);
    assert(sound[2 * (stored[0].index + 1)] == 0x55);
    assert(kit_memory[PA_KIT_SOUND_FIRST + PA_KIT_SOUND_STRIDE * 1 + PA_KIT_SOUND_PARAMS +
                      2 * stored[0].index] == 0x55); /* another track's sound */

    /* the stock machine gives nothing, and no kit loaded is no fault */
    stores = 0;
    assert(voice_host_bind(host, 2, 0) == DK_OK);
    assert(stores == 0);
    kit_loaded = false;
    assert(voice_host_bind(host, 3, K(1)) == DK_OK);
    assert(stores == 2 && stored[0].track == 3);
}

static void test_stats_and_counting(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(install_ok(&v, K(2)) == (int32_t)K(2)); /* in slot 2: window.type[1] */
    window.type[1] = (PeerVoiceCounters){11, 22, 33, 44, 55, 66};
    window.type[0] = (PeerVoiceCounters){1, 2, 3, 4, 5, 6};
    dk_voice_stats stats;
    assert(voice_host_stats(host, K(2), &stats) == DK_OK);
    assert(stats.calls == 11 && stats.sum == 22 && stats.max_call == 33);
    assert(stats.max_block == 44 && stats.overruns == 55 && stats.faults == 66);
    assert(voice_host_stats(host, K(3), &stats) == DK_E_NOT_FOUND);
    assert(voice_host_stats(host, 0, &stats) == DK_E_TYPE_RANGE);
    assert(voice_host_stats(host, K(1), &stats) == DK_OK && stats.calls == 1 && stats.faults == 6);

    logged = 0;
    assert(until_done(voice_host_count, 1, 5000) == DK_OK);
    assert(log_[0].command == PEER_AUDIO_VOICE_COUNT && log_[0].count == 1 &&
           log_[0].offset == 5000);
    assert(until_done(voice_host_count, 0, 0) == DK_OK && log_[1].count == 0);
    assert(voice_host_count(host, 2, 0) == DK_E_FORMAT);
}

static void test_a_busy_mailbox_answers_loading_and_leaves_the_other_ticket_alone(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    foreign_ticket = 7; /* the samples client's command is in flight */
    outstanding = 7;
    uint32_t type = K(1);
    peer_acks = true;
    for (unsigned i = 0; i < 3; ++i) {
        assert(install_first(&v.req, &type) == DK_VH_LOADING);
        v.req.payload = 0;
    }
    v.req.payload = v.bytes;
    assert(logged == 0 && polled_foreign == 0 && outstanding == 7 && !host->have_ticket);
    assert(host->op == VH_OP_INSTALL);
    /* The install in progress holds the host: other calls answer LOADING, and send nothing. */
    assert(voice_host_retire(host, K(4)) == DK_VH_LOADING);
    uint32_t other = K(3);
    dk_voice_install silent = {0};
    assert(voice_host_install(host, &silent, &other) == DK_VH_LOADING && host->type == 1);
    assert(other == 0 && logged == 0);
    /* The other client finishes; the install goes on. */
    foreign_ticket = outstanding = 0;
    v.req.payload = 0;
    unsigned calls;
    assert(install_until_done(&v.req, &type, &calls) == DK_OK && type == K(1));
    assert(logged >= 2 && polled_foreign == 0);
}

static void test_the_host_ticket_holds_the_mailbox_against_other_clients(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    uint32_t type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING);
    /* The host's command is in flight: another client's submit finds the mailbox busy. */
    PeerAudioRequest other = {PEER_AUDIO_POOL_CLEAR, 1 << 16, 0, 0, 0};
    uint32_t ticket;
    assert(peer_audio_info.submit(&other, 0, 0, &ticket) == DK_E_BUSY);
    assert(host->have_ticket && outstanding == host->ticket);
}

static void test_retire_gives_up_an_install_in_progress(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    uint32_t type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING && type == K(1));
    peer_acks = false;
    assert(voice_host_retire(host, K(1)) == DK_VH_LOADING); /* the install's command is abandoned */
    assert(abandons == 1 && host->op == VH_OP_RETIRE);
    peer_acks = true;
    assert(voice_host_retire(host, K(1)) ==
           DK_VH_LOADING); /* the abandoned command answered, retire sent */
    assert(voice_host_retire(host, K(1)) == DK_OK);
    assert(log_[logged - 1].command == PEER_AUDIO_VOICE_RETIRE && host->type_state[0] == VH_FREE);
}

static void test_identical_calls_of_two_clients_do_not_share_an_install(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    uint32_t first = K(1);
    assert(install_first(&v.req, &first) == DK_VH_LOADING && first == K(1));
    unsigned commands = logged;
    /* A second client makes the same call: a payload is never a continuation. */
    uint32_t second = K(1);
    assert(install_first(&v.req, &second) == DK_VH_LOADING);
    assert(second == 0 && logged == commands &&
           host->type == 1); /* it does not get the type in flight */
    second = K(1);           /* the same type, with a payload: still not the install in progress */
    assert(install_first(&v.req, &second) == DK_VH_LOADING && second == 0 && logged == commands);
    second = K(2); /* a payload-less call of another type waits too */
    dk_voice_install silent = {0};
    assert(install_first(&silent, &second) == DK_VH_LOADING && second == 0);
    assert(logged == commands && host->type == 1);
    /* The first client continues by its type and finishes. */
    dk_voice_install again = v.req;
    again.payload = 0;
    unsigned calls;
    assert(install_until_done(&again, &first, &calls) == DK_OK && first == K(1));
    /* The host is free: the second client's call goes through now, with its own type. */
    second = K(2);
    assert(install_first(&v.req, &second) == DK_VH_LOADING && second == K(2));
}

static void test_retire_cancels_an_install_and_frees_the_staging(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    uint32_t type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING && type == K(1));
    /* The client never continues. Another install waits until its type is retired. */
    uint32_t other = K(2);
    assert(install_first(&v.req, &other) == DK_VH_LOADING && other == 0);
    peer_acks = true;
    assert(voice_host_retire(host, K(1)) == DK_VH_LOADING);
    for (unsigned i = 0; i < 10 && host->op != VH_OP_NONE; ++i) {
        peer_acks = i & 1;
        (void)voice_host_retire(host, K(1));
    }
    assert(host->op == VH_OP_NONE && host->type_state[0] == VH_FREE);
    other = K(2);
    assert(install_first(&v.req, &other) == DK_VH_LOADING && other == K(2));
}

/* An entry of the MAIN sample store that holds a sample. */
static void fill_entry(uint32_t type, uint32_t index)
{
    SampleStoreEntry *e = &sample_store_state.entry[type - 1][index];
    e->token = 9;
    e->frames = 100;
    e->written = 100;
    e->channels = 1;
}

static int entry_empty(uint32_t type, uint32_t index)
{
    const SampleStoreEntry *e = &sample_store_state.entry[type - 1][index];
    return !e->token && !e->frames && !e->written && !e->channels && !e->have_ticket;
}

static int32_t retire_done(uint32_t type)
{
    for (unsigned i = 0; i < 50; ++i) {
        peer_acks = false;
        int32_t status = voice_host_retire(host, type);
        if (status != DK_VH_LOADING)
            return status;
        peer_acks = true;
        status = voice_host_retire(host, type);
        if (status != DK_VH_LOADING)
            return status;
    }
    assert(!"retire never finished");
    return 0;
}

static void test_install_and_retire_empty_the_sample_entries_of_the_type(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    fill_entry(1, 0);
    fill_entry(1, 5);
    fill_entry(2, 0);
    /* a request that MAIN refuses before the mailbox changes nothing */
    uint32_t type = K(1);
    dk_voice_install bad = v.req;
    bad.payload_bytes = 3;
    assert(install_first(&bad, &type) == DK_E_FORMAT);
    assert(!entry_empty(1, 0) && !entry_empty(2, 0));
    /* the install of type 1 empties its entries (the peer empties its pool) and no other type's */
    assert(install_ok(&v, K(1)) == (int32_t)K(1));
    assert(entry_empty(1, 0) && entry_empty(1, 5) && !entry_empty(2, 0));
    fill_entry(1, 3);
    assert(retire_done(K(1)) == DK_OK);
    assert(entry_empty(1, 3) && !entry_empty(2, 0));
    /* a refusal of the peer frees the type: its entries are empty too */
    fill_entry(1, 1);
    reply = DK_E_FORMAT;
    type = K(1);
    int32_t status = install_first(&v.req, &type);
    if (status == DK_VH_LOADING) {
        unsigned calls;
        v.req.payload = 0;
        status = install_until_done(&v.req, &type, &calls);
        v.req.payload = v.bytes;
    }
    assert(status != DK_OK && entry_empty(1, 1));
}

static uint32_t owner_type(uint32_t owner, int32_t *status)
{
    uint32_t type = 0;
    *status = owner_map_resolve(&owner_map, owner, &type);
    return type;
}

static void test_the_owner_maps_to_its_type_from_install_to_retire(void)
{
    reset();
    static Voice v;
    make_voice(&v, 16, 2, 16);
    int32_t status;
    /* in flight: the owner's sample store calls wait; nothing else maps it yet */
    v.req.owner = 50;
    uint32_t type = K(1);
    assert(install_first(&v.req, &type) == DK_VH_LOADING && type == K(1));
    owner_type(50, &status);
    assert(status == DK_SS_LOADING);
    uint32_t token;
    assert(sample_store_info.reserve(&sample_store_state, 50, 0, 10, 44100, 1, &token) ==
           DK_SS_LOADING);
    v.req.payload = 0;
    unsigned calls;
    assert(install_until_done(&v.req, &type, &calls) == DK_OK && type == K(1));
    v.req.payload = v.bytes;
    assert(owner_type(50, &status) == 1 && status == DK_OK);
    /* the sample store resolves the owner to the type the peer is keyed by */
    peer_acks = false;
    unsigned before = logged;
    assert(sample_store_info.reserve(&sample_store_state, 50, 3, 10, 44100, 1, &token) ==
           DK_SS_LOADING);
    assert(logged == before + 1 && log_[before].bank == (1u << 16 | 3));
    sample_store_forget_type(&sample_store_state, 1); /* gives the waiting reserve up */
    /* owner 0 and unknown owners have no pool; a second type for the owner is refused */
    assert(sample_store_info.clear(&sample_store_state, 0, 0) == DK_E_FORMAT);
    assert(sample_store_info.clear(&sample_store_state, 51, 0) == DK_E_NOT_FOUND);
    type = K(2);
    assert(install_first(&v.req, &type) == DK_E_TYPE_USED);
    assert(owner_type(50, &status) == 1);
    /* retire drops the owner: the call gets nothing after DK_OK */
    assert(retire_done(K(1)) == DK_OK);
    owner_type(50, &status);
    assert(status == DK_E_NOT_FOUND);
    assert(sample_store_info.clear(&sample_store_state, 50, 0) == DK_E_NOT_FOUND);
    /* the same owner installs again and maps to the new type only */
    assert(install_ok(&v, K(2)) == (int32_t)K(2));
    /* the machine type K(2) takes the first free slot, the one K(1) left */
    assert(owner_type(50, &status) == 1 && status == DK_OK);
    assert(owner_map.owner[0] == 50 && owner_map.owner[1] == 0);
    /* an owner 0 type (silent or placeholder) is never mapped */
    dk_voice_install silent = v.req;
    silent.payload = 0;
    silent.payload_bytes = 0;
    silent.owner = 0;
    type = K(3);
    assert(install_first(&silent, &type) == DK_VH_LOADING);
    assert(owner_map.pending_type == 0);
    assert(install_until_done(&silent, &type, &calls) == DK_OK && type == K(3));
    assert(owner_map.owner[1] == 0); /* its slot is the second */
    /* a type that is replaced by an owner 0 install no longer maps its old owner */
    type = K(2);
    assert(install_first(&silent, &type) == DK_VH_LOADING);
    assert(install_until_done(&silent, &type, &calls) == DK_OK && type == K(2));
    assert(owner_map.owner[0] == 0);
    assert(owner_type(50, &status) == 0 && status == DK_E_NOT_FOUND);
    /* a refusal of the peer leaves no owner */
    assert(retire_done(K(2)) == DK_OK && retire_done(K(3)) == DK_OK);
    reply = DK_E_FORMAT;
    v.req.owner = 60;
    type = K(1);
    status = install_first(&v.req, &type);
    if (status == DK_VH_LOADING) {
        v.req.payload = 0;
        status = install_until_done(&v.req, &type, &calls);
        v.req.payload = v.bytes;
    }
    assert(status != DK_OK);
    owner_type(60, &status);
    assert(status == DK_E_NOT_FOUND);
}

/* The packed SHOT voice of the peer-CPU build (argv[1], the .dkm of `digikit/shot` packed for the peer device): the
 * DKPV section is found by its magic and checked against its own code length, as the loader hands
 * it whole to the host. The fixture must hold a pool table, so the two cases below test a real one. */
static Voice real_voice;

static void load_real_voice(const char *path)
{
    static uint8_t file[1u << 20];
    FILE *f = fopen(path, "rb");
    assert(f && "the real SHOT pack is missing");
    size_t n = fread(file, 1, sizeof(file), f);
    fclose(f);
    assert(n > 0 && n < sizeof(file));
    uint8_t magic[4];
    put32(magic, PEER_VOICE_MAGIC);
    for (size_t at = 0; at + PEER_VOICE_HEADER_BYTES <= n; ++at) {
        if (memcmp(file + at, magic, 4) != 0)
            continue;
        uint32_t code = (uint32_t)file[at + 4 * PEER_VOICE_W_CODE_BYTES] << 24 |
                        (uint32_t)file[at + 4 * PEER_VOICE_W_CODE_BYTES + 1] << 16 |
                        (uint32_t)file[at + 4 * PEER_VOICE_W_CODE_BYTES + 2] << 8 |
                        file[at + 4 * PEER_VOICE_W_CODE_BYTES + 3];
        uint32_t bytes = PEER_VOICE_HEADER_BYTES + code;
        if (code < 2 || at + bytes > n || bytes > sizeof(real_voice.bytes))
            continue;
        memcpy(real_voice.bytes, file + at, bytes);
        real_voice.req.payload = real_voice.bytes;
        real_voice.req.payload_bytes = bytes;
        for (unsigned i = 0; i < DK_VH_RANGES; ++i) {
            real_voice.req.range_min[i] = 0;
            real_voice.req.range_max[i] = 1000;
        }
        real_voice.req.cost = 100;
        return;
    }
    assert(!"no DKPV section in the pack");
}

static uint32_t real_word(unsigned index)
{
    const uint8_t *p = real_voice.bytes + 4 * index;
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

static void test_the_real_shot_voice_installs_with_its_pool_table_inside_the_state(void)
{
    reset();
    uint32_t pool_offset = real_word(PEER_VOICE_W_POOL_OFFSET);
    uint32_t pool_entries = real_word(PEER_VOICE_W_POOL_ENTRIES);
    assert(pool_entries > 0);
    assert(pool_offset >= real_word(PEER_VOICE_W_STATE_CLEAR_BYTES));
    assert(pool_offset + pool_entries * sizeof(dk_sample_pool_entry) <=
           real_word(PEER_VOICE_W_STATE_BYTES));
    /* DKPV 3: SHOT's defaults (src/shot_params.h, value << 8) travel in the header; the knobs past its five parameters have none */
    static const uint32_t shot_defaults[PEER_VOICE_DEFAULTS] = {0,
                                                                0,
                                                                127 << 8,
                                                                3 << 8,
                                                                64 << 8,
                                                                PEER_VOICE_NO_DEFAULT,
                                                                PEER_VOICE_NO_DEFAULT,
                                                                PEER_VOICE_NO_DEFAULT};
    assert(real_word(PEER_VOICE_W_ABI) == 3);
    for (unsigned i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        assert(real_word(PEER_VOICE_W_DEFAULT + i) == shot_defaults[i]);
    uint8_t expected[sizeof(real_voice.bytes)];
    memcpy(expected, real_voice.bytes, real_voice.req.payload_bytes);
    assert(install_ok(&real_voice, K(1)) == (int32_t)K(1));
    assert(host->type_state[0] == VH_VOICE &&
           host->type_voices[0] == real_word(PEER_VOICE_W_VOICES));
    /* the peer was given the section as packed: the pool words arrive where the header puts them */
    uint8_t seen[sizeof(real_voice.bytes)];
    uint32_t total = 0;
    for (unsigned i = 0; i < logged; ++i) {
        if (log_[i].command != PEER_AUDIO_VOICE_WRITE)
            continue;
        memcpy(seen + 2 * log_[i].offset, log_[i].data, log_[i].bytes);
        total += log_[i].bytes;
    }
    assert(total == real_voice.req.payload_bytes);
    assert(memcmp(seen, expected, total) == 0);
}

static void test_a_pool_table_outside_the_state_of_the_real_voice_is_refused(void)
{
    reset();
    uint32_t state_bytes = real_word(PEER_VOICE_W_STATE_BYTES);
    put32(real_voice.bytes + 4 * PEER_VOICE_W_POOL_OFFSET, (state_bytes + 4) & ~3u);
    uint32_t type = K(1);
    assert(install_first(&real_voice.req, &type) == DK_E_FORMAT);
    assert(logged == 0 && host->op == VH_OP_NONE);
}

int main(int argc, char **argv)
{
    assert(argc == 2 && "usage: voice-host SHOT_PACK.dkm");
    load_real_voice(argv[1]);
    test_install_streams_the_payload_and_copies_it_on_the_first_call();
    test_the_type_is_the_machine_type_exact_or_refused();
    test_silent_voice_reserves_parks_and_is_taken_over();
    test_refusals_send_nothing();
    test_the_pool_stays_for_the_same_owner_and_geometry();
    test_a_refusal_of_the_peer_frees_the_type_and_the_host();
    test_retire_is_loading_until_the_peer_answers_and_then_frees();
    test_the_dsp_host_offers_both_parts();
    test_bind_checks_and_sends_nothing();
    test_a_bind_stores_the_defaults_of_the_voice_in_the_track();
    test_stats_and_counting();
    test_a_busy_mailbox_answers_loading_and_leaves_the_other_ticket_alone();
    test_the_host_ticket_holds_the_mailbox_against_other_clients();
    test_retire_gives_up_an_install_in_progress();
    test_identical_calls_of_two_clients_do_not_share_an_install();
    test_retire_cancels_an_install_and_frees_the_staging();
    test_install_and_retire_empty_the_sample_entries_of_the_type();
    test_the_owner_maps_to_its_type_from_install_to_retire();
    test_the_real_shot_voice_installs_with_its_pool_table_inside_the_state();
    test_a_pool_table_outside_the_state_of_the_real_voice_is_refused();
    return 0;
}
