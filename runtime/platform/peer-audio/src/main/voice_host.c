#include "voice_host.h"
#include "owner_map.h"
#include "sample_store.h"
#include "stored_defaults.h"
#include <dk/core/status.h>
#include <dk/gen/machine.h>
#include <dk/sample/pool.h>

/* VoiceHost 1.0 of the peer (see voice_host.h). Every operation is a small state machine: a step
 * submits one mailbox command, and a later call polls its ticket. A call returns DK_VH_LOADING until
 * the last step is acknowledged. The payload is copied into `staging` by the first install call, so
 * nothing refers to the caller's memory afterwards. */

extern volatile const PeerAudioStats *const peer_audio_stats;

VoiceHostState voice_host_state;

/* Provisional: see PA_VOICE_BUDGET in the device file. */
const dk_voice_host_v1 voice_host_info = {
    .magic = DK_VH_MAGIC,
    .major = DK_VH_MAJOR,
    .minor = DK_VH_MINOR,
    .size = sizeof(dk_voice_host_v1),
    .tracks = PEER_AUDIO_TRACKS,
    .types_max = PEER_AUDIO_VOICE_TYPES,
    .payload_bytes_max = VOICE_HOST_PAYLOAD_MAX,
    .state_bytes_max = VOICE_HOST_STATE_MAX,
    .budget = PA_VOICE_BUDGET,
    .flags = 0, /* the peer plays mono voices */
    .ctx = &voice_host_state,
    .install = voice_host_install,
    .bind = voice_host_bind,
    .retire = voice_host_retire,
    .stats = voice_host_stats,
};

_Static_assert(sizeof(PeerVoiceCounters) == sizeof(dk_voice_stats), "the counters are the stats");
_Static_assert(PEER_AUDIO_VOICE_RANGES == DK_VH_RANGES, "the install carries the machine ranges");
_Static_assert(DK_VH_LOADING == PEER_AUDIO_PENDING, "the transport's pending is LOADING");

static uint32_t be32(const uint8_t *p)
{
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

static uint32_t header_word(const uint8_t *payload, uint32_t index)
{
    return be32(payload + 4 * index);
}

static void put16(uint8_t *p, uint16_t v)
{
    p[0] = v >> 8;
    p[1] = v;
}

/* One mailbox command of the call in progress: submit it, then poll its ticket on later calls.
 * DK_OK: the peer acknowledged it. DK_VH_LOADING: not yet (or the mailbox is another client's).
 * Anything else is the refusal; the call is over. */
static int32_t exchange(VoiceHostState *h, const PeerAudioRequest *request, const uint8_t *data,
                        uint32_t bytes)
{
    if (h->have_ticket) {
        int32_t status = peer_audio_info.poll(h->ticket);
        if (status == PEER_AUDIO_PENDING)
            return DK_VH_LOADING;
        h->have_ticket = 0;
        if (status == DK_OK)
            return DK_OK;
        /* The peer says IN_USE for an installed type; every other refusal is a bad command. */
        return status == DK_E_BUSY ? DK_E_TYPE_USED : status;
    }
    int32_t status = peer_audio_info.submit(request, data, bytes, &h->ticket);
    if (status == DK_E_BUSY)
        return DK_VH_LOADING; /* another client's command, or no peer frame yet */
    if (status != DK_OK)
        return status;
    h->have_ticket = 1;
    return DK_VH_LOADING;
}

/* The call in progress ends, with its command still in flight or not. */
static void finish(VoiceHostState *h)
{
    if (h->have_ticket)
        peer_audio_info.abandon(h->ticket);
    if (h->op == VH_OP_INSTALL)
        owner_map_cancel(&owner_map); /* an install that ends without its type owns nothing */
    h->have_ticket = 0;
    h->op = VH_OP_NONE;
}

static int32_t command(VoiceHostState *h, uint32_t cmd, uint32_t type, uint32_t generation,
                       uint32_t offset, uint32_t count, const uint8_t *data, uint32_t bytes)
{
    PeerAudioRequest request = {cmd, type, generation, offset, count};
    return exchange(h, &request, data, bytes);
}

static void forget_type(VoiceHostState *h, uint32_t type)
{
    sample_store_forget_type(&sample_store_state,
                             type); /* the peer empties the pool of a type it retires */
    h->type_state[type - 1] = VH_FREE;
    h->type_voices[type - 1] = 0;
    h->pool_entries[type - 1] = 0;
    h->pool_offset[type - 1] = 0;
    for (uint32_t i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        h->default_word[type - 1][i] = PEER_VOICE_NO_DEFAULT;
    owner_map_drop(&owner_map, type);
    for (uint32_t track = 0; track < PEER_AUDIO_TRACKS; ++track)
        if (h->bound[track] == type)
            h->bound[track] = 0;
}

enum { PH_RETIRE_OLD = 0, PH_WRITE, PH_INSTALL, PH_REBIND };

/* The install in progress, from the step it is at. */
static int32_t install_steps(VoiceHostState *h)
{
    const uint32_t type = h->type;
    for (;;) {
        int32_t status;
        switch (h->phase) {
        case PH_RETIRE_OLD:
            /* A parked or silent type that gets code (or a voice that is parked) is retired first;
             * the tracks bound to it are bound again when the new voice is in. */
            status = command(h, PEER_AUDIO_VOICE_RETIRE, type, 0, h->keep_pool, 0, 0, 0);
            if (status != DK_OK)
                return status;
            h->replace = 0;
            if (!h->keep_pool) {
                sample_store_forget_type(&sample_store_state, type);
                h->pool_entries[type - 1] = 0;
                h->pool_offset[type - 1] = 0;
            }
            /* the old owner goes; the new one commits with the install */
            owner_map_release(&owner_map, type);
            h->phase = h->words ? PH_WRITE : PH_INSTALL;
            break;
        case PH_WRITE: {
            uint32_t chunk = h->words - h->sent;
            if (chunk > PEER_AUDIO_CHUNK_FRAMES)
                chunk = PEER_AUDIO_CHUNK_FRAMES;
            status = command(h, PEER_AUDIO_VOICE_WRITE, type, h->generation, h->sent, chunk,
                             h->staging + 2 * h->sent, 2 * chunk);
            if (status != DK_OK)
                return status;
            h->sent += chunk;
            if (h->sent == h->words)
                h->phase = PH_INSTALL;
            break;
        }
        case PH_INSTALL: {
            uint8_t ranges[4 * PEER_AUDIO_VOICE_RANGES];
            for (uint32_t i = 0; i < 2 * PEER_AUDIO_VOICE_RANGES; ++i)
                put16(ranges + 2 * i, h->ranges[i]);
            status = command(h, PEER_AUDIO_VOICE_INSTALL, type, h->generation, h->keep_pool,
                             h->words, ranges, sizeof(ranges));
            if (status != DK_OK)
                return status;
            if (!h->keep_pool)
                sample_store_forget_type(&sample_store_state,
                                         type); /* the install empties the pool on the peer */
            if (h->words) {
                h->pool_entries[type - 1] = h->target_pool_entries;
                h->pool_offset[type - 1] = h->target_pool_offset;
            }
            for (uint32_t i = 0; i < PEER_VOICE_DEFAULTS; ++i)
                h->default_word[type - 1][i] = h->target_default_word[i];
            h->type_state[type - 1] = h->target_state;
            h->type_voices[type - 1] = h->target_voices;
            owner_map_commit(&owner_map);
            h->rebind_next = 0;
            h->phase = PH_REBIND;
            break;
        }
        default: /* PH_REBIND: the tracks that were bound to the type, one command each */
            while (h->rebind_next < PEER_AUDIO_TRACKS && h->bound[h->rebind_next] != type)
                ++h->rebind_next;
            if (h->rebind_next == PEER_AUDIO_TRACKS) {
                finish(h);
                return DK_OK;
            }
            if (h->rebind_next >= h->target_voices) {
                h->bound[h->rebind_next++] = 0; /* the new voice has no voice for this track */
                break;
            }
            status = command(h, PEER_AUDIO_VOICE_BIND, type, 0, 0, h->rebind_next, 0, 0);
            if (status != DK_OK)
                return status;
            ++h->rebind_next;
            break;
        }
    }
}

/* The checks of a payload that MAIN can make: the header of peer/payload.h, and the host's limits.
 * The header is the only description of the voice. DK_E_FORMAT for a bad payload, DK_E_NOMEM for one
 * that does not fit. */
static int32_t check_payload(const dk_voice_install *req)
{
    const uint8_t *p = (const uint8_t *)req->payload;
    uint32_t bytes = req->payload_bytes;
    if (!p || bytes < PEER_VOICE_HEADER_BYTES + 2 || (bytes & 1) ||
        header_word(p, PEER_VOICE_W_MAGIC) != PEER_VOICE_MAGIC ||
        header_word(p, PEER_VOICE_W_ABI) != PEER_VOICE_ABI ||
        header_word(p, PEER_VOICE_W_DEVICE) != PA_DEVICE_ID)
        return DK_E_FORMAT;
    uint32_t code_bytes = header_word(p, PEER_VOICE_W_CODE_BYTES);
    uint32_t note_on = header_word(p, PEER_VOICE_W_NOTE_ON);
    uint32_t render = header_word(p, PEER_VOICE_W_RENDER);
    uint32_t contract = header_word(p, PEER_VOICE_W_CONTRACT);
    uint32_t voices = header_word(p, PEER_VOICE_W_VOICES);
    uint32_t state_bytes = header_word(p, PEER_VOICE_W_STATE_BYTES);
    uint32_t clear_bytes = header_word(p, PEER_VOICE_W_STATE_CLEAR_BYTES);
    uint32_t pool_offset = header_word(p, PEER_VOICE_W_POOL_OFFSET);
    uint32_t pool_entries = header_word(p, PEER_VOICE_W_POOL_ENTRIES);
    uint32_t n_params = header_word(p, PEER_VOICE_W_N_PARAMS);
    /* The pool table lies in the state, after the bytes that note_on clears, in whole words. */
    if (pool_entries > PEER_AUDIO_POOL_ENTRIES || (pool_offset & 3) ||
        (pool_entries == 0 && pool_offset != 0) ||
        (pool_entries != 0 &&
         (pool_offset < clear_bytes || pool_offset > state_bytes ||
          pool_entries * sizeof(dk_sample_pool_entry) > state_bytes - pool_offset)))
        return DK_E_FORMAT;
    if (code_bytes < 2 || (code_bytes & 1) || bytes != PEER_VOICE_HEADER_BYTES + code_bytes ||
        note_on >= code_bytes || render >= code_bytes || ((note_on | render) & 1) ||
        (contract & 0xff) != DK_MACHINE_V1 || (contract & DK_MACHINE_STEREO) ||
        (contract & ~(0xffu | DK_MACHINE_GATE)) || n_params > DK_MAX_PARAMS || (state_bytes & 3) ||
        clear_bytes > state_bytes || voices < 1)
        return DK_E_FORMAT;
    for (uint32_t i = 0; i < PEER_VOICE_DEFAULTS; ++i) {
        uint32_t d = header_word(p, PEER_VOICE_W_DEFAULT + i);
        if (d != PEER_VOICE_NO_DEFAULT && (d > 0xffffu || i >= n_params))
            return DK_E_FORMAT;
    }
    for (uint32_t i = 0; i < DK_VH_RANGES; ++i)
        if (req->range_min[i] < 0 || req->range_max[i] > 0xffff ||
            req->range_min[i] > req->range_max[i])
            return DK_E_FORMAT;
    if (bytes > VOICE_HOST_PAYLOAD_MAX || voices > PEER_AUDIO_TRACKS ||
        state_bytes > VOICE_HOST_STATE_MAX ||
        (uint64_t)voices * state_bytes > VOICE_HOST_STATE_MAX ||
        (uint64_t)req->cost * voices > PA_VOICE_BUDGET)
        return DK_E_NOMEM;
    return DK_OK;
}

/* The call in progress ends with a refusal. A type the peer no longer holds is free. */
static void fail(VoiceHostState *h)
{
    uint32_t phase = h->phase;
    finish(h);
    if (phase == PH_WRITE || phase == PH_INSTALL)
        forget_type(h, h->type);
}

static int32_t install_run(VoiceHostState *h)
{
    int32_t status = install_steps(h);
    if (status != DK_OK && status != DK_VH_LOADING)
        fail(h);
    return status;
}

int32_t voice_host_install(void *ctx, const dk_voice_install *req, uint32_t *type_out)
{
    VoiceHostState *h = ctx;
    if (!h || !req || !type_out)
        return DK_E_FORMAT;
    const uint32_t asked = *type_out;
    if (h->op != VH_OP_NONE) {
        /* The install in progress again: a call with the type it occupies (the host wrote it to
         * `type_out` when it answered LOADING) and a NULL payload. Any other call finds the host
         * busy, also a call that is identical to the one in progress: the host has one staging
         * buffer and only the type tells a continuation from another client's request. Only
         * `retire` of the type gives the install up and frees the buffer. */
        if (h->op != VH_OP_INSTALL || req->payload || asked != h->type) {
            *type_out = 0; /* not accepted: no type is held for this call */
            return DK_VH_LOADING;
        }
        int32_t status = install_run(h);
        if (status == DK_OK)
            *type_out = h->type;
        return status;
    }
    if (asked > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    const int silent = !req->payload && req->payload_bytes == 0;
    if (!silent) {
        int32_t status = check_payload(req);
        if (status != DK_OK)
            return status;
    }
    uint32_t type = asked;
    if (type == 0) {
        for (uint32_t t = 1; t <= PEER_AUDIO_VOICE_TYPES && !type; ++t)
            if (h->type_state[t - 1] == VH_FREE)
                type = t;
        if (!type)
            return DK_E_NOMEM; /* types_max are installed */
    }
    const uint32_t held = h->type_state[type - 1];
    if (silent && held == VH_SILENT)
        return DK_OK; /* reserved or parked already */
    if (!silent && held == VH_VOICE)
        return DK_E_TYPE_USED; /* only a parked type takes a payload over */
    int32_t owned = owner_map_begin(&owner_map, req->owner, type);
    if (owned != DK_OK)
        return owned;

    /* The pool stays when the owner of the type installs it again (a parked type is taken over, or a voice is parked) and the new voice has the pool the type holds. */
    h->keep_pool = held != VH_FREE && req->owner != 0 && owner_map.owner[type - 1] == req->owner;
    h->target_pool_entries = 0;
    h->target_pool_offset = 0;
    for (uint32_t i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        h->target_default_word[i] =
            silent ? PEER_VOICE_NO_DEFAULT : header_word(req->payload, PEER_VOICE_W_DEFAULT + i);
    if (!silent) {
        h->target_pool_entries = (uint8_t)header_word(req->payload, PEER_VOICE_W_POOL_ENTRIES);
        h->target_pool_offset = header_word(req->payload, PEER_VOICE_W_POOL_OFFSET);
        if (h->target_pool_entries == 0 || h->target_pool_entries != h->pool_entries[type - 1] ||
            h->target_pool_offset != h->pool_offset[type - 1])
            h->keep_pool = 0;
    }
    h->type = (uint8_t)type;
    h->replace = held != VH_FREE;
    h->phase = h->replace ? PH_RETIRE_OLD : silent ? PH_INSTALL : PH_WRITE;
    h->generation = h->generation + 1 ? h->generation + 1 : 1;
    h->have_ticket = 0;
    h->sent = 0;
    if (silent) {
        h->words = 0; /* no code: the peer installs its silent type */
        h->target_state = VH_SILENT;
        h->target_voices = PEER_AUDIO_TRACKS;
        for (uint32_t i = 0; i < 2 * PEER_AUDIO_VOICE_RANGES; ++i)
            h->ranges[i] = 0;
    } else {
        const uint8_t *p = req->payload;
        for (uint32_t i = 0; i < req->payload_bytes; ++i)
            h->staging[i] = p[i];
        h->words = req->payload_bytes / 2;
        h->target_state = VH_VOICE;
        h->target_voices = (uint8_t)header_word(req->payload, PEER_VOICE_W_VOICES);
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
            h->ranges[i] = (uint16_t)req->range_min[i];
            h->ranges[PEER_AUDIO_VOICE_RANGES + i] = (uint16_t)req->range_max[i];
        }
    }
    h->op = VH_OP_INSTALL;
    int32_t status = install_run(h);
    if (status == DK_OK || status == DK_VH_LOADING)
        *type_out = h->type;
    return status;
}

int32_t voice_host_retire(void *ctx, uint32_t type)
{
    VoiceHostState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    int forced = 0;
    if ((h->op == VH_OP_INSTALL && h->type == type) || h->op == VH_OP_BIND) {
        /* The install of the type is given up. A command of it in flight is abandoned (the mailbox
         * is reused only after the peer answered it); the peer may hold staged words of it. A bind
         * nobody repeats (its lane is retiring) is given up too: the retire undoes what the peer
         * applied of it. */
        finish(h);
        forced = 1;
    } else if (h->op != VH_OP_NONE && !(h->op == VH_OP_RETIRE && h->type == type)) {
        return DK_VH_LOADING;
    }
    if (h->op == VH_OP_NONE) {
        if (h->type_state[type - 1] == VH_FREE && !forced)
            return DK_E_NOT_FOUND;
        h->op = VH_OP_RETIRE;
        h->type = (uint8_t)type;
    }
    int32_t status = command(h, PEER_AUDIO_VOICE_RETIRE, type, 0, 0, 0, 0, 0);
    if (status == DK_OK) {
        finish(h);
        forget_type(h, type); /* the peer freed the voice and its states: only now MAIN does */
    } else if (status != DK_VH_LOADING) {
        finish(h);
    }
    return status;
}

int32_t voice_host_bind(void *ctx, uint32_t track, uint32_t type)
{
    VoiceHostState *h = ctx;
    if (!h)
        return DK_E_FORMAT;
    if (track >= PEER_AUDIO_TRACKS)
        return DK_E_FORMAT;
    if (type > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    if (h->op != VH_OP_NONE && !(h->op == VH_OP_BIND && h->type == type && h->arg == track))
        return DK_VH_LOADING;
    if (h->op == VH_OP_NONE) {
        if (type && h->type_state[type - 1] == VH_FREE)
            return DK_E_NOT_FOUND;
        if (type && track >= h->type_voices[type - 1])
            return DK_E_FORMAT;
        h->op = VH_OP_BIND;
        h->type = (uint8_t)type;
        h->arg = track;
    }
    int32_t status = command(h, PEER_AUDIO_VOICE_BIND, type, 0, 0, track, 0, 0);
    if (status == DK_OK) {
        h->bound[track] = (uint8_t)type;
        /* a machine that is chosen on a track starts from its defaults (a rebind after an install keeps the track's values) */
        if (type)
            stored_defaults_write(track, h->default_word[type - 1]);
    }
    if (status != DK_VH_LOADING)
        finish(h);
    return status;
}

int32_t voice_host_count(void *ctx, uint32_t on, uint32_t overrun_ticks)
{
    VoiceHostState *h = ctx;
    if (!h || on > 1)
        return DK_E_FORMAT;
    if (h->op != VH_OP_NONE && !(h->op == VH_OP_COUNT && h->arg == on))
        return DK_VH_LOADING;
    h->op = VH_OP_COUNT;
    h->arg = on;
    int32_t status = command(h, PEER_AUDIO_VOICE_COUNT, 0, 0, overrun_ticks, on, 0, 0);
    if (status != DK_VH_LOADING)
        finish(h);
    return status;
}

int32_t voice_host_stats(void *ctx, uint32_t type, dk_voice_stats *out)
{
    VoiceHostState *h = ctx;
    if (!h || !out)
        return DK_E_FORMAT;
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return DK_E_TYPE_RANGE;
    if (h->type_state[type - 1] == VH_FREE)
        return DK_E_NOT_FOUND;
    /* The peer writes the block while it runs: read the words of the type, once each. */
    volatile const PeerVoiceCounters *c = &peer_audio_stats->type[type - 1];
    out->calls = c->calls;
    out->sum = c->sum;
    out->max_call = c->max_call;
    out->max_block = c->max_block;
    out->overruns = c->overruns;
    out->faults = c->faults;
    return DK_OK;
}
