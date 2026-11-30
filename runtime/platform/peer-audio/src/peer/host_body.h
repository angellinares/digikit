#ifndef DK_PEER_AUDIO_HOST_BODY_H
#define DK_PEER_AUDIO_HOST_BODY_H

#include "host.h"

/* The body of the voice host (host.h): header-only, included by frame.c alone, never compiled by itself. Nothing here may need the loader: constants come from the generated
 * layout (build/gen/layout.h), no function has a table or an absolute reference, and the
 * conversions of the voice's floats use integer arithmetic only, so the host does not depend on the
 * state of the peer's FPU. */

static inline __attribute__((always_inline)) uint8_t *slot_base(uint8_t *arena, uint32_t type)
{
    return arena + (type - 1) * PA_VOICE_STRIDE;
}

static inline __attribute__((always_inline)) uint8_t *
voice_state(uint8_t *arena, uint32_t type, const PeerVoiceType *t, uint32_t track)
{
    return slot_base(arena, type) + PEER_VOICE_STATE_OFFSET + track * t->state_bytes;
}

#include "pool_body.h"

/* The frame halfword of knob position j ([modules.frame]: PA_KNOB_*). */
#if PA_KNOB_GROUP
#define PEER_KNOB_WORD(j) (PA_KNOB_BASE + (j) + ((j) / PA_KNOB_GROUP) * PA_KNOB_GAP)
#else
#define PEER_KNOB_WORD(j) (PA_KNOB_BASE + (j))
#endif

static inline __attribute__((always_inline)) void flush_code(const uint8_t *begin, uint32_t bytes)
{
#if defined(__m68k__)
    /* Peer OS 1.42 uses CACR 0xa50ce100: push and invalidate both caches before the first call. */
    for (uintptr_t line = (uintptr_t)begin; line < (uintptr_t)begin + bytes; line += 16)
        __asm__ volatile("cpushl %%bc,(%0)" : : "a"(line) : "memory");
#else
    (void)begin;
    (void)bytes;
#endif
}

/* Only a run-time type (PA_DYN_TYPE_FIRST .. PA_DYN_TYPE_LAST) is marked: its tracks play silence once its voice is gone, while a stock type always renders through the stock
 * machine. */
static inline __attribute__((always_inline)) void mark_seen(PeerVoiceHost *host, uint32_t kit)
{
    if (kit >= PA_DYN_TYPE_FIRST && kit <= PA_DYN_TYPE_LAST)
        host->seen[kit >> 5] |= 1u << (kit & 31);
}

static PEER_TEXT void end_voices(PeerVoiceHost *host, uint32_t type)
{
    for (uint32_t track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        if (host->bound[track] == type) {
            host->bound[track] = 0; /* the next frame reads the track's type again */
            host->voice[track].running = 0;
        }
    }
}

static PEER_TEXT int32_t install(PeerVoiceHost *host, PeerPool *pool, volatile PeerAudioWire *wire,
                                 uint8_t *arena, const uint8_t *heap,
                                 volatile PeerAudioStats *stats, uint32_t type)
{
    PeerVoiceType *t = &host->type[type - 1];
    /* offset bit 0: MAIN installs the type again for the owner whose pool a retire kept. */
    const uint32_t adopt = wire->offset & 1;
    const uint32_t kit = (wire->offset >> 8) & 0xff;
    const uint16_t *words = (const uint16_t *)slot_base(arena, type);
    uint32_t count = wire->count;
    if (count == 0) {
        if (!adopt) {
            pool_reset_type(pool, type);
            t->keep_offset = t->keep_entries = 0;
        }
        /* The silent type: no code and no states. The host never calls it; its tracks play silence.
         * The type stays reserved until it is retired; a later install with code takes it over. */
        t->silent = 1;
        t->voices = PEER_AUDIO_TRACKS;
        t->state_bytes = t->state_clear_bytes = t->n_params = 0;
        t->pool_offset = t->pool_entries = 0;
        t->note_on = t->render = 0;
        t->disabled = 0;
        t->window_start = 0;
        t->window_faults = 0;
        t->staged_generation = 0;
        t->staged_words = 0;
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i)
            t->range_min[i] = t->range_max[i] = 0;
        stats->type[type - 1].faults = 0;
        stats->disabled &= ~(1u << (type - 1));
        t->kit = kit;
        mark_seen(host, kit);
        t->active = 1;
        wire->voice_types |= 1u << (type - 1);
        return PEER_AUDIO_OK;
    }
    if (!wire->generation || wire->generation != t->staged_generation || count != t->staged_words ||
        count < PEER_VOICE_WORDS * 2)
        return PEER_AUDIO_INVALID;
    uint32_t code_bytes = peer_voice_word(words, PEER_VOICE_W_CODE_BYTES);
    uint32_t contract = peer_voice_word(words, PEER_VOICE_W_CONTRACT);
    uint32_t note_on = peer_voice_word(words, PEER_VOICE_W_NOTE_ON);
    uint32_t render = peer_voice_word(words, PEER_VOICE_W_RENDER);
    uint32_t voices = peer_voice_word(words, PEER_VOICE_W_VOICES);
    uint32_t state_bytes = peer_voice_word(words, PEER_VOICE_W_STATE_BYTES);
    uint32_t clear_bytes = peer_voice_word(words, PEER_VOICE_W_STATE_CLEAR_BYTES);
    uint32_t n_params = peer_voice_word(words, PEER_VOICE_W_N_PARAMS);
    uint32_t pool_offset = peer_voice_word(words, PEER_VOICE_W_POOL_OFFSET);
    uint32_t pool_entries = peer_voice_word(words, PEER_VOICE_W_POOL_ENTRIES);
    if (peer_voice_word(words, PEER_VOICE_W_MAGIC) != PEER_VOICE_MAGIC ||
        peer_voice_word(words, PEER_VOICE_W_ABI) != PEER_VOICE_ABI || code_bytes < 2 ||
        code_bytes > PA_VOICE_CODE_BYTES || (code_bytes & 1) ||
        count * 2 != PEER_VOICE_HEADER_BYTES + code_bytes || note_on >= code_bytes ||
        render >= code_bytes || ((note_on | render) & 1))
        return PEER_AUDIO_INVALID;
    /* Mono machines only: a stereo voice needs the second lane word of the stock mix. */
    if ((contract & 0xff) != DK_MACHINE_V1 || (contract & DK_MACHINE_STEREO) ||
        (contract & ~(0xffu | DK_MACHINE_GATE)) || n_params > DK_MAX_PARAMS || voices < 1 ||
        voices > PEER_AUDIO_TRACKS || (state_bytes & 3) ||
        state_bytes > PEER_VOICE_STATE_CAPACITY ||
        voices * state_bytes > PEER_VOICE_STATE_CAPACITY || clear_bytes > state_bytes)
        return PEER_AUDIO_INVALID;
    /* The pool table: inside the state, after the bytes that note_on clears, whole words. */
    if (pool_entries > PEER_AUDIO_POOL_ENTRIES || (pool_offset & 3) ||
        (pool_entries == 0 && pool_offset != 0) ||
        (pool_entries != 0 &&
         (pool_offset < clear_bytes || pool_offset > state_bytes ||
          pool_entries * sizeof(dk_sample_pool_entry) > state_bytes - pool_offset)))
        return PEER_AUDIO_INVALID;
    /* The defaults: a value that a knob word can hold, none past the parameters. */
    for (uint32_t i = 0; i < PEER_VOICE_DEFAULTS; ++i) {
        uint32_t d = peer_voice_word(words, PEER_VOICE_W_DEFAULT + i);
        if (d != PEER_VOICE_NO_DEFAULT && (d > 0xffffu || i >= n_params))
            return PEER_AUDIO_INVALID;
    }
    for (uint32_t i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        if ((uint16_t)wire->pcm[i] > (uint16_t)wire->pcm[PEER_AUDIO_VOICE_RANGES + i])
            return PEER_AUDIO_INVALID;
    }
    for (uint32_t i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        t->range_min[i] = (uint16_t)wire->pcm[i];
        t->range_max[i] = (uint16_t)wire->pcm[PEER_AUDIO_VOICE_RANGES + i];
    }
    t->silent = 0;
    t->note_on = note_on;
    t->render = render;
    t->voices = voices;
    t->state_bytes = state_bytes;
    t->state_clear_bytes = clear_bytes;
    t->n_params = n_params;
    t->pool_offset = pool_offset;
    t->pool_entries = pool_entries;
    t->disabled = 0;
    t->window_start = 0;
    t->window_faults = 0;
    t->staged_generation = 0;
    t->staged_words = 0;
    /* only now: a refused install leaves the pool as it was */
    pool_clear_tables(arena, type, t);
    if (adopt && pool_entries != 0 && t->keep_entries == pool_entries &&
        t->keep_offset == pool_offset) {
        pool_adopt(pool, arena, heap, type, t);
    } else {
        pool_reset_type(pool, type);
    }
    t->keep_offset = t->keep_entries = 0;
    flush_code((const uint8_t *)words, PEER_VOICE_HEADER_BYTES + code_bytes);
    stats->type[type - 1].faults = 0;
    stats->disabled &= ~(1u << (type - 1));
    t->kit = kit;
    mark_seen(host, kit);
    t->active = 1;
    wire->voice_types |= 1u << (type - 1);
    return PEER_AUDIO_OK;
}

static PEER_TEXT int32_t retire(PeerVoiceHost *host, PeerPool *pool, volatile PeerAudioWire *wire,
                                uint8_t *arena, volatile PeerAudioStats *stats, uint32_t type)
{
    PeerVoiceType *t = &host->type[type - 1];
    end_voices(host, type);
    pool_clear_tables(arena, type, t);
    if (wire->offset == 1) { /* the pool stays for the same owner's next install */
        if (t->pool_entries) {
            t->keep_offset = t->pool_offset;
            t->keep_entries = t->pool_entries;
        }
    } else {
        pool_reset_type(pool, type);
        t->keep_offset = t->keep_entries = 0;
    }
    t->pool_offset = t->pool_entries = 0;
    t->active = 0;
    t->silent = 0;
    t->disabled = 0;
    t->staged_generation = 0;
    t->staged_words = 0;
    wire->voice_types &= ~(1u << (type - 1));
    stats->disabled &= ~(1u << (type - 1));
    volatile PeerVoiceCounters *c = &stats->type[type - 1];
    c->calls = c->sum = c->max_call = c->max_block = c->overruns = c->faults = 0;
    return PEER_AUDIO_OK;
}

static inline __attribute__((always_inline)) int32_t
peer_voice_command(PeerVoiceHost *host, PeerPool *pool, volatile PeerAudioWire *wire,
                   uint8_t *arena, const uint8_t *heap, volatile PeerAudioStats *stats)
{
    uint32_t op = wire->command;
    uint32_t type = wire->bank;
    uint32_t count = wire->count;
    if (op == PEER_AUDIO_VOICE_COUNT) {
        if (count > 1)
            return PEER_AUDIO_INVALID;
        host->counting = count;
        host->overrun_ticks = wire->offset;
        stats->frames = 0;
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_TYPES; ++i) {
            volatile PeerVoiceCounters *c = &stats->type[i];
            c->calls = c->sum = c->max_call = c->max_block = c->overruns = 0;
        }
        return PEER_AUDIO_OK;
    }
    if (type > PEER_AUDIO_VOICE_TYPES ||
        (op != PEER_AUDIO_VOICE_WRITE && op != PEER_AUDIO_VOICE_INSTALL &&
         op != PEER_AUDIO_VOICE_RETIRE))
        return PEER_AUDIO_INVALID; /* the number of the bind command (12) is unused */
    if (type == 0)
        return PEER_AUDIO_INVALID;
    if (op == PEER_AUDIO_VOICE_RETIRE)
        return retire(host, pool, wire, arena, stats, type);
    PeerVoiceType *t = &host->type[type - 1];
    if (t->active)
        return PEER_AUDIO_IN_USE;
    if (op == PEER_AUDIO_VOICE_INSTALL) {
        /* offset: bit 0 adopts the kept pool, bits 8 .. 15 name the machine type of the voice; the machine type is not
         * installed in another slot (the frame selects the voice by it). */
        uint32_t kit = (wire->offset >> 8) & 0xff;
        if ((wire->offset & ~0xff01u) || kit == 0)
            return PEER_AUDIO_INVALID;
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_TYPES; ++i)
            if (host->type[i].active && host->type[i].kit == kit)
                return PEER_AUDIO_INVALID;
        return install(host, pool, wire, arena, heap, stats, type);
    }
    if (op != PEER_AUDIO_VOICE_WRITE)
        return PEER_AUDIO_INVALID;
    uint32_t generation = wire->generation;
    uint32_t offset = wire->offset;
    uint32_t total = (PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2;
    if (generation == 0 || count == 0 || count > PEER_AUDIO_CHUNK_FRAMES || offset > total ||
        count > total - offset)
        return PEER_AUDIO_INVALID;
    if (offset != 0 && (offset != t->staged_words || generation != t->staged_generation))
        return PEER_AUDIO_INVALID;
    uint16_t *dest = (uint16_t *)slot_base(arena, type) + offset;
    for (uint32_t i = 0; i < count; ++i)
        dest[i] = (uint16_t)wire->pcm[i];
    t->staged_words = offset + count;
    t->staged_generation = generation;
    return PEER_AUDIO_OK;
}

/* The float of a block as the lane's Q31, from its bits only. The guard has bounded |x| to 8.0, so
 * the exponent is at most 3: |x| of 1.0 or more saturates, |x| below 2^-31 is 0. */
static inline __attribute__((always_inline)) int32_t q31_of(uint32_t bits)
{
    uint32_t magnitude = bits & 0x7fffffffu;
    int32_t exponent = (int32_t)(magnitude >> 23) - 127;
    uint32_t q;
    if (exponent >= 0)
        q = 0x7fffffffu;
    else if (exponent < -31)
        q = 0;
    else
        q = (((magnitude & 0x7fffffu) | 0x800000u) << 8) >> -exponent;
    return (bits >> 31) ? -(int32_t)q : (int32_t)q;
}

static PEER_TEXT void fault(PeerVoiceHost *host, volatile PeerAudioStats *stats, uint32_t type)
{
    PeerVoiceType *t = &host->type[type - 1];
    stats->type[type - 1].faults++;
    if (t->window_faults == 0 || host->frame - t->window_start > PEER_VOICE_FAULT_WINDOW) {
        t->window_start = host->frame;
        t->window_faults = 0;
    }
    if (++t->window_faults >= PEER_VOICE_FAULT_LIMIT) {
        t->disabled = 1;
        stats->disabled |= 1u << (type - 1);
    }
}

/* The machine's parameters: parameter n is the frame halfword of knob position PA_PARAM_FIRST + n
 * ([adapter.peer_audio], [modules.knobs] param_slots; the TUNE knob is no parameter), the one that
 * MAIN inverts turned back (it inverts it for every machine type except the stock ones in knob_invert_skip, all below the run-time types), then the declared range. Parameters past PA_PARAM_COUNT are 0. */
static PEER_TEXT void read_params(const PeerVoiceType *t, const PeerVoiceWords *words,
                                  int32_t *params)
{
    for (uint32_t n = 0; n < DK_MAX_PARAMS; ++n) {
        int32_t value = 0;
        if (n < PA_PARAM_COUNT) {
            uint32_t j = PA_PARAM_FIRST + n;
            uint32_t index = PEER_KNOB_WORD(j);
            value = words->word[index];
            if (index == PA_KNOB_INVERT_WORD)
                value = PA_KNOB_INVERT_TOP - value;
        }
        if (value < t->range_min[n])
            value = t->range_min[n];
        if (value > t->range_max[n])
            value = t->range_max[n];
        params[n] = value;
    }
}

typedef union VoiceBlock {
    float f[PEER_AUDIO_BLOCK_FRAMES];
    uint32_t u[PEER_AUDIO_BLOCK_FRAMES];
} VoiceBlock;

/* One voice of one track: start (note_on) and the render of this block. Returns the timer ticks it
 * spent when `counting`, else 0. */
static inline __attribute__((always_inline)) uint32_t
run_track(PeerVoiceHost *host, volatile PeerAudioWire *wire, const PeerFrame *stock, int32_t *lane,
          uint8_t *arena, volatile PeerAudioStats *stats, volatile const uint32_t *timer,
          uint32_t track, const uint32_t counting)
{
    uint32_t type = host->bound[track];
    PeerVoiceType *t = &host->type[type - 1];
    PeerVoice *v = &host->voice[track];
    uint32_t bit = 1u << track;
    uint32_t spent = 0;
    for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
        lane[i] = 0; /* the stock machine of a bound track is replaced */
    if (stock->kill & bit)
        v->running = 0;
    if (t->disabled || t->silent) {
        v->running = 0;
        return 0;
    }
    if (stock->release & bit)
        v->gate = 0;
    uint32_t start = (stock->start & bit);
    if (!start && !v->running)
        return 0;

    const PeerVoiceWords *words = &stock->voice[track];
    uint32_t note = stock->note[track];
    if (note > PEER_VOICE_NOTE_MAX)
        note = PEER_VOICE_NOTE_MAX;
    int32_t velocity = stock->velocity[track]; /* a halfword: never negative */
    if (velocity > PEER_VOICE_VELOCITY_MAX)
        velocity = PEER_VOICE_VELOCITY_MAX;
    int32_t params[DK_MAX_PARAMS];
    read_params(t, words, params);
    VoiceBlock block;
    for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
        block.u[i] = 0;
    dk_voice_in in;
    /* Semitones << 8: the note is semitones << 16, the TUNE knob's word (PA_TUNE_SLOT) is 1/256 semitone around PA_TUNE_CENTER. */
    in.pitch = (int32_t)(note >> 8) +
               ((int32_t)words->word[PEER_KNOB_WORD(PA_TUNE_SLOT)] - PA_TUNE_CENTER);
    in.velocity = velocity;
    in.block = v->block;
    in.out = block.f;
    in.track = track;
    in.out_r = 0;
    in.gate = v->gate;
    uint8_t *state = voice_state(arena, type, t, track);
    const uint8_t *code = slot_base(arena, type) + PEER_VOICE_HEADER_BYTES;
    int32_t status = 0;
    if (start) {
        for (uint32_t i = 0; i < t->state_clear_bytes; ++i)
            state[i] = 0;
        v->running = 1;
        v->gate = 1;
        v->block = 0;
        in.block = 0;
        in.gate = 1;
        wire->voice_starts++;
        uint32_t before = counting ? *timer : 0;
        status = ((peer_voice_note_on_fn *)peer_voice_entry(code, t->note_on))(state, &in, params);
        if (counting) {
            uint32_t ticks = *timer - before;
            volatile PeerVoiceCounters *c = &stats->type[type - 1];
            c->calls++;
            c->sum += ticks;
            if (ticks > c->max_call)
                c->max_call = ticks;
            spent += ticks;
        }
        if (status < 0) {
            fault(host, stats, type);
            v->running = 0;
            return spent;
        }
    }
    uint32_t before = counting ? *timer : 0;
    status = ((peer_voice_render_fn *)peer_voice_entry(code, t->render))(state, &in, params);
    if (counting) {
        uint32_t ticks = *timer - before;
        volatile PeerVoiceCounters *c = &stats->type[type - 1];
        c->calls++;
        c->sum += ticks;
        if (ticks > c->max_call)
            c->max_call = ticks;
        spent += ticks;
    }
    uint32_t bad = status < 0;
    for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
        bad |= (block.u[i] & 0x7fffffffu) > DK_LEVEL_BOUND_BITS;
    if (bad) {
        fault(host, stats, type);
        v->running = 0;
        return spent;
    }
    for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
        lane[i] = q31_of(block.u[i]);
    v->block++;
    if (status & DK_DONE)
        v->running = 0;
    return spent;
}

/* The slot each track plays this frame, from the machine type in its frame words: an installed type's slot, silence for a machine type that
 * had a voice once and has none now and for a run-time type (PA_DYN_TYPE_FIRST .. PA_DYN_TYPE_LAST) that has no voice yet, else the stock machine.
 * A track whose slot changes starts from a clear voice. */
static inline __attribute__((always_inline)) void bind_tracks(PeerVoiceHost *host,
                                                              const PeerFrame *stock)
{
    for (uint32_t track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        uint32_t kit = stock->voice[track].word[0] >> 8;
        uint32_t slot = 0;
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_TYPES; ++i)
            if (host->type[i].active && host->type[i].kit == kit)
                slot = i + 1;
        if (slot) {
            /* a type holds `voices` states, none beyond */
            if (track >= host->type[slot - 1].voices)
                slot = PEER_VOICE_MUTE;
        } else if ((host->seen[kit >> 5] & (1u << (kit & 31))) ||
                   (kit >= PA_DYN_TYPE_FIRST && kit <= PA_DYN_TYPE_LAST)) {
            slot = PEER_VOICE_MUTE;
        }
        if (host->bound[track] != slot) {
            host->bound[track] = (uint8_t)slot;
            host->voice[track].running = 0;
        }
    }
}

static inline __attribute__((always_inline)) void
run_frame(PeerVoiceHost *host, volatile PeerAudioWire *wire, const PeerFrame *stock,
          int32_t *output, uint8_t *arena, volatile PeerAudioStats *stats,
          volatile const uint32_t *timer, const uint32_t counting)
{
    uint32_t spent[PEER_AUDIO_VOICE_TYPES];
    if (counting) {
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_TYPES; ++i)
            spent[i] = 0;
        stats->frames++;
    }
    for (uint32_t track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        if (host->bound[track] == 0)
            continue;
        int32_t *lane = output + track * PEER_AUDIO_BLOCK_FRAMES;
        if (host->bound[track] == PEER_VOICE_MUTE) {
            for (uint32_t i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
                lane[i] = 0;
            continue;
        }
        uint32_t ticks = run_track(host, wire, stock, lane, arena, stats, timer, track, counting);
        if (counting)
            spent[host->bound[track] - 1] += ticks;
    }
    if (counting) {
        for (uint32_t i = 0; i < PEER_AUDIO_VOICE_TYPES; ++i) {
            volatile PeerVoiceCounters *c = &stats->type[i];
            if (spent[i] > c->max_block)
                c->max_block = spent[i];
            if (host->overrun_ticks && spent[i] > host->overrun_ticks)
                c->overruns++;
        }
    }
}

static inline __attribute__((always_inline)) void
peer_voice_frame(PeerVoiceHost *host, volatile PeerAudioWire *wire, const PeerFrame *stock,
                 int32_t *output, uint8_t *arena, volatile PeerAudioStats *stats,
                 volatile const uint32_t *timer)
{
    host->frame++;
    bind_tracks(host, stock);
    if (host->counting)
        run_frame(host, wire, stock, output, arena, stats, timer, 1);
    else
        run_frame(host, wire, stock, output, arena, stats, timer, 0);
}

#endif
