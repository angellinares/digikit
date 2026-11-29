#ifndef DK_PEER_AUDIO_VOICE_HOST_H
#define DK_PEER_AUDIO_VOICE_HOST_H

/* The MAIN side of the peer voice host: VoiceHost 1.0 (<dk/host/voice_host.h>) over the mailbox of
 * transport.c. The calls run in the UI task, never block and share the one mailbox with the
 * samples traffic: while another client's command is in flight (or the peer has not answered the
 * host's own), a call answers DK_VH_LOADING. */

#include <dk/host/voice_host.h>
#include "transport.h"
#include "../peer/payload.h"

enum {
    /* The peer's slot of a voice type holds the packed voice, then the states of its voices. */
    VOICE_HOST_PAYLOAD_MAX = PEER_VOICE_HEADER_BYTES + PA_VOICE_CODE_BYTES,
    VOICE_HOST_STATE_OFFSET = (VOICE_HOST_PAYLOAD_MAX + 15) & ~15,
    VOICE_HOST_STATE_MAX = PA_VOICE_STRIDE - VOICE_HOST_STATE_OFFSET,
};

enum { VH_FREE = 0, VH_SILENT = 1, VH_VOICE = 2 }; /* what a type holds */
enum { VH_OP_NONE = 0, VH_OP_INSTALL, VH_OP_RETIRE, VH_OP_COUNT };

typedef struct VoiceHostState {
    /* What the peer holds, as MAIN knows it. */
    uint8_t type_state[PEER_AUDIO_VOICE_TYPES];
    uint8_t type_voices[PEER_AUDIO_VOICE_TYPES];
    /* The type of the API is the machine type (the kit's type id, 1 .. 255) that the track's frame carries; a slot is the peer's own number of an installed voice (1 .. PEER_AUDIO_VOICE_TYPES). */
    uint8_t kit[PEER_AUDIO_VOICE_TYPES]; /* the machine type of each slot (0: free) */
    /* The one call in progress: its identity, the step it is at and the command in flight. */
    uint8_t op, phase, replace, have_ticket;
    uint8_t type, target_kit, target_state,
        target_voices; /* type: the slot of the call in progress */
    /* The pool of the type belongs to its owner, not to one install: the call in progress keeps it across the retire and install (the same owner installs again with the same pool
     * geometry) or empties it. `pool_*` is the geometry of the pool each type holds on the peer (installed or kept); `target_pool_*` that of the install in progress. */
    uint8_t keep_pool;
    uint8_t pool_entries[PEER_AUDIO_VOICE_TYPES], target_pool_entries;
    uint32_t pool_offset[PEER_AUDIO_VOICE_TYPES], target_pool_offset;
    /* The parameter defaults of each type (the header words of peer/payload.h) and of the install in progress: stored_defaults_write puts them in a track that binds the type. */
    uint32_t default_word[PEER_AUDIO_VOICE_TYPES][PEER_VOICE_DEFAULTS];
    uint32_t target_default_word[PEER_VOICE_DEFAULTS];
    uint32_t ticket, arg, generation, words, sent;
    uint16_t ranges[2 * PEER_AUDIO_VOICE_RANGES];
    uint8_t staging
        [VOICE_HOST_PAYLOAD_MAX]; /* host-owned copy of the payload of the install in progress */
} VoiceHostState;

extern const dk_voice_host_v1 voice_host_info;
extern VoiceHostState voice_host_state;

/* The operations of the table (ctx is a VoiceHostState). */
int32_t voice_host_install(void *ctx, const dk_voice_install *req, uint32_t *type_out);
int32_t voice_host_bind(void *ctx, uint32_t track, uint32_t type);
int32_t voice_host_retire(void *ctx, uint32_t type);
int32_t voice_host_stats(void *ctx, uint32_t type, dk_voice_stats *out);
/* Counting on or off (the counters are cleared when it starts) and the overrun threshold in peer
 * timer ticks for the voices of one type in one frame (0: none). The entry of the debug module. */
int32_t voice_host_count(void *ctx, uint32_t on, uint32_t overrun_ticks);

#endif
