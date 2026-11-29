/* The real peer frame code (runtime/platform/peer-audio/src/peer/frame.c: mailbox, voice host, sample pool) with the real SHOT peer voice (src/voice/peer/shot.c) on the host.
   It plays SHOT the way the device does: the voice is installed with SHOT's own header words and ranges, a store sample is published into its pool through the mailbox, the
   stock frame holds the knob halfwords, and a track bound to the type renders from them. The native build of SHOT stands in for the ColdFire code (peer_voice_entry). */
#include "../../../../../runtime/platform/peer-audio/src/peer/frame.h"
#include "../../../../../runtime/platform/peer-audio/src/main/transport.h"
#include "voice/shot_voice.h"
#include <dk/core/status.h>
#include <assert.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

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

extern const dk_voice_defaults
    shot_defaults; /* the export of src/voice/peer/shot.c that patchkit packs */

enum { NOTE_ON_AT = 0, RENDER_AT = 2, SAMPLE_FRAMES = 4800, TRACK = 3 };

void *peer_voice_entry(const uint8_t *code, uint32_t offset)
{
    assert(code >= arena && code < arena + sizeof(arena));
    return offset == NOTE_ON_AT ? (void *)shot_note_on : (void *)shot_render;
}

/* A pool record holds the low 32 bits of the heap address: the host PCM is the heap at that offset. */
const int16_t *shot_host_pcm(uint32_t base)
{
    uintptr_t heap = (uintptr_t)pcm;
    return (const int16_t *)((heap & ~(uintptr_t)0xffffffffu) | base);
}

static void frame(void)
{
    memset(audio, 0, sizeof(audio));
    peer_audio_frame(&wire, &state, audio, pcm, &slots, &stock, &stats, &timer, arena);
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
    timer = 0;
    frame();
}

/* SHOT's header words and ranges: what its pack carries (module.c: SMP 0 .. 15, PLAY 0 .. 3, the rest the unit range). */
static unsigned payload(uint16_t *out)
{
    uint32_t header[PEER_VOICE_WORDS] = {
        [PEER_VOICE_W_MAGIC] = PEER_VOICE_MAGIC,
        [PEER_VOICE_W_ABI] = PEER_VOICE_ABI,
        [PEER_VOICE_W_DEVICE] = 3,
        [PEER_VOICE_W_MACHINE_KEY] = 0x1200,
        [PEER_VOICE_W_NOTE_ON] = NOTE_ON_AT,
        [PEER_VOICE_W_RENDER] = RENDER_AT,
        [PEER_VOICE_W_CONTRACT] = DK_MACHINE_V1,
        [PEER_VOICE_W_N_PARAMS] = SHOT_P_COUNT,
        [PEER_VOICE_W_VOICES] = PEER_AUDIO_TRACKS,
        [PEER_VOICE_W_STATE_BYTES] = sizeof(shot_state),
        [PEER_VOICE_W_STATE_CLEAR_BYTES] = offsetof(shot_state, pool),
        [PEER_VOICE_W_CODE_BYTES] = 4,
        [PEER_VOICE_W_POOL_OFFSET] = offsetof(shot_state, pool),
        [PEER_VOICE_W_POOL_ENTRIES] = SHOT_POOL_ENTRIES,
    };
    /* patchkit packs the defaults the voice exports (shot_defaults, value << 8) */
    for (unsigned i = 0; i < PEER_VOICE_DEFAULTS; ++i)
        header[PEER_VOICE_W_DEFAULT + i] = shot_defaults.value[i] == DK_VOICE_NO_DEFAULT
                                               ? PEER_VOICE_NO_DEFAULT
                                               : (uint32_t)shot_defaults.value[i] << 8;
    for (unsigned i = 0; i < PEER_VOICE_WORDS; ++i) {
        out[2 * i] = (uint16_t)(header[i] >> 16);
        out[2 * i + 1] = (uint16_t)header[i];
    }
    unsigned words = PEER_VOICE_HEADER_BYTES / 2;
    out[words] = out[words + 1] = 0x4e71;
    return words + 2;
}

/* The frame halfword of the parameter n (knob position 1 + n, [modules.frame]). */
#if PA_KNOB_GROUP
#define KNOB_OF(n)                                                                                 \
    (PA_KNOB_BASE + (PA_PARAM_FIRST + (n)) + ((PA_PARAM_FIRST + (n)) / PA_KNOB_GROUP) * PA_KNOB_GAP)
#else
#define KNOB_OF(n) (PA_KNOB_BASE + PA_PARAM_FIRST + (n))
#endif

static unsigned generation_counter;

/* `adopt`: the INSTALL offset, 1 when the owner of the pool installs again (the pool kept by a retire with offset 1 is the install's). */
static int32_t install_shot(unsigned type, unsigned adopt)
{
    static uint16_t words[(PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES) / 2 + 8];
    unsigned count = payload(words);
    unsigned generation = ++generation_counter;
    for (unsigned i = 0; i < count; ++i)
        wire.pcm[i] = (int16_t)words[i];
    assert(send(PEER_AUDIO_VOICE_WRITE, type, generation, 0, count) == PEER_AUDIO_OK);
    for (unsigned i = 0; i < PEER_AUDIO_VOICE_RANGES; ++i) {
        wire.pcm[i] = 0;
        wire.pcm[PEER_AUDIO_VOICE_RANGES + i] = 0x7f00;
    }
    wire.pcm[PEER_AUDIO_VOICE_RANGES + SHOT_P_SMP] = (SHOT_POOL_ENTRIES - 1) << 8;
    wire.pcm[PEER_AUDIO_VOICE_RANGES + SHOT_P_PLAY] = 3 << 8;
    return send(PEER_AUDIO_VOICE_INSTALL, type, generation, adopt, count);
}

/* A 440 Hz sine of SAMPLE_FRAMES frames at 48 kHz into pool entry `index` of `type`, through the mailbox as the sample store does. */
static void publish_sine(unsigned type, unsigned index)
{
    assert(send(PEER_AUDIO_POOL_RESERVE, type << 16 | index, 48000, 0, SAMPLE_FRAMES) ==
           PEER_AUDIO_OK);
    unsigned token = wire.generation;
    for (unsigned at = 0; at < SAMPLE_FRAMES;) {
        unsigned n = SAMPLE_FRAMES - at;
        if (n > PEER_AUDIO_CHUNK_FRAMES)
            n = PEER_AUDIO_CHUNK_FRAMES;
        for (unsigned i = 0; i < n; ++i)
            wire.pcm[i] = (int16_t)(20000.0 * sin(2 * M_PI * 440.0 * (at + i) / 48000.0));
        assert(send(PEER_AUDIO_POOL_WRITE, type << 16 | index, token, at, n) == PEER_AUDIO_OK);
        at += n;
    }
    assert(send(PEER_AUDIO_POOL_PUBLISH, type << 16 | index, token, 0, 0) == PEER_AUDIO_OK);
    frame(); /* the publish becomes visible at the end of its frame */
}

/* The knob halfwords of a SHOT track as MAIN writes them: parameter n is the frame halfword of knob position 1 + n; PLAY's word is sent inverted. `smp` is the word of SMP. */
static void knobs(unsigned track, uint16_t smp)
{
    uint16_t *w = stock.voice[track].word;
    w[0] = 0x40 << 8; /* the machine type: SHOT's runtime type, no skip of the inversion */
    w[1] = PA_TUNE_CENTER;
    w[KNOB_OF(0)] = smp;
    w[KNOB_OF(1)] = 0;
    w[KNOB_OF(2)] = 0x7f00;
    w[KNOB_OF(3)] = (uint16_t)(PA_KNOB_INVERT_TOP - (3 << 8)); /* FWD */
    w[KNOB_OF(4)] = SHOT_PITCH_NEUTRAL;
    stock.note[track] = 60 << 16;
    stock.velocity[track] = 100 << 8;
}

/* The peak |sample| of the lane of `track` over a few frames after a trigger. */
static int32_t trigger_peak(unsigned track)
{
    int32_t peak = 0;
    stock.start = (uint8_t)(1u << track);
    frame();
    stock.start = 0;
    for (unsigned f = 0; f < 4; ++f) {
        for (unsigned i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i) {
            int32_t v = audio[track * PEER_AUDIO_BLOCK_FRAMES + i];
            if (v < 0)
                v = -v;
            if (v > peak)
                peak = v;
        }
        frame();
    }
    return peak;
}

/* Every track plays in its own lane and no other: the bound track is triggered with its own note, velocity and knob words, the other lanes stay silent. */
static void every_track_plays_in_its_own_lane(void)
{
    for (unsigned track = 0; track < PEER_AUDIO_TRACKS; ++track) {
        reset();
        assert(install_shot(1, 0) == PEER_AUDIO_OK);
        publish_sine(1, 0);
        assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, track) == PEER_AUDIO_OK);
        knobs(track, 0);
        stock.start = (uint8_t)(1u << track);
        frame();
        stock.start = 0;
        int32_t peak[PEER_AUDIO_TRACKS] = {0};
        for (unsigned f = 0; f < 4; ++f) {
            for (unsigned l = 0; l < PEER_AUDIO_TRACKS; ++l)
                for (unsigned i = 0; i < PEER_AUDIO_BLOCK_FRAMES; ++i) {
                    int32_t v = audio[l * PEER_AUDIO_BLOCK_FRAMES + i];
                    if (v < 0)
                        v = -v;
                    if (v > peak[l])
                        peak[l] = v;
                }
            frame();
        }
        for (unsigned l = 0; l < PEER_AUDIO_TRACKS; ++l) {
            if (l == track ? peak[l] <= 1000000 : peak[l] != 0)
                printf("track %u lane %u peak %d\n", track, l, peak[l]);
            assert(l == track ? peak[l] > 1000000 : peak[l] == 0);
        }
    }
}

/* The device order: SHOT's voice is installed, a store sample is published to entry 0, SHOT is chosen on a track (bind), the track is triggered. */
static void a_published_sample_is_audible_after_the_machine_is_chosen(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    knobs(TRACK, 0);
    assert(trigger_peak(TRACK) > 1000000);
}

/* A newly chosen digikit machine finds the knob words of the machine it replaced on the Syntakt (here: SMP far above the sample, the other words arbitrary). SHOT reads its own
 * defaults (SMP 0, the published sample) until a knob word differs from the word at bind, so the first note is audible. */
static void stale_knobs(unsigned track)
{
    uint16_t *w = stock.voice[track].word;
    w[0] = 0x40 << 8;
    w[1] = PA_TUNE_CENTER;
    w[KNOB_OF(0)] = 0x0f00; /* SMP 15: an empty entry */
    w[KNOB_OF(1)] = 0x7f00; /* START at the end */
    w[KNOB_OF(2)] = 0;      /* END at the start */
    w[KNOB_OF(3)] = 0x1234; /* PLAY: no mode of SHOT */
    w[KNOB_OF(4)] = 0;      /* PITCH two octaves down */
    stock.note[track] = 60 << 16;
    stock.velocity[track] = 100 << 8;
}

static void a_stray_knob_word_of_the_previous_machine_is_not_read(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    stale_knobs(TRACK);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    assert(trigger_peak(TRACK) > 1000000); /* SMP 0 plays, from START 0 to END 127, FWD */
}

/* The knob that is turned is read from then on: SMP to an empty entry is silent, and back to entry 0 audible again, whatever the word at bind was. */
static void a_turned_knob_word_is_used_in_place_of_its_default(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    stale_knobs(TRACK);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    assert(trigger_peak(TRACK) > 1000000);
    stock.voice[TRACK].word[KNOB_OF(0)] = 1 << 8; /* SMP 1 holds nothing */
    assert(trigger_peak(TRACK) == 0);
    stock.voice[TRACK].word[KNOB_OF(0)] = 0; /* SMP 0 */
    assert(trigger_peak(TRACK) > 1000000);
    stock.voice[TRACK].word[KNOB_OF(0)] =
        0x0f00; /* back to the word at bind: still the knob's word */
    assert(trigger_peak(TRACK) == 0);
}

/* A new bind of the track (the machine is chosen again, or MAIN rebinds after a reload) starts from the defaults again. */
static void a_rebind_starts_from_the_defaults_again(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    stale_knobs(TRACK);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    stock.voice[TRACK].word[KNOB_OF(0)] = 1 << 8;
    assert(trigger_peak(TRACK) == 0);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    assert(trigger_peak(TRACK) > 1000000); /* the word of SMP is the snapshot now: default 0 */
}

/* MAIN's takeover by the owner of the pool: the type is parked (retire, silent install) and taken over again after the sample was published. The pool belongs to the owner, so
 * MAIN keeps it across the retire and the install (offset 1): the published entry is still there, audible, without a new load. */
static void a_takeover_by_the_same_owner_keeps_the_pool(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    wire.pcm[0] = 0;
    assert(send(PEER_AUDIO_VOICE_INSTALL, 1, 99, 1, 0) == PEER_AUDIO_OK); /* parked */
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 1, 0) == PEER_AUDIO_OK);
    assert(install_shot(1, 1) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    knobs(TRACK, 0);
    assert(trigger_peak(TRACK) > 1000000);
}

/* Another owner (MAIN passes no keep) gets an empty pool: the previous owner's sample is not audible. */
static void a_takeover_by_another_owner_empties_the_pool(void)
{
    reset();
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    publish_sine(1, 0);
    assert(send(PEER_AUDIO_VOICE_RETIRE, 1, 0, 0, 0) == PEER_AUDIO_OK);
    assert(install_shot(1, 0) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_VOICE_BIND, 1, 0, 0, TRACK) == PEER_AUDIO_OK);
    knobs(TRACK, 0);
    assert(trigger_peak(TRACK) == 0);
}

int main(void)
{
    every_track_plays_in_its_own_lane();
    a_published_sample_is_audible_after_the_machine_is_chosen();
    a_stray_knob_word_of_the_previous_machine_is_not_read();
    a_turned_knob_word_is_used_in_place_of_its_default();
    a_rebind_starts_from_the_defaults_again();
    a_takeover_by_the_same_owner_keeps_the_pool();
    a_takeover_by_another_owner_empties_the_pool();
    puts("ok");
    return 0;
}
