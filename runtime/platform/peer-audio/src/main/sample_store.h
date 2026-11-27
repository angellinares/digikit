#ifndef DK_PEER_AUDIO_SAMPLE_STORE_H
#define DK_PEER_AUDIO_SAMPLE_STORE_H

/* The MAIN side of the peer sample pool: SampleStore 1.0 (<dk/host/sample_store.h>) over the mailbox of transport.c. The calls run in the UI task, never block and share the one
 * mailbox with the voice host and the samples traffic: while another client's command is in flight (or the peer has not answered the previous write), a call answers
 * DK_SS_LOADING and changes nothing. The pool and its rules are on the peer (peer/pool.h). MAIN keeps only what it needs to check a call before it uses the mailbox. */

#include <dk/gen/machine.h> /* DK_OK */
#include <dk/host/sample_store.h>
#include "transport.h"

enum {
    SS_OP_NONE = 0,
    SS_OP_RESERVE,
    SS_OP_PUBLISH,
    SS_OP_CLEAR,
};

typedef struct SampleStoreEntry {
    uint32_t
        token; /* the epoch the peer answered to the last reserve, 0 when the entry holds nothing */
    uint32_t frames;  /* reserved */
    uint32_t written; /* frames submitted so far */
    uint8_t channels; /* of the PCM the write calls pass: 1 or 2; 0 when the entry holds nothing */
    /* The call of this entry that waits for the peer's answer (reserve, publish, clear): its identity and its ticket. The entry owns it: the transport keeps the answer for the ticket
     * when another client submits, so a caller that stops repeating blocks no other entry. A write does not wait: its ticket is abandoned at once. */
    uint8_t op, have_ticket;
    uint32_t ticket, arg;
} SampleStoreEntry;

typedef struct SampleStoreState {
    SampleStoreEntry entry[PEER_AUDIO_VOICE_TYPES][PEER_AUDIO_POOL_ENTRIES];
    uint8_t staging[2 * PEER_AUDIO_CHUNK_FRAMES]; /* the folded mono words of a write, big-endian */
} SampleStoreState;

extern const dk_sample_store_v1 sample_store_info;
extern SampleStoreState sample_store_state;

/* The operations of the table (ctx is a SampleStoreState). `owner` is the consumer id the installer passed in dk_voice_install.owner; the host resolves it to the voice type through
 * the owner map (owner_map.h) and answers DK_E_FORMAT for owner 0, DK_E_NOT_FOUND for an owner without an installed type and DK_SS_LOADING while that owner's install is in flight. */
int32_t sample_store_reserve(void *ctx, uint32_t owner, uint32_t index, uint32_t frames,
                             uint32_t rate, uint32_t channels, uint32_t *token_out);
int32_t sample_store_write(void *ctx, uint32_t owner, uint32_t index, uint32_t token,
                           uint32_t frame_offset, const int16_t *pcm, uint32_t frames);
int32_t sample_store_publish(void *ctx, uint32_t owner, uint32_t index, uint32_t token);
int32_t sample_store_clear(void *ctx, uint32_t owner, uint32_t index);

/* A voice type is installed or retired on the peer, which empties its pool: every entry of the type holds nothing here either, and a call of it that waited is given up. */
void sample_store_forget_type(SampleStoreState *state, uint32_t type);

#endif
