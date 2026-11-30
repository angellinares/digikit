#ifndef DK_PEER_AUDIO_WIRE_H
#define DK_PEER_AUDIO_WIRE_H

#include <stdint.h>
#include "../build/gen/layout.h"

enum {
    PEER_AUDIO_V7 = 0x44504107,
    PEER_AUDIO_CHUNK_FRAMES = 224,
    PEER_AUDIO_BLOCK_FRAMES = 32,
    PEER_AUDIO_TRACKS = PA_DIGITAL_TRACKS,
    PEER_AUDIO_GAIN_ONE = 256,
    PEER_AUDIO_RENDERER_WORDS = PA_RENDERER_SLOT_BYTES / 2,
    PEER_AUDIO_VOICE_TYPES = PA_VOICE_TYPES,
    PEER_AUDIO_VOICE_RANGES = 8,
    PEER_AUDIO_POOL_ENTRIES = PA_POOL_ENTRIES,
    PEER_AUDIO_HEAP_BYTES = PA_HEAP_BYTES,
};

/* Version 7 removed VOICE_BIND (12): a track plays the voice of its machine type. The peer reads the type byte of every digital track from the stock frame
 * each block (the high byte of word 0 of the track's PeerVoiceWords, finding 173) and plays the voice installed for that machine type on the track's lane; a
 * track whose type changes starts from a clear voice; a machine type that had a voice once and has none now plays silence; every other type is the stock machine.
 *
 * Numbers 1 to 4, 8, 9 and 12 are unused (3 and 4 belonged to the selected-track player, 1, 2, 8 and 9 to the PCM banks; see version 6 below; 5 to 7 are the renderer
 * slot commands that remain). The peer answers PEER_AUDIO_INVALID to a number it does not know.
 * The renderer slot commands only stage code now: no frame calls a staged renderer.
 *
 * The voice commands (version 4) carry a voice type in `bank`: 1 .. PEER_AUDIO_VOICE_TYPES, the
 * slot of the voice arena. Words are 16 bit, offsets and
 * counts of VOICE_WRITE are in words.
 *   VOICE_WRITE    type, generation (non-zero), offset, count (1 .. chunk): stage a chunk of the
 *                  packed voice (peer/payload.h) of an inactive type.
 *   VOICE_INSTALL  type, generation of the staged payload, count = its words: check the header,
 *                  take the 16 range words from pcm[0 .. 16) (eight minimum, then eight maximum)
 *                  as the machine's [[param]] ranges, make the voice playable. With count 0 it
 *                  installs the silent type instead: no code, one voice per track, the ranges
 *                  are ignored, the host never calls it and its tracks play silence. The silent
 *                  type keeps the type reserved; retire it and install again to give it code.
 *                  An installed type answers IN_USE: retire it first. offset bits 8 .. 15 (1 .. 255,
                  required): the machine type of the voice, the byte of the frame that selects it; another
                  slot that holds the same machine type refuses the install (INVALID). offset bit 0 (0
                  otherwise): the
                  owner of the type's sample pool installs again, and the pool a retire with offset 1
                  kept is the install's pool: its published entries are visible in the new voices'
                  tables when the pool geometry (pool_offset, pool_entries) is the kept one, and
                  nothing is kept otherwise. offset 0 empties the pool of the type, as before.
 *   VOICE_RETIRE   type: its voices end, the slot is free (the tracks of its machine type play
 *                  silence). Completes in one frame. It empties the type's pool, except with
                  offset 1: MAIN keeps the pool of a type for its owner's next install (the pool
                  belongs to the owner, not to one install); the pool commands refuse the type
                  meanwhile. An install that does not adopt the kept pool, or a retire with
                  offset 0, empties it.
 *   VOICE_COUNT    count = 1 or 0: the voice counters run (and are cleared) or stop; offset is
 *                  the overrun threshold in timer ticks for the voices of one type in one frame,
 *                  0 for none. The counters are in the statistics block (PeerAudioStats).
 *
 * The pool commands (version 5, the peer side of SampleStore, peer/pool.h) name a sample by `bank` =
 * type << 16 | index (a voice type 1 .. PEER_AUDIO_VOICE_TYPES with a pool, an index below its
 * pool_entries). They answer PEER_AUDIO_INVALID for a type that is not installed or has no pool, an index
 * out of range or a call that does not match the entry's state.
 *   POOL_RESERVE   generation = rate in Hz (non-zero), count = frames (non-zero): claim heap space for a
 *                  mono PCM16 sample of that length. An entry that is not free is replaced (see
 *                  peer/pool.h): the old sample is hidden at once and the new one takes its space.
 *                  PEER_AUDIO_NO_SPACE when the heap has no
 *                  room or the old sample commands hold it. The peer answers the token of the load in
 *                  `generation` (non-zero, a new one on every reserve).
 *   POOL_WRITE     generation = token, offset = frames written so far, count (1 .. chunk): store mono
 *                  PCM16 frames from pcm[], in order, inside the reserved frames.
 *   POOL_PUBLISH   generation = token: every reserved frame must be written. The entry becomes visible to
 *                  the voices of the type from the next frame, and the command is answered after that.
 *   POOL_CLEAR     the entry is empty and silent at once; its space is released at the end of
 *                  the frame, whatever voices run. An entry with nothing in it answers
 *                  PEER_AUDIO_OK.
 *
 * Version 6 removed the commands of the two PCM banks (1 WRITE, 2 PUBLISH, 8 CLEAR_SAMPLE, 9 SUSPEND_NOTES) and the mailbox words that reported the published bank: the samples service
 * uses the pool. The peer answers PEER_AUDIO_INVALID to those numbers. */
enum PeerAudioCommand {
    PEER_AUDIO_WRITE_RENDERER = 5,
    PEER_AUDIO_ACTIVATE_RENDERER = 6,
    PEER_AUDIO_RETIRE_RENDERER = 7,
    PEER_AUDIO_VOICE_WRITE = 10,
    PEER_AUDIO_VOICE_INSTALL = 11,
    PEER_AUDIO_VOICE_RETIRE = 13,
    PEER_AUDIO_VOICE_COUNT = 14,
    PEER_AUDIO_POOL_RESERVE = 15,
    PEER_AUDIO_POOL_WRITE = 16,
    PEER_AUDIO_POOL_PUBLISH = 17,
    PEER_AUDIO_POOL_CLEAR = 18,
};

enum PeerAudioReply {
    PEER_AUDIO_OK = 0,
    PEER_AUDIO_INVALID = -1,
    PEER_AUDIO_IN_USE = -2,
    PEER_AUDIO_NO_SPACE = -3,
};

/* MAIN writes request last. The peer writes response last. MAIN leaves the command and PCM alone
 * until both words match. All words have the native big-endian representation on both CPUs. */
typedef struct PeerAudioWire {
    uint32_t version;
    uint32_t request;
    uint32_t response;
    uint32_t command;
    uint32_t bank;
    uint32_t generation;
    uint32_t offset;
    uint32_t count;
    int32_t result;
    uint32_t reserved
        [4]; /* the published bank, the playing bank, its generation and frames before version 6; zero */
    int16_t pcm[PEER_AUDIO_CHUNK_FRAMES];
    uint32_t voice_types;  /* bit n - 1 is set while voice type n is installed */
    uint32_t voice_starts; /* voices the host has started, counted always */
    uint32_t renderer_generation;
} PeerAudioWire;

_Static_assert(sizeof(PeerAudioWire) == 512, "peer audio mailbox fits in window 0x600..0x7ff");

/* The counters of one voice type, in the statistics block that MAIN reads (the feed of
 * dk_voice_stats). Times are ticks of the peer timer (PA_TIMER). `calls` counts every note_on and
 * render call; `max_block` is the most one frame spent on the type; `overruns` counts frames above
 * the VOICE_COUNT threshold. `faults` counts always, the others only while the counters run. */
typedef struct PeerVoiceCounters {
    uint32_t calls, sum, max_call, max_block, overruns, faults;
} PeerVoiceCounters;

typedef struct PeerAudioStats {
    uint32_t frames;   /* frames seen while the counters run */
    uint32_t disabled; /* bit n - 1 is set while the guard has disabled type n */
    PeerVoiceCounters type[PEER_AUDIO_VOICE_TYPES];
} PeerAudioStats;

_Static_assert(sizeof(PeerAudioStats) <= 0x100, "peer audio statistics fit window 0x1000..0x10ff");

#endif
