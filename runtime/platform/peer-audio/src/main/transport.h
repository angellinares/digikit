#ifndef DK_PEER_AUDIO_TRANSPORT_H
#define DK_PEER_AUDIO_TRANSPORT_H

#include "../wire.h"

enum {
    PEER_AUDIO_INFO_MAGIC = 0x444b5054, /* DKPT */
    PEER_AUDIO_INFO_VERSION = 3,
    PEER_AUDIO_PENDING = 1,
};

typedef struct PeerAudioRequest {
    uint32_t command, bank, generation, offset, count;
} PeerAudioRequest;

typedef struct PeerAudioSnapshot {
    uint32_t published, playing, sample_generation, selected_track, renderer_generation, sequence;
} PeerAudioSnapshot;

/* Call from the MAIN UI task. A successful submit copies the data and gives the caller a
 * ticket. The owner consumes the reply with poll or releases its claim with abandon. An abandoned
 * command still runs, and the mailbox waits for the peer to acknowledge it before reuse. An owner that
 * does not poll does not block the mailbox: once the peer answered, the next submit keeps the answer
 * for the owner's later poll (a few answers are kept; the oldest is dropped when they overflow).
 * All counts and offsets of writes are in 16-bit words. Data buffers hold big-endian words. */
typedef struct PeerAudioInfo {
    uint32_t magic, version, bank_frames, chunk_words, renderer_bytes, tracks;
    int32_t (*submit)(const PeerAudioRequest *request, const uint8_t *data, uint32_t bytes,
                      uint32_t *ticket);
    int32_t (*poll)(uint32_t ticket);
    int32_t (*snapshot)(PeerAudioSnapshot *out);
    void (*abandon)(uint32_t ticket);
} PeerAudioInfo;

extern const PeerAudioInfo peer_audio_info;

/* The token that the peer answered to the POOL_RESERVE whose ticket the last `poll` completed (it comes back in `generation`, wire.h; a poll of a command that submit settled
 * gives the token it saved). For the sample store of this module (sample_store.c); not part of PeerAudioInfo. */
uint32_t peer_audio_reply_token(void);

#endif
