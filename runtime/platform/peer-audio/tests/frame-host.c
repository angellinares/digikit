#include "../src/peer/frame.h"
#include "../src/main/transport.h"
#include "square-voice.h"
#include <dk/core/status.h>
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <string.h>

/* The host tests of the peer: the mailbox, the voice host and the transport that MAIN calls.
 * ColdFire code cannot run here, so the voice host calls the native build of the packed fixture
 * voice (square-voice.c) through peer_voice_entry. */

static PeerAudioWire wire;
volatile PeerAudioWire *const peer_audio_mailbox = &wire;
static PeerRendererSlots slots;
static PeerAudioState state;
static int16_t pcm[PEER_AUDIO_HEAP_BYTES / 2];
static int32_t audio[PEER_AUDIO_TRACKS * PEER_AUDIO_BLOCK_FRAMES];
static PeerFrame stock;
static PeerAudioStats stats;
static volatile uint32_t timer;
static uint8_t arena[PA_VOICE_TYPES * PA_VOICE_STRIDE] __attribute__((aligned(16)));

enum { STOCK_MARK = 11, NOTE_ON_AT = 0, RENDER_AT = 2, TIMED_NOTE_ON = 10, TIMED_RENDER = 100 };

/* What the voice saw on its last call. */
static int32_t seen_params[DK_MAX_PARAMS];
static int32_t seen_pitch, seen_velocity, seen_track, seen_gate;
static uint32_t calls_note_on, calls_render;

static int32_t fixture_note_on(void *voice, const dk_voice_in *in, const int32_t *params)
{
    ++calls_note_on;
    timer += TIMED_NOTE_ON;
    memcpy(seen_params, params, sizeof(seen_params));
    seen_pitch = in->pitch;
    seen_velocity = in->velocity;
    seen_track = (int32_t)in->track;
    seen_gate = (int32_t)in->gate;
    return voice_note_on(voice, in, params);
}

static int32_t fixture_render(void *voice, const dk_voice_in *in, const int32_t *params)
{
    ++calls_render;
    timer += TIMED_RENDER;
    memcpy(seen_params, params, sizeof(seen_params));
    seen_pitch = in->pitch;
    seen_velocity = in->velocity;
    seen_track = (int32_t)in->track;
    seen_gate = (int32_t)in->gate;
    return voice_render(voice, in, params);
}

void *peer_voice_entry(const uint8_t *code, uint32_t offset)
{
    assert(code >= arena && code < arena + sizeof(arena));
    assert((offset == NOTE_ON_AT || offset == RENDER_AT) && ((uintptr_t)code & 1) == 0);
    return offset == NOTE_ON_AT ? (void *)fixture_note_on : (void *)fixture_render;
}

static volatile const uint32_t *timer_in_use = &timer;

static void frame(void)
{
    memset(audio, 0, sizeof(audio));
    peer_audio_frame(&wire, &state, audio, pcm, &slots, &stock, &stats, timer_in_use, arena);
}

/* A frame whose lanes the stock render has filled with STOCK_MARK. */
static void stock_frame(void)
{
    for (unsigned i = 0; i < sizeof(audio) / sizeof(audio[0]); ++i)
        audio[i] = STOCK_MARK;
    peer_audio_frame(&wire, &state, audio, pcm, &slots, &stock, &stats, timer_in_use, arena);
}

static int32_t send(unsigned command, unsigned bank, unsigned generation, unsigned offset,
                    unsigned count)
{
    wire.command = command;
    wire.bank = bank;
    wire.generation = generation;
    wire.offset = offset;
    wire.count = count;
    ++wire.request;
    frame();
    assert(wire.response == wire.request);
    return wire.result;
}

static void reset(void)
{
    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    memset(&stock, 0, sizeof(stock));
    memset(&stats, 0, sizeof(stats));
    memset(arena, 0, sizeof(arena));
    memset(seen_params, 0, sizeof(seen_params));
    timer = 0;
    timer_in_use = &timer;
    calls_note_on = calls_render = 0;
    frame();
}

/* The commands of the two PCM banks are gone (wire version 6): the peer answers them as it answers any number it does not know. */
static void test_removed_commands(void)
{
    reset();
    assert(wire.version == PEER_AUDIO_V7);
    wire.pcm[0] = 7;
    for (unsigned command = 1; command <= 4; ++command)
        assert(send(command, 0, 1, 0, 1) == PEER_AUDIO_INVALID);
    for (unsigned command = 8; command <= 9; ++command)
        assert(send(command, 0, 1, 0, 1) == PEER_AUDIO_INVALID);
    assert(pcm[0] == 0);
}

static void test_renderer_slots(void)
{
    reset();
    wire.pcm[0] = 0x1234;
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, PEER_AUDIO_RENDERER_WORDS, 1) ==
           PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, 1, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, 0, 1) == PEER_AUDIO_OK);
    assert(slots[0][0] == 0x1234 && wire.renderer_generation == 0);
    assert(send(PEER_AUDIO_ACTIVATE_RENDERER, 0, 4, DK_PCM_RENDER_ABI + 1, 1) ==
           PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_ACTIVATE_RENDERER, 0, 4, DK_PCM_RENDER_ABI, 2) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_ACTIVATE_RENDERER, 0, 4, DK_PCM_RENDER_ABI, 1) == PEER_AUDIO_OK);
    assert(state.renderer.active == 1 && wire.renderer_generation == 4);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, 0, 1) == PEER_AUDIO_INVALID);

    wire.pcm[0] = 0x4567;
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 5, 0, 1) == PEER_AUDIO_OK);
    assert(slots[0][0] == 0x1234 && slots[1][0] == 0x4567 && wire.renderer_generation == 4);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 6, 1, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_ACTIVATE_RENDERER, 0, 6, DK_PCM_RENDER_ABI, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_ACTIVATE_RENDERER, 0, 5, DK_PCM_RENDER_ABI, 1) == PEER_AUDIO_OK);
    assert(state.renderer.active == 2 && wire.renderer_generation == 5);
    assert(send(PEER_AUDIO_RETIRE_RENDERER, 0, 4, 0, 0) == PEER_AUDIO_INVALID);
    assert(wire.renderer_generation == 5);
    assert(send(PEER_AUDIO_RETIRE_RENDERER, 0, 5, 0, 0) == PEER_AUDIO_OK);
    assert(wire.renderer_generation == 0);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, 0, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 6, 0, 1) == PEER_AUDIO_OK);
}

typedef struct VoiceSpec {
    uint32_t contract, n_params, voices, state_bytes, clear_bytes, note_on, render, code_bytes;
    uint32_t pool_offset, pool_entries;
    uint32_t defaults[PEER_VOICE_DEFAULTS];
    uint16_t range_min[PEER_AUDIO_VOICE_RANGES], range_max[PEER_AUDIO_VOICE_RANGES];
} VoiceSpec;

static VoiceSpec good_spec(void)
{
    VoiceSpec s = {.contract = DK_MACHINE_V1 | DK_MACHINE_GATE,
                   .n_params = 4,
                   .voices = PEER_AUDIO_TRACKS,
                   .state_bytes = sizeof(voice_state),
                   .clear_bytes = offsetof(voice_state, pool),
                   .note_on = NOTE_ON_AT,
                   .render = RENDER_AT,
                   .code_bytes = 4,
                   .pool_offset = offsetof(voice_state, pool),
                   .pool_entries = VOICE_POOL_ENTRIES};
    for (unsigned i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        s.range_max[i] = 0x7f00;
        s.defaults[i] = PEER_VOICE_NO_DEFAULT;
    }
    return s;
}

/* The packed voice as halfwords (payload.h): header, then `code_bytes` of filler. */
static unsigned payload(uint16_t *out, const VoiceSpec *s)
{
    uint32_t header[PEER_VOICE_WORDS] = {
        [PEER_VOICE_W_MAGIC] = PEER_VOICE_MAGIC,
        [PEER_VOICE_W_ABI] = PEER_VOICE_ABI,
        [PEER_VOICE_W_DEVICE] = 3,
        [PEER_VOICE_W_MACHINE_KEY] = 0x1200,
        [PEER_VOICE_W_NOTE_ON] = s->note_on,
        [PEER_VOICE_W_RENDER] = s->render,
        [PEER_VOICE_W_CONTRACT] = s->contract,
        [PEER_VOICE_W_N_PARAMS] = s->n_params,
        [PEER_VOICE_W_VOICES] = s->voices,
        [PEER_VOICE_W_STATE_BYTES] = s->state_bytes,
        [PEER_VOICE_W_STATE_CLEAR_BYTES] = s->clear_bytes,
        [PEER_VOICE_W_CODE_BYTES] = s->code_bytes,
        [PEER_VOICE_W_POOL_OFFSET] = s->pool_offset,
        [PEER_VOICE_W_POOL_ENTRIES] = s->pool_entries,
    };
    for (unsigned i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        header[PEER_VOICE_W_DEFAULT + i] = s->defaults[i];
    for (unsigned i = 0; i < PEER_VOICE_WORDS; ++i) {
        out[2 * i] = (uint16_t)(header[i] >> 16);
        out[2 * i + 1] = (uint16_t)header[i];
    }
    unsigned words = PEER_VOICE_HEADER_BYTES / 2;
    for (unsigned i = 0; i < s->code_bytes / 2; ++i)
        out[words + i] = 0x4e71;
    return words + s->code_bytes / 2;
}

static unsigned generation_counter;

/* The machine type (the frame's type byte) that selects the voice of slot `type`, and the `offset` of an INSTALL for it. */
enum { KIT_BASE = 64 };
static unsigned kit_of(unsigned type)
{
    return KIT_BASE + type - 1;
}
static unsigned install_at(unsigned type, unsigned offset)
{
    return offset | kit_of(type) << 8;
}

static int32_t stage(unsigned type, unsigned generation, const uint16_t *words, unsigned count)
{
    for (unsigned offset = 0; offset < count;) {
        unsigned n = count - offset;
        if (n > PEER_AUDIO_CHUNK_FRAMES)
            n = PEER_AUDIO_CHUNK_FRAMES;
        for (unsigned i = 0; i < n; ++i)
            wire.pcm[i] = (int16_t)words[offset + i];
        int32_t result = send(PEER_AUDIO_VOICE_WRITE, type, generation, offset, n);
        if (result != PEER_AUDIO_OK)
            return result;
        offset += n;
    }
    return PEER_AUDIO_OK;
}

static void ranges_in_pcm(const VoiceSpec *s)
{
    for (unsigned i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        wire.pcm[i] = (int16_t)s->range_min[i];
        wire.pcm[PEER_AUDIO_VOICE_RANGES + i] = (int16_t)s->range_max[i];
    }
}

/* The `offset` of the INSTALL command: 1 when the owner of the pool installs again and adopts the pool a retire kept. */
static unsigned install_offset;

static int32_t install_words(unsigned type, const VoiceSpec *s, const uint16_t *words,
                             unsigned count)
{
    unsigned generation = ++generation_counter;
    assert(stage(type, generation, words, count) == PEER_AUDIO_OK);
    ranges_in_pcm(s);
    return send(PEER_AUDIO_VOICE_INSTALL, type, generation, install_at(type, install_offset),
                count);
}

static int32_t install(unsigned type, const VoiceSpec *s)
{
    static uint16_t words[(PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2 + 8];
    unsigned count = payload(words, s);
    return install_words(type, s, words, count);
}

/* The track's machine type, as MAIN's frame carries it: the slot's machine type, or 0 for the stock machine. */
static void bind(unsigned track, unsigned type)
{
    stock.voice[track].word[0] = (uint16_t)((type ? kit_of(type) : 0) << 8);
}

static int32_t *lane(unsigned track)
{
    return audio + track * PEER_AUDIO_BLOCK_FRAMES;
}

static void expect_lane(unsigned track, int32_t value)
{
    for (unsigned i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i)
        assert(lane(track)[i] == value);
}

/* One track with the fixture voice at default knobs: TUNE at rest, parameter 0 at 0x4000 (shift 4). */
static void one_voice(unsigned track)
{
    reset();
    VoiceSpec spec = good_spec();
    assert(install(1, &spec) == PEER_AUDIO_OK);
    bind(track, 1);
    stock.voice[track].word[1] = PA_TUNE_CENTER;
    stock.voice[track].word[2] = 0x4000; /* parameter 0 */
    stock.note[track] = 60 << 16;
    stock.velocity[track] = 100 << 8;
}

static void start_frame(unsigned track)
{
    stock.start = (uint8_t)(1u << track);
    stock_frame();
    stock.start = 0;
}

static void test_install_and_refusals(void)
{
    reset();
    VoiceSpec spec = good_spec();
    assert(wire.voice_types == 0);
    assert(install(1, &spec) == PEER_AUDIO_OK);
    assert(wire.voice_types == 1);
    assert(state.voices.type[0].active && state.voices.type[0].voices == PEER_AUDIO_TRACKS);
    assert(state.voices.type[0].range_max[7] == 0x7f00 && state.voices.type[0].range_min[0] == 0);
    wire.pcm[0] = 1;
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 1, install_at(1, 0), 26) == PEER_AUDIO_IN_USE);
    assert(send(PEER_AUDIO_VOICE_WRITE, 1, 99, 0, 1) == PEER_AUDIO_IN_USE);

    /* the machine type that selects the voice: required, one byte, in one slot only; the bind command (12) is gone */
    assert(send(12, 1, 0, 0, PEER_AUDIO_TRACKS - 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_INSTALL, 2, 0, 0, 0) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_INSTALL, 2, 0, 0x2 | kit_of(2) << 8, 0) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_INSTALL, 2, 0, kit_of(1) << 8, 0) == PEER_AUDIO_INVALID);
    assert(wire.voice_types == 1);

    /* a track plays the voice of its machine type, and the stock machine again when the type changes back */
    bind(PEER_AUDIO_TRACKS - 1, 1);
    stock_frame();
    assert(state.voices.bound[PEER_AUDIO_TRACKS - 1] == 1);
    bind(PEER_AUDIO_TRACKS - 1, 0);
    stock_frame();
    assert(state.voices.bound[PEER_AUDIO_TRACKS - 1] == 0);

    /* the header is checked: each broken variant leaves the type free */
    static uint16_t words[(PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2 + 8];
    for (unsigned variant = 0; variant < 22; ++variant) {
        VoiceSpec s = good_spec();
        switch (variant) {
        case 0:
            s.note_on = s.code_bytes;
            break;
        case 1:
            s.render = 3;
            break;
        case 2:
            s.note_on = 1;
            break;
        case 3:
            s.contract |= DK_MACHINE_STEREO;
            break;
        case 4:
            s.contract |= 0x4000;
            break;
        case 5:
            s.contract = 2;
            break;
        case 6:
            s.n_params = DK_MAX_PARAMS + 1;
            break;
        case 7:
            s.voices = 0;
            break;
        case 8:
            s.voices = PEER_AUDIO_TRACKS + 1;
            break;
        case 9:
            s.state_bytes = 30;
            s.clear_bytes = 4;
            break;
        case 10:
            s.state_bytes = PEER_VOICE_STATE_CAPACITY + 4;
            s.clear_bytes = 4;
            break;
        case 11:
            s.voices = 8;
            s.state_bytes = PEER_VOICE_STATE_CAPACITY / 8 + 4;
            s.clear_bytes = 4;
            break;
        case 12:
            s.clear_bytes = s.state_bytes + 4;
            break;
        case 13:
            s.range_min[3] = 5;
            s.range_max[3] = 4;
            break;
        case 14:
            s.code_bytes = 0;
            break;
        case 15:
            s.code_bytes = 5;
            break;
        case 16:
            s.code_bytes = PA_VOICE_CODE_BYTES + 2;
            break;
        case 18: /* the pool table inside the bytes that note_on clears */
            s.pool_offset = s.clear_bytes - 4;
            break;
        case 19: /* an unaligned table */
            s.pool_offset += 2;
            break;
        case 20: /* more entries than the host keeps, and than the state holds */
            s.pool_entries = PEER_AUDIO_POOL_ENTRIES + 1;
            break;
        case 21: /* an offset without entries */
            s.pool_entries = 0;
            break;
        default:
            break;
        }
        unsigned count = payload(words, &s);
        if (variant == 16)
            count = (PEER_VOICE_HEADER_BYTES + 6) / 2; /* the staged words say 4 bytes of code */
        if (variant == 17) {
            words[0] ^= 1; /* magic */
        }
        if (variant == 14)
            count = PEER_VOICE_HEADER_BYTES / 2;
        reset();
        assert(install_words(2, &s, words, count) == PEER_AUDIO_INVALID);
        assert(wire.voice_types == 0 && !state.voices.type[1].active);
    }
    /* The ABI word. */
    {
        VoiceSpec s = good_spec();
        unsigned count = payload(words, &s);
        words[3] = PEER_VOICE_ABI + 1;
        reset();
        assert(install_words(1, &s, words, count) == PEER_AUDIO_INVALID);
    }
    /* A mismatch between the staged payload and the install request. */
    {
        VoiceSpec s = good_spec();
        unsigned count = payload(words, &s);
        reset();
        assert(stage(1, 7, words, count) == PEER_AUDIO_OK);
        ranges_in_pcm(&s);
        assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 8, install_at(1, 0), count) == PEER_AUDIO_INVALID);
        assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 7, install_at(1, 0), count - 1) ==
               PEER_AUDIO_INVALID);
        assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 7, install_at(1, 0), count) == PEER_AUDIO_OK);
    }

    /* Chunks of a payload follow each other; a type's arena holds what was sent. */
    reset();
    spec = good_spec();
    spec.code_bytes = 1000;
    unsigned count = payload(words, &spec);
    assert(count > PEER_AUDIO_CHUNK_FRAMES * 2);
    assert(stage(2, 5, words, count) == PEER_AUDIO_OK);
    assert(memcmp(arena + PA_VOICE_STRIDE, words, count * 2) == 0);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 5, count + 1, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 5, 3, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 6, count, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 0, 0, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 5, 0, PEER_AUDIO_CHUNK_FRAMES + 1) ==
           PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_WRITE, 2, 5, (PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2,
                1) == PEER_AUDIO_INVALID);
    ranges_in_pcm(&spec);
    assert(send(PEER_AUDIO_VOICE_INSTALL, 2, 5, install_at(2, 0), count) == PEER_AUDIO_OK);
    assert(wire.voice_types == 2);

    /* Retire frees the type, also when it was never installed. */
    assert(send(PEER_AUDIO_VOICE_RETIRE, 0, 0, 0, 0) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_RETIRE, PEER_AUDIO_VOICE_TYPES + 1, 0, 0, 0) ==
           PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 3, 0, 0, 0) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 2, 0, 0, 0) == PEER_AUDIO_OK);
    assert(wire.voice_types == 0);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 2, 0, 0, 0) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_WRITE + 100, 1, 1, 0, 1) == PEER_AUDIO_INVALID);
}

static void test_silent_type_reserves_parks_and_is_taken_over(void)
{
    const unsigned track = 1;
    one_voice(track);
    /* Park the installed type in place: retire, then the silent install (no code, count 0). */
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    wire.pcm[0] = 0;
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 1, install_at(1, 0), 0) == PEER_AUDIO_OK);
    assert(wire.voice_types == 1 && state.voices.type[0].active && state.voices.type[0].silent);
    assert(state.voices.type[0].voices == PEER_AUDIO_TRACKS);
    /* A silent type is installed: it is in use until retired, and every track can bind it. */
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 1, install_at(1, 0), 0) == PEER_AUDIO_IN_USE);
    bind(track, 1);
    bind(PEER_AUDIO_TRACKS - 1, 1);
    uint32_t renders = calls_render, notes = calls_note_on;
    start_frame(track);
    stock_frame();
    assert(calls_render == renders && calls_note_on == notes); /* the voice is never called */
    expect_lane(track, 0);                                     /* the stock machine is replaced */
    assert(state.voices.voice[track].running == 0);
    assert(wire.voice_starts == 0);

    /* A voice takes the type over after a retire; the bound track keeps its bind to the type. */
    VoiceSpec spec = good_spec();
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(wire.voice_types == 0 && !state.voices.type[0].silent);
    assert(install(1, &spec) == PEER_AUDIO_OK && !state.voices.type[0].silent);
    bind(track, 1);
    stock.voice[track].word[1] = PA_TUNE_CENTER;
    stock.note[track] = 60 << 16;
    stock.velocity[track] = 100 << 8;
    start_frame(track);
    assert(calls_note_on == notes + 1 && wire.voice_starts == 1);
}

static void test_start_release_and_kill(void)
{
    const unsigned track = 2;
    const int32_t level = 100 * (1 << 19); /* 100 / 2^(8 + 4), as Q31 */
    one_voice(track);

    /* Without a start nothing plays, and the bound lane is the voice's alone. */
    stock_frame();
    expect_lane(track, 0);
    assert(lane(track - 1)[0] == STOCK_MARK && lane(track + 1)[31] == STOCK_MARK);
    assert(calls_note_on == 0 && calls_render == 0 && wire.voice_starts == 0);

    start_frame(track);
    assert(calls_note_on == 1 && calls_render == 1 && wire.voice_starts == 1);
    assert(seen_track == (int32_t)track && seen_gate == 1);
    assert(lane(track)[0] == level && lane(track)[13] == level);
    assert(lane(track)[14] == -level && lane(track)[27] == -level && lane(track)[28] == level);
    assert(lane(0)[0] == STOCK_MARK && lane(7)[0] == STOCK_MARK);
    assert(state.voices.voice[track].running);

    /* The state continues from block to block: 4 samples of the third half period were written. */
    stock_frame();
    assert(calls_note_on == 1 && calls_render == 2 && wire.voice_starts == 1);
    assert(lane(track)[9] == level && lane(track)[10] == -level);

    /* A release lowers the gate: the voice writes silence and ends. */
    stock.release = 1u << track;
    stock_frame();
    stock.release = 0;
    assert(seen_gate == 0 && state.voices.voice[track].running == 0);
    expect_lane(track, 0);
    stock_frame();
    assert(calls_render == 3);
    expect_lane(track, 0);

    /* A start and a release of one frame play the new note. */
    stock.release = 1u << track;
    start_frame(track);
    stock.release = 0;
    assert(seen_gate == 1 && lane(track)[0] == level && state.voices.voice[track].running);
    assert(wire.voice_starts == 2);

    /* A kill ends the voice at once, with no gate and no further render. */
    uint32_t renders = calls_render;
    stock.kill = 1u << track;
    stock_frame();
    stock.kill = 0;
    assert(calls_render == renders && state.voices.voice[track].running == 0);
    expect_lane(track, 0);
    stock_frame();
    assert(calls_render == renders);

    /* A voice that returns DK_DONE with its gate up is not needed: only the release ends it here. */
    start_frame(track);
    assert(wire.voice_starts == 3 && state.voices.voice[track].running);

    /* Another track bound to the stock machine keeps the stock lane. */
    bind(track, 0);
    stock_frame();
    expect_lane(track, STOCK_MARK);
    assert(state.voices.voice[track].running == 0);
}

static void start_with_words(unsigned track)
{
    start_frame(track);
    assert(calls_note_on > 0);
}

static void test_params(void)
{
    const unsigned track = 1;
    reset();
    VoiceSpec spec = good_spec();
    for (unsigned i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        spec.range_min[i] = 0x100;
        spec.range_max[i] = 0x7000;
    }
    assert(install(1, &spec) == PEER_AUDIO_OK);
    bind(track, 1);
    PeerVoiceWords *w = &stock.voice[track];
    w->word[0] = (uint16_t)(kit_of(1) << 8); /* the machine type selects the voice */
    w->word[1] = 0x1111;
    w->word[2] = 0x2222;
    w->word[3] = 0x3333;
    w->word[4] = 0x4444;
    w->word[5] = 0x5555;
    w->word[6] = 0x6666;
    w->word[7] = 1; /* the gate is no knob */
    w->word[8] = 0x0888;
    w->word[9] = 0x0999;
    stock.note[track] = 60 << 16;
    stock.velocity[track] = 100 << 8;

    /* TUNE (word 1) is the tune slot, no parameter. Parameter n is the knob word that
     * [modules.frame] gives knob position 1 + n: words 2, 3, 4, 5, 6, 8, 9 (table indices 19 ..
     * 23, 25, 26); word 5 comes back as 0x7f00 minus the word. The eighth parameter has no knob. */
    start_with_words(track);
    static const int32_t plain[DK_MAX_PARAMS] = {0x2222, 0x3333, 0x4444, 0x7f00 - 0x5555,
                                                 0x6666, 0x0888, 0x0999, 0x100};
    assert(memcmp(seen_params, plain, sizeof(plain)) == 0);

    /* The declared range clamps, after the inversion. */
    w->word[6] = 0xffff;
    w->word[8] = 0;
    w->word[5] = 0xffff; /* 0x7f00 - 0xffff is below zero */
    w->word[2] = 0x0010;
    start_with_words(track);
    assert(seen_params[4] == 0x7000 && seen_params[5] == 0x100 && seen_params[3] == 0x100 &&
           seen_params[0] == 0x100);
    w->word[5] = 0;
    start_with_words(track);
    assert(seen_params[3] == 0x7000);
    /* The render call sees the same words. */
    memset(seen_params, 0, sizeof(seen_params));
    stock_frame();
    assert(seen_params[4] == 0x7000 && seen_params[5] == 0x100);

    /* The TUNE word reaches the pitch and no parameter. */
    w->word[1] = PA_TUNE_CENTER + 0x80;
    start_with_words(track);
    assert(seen_pitch == 0x3c00 + 0x80 && seen_params[0] == 0x100);
}

/* A default is a value a knob word holds, and only a parameter of the machine has one. */
static void test_defaults_are_checked_at_install(void)
{
    VoiceSpec spec = good_spec();
    reset();
    spec.defaults[0] = 0x10000;
    assert(install(1, &spec) == PEER_AUDIO_INVALID);
    spec = good_spec();
    spec.defaults[spec.n_params] = 0; /* past the parameters */
    assert(install(1, &spec) == PEER_AUDIO_INVALID);
    spec = good_spec();
    spec.defaults[spec.n_params - 1] = 0xffff;
    assert(install(1, &spec) == PEER_AUDIO_OK);
}

static void test_bind_is_bounded_by_the_voices_of_the_type(void)
{
    reset();
    VoiceSpec spec = good_spec();
    spec.voices = 2;
    assert(install(1, &spec) == PEER_AUDIO_OK);
    uint8_t before[sizeof(arena)];
    memcpy(before, arena, sizeof(arena));
    for (unsigned track = 0; track < PEER_AUDIO_TRACKS; ++track)
        bind(track, 1);
    stock_frame();
    /* the type has two voices: the other tracks play silence */
    assert(state.voices.bound[0] == 1 && state.voices.bound[1] == 1);
    for (unsigned track = 2; track < PEER_AUDIO_TRACKS; ++track) {
        assert(state.voices.bound[track] == PEER_VOICE_MUTE);
        expect_lane(track, 0);
    }
    /* Running the two voices writes nothing outside the slot of the type. */
    stock.note[1] = 60 << 16;
    stock.velocity[1] = 100 << 8;
    start_frame(1);
    assert(state.voices.voice[1].running);
    const size_t slot_end = PA_VOICE_STRIDE;
    assert(memcmp(before + slot_end, arena + slot_end, sizeof(arena) - slot_end) == 0);
    /* A track can still return to the stock machine. */
    bind(2, 0);
    stock_frame();
    expect_lane(2, STOCK_MARK);
}

/* Two tracks with two machine types each play their own voice; the stock tracks keep their lanes. The second voice's range clamps parameter 0 lower, so its level tells the voices apart. */
static void test_each_track_plays_the_voice_of_its_machine_type(void)
{
    const int32_t level_a = 100 * (1 << 19); /* shift 4 */
    const int32_t level_b =
        100 * (1 << 21); /* shift 2: the range of the second type ends at 0x2fff */
    reset();
    VoiceSpec a = good_spec();
    VoiceSpec b = good_spec();
    b.range_max[0] = 0x2fff;
    assert(install(1, &a) == PEER_AUDIO_OK);
    assert(install(2, &b) == PEER_AUDIO_OK);
    const unsigned track_a = 2, track_b = 5;
    for (unsigned track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        stock.voice[track].word[1] = PA_TUNE_CENTER;
        stock.voice[track].word[2] = 0x4000;
        stock.note[track] = 60 << 16;
        stock.velocity[track] = 100 << 8;
    }
    bind(track_a, 1);
    bind(track_b, 2);
    stock.start = (uint8_t)(1u << track_a | 1u << track_b);
    stock_frame();
    stock.start = 0;
    assert(lane(track_a)[0] == level_a && lane(track_b)[0] == level_b);
    assert(lane(0)[0] == STOCK_MARK && lane(3)[0] == STOCK_MARK && lane(7)[0] == STOCK_MARK);
    assert(calls_note_on == 2 && wire.voice_starts == 2);

    /* One type per track at a time: switching a running track to the other type resets its voice and the new type's voice plays from its next start. */
    bind(track_a, 2);
    stock_frame();
    assert(state.voices.bound[track_a] == 2 && !state.voices.voice[track_a].running);
    expect_lane(track_a, 0);
    start_frame(track_a);
    assert(lane(track_a)[0] == level_b);

    /* stock -> run-time -> stock */
    const unsigned track_c = 6;
    stock_frame();
    expect_lane(track_c, STOCK_MARK);
    bind(track_c, 1);
    start_frame(track_c);
    assert(lane(track_c)[0] == level_a && state.voices.voice[track_c].running);
    bind(track_c, 0);
    stock_frame();
    expect_lane(track_c, STOCK_MARK);
    assert(!state.voices.voice[track_c].running);

    /* The voice of a type that is retired is gone: its tracks are silent, the other type plays on. A same-owner install that adopts the pool brings the voice back. */
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    bind(track_c, 1);
    stock_frame();
    expect_lane(track_c, 0);
    assert(lane(track_b)[0] == level_b || lane(track_b)[0] == -level_b);
    install_offset = 1;
    assert(install(1, &a) == PEER_AUDIO_OK);
    install_offset = 0;
    start_frame(track_c);
    assert(lane(track_c)[0] == level_a && state.voices.bound[track_c] == 1);
}

static void test_pitch_and_velocity(void)
{
    const unsigned track = 5;
    one_voice(track);
    stock.note[track] = (64 << 16) | 0x8000;
    stock.voice[track].word[1] = PA_TUNE_CENTER + 0x80;
    start_frame(track);
    /* semitones << 8: 64.5 and TUNE of 128/256 semitone */
    assert(seen_pitch == 0x4080 + 0x80 && seen_velocity == 100 << 8);
    stock.voice[track].word[1] = PA_TUNE_CENTER - 0x100;
    start_frame(track);
    assert(seen_pitch == 0x4080 - 0x100);
    stock.voice[track].word[1] = PA_TUNE_CENTER;
    stock.note[track] =
        0xffff0000u; /* above note 127: the frame clamps it as the stock peer does */
    stock.velocity[track] = 0xffff;
    start_frame(track);
    assert(seen_pitch == 127 << 8 && seen_velocity == 127 << 8);
    stock.note[track] = 0;
    stock.velocity[track] = 0;
    start_frame(track);
    assert(seen_pitch == 0 && seen_velocity == 0);
    /* Each frame carries the smoothed note: render sees a glide. */
    stock.note[track] = 70 << 16;
    stock_frame();
    assert(seen_pitch == 70 << 8);
}

static void test_guard(void)
{
    const unsigned track = 0;
    one_voice(track);
    stock.voice[track].word[3] = VOICE_FAULT_RENDER + 0x100; /* parameter 1 (word 3) */

    /* A block above the level bound is zeroed and ends the voice; the eighth fault in the
     * window silences the type. */
    for (unsigned fault = 1; fault <= PEER_VOICE_FAULT_LIMIT; ++fault) {
        start_frame(track);
        expect_lane(track, 0);
        assert(state.voices.voice[track].running == 0);
        assert(stats.type[0].faults == fault);
        assert(wire.voice_starts == fault);
        assert(state.voices.type[0].disabled == (fault == PEER_VOICE_FAULT_LIMIT));
    }
    assert(stats.disabled == 1);
    start_frame(track);
    assert(wire.voice_starts == PEER_VOICE_FAULT_LIMIT && stats.type[0].faults == 8);
    expect_lane(track, 0);

    /* Another type is not affected, and a new install brings the type back. */
    VoiceSpec spec = good_spec();
    assert(install(2, &spec) == PEER_AUDIO_OK);
    bind(1, 2);
    stock.voice[1].word[1] = PA_TUNE_CENTER;
    stock.voice[1].word[2] = 0x4000;
    stock.note[1] = 60 << 16;
    stock.velocity[1] = 100 << 8;
    start_frame(1);
    assert(lane(1)[0] == 100 * (1 << 19));
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(stats.disabled == 0 && stats.type[0].faults == 0);
    assert(install(1, &spec) == PEER_AUDIO_OK);
    bind(track, 1);
    stock.voice[track].word[3] = 0x1000;
    start_frame(track);
    assert(lane(track)[0] == 100 * (1 << 19) && !state.voices.type[0].disabled);

    /* A failed note_on counts as a fault and starts no render. */
    bind(1, 0);
    stock.voice[track].word[4] = VOICE_FAULT_NOTE_ON + 0x100; /* parameter 2 (word 4) */
    uint32_t renders = calls_render;
    start_frame(track);
    assert(calls_render == renders && state.voices.voice[track].running == 0);
    expect_lane(track, 0);
    assert(stats.type[0].faults == 1);

    /* Faults that are further apart than the window do not add up. */
    reset();
    spec = good_spec();
    assert(install(1, &spec) == PEER_AUDIO_OK);
    bind(track, 1);
    stock.voice[track].word[1] = PA_TUNE_CENTER;
    stock.voice[track].word[3] = VOICE_FAULT_RENDER + 0x100;
    for (unsigned i = 0; i < PEER_VOICE_FAULT_LIMIT - 1; ++i)
        start_frame(track);
    assert(stats.type[0].faults == PEER_VOICE_FAULT_LIMIT - 1 && !state.voices.type[0].disabled);
    for (unsigned i = 0; i <= PEER_VOICE_FAULT_WINDOW; ++i)
        stock_frame();
    for (unsigned i = 0; i < PEER_VOICE_FAULT_LIMIT - 1; ++i) {
        start_frame(track);
        assert(!state.voices.type[0].disabled);
    }
    start_frame(track);
    assert(state.voices.type[0].disabled && stats.type[0].faults == 2 * PEER_VOICE_FAULT_LIMIT - 1);
}

static void test_counters(void)
{
    const unsigned track = 0;
    one_voice(track);
    bind(1, 1);
    stock.voice[1] = stock.voice[0];
    stock.note[1] = stock.note[0];
    stock.velocity[1] = stock.velocity[0];

    /* Off: no timer read and no counter changes. A null timer would fault the host. */
    timer_in_use = 0;
    start_frame(track);
    stock_frame();
    assert(calls_note_on == 1 && calls_render == 2);
    assert(stats.frames == 0 && stats.type[0].calls == 0 && stats.type[0].sum == 0);
    stock.kill = 3; /* no voice runs when the counters start */
    timer_in_use = 0;
    stock_frame();
    stock.kill = 0;
    timer_in_use = &timer;

    assert(send(PEER_AUDIO_VOICE_COUNT, 0, 0, 0, 2) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_VOICE_COUNT, 0, 0, 105, 1) == PEER_AUDIO_OK);
    assert(state.voices.counting && stats.type[0].calls == 0);
    uint32_t frames = stats.frames;
    start_frame(track);
    assert(stats.frames == frames + 1);
    assert(stats.type[0].calls == 2 && stats.type[0].sum == TIMED_NOTE_ON + TIMED_RENDER);
    assert(stats.type[0].max_call == TIMED_RENDER);
    assert(stats.type[0].max_block == TIMED_NOTE_ON + TIMED_RENDER);
    assert(stats.type[0].overruns == 1 && stats.type[0].faults == 0);
    stock_frame();
    assert(stats.type[0].calls == 3 && stats.type[0].sum == TIMED_NOTE_ON + 2 * TIMED_RENDER);
    assert(stats.type[0].max_block == TIMED_NOTE_ON + TIMED_RENDER && stats.type[0].overruns == 1);
    assert(stats.type[1].calls == 0);

    /* Two voices of a type in one frame add up to the block. */
    stock.start = 3;
    stock_frame();
    stock.start = 0;
    assert(stats.type[0].max_block == 2 * (TIMED_NOTE_ON + TIMED_RENDER) &&
           stats.type[0].overruns == 2);

    /* Stopping freezes the counters; starting again clears them. */
    assert(send(PEER_AUDIO_VOICE_COUNT, 0, 0, 0, 0) == PEER_AUDIO_OK);
    uint32_t calls = stats.type[0].calls;
    timer_in_use = 0;
    stock_frame();
    assert(stats.type[0].calls == calls);
    stock.kill = 3;
    stock_frame();
    stock.kill = 0;
    timer_in_use = &timer;
    assert(send(PEER_AUDIO_VOICE_COUNT, 0, 0, 0, 1) == PEER_AUDIO_OK);
    assert(stats.type[0].calls == 0 && stats.type[0].sum == 0 && stats.type[0].max_block == 0);

    /* Faults count with the counters off, and retire clears them. */
    assert(send(PEER_AUDIO_VOICE_COUNT, 0, 0, 0, 0) == PEER_AUDIO_OK);
    stock.voice[track].word[3] = VOICE_FAULT_RENDER + 0x100;
    timer_in_use = 0;
    start_frame(track);
    assert(stats.type[0].faults == 1);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(stats.type[0].faults == 0);
}

static void test_retire_returns_tracks_to_the_stock_machine(void)
{
    const unsigned track = 5;
    one_voice(track);
    bind(6, 1);
    stock_frame();
    expect_lane(track, 0);
    assert(lane(4)[0] == STOCK_MARK);
    start_frame(track);
    assert(state.voices.voice[track].running);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(wire.voice_types == 0 && state.voices.bound[track] == PEER_VOICE_MUTE &&
           !state.voices.voice[track].running);
    /* the tracks still carry the machine type of the retired voice: silence, not the stock machine, until the type changes */
    stock_frame();
    expect_lane(track, 0);
    expect_lane(6, 0);
    assert(lane(4)[0] == STOCK_MARK);
    bind(track, 0);
    bind(6, 0);
    stock_frame();
    expect_lane(track, STOCK_MARK);
    expect_lane(6, STOCK_MARK);
    /* A stock track is not touched even with a voice running on another. */
    VoiceSpec spec = good_spec();
    assert(install(1, &spec) == PEER_AUDIO_OK);
    bind(track, 1);
    stock_frame();
    expect_lane(track, 0);
    expect_lane(6, STOCK_MARK);
}

/* A track whose machine type is one of the run-time types plays silence while no voice is installed for it, and the stock machine again when its type is a stock one: the
 * stock machine has no code for a run-time type. */
static void test_an_unbound_run_time_type_plays_silence(void)
{
    reset();
    stock.voice[3].word[0] = (uint16_t)(PA_DYN_TYPE_FIRST << 8);
    stock.voice[4].word[0] = (uint16_t)(PA_DYN_TYPE_LAST << 8);
    stock.voice[5].word[0] = (uint16_t)((PA_DYN_TYPE_LAST + 1) << 8);
    stock.voice[6].word[0] = (uint16_t)((PA_DYN_TYPE_FIRST - 1) << 8);
    stock_frame();
    expect_lane(3, 0);
    expect_lane(4, 0);
    expect_lane(5, STOCK_MARK); /* past the run-time range */
    expect_lane(6, STOCK_MARK); /* a stock type */
    assert(state.voices.bound[3] == PEER_VOICE_MUTE && state.voices.bound[4] == PEER_VOICE_MUTE);
    assert(state.voices.bound[5] == 0 && state.voices.bound[6] == 0);
    bind(3, 0);
    stock_frame();
    expect_lane(3, STOCK_MARK);
}

/* An install carries the machine type of its tracks (the offset's kit byte): a stock type is never muted by it, a run-time type is once its voice is retired. */
static void test_only_a_run_time_kit_mutes_after_a_retire(void)
{
    const unsigned stock_kit = PA_DYN_TYPE_FIRST - 1;
    reset();
    VoiceSpec spec = good_spec();
    static uint16_t words[(PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2 + 8];
    unsigned count = payload(words, &spec);
    unsigned generation = ++generation_counter;
    assert(stage(1, generation, words, count) == PEER_AUDIO_OK);
    ranges_in_pcm(&spec);
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, generation, stock_kit << 8, count) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    stock.voice[2].word[0] = (uint16_t)(stock_kit << 8);
    stock_frame();
    expect_lane(2, STOCK_MARK);
    assert(state.voices.bound[2] == 0);
    /* a run-time kit does mute */
    assert(install(1, &spec) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    bind(3, 1);
    stock_frame();
    expect_lane(3, 0);
    assert(state.voices.bound[3] == PEER_VOICE_MUTE);
}

static void test_transport(void)
{
    const PeerAudioInfo *peer = &peer_audio_info;
    uint8_t bytes[] = {0x80, 0, 0x7f, 0xff};
    PeerAudioRequest write = {.command = PEER_AUDIO_WRITE_RENDERER, .generation = 1, .count = 2};
    uint32_t ticket = 0, second = 0;

    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == DK_E_BUSY);
    wire.version = PEER_AUDIO_V7 - 1;
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == DK_E_CONTRACT);
    frame();
    assert(peer->submit(&write, bytes, sizeof(bytes) - 1, &ticket) == DK_E_FORMAT);
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == 0);
    memset(bytes, 0, sizeof(bytes));
    assert(peer->poll(ticket + 1) == DK_E_NOT_FOUND);
    assert(peer->poll(ticket) == PEER_AUDIO_PENDING);
    frame();
    assert(slots[0][0] == 0x8000 && slots[0][1] == 0x7fff);
    assert(peer->poll(ticket) == PEER_AUDIO_OK);
    assert(peer->poll(ticket) == DK_E_NOT_FOUND);

    uint8_t more[] = {0, 1, 0, 2};
    PeerAudioRequest next = {
        .command = PEER_AUDIO_WRITE_RENDERER, .generation = 1, .offset = 2, .count = 2};
    assert(peer->submit(&next, more, sizeof(more), &second) == 0 && second != ticket);
    frame();
    assert(peer->poll(ticket) == DK_E_NOT_FOUND);
    assert(peer->poll(second) == PEER_AUDIO_OK);
    assert(slots[0][2] == 1 && slots[0][3] == 2);

    /* the ticket numbers wrap past zero; a refused chunk is heard in the poll */
    PeerAudioRequest stale = {
        .command = PEER_AUDIO_WRITE_RENDERER, .generation = 1, .offset = 7, .count = 2};
    wire.request = wire.response = UINT32_MAX;
    assert(peer->submit(&stale, more, sizeof(more), &ticket) == 0 && ticket == 1);
    frame();
    assert(peer->poll(ticket) == DK_E_FORMAT);
}

static void test_abandoned_reply_does_not_wedge_the_mailbox(void)
{
    const PeerAudioInfo *peer = &peer_audio_info;
    PeerAudioRequest request = {.command = PEER_AUDIO_VOICE_COUNT};
    uint32_t first = 0, next = 0;

    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
    assert(peer->submit(&request, NULL, 0, &first) == 0);
    peer->abandon(first);
    assert(peer->submit(&request, NULL, 0, &next) == DK_E_BUSY);
    assert(wire.request == first && wire.response != first);
    frame();
    assert(wire.response == first);
    assert(peer->submit(&request, NULL, 0, &next) == 0 && next != first);
    peer->abandon(first);
    frame();
    assert(peer->poll(next) == 0);
}

/* The sample pool (peer/pool.h). */
_Static_assert(sizeof(pcm) == PEER_AUDIO_HEAP_BYTES, "the heap is the PCM memory of the test");

static int32_t pool_send(unsigned op, unsigned type, unsigned index, unsigned generation,
                         unsigned offset, unsigned count)
{
    return send(op, type << 16 | index, generation, offset, count);
}

/* The token of a reserve that the peer accepted. */
static uint32_t pool_reserve(unsigned type, unsigned index, unsigned frames)
{
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, type, index, 44100, 0, frames) == PEER_AUDIO_OK);
    assert(wire.generation != 0);
    return wire.generation;
}

static int32_t pool_write(unsigned type, unsigned index, uint32_t token, unsigned offset,
                          unsigned count, int16_t first)
{
    for (unsigned i = 0; i < count; ++i)
        wire.pcm[i] = (int16_t)(first + (int)i);
    return pool_send(PEER_AUDIO_POOL_WRITE, type, index, token, offset, count);
}

/* The pool record of `index` in the state of voice `track` of `type`. */
static volatile dk_sample_pool_entry *pool_record(unsigned type, unsigned track, unsigned index)
{
    const PeerVoiceType *t = &state.voices.type[type - 1];
    return (volatile dk_sample_pool_entry *)(arena + (type - 1) * PA_VOICE_STRIDE +
                                             PEER_VOICE_STATE_OFFSET + track * t->state_bytes +
                                             t->pool_offset) +
           index;
}

static voice_state *voice_of(unsigned type, unsigned track)
{
    return (voice_state *)(arena + (type - 1) * PA_VOICE_STRIDE + PEER_VOICE_STATE_OFFSET +
                           track * state.voices.type[type - 1].state_bytes);
}

static void pool_install(unsigned type)
{
    VoiceSpec spec = good_spec();
    assert(install(type, &spec) == PEER_AUDIO_OK);
}

/* An owner that does not poll blocks nobody: the next submit keeps the answer of its answered command. */
static void test_an_unpolled_answer_does_not_hold_the_mailbox(void)
{
    const PeerAudioInfo *peer = &peer_audio_info;
    PeerAudioRequest request = {.command = PEER_AUDIO_VOICE_COUNT};
    PeerAudioRequest reserve = {
        .command = PEER_AUDIO_POOL_RESERVE, .bank = 1u << 16, .generation = 44100, .count = 10};
    uint32_t first = 0, second = 0, third = 0;

    reset();
    /* the peer has not answered: the mailbox is held */
    assert(peer->submit(&request, NULL, 0, &first) == 0);
    assert(peer->submit(&request, NULL, 0, &second) == DK_E_BUSY);
    frame();
    /* answered, never polled: the next submit goes through */
    assert(peer->submit(&request, NULL, 0, &second) == 0 && second != first);
    frame();
    /* the first owner comes back and gets its answer, once */
    assert(peer->poll(first) == PEER_AUDIO_OK);
    assert(peer->poll(first) == DK_E_NOT_FOUND);
    assert(peer->poll(second) == PEER_AUDIO_OK);

    /* an installed voice type with a pool: a reserve whose owner is away keeps its token and its refusal */
    pool_install(1);
    assert(peer->submit(&reserve, NULL, 0, &first) == 0);
    frame();
    uint32_t token = wire.generation;
    assert(token != 0);
    assert(peer->submit(&request, NULL, 0, &second) == 0); /* another client goes on */
    frame();
    assert(peer->submit(&request, NULL, 0, &third) ==
           0); /* and the next, the answer of `second` unpolled too */
    assert(peer->poll(first) == PEER_AUDIO_OK && peer_audio_reply_token() == token);
    assert(wire.generation == 0); /* the wire moved on; the saved token did not */
    frame();
    assert(peer->poll(second) == PEER_AUDIO_OK);
    assert(peer->poll(third) == PEER_AUDIO_OK);
    reserve.count = 1000000000u; /* the peer refuses: no room */
    assert(peer->submit(&reserve, NULL, 0, &first) == 0);
    frame();
    assert(peer->submit(&request, NULL, 0, &second) == 0);
    assert(peer->poll(first) == DK_E_NOMEM);
    frame();
    assert(peer->poll(second) == PEER_AUDIO_OK);

    /* an abandoned answer is dropped, not kept */
    assert(peer->submit(&request, NULL, 0, &first) == 0);
    frame();
    assert(peer->submit(&request, NULL, 0, &second) == 0);
    peer->abandon(first);
    assert(peer->poll(first) == DK_E_NOT_FOUND);
    frame();
    assert(peer->poll(second) == PEER_AUDIO_OK);

    /* more away owners than the table holds: the oldest answers are dropped (their polls find nothing), the newest are kept */
    uint32_t tickets[12];
    for (unsigned i = 0; i < 12; ++i) {
        assert(peer->submit(&request, NULL, 0, &tickets[i]) == 0);
        frame();
    }
    assert(peer->submit(&request, NULL, 0, &second) == 0);
    frame();
    assert(peer->poll(tickets[0]) == DK_E_NOT_FOUND);
    for (unsigned i = 4; i < 12; ++i)
        assert(peer->poll(tickets[i]) == PEER_AUDIO_OK);
    assert(peer->poll(second) == PEER_AUDIO_OK);
}

static void test_pool_lifecycle(void)
{
    reset();
    /* nothing is installed: no pool */
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
    pool_install(1);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 0, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 2, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, VOICE_POOL_ENTRIES, 44100, 0, 10) ==
           PEER_AUDIO_INVALID); /* the voice declares 4 entries, the host keeps 16 */
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 0, 0, 10) == PEER_AUDIO_INVALID);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 44100, 0, 0) == PEER_AUDIO_INVALID);
    assert(state.pool.used == 0);

    uint32_t token = pool_reserve(1, 0, 500);
    assert(token != 0 && state.pool.used == 1);
    assert(pool_record(1, 0, 0)->ready == 0);
    /* frames go in order, inside the reservation, with the token of the load */
    assert(pool_write(1, 0, token, 10, 100, 0) == PEER_AUDIO_INVALID);
    assert(pool_write(1, 0, token + 1, 0, 100, 0) == PEER_AUDIO_INVALID);
    assert(pool_write(1, 0, token, 0, 0, 0) == PEER_AUDIO_INVALID);
    assert(pool_write(1, 0, token, 0, PEER_AUDIO_CHUNK_FRAMES, 1000) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token, 0, 0) == PEER_AUDIO_INVALID);
    assert(pool_write(1, 0, token, PEER_AUDIO_CHUNK_FRAMES, PEER_AUDIO_CHUNK_FRAMES, 2000) ==
           PEER_AUDIO_OK);
    assert(pool_write(1, 0, token, 448, 53, 0) == PEER_AUDIO_INVALID); /* past the 500 frames */
    assert(pool_write(1, 0, token, 448, 52, 3000) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token + 1, 0, 0) == PEER_AUDIO_INVALID);
    assert(pool_record(1, 0, 0)->ready == 0);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token, 0, 0) == PEER_AUDIO_OK);

    /* every voice of the type holds the record, ready last */
    const int16_t *heap = &pcm[0];
    for (unsigned track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        volatile dk_sample_pool_entry *r = pool_record(1, track, 0);
        assert(r->ready == 1 && r->token == token && r->frames == 500 && r->rate == 44100);
        assert(r->channels == 1 && r->fmt == DK_SAMPLE_POOL_FMT_PCM16);
        assert(r->base_l == (uint32_t)(uintptr_t)heap && r->base_r == r->base_l);
        assert(pool_record(1, track, 1)->ready == 0);
    }
    assert(heap[0] == 1000 && heap[223] == 1223 && heap[224] == 2000 && heap[447] == 2223);
    assert(heap[448] == 3000 && heap[499] == 3051);
    /* a published entry takes no more frames */
    assert(pool_write(1, 0, token, 500, 1, 0) == PEER_AUDIO_INVALID);

    /* a second entry follows the first in the heap */
    uint32_t other = pool_reserve(1, 1, 7);
    assert(other != 0 && state.pool.entry[1].start == 1000);

    /* a replacement: silent at once, a new token, the space found again */
    uint32_t again = pool_reserve(1, 0, 600);
    assert(again == token + 2 &&
           pool_record(1, 3, 0)->ready == 0); /* the hide took one epoch, the reserve the next */
    assert(pool_record(1, 3, 0)->token == token + 1);
    assert(state.pool.entry[0].start == 1000 + 16 && state.pool.used == 2);
    assert(pool_write(1, 0, token, 0, 1, 0) == PEER_AUDIO_INVALID); /* the old token is stale */
    assert(pool_write(1, 0, again, 0, 1, 7) == PEER_AUDIO_OK);

    /* clear empties the entry and frees its space; clearing an empty entry is fine */
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 0, 0, 0, 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 1 && state.pool.entry[0].state == PEER_POOL_FREE);
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 0, 0, 0, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 2, 0, 0, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, VOICE_POOL_ENTRIES, 0, 0, 0) == PEER_AUDIO_INVALID);

    /* the token is an epoch of the entry: it never repeats, also after the type was installed again */
    uint32_t third = pool_reserve(1, 0, 4);
    assert(third == again + 2);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 0);
    pool_install(1);
    assert(pool_record(1, 0, 0)->ready == 0 && pool_record(1, 0, 0)->token == 0);
    assert(pool_reserve(1, 0, 4) == third + 1);
}

static void test_pool_heap(void)
{
    reset();
    pool_install(1);
    assert(PEER_AUDIO_HEAP_BYTES % 4 == 0);
    unsigned half = PEER_AUDIO_HEAP_BYTES / 2; /* frames */
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 44100, 0, half + 1) == PEER_AUDIO_NO_SPACE);
    pool_reserve(1, 0, 1000000);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 1, 44100, 0, 600000) == PEER_AUDIO_NO_SPACE);
    assert(state.pool.used == 1 && state.pool.entry[1].state == PEER_POOL_FREE);
    pool_reserve(1, 1, half - 1000000);
    /* the heap is full */
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 2, 44100, 0, 1) == PEER_AUDIO_NO_SPACE);
    /* a freed hole is used first-fit, and what does not fit stays refused */
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 0, 0, 0, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 2, 44100, 0, 1000001) == PEER_AUDIO_NO_SPACE);
    pool_reserve(1, 2, 400000);
    assert(state.pool.entry[2].start == 0);
    pool_reserve(1, 3, 600000);
    assert(state.pool.entry[3].start == 800000 && state.pool.used == 3);
}

static void test_pool_publish_reaches_the_voice_from_the_next_frame(void)
{
    reset();
    pool_install(1);
    bind(0, 1);
    stock.voice[0].word[1] = PA_TUNE_CENTER;
    stock.voice[0].word[5] =
        0x7f00 - 1; /* parameter 3, which MAIN sends inverted: the voice selects pool entry 1 */
    stock.note[0] = 60 << 16;
    stock.velocity[0] = 100 << 8;

    uint32_t token = pool_reserve(1, 0, 40);
    assert(pool_write(1, 0, token, 0, 40, 100) == PEER_AUDIO_OK);

    /* a note starts in the very frame that carries the publish: the voices run first, so it finds the record not ready */
    stock.start = 1;
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token, 0, 0) == PEER_AUDIO_OK);
    stock.start = 0;
    assert(voice_of(1, 0)->seen_token == 0);
    expect_lane(0, 0);
    assert(pool_record(1, 0, 0)->ready == 1); /* visible now: the next frame sees it */

    /* a note that starts in the next frame plays the sample */
    stock.kill = 1;
    stock_frame();
    stock.kill = 0;
    start_frame(0);
    assert(voice_of(1, 0)->seen_token == token && voice_of(1, 0)->seen_frames == 40);
    assert(lane(0)[0] != 0);
    /* note_on clears the voice state but not the pool records */
    assert(pool_record(1, 0, 0)->ready == 1);
}

/* A voice of type 1 on track 0 that plays pool entry 0 (parameter 3 selects entry 1), started in a frame of its own. */
static uint32_t pool_voice_playing(unsigned frames)
{
    stock.voice[0].word[1] = PA_TUNE_CENTER;
    stock.voice[0].word[5] = 0x7f00 - 1;
    stock.note[0] = 60 << 16;
    stock.velocity[0] = 100 << 8;
    uint32_t token = pool_reserve(1, 0, frames);
    assert(pool_write(1, 0, token, 0, frames, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token, 0, 0) == PEER_AUDIO_OK);
    start_frame(0);
    assert(state.voices.voice[0].running && voice_of(1, 0)->seen_token == token);
    return token;
}

static void test_clear_does_not_wait_for_the_voices_of_the_type(void)
{
    reset();
    pool_install(1);
    bind(0, 1);
    uint32_t token = pool_voice_playing(8);

    /* the voice plays: the clear is done at once, hidden with the next epoch, the space free after the frame */
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 0, 0, 0, 0) == PEER_AUDIO_OK);
    assert(pool_record(1, 0, 0)->ready == 0 && pool_record(1, 0, 0)->token == token + 1);
    assert(state.pool.used == 0 && state.pool.releasing == 0);
    assert(state.pool.entry[0].state == PEER_POOL_FREE);
    /* the commands run before the voices of the frame: the voice reads ready and token again in that very frame, goes silent and ends without a read */
    assert(!state.voices.voice[0].running);
    expect_lane(0, 0);

    /* the space is reused at once, also by an entry of another index */
    uint32_t other = pool_reserve(1, 1, 8);
    assert(other != 0 && state.pool.entry[1].start == 0);
}

static void test_a_voice_that_checks_goes_silent_on_a_hidden_entry(void)
{
    reset();
    pool_install(1);
    bind(0, 1);
    pool_voice_playing(8);
    /* a hidden record (ready 0, as the host leaves it) ends the voice in its next block, not later */
    pool_record(1, 0, 0)->ready = 0;
    stock_frame();
    assert(!state.voices.voice[0].running);
    expect_lane(0, 0);
    /* a record that is ready again with another token ends it as well */
    stock.kill = 1;
    stock_frame();
    stock.kill = 0;
    uint32_t token = pool_voice_playing(8);
    pool_record(1, 0, 0)->token = token + 7;
    stock_frame();
    assert(!state.voices.voice[0].running);
    expect_lane(0, 0);
}

static void test_replacing_an_entry_does_not_wait_for_a_looping_voice(void)
{
    reset();
    pool_install(1);
    bind(0, 1);
    uint32_t token = pool_voice_playing(8); /* the fixture voice plays until its gate goes low */
    uint32_t before = state.pool.entry[0].start;
    /* the replacement is accepted in the frame the voice plays in: new token, the old record hidden */
    uint32_t again = pool_reserve(1, 0, 16);
    assert(again == token + 2 && pool_record(1, 0, 0)->ready == 0);
    assert(state.pool.entry[0].start == before && state.pool.used == 1);
    assert(!state.voices.voice[0]
                .running); /* the voice saw the hidden record in that frame and ended */
    assert(pool_write(1, 0, again, 0, 16, 5) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, again, 0, 0) == PEER_AUDIO_OK);
    start_frame(0);
    assert(voice_of(1, 0)->seen_token == again && voice_of(1, 0)->seen_frames == 16);
    assert(state.voices.voice[0].running && lane(0)[0] != 0);
}

/* An install resets the pool of the type only after the payload passed; a retire empties the pool and its tables. */
static void test_install_and_retire_reset_the_pool(void)
{
    reset();
    pool_install(1);
    uint32_t token = pool_reserve(1, 0, 8);
    assert(pool_write(1, 0, token, 0, 8, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 0, token, 0, 0) == PEER_AUDIO_OK);
    assert(pool_record(1, 0, 0)->ready == 1 && state.pool.used == 1);

    /* The host never holds a pool on an inactive type; take the type out to see the order of the install. A refused payload leaves the pool as it was. */
    state.voices.type[0].active = 0;
    VoiceSpec bad = good_spec();
    bad.pool_offset = 2; /* not word aligned */
    assert(install(1, &bad) == PEER_AUDIO_INVALID);
    assert(state.pool.used == 1 && state.pool.entry[0].state == PEER_POOL_PUBLISHED);
    assert(pool_record(1, 0, 0)->ready == 1 && pool_record(1, 0, 0)->token == token);
    /* an install that passes empties it */
    VoiceSpec good = good_spec();
    assert(install(1, &good) == PEER_AUDIO_OK);
    assert(state.pool.used == 0 && state.pool.entry[0].state == PEER_POOL_FREE);
    assert(pool_record(1, 0, 0)->ready == 0 && pool_record(1, 0, 0)->token == 0);

    /* retire empties the pool and the tables of the voices */
    token = pool_reserve(1, 1, 8);
    assert(pool_write(1, 1, token, 0, 8, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, 1, 1, token, 0, 0) == PEER_AUDIO_OK);
    assert(pool_record(1, 1, 1)->ready == 1);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 0 && state.pool.entry[1].state == PEER_POOL_FREE);
    assert(pool_record(1, 1, 1)->ready == 0 && pool_record(1, 1, 1)->token == 0);
    assert(pool_record(1, 0, 1)->ready == 0 && pool_record(1, 0, 1)->frames == 0);
}

/* The pool belongs to the owner of the type, not to one install: a retire with offset 1 keeps it, and the install that adopts it (offset 1, the same pool geometry) shows the published
 * entries in the tables of its voices. Any other install after such a retire (another owner, another geometry) or a retire with offset 0 empties it. */
static void publish_entry(unsigned type, unsigned index, unsigned frames)
{
    uint32_t token = pool_reserve(type, index, frames);
    assert(pool_write(type, index, token, 0, frames, 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_PUBLISH, type, index, token, 0, 0) == PEER_AUDIO_OK);
}

static void test_a_kept_pool_survives_the_same_owners_next_install(void)
{
    reset();
    pool_install(1);
    publish_entry(1, 0, 8);
    publish_entry(1, 2, 16);
    uint32_t token = pool_record(1, 0, 2)->token;
    uint32_t base = pool_record(1, 0, 2)->base_l;
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 2 && !state.voices.type[0].active);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
    VoiceSpec spec = good_spec();
    install_offset = 1;
    assert(install(1, &spec) == PEER_AUDIO_OK);
    install_offset = 0;
    assert(state.pool.used == 2 && state.pool.entry[0].state == PEER_POOL_PUBLISHED);
    for (unsigned track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        assert(pool_record(1, track, 0)->ready == 1 && pool_record(1, track, 0)->frames == 8);
        assert(pool_record(1, track, 2)->ready == 1 && pool_record(1, track, 2)->frames == 16);
        assert(pool_record(1, track, 2)->token == token &&
               pool_record(1, track, 2)->base_l == base);
        assert(pool_record(1, track, 1)->ready == 0);
    }
    /* parked in between (a silent install) and taken over again */
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    wire.pcm[0] = 0;
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 1, install_at(1, 1), 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 2);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    install_offset = 1;
    assert(install(1, &spec) == PEER_AUDIO_OK);
    install_offset = 0;
    assert(state.pool.used == 2 && pool_record(1, 1, 2)->ready == 1);
}

static void test_a_kept_pool_is_emptied_unless_the_install_adopts_it(void)
{
    /* another owner: the install does not adopt */
    reset();
    pool_install(1);
    publish_entry(1, 0, 8);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    VoiceSpec spec = good_spec();
    assert(install(1, &spec) == PEER_AUDIO_OK);
    assert(state.pool.used == 0 && pool_record(1, 0, 0)->ready == 0);
    /* a retire without keep */
    publish_entry(1, 0, 8);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 0);
    install_offset = 1; /* nothing was kept: nothing to adopt */
    assert(install(1, &spec) == PEER_AUDIO_OK);
    install_offset = 0;
    assert(state.pool.used == 0 && pool_record(1, 0, 0)->ready == 0);
    /* another geometry: the pool is not the kept one */
    publish_entry(1, 0, 8);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    spec.pool_entries = VOICE_POOL_ENTRIES - 1;
    install_offset = 1;
    assert(install(1, &spec) == PEER_AUDIO_OK);
    install_offset = 0;
    assert(state.pool.used == 0 && pool_record(1, 0, 0)->ready == 0);
    /* a silent install that does not keep empties it too */
    publish_entry(1, 0, 8);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    wire.pcm[0] = 0;
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 1, install_at(1, 0), 0) == PEER_AUDIO_OK);
    assert(state.pool.used == 0);
}

/* A type without a pool has no pool commands. */
static void test_pool_needs_a_voice_with_a_pool(void)
{
    reset();
    VoiceSpec spec = good_spec();
    spec.pool_offset = spec.pool_entries = 0;
    assert(install(1, &spec) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 1, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
    assert(pool_send(PEER_AUDIO_POOL_CLEAR, 1, 0, 0, 0, 0) == PEER_AUDIO_INVALID);
    /* the silent type has none either */
    assert(send(PEER_AUDIO_VOICE_INSTALL, 2, 0, install_at(2, 0), 0) == PEER_AUDIO_OK);
    assert(pool_send(PEER_AUDIO_POOL_RESERVE, 2, 0, 44100, 0, 10) == PEER_AUDIO_INVALID);
}

int main(void)
{
    test_removed_commands();
    test_renderer_slots();
    test_install_and_refusals();
    test_silent_type_reserves_parks_and_is_taken_over();
    test_start_release_and_kill();
    test_params();
    test_defaults_are_checked_at_install();
    test_bind_is_bounded_by_the_voices_of_the_type();
    test_each_track_plays_the_voice_of_its_machine_type();
    test_pitch_and_velocity();
    test_guard();
    test_counters();
    test_retire_returns_tracks_to_the_stock_machine();
    test_an_unbound_run_time_type_plays_silence();
    test_only_a_run_time_kit_mutes_after_a_retire();
    test_transport();
    test_abandoned_reply_does_not_wedge_the_mailbox();
    test_an_unpolled_answer_does_not_hold_the_mailbox();
    test_pool_lifecycle();
    test_pool_heap();
    test_pool_publish_reaches_the_voice_from_the_next_frame();
    test_clear_does_not_wait_for_the_voices_of_the_type();
    test_a_voice_that_checks_goes_silent_on_a_hidden_entry();
    test_replacing_an_entry_does_not_wait_for_a_looping_voice();
    test_install_and_retire_reset_the_pool();
    test_a_kept_pool_survives_the_same_owners_next_install();
    test_a_kept_pool_is_emptied_unless_the_install_adopts_it();
    test_pool_needs_a_voice_with_a_pool();
    return 0;
}
