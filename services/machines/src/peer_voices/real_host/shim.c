/* The transport under the real MAIN side of the peer audio module (runtime/platform/peer-audio/src/main) for the host test in
 * ../real_host.rs: the peer is a fake that acknowledges every command at once. Everything above the transport (the voice host,
 * the owner map, the sample store) is the real source, built into the same library. */
#include "../../../../../runtime/platform/peer-audio/src/main/dsp_host.h"
#include "../../../../../runtime/platform/peer-audio/src/main/voice_host.h"
#include "../../../../../runtime/platform/peer-audio/src/main/owner_map.h"
#include "../../../../../runtime/platform/peer-audio/src/main/sample_store.h"
#include "../../../../../runtime/platform/peer-audio/src/main/stored_defaults.h"
#include <dk/core/status.h>
#include <string.h>

static uint32_t next_ticket = 100;

static int32_t fake_submit(const PeerAudioRequest *r, const uint8_t *data, uint32_t bytes,
                           uint32_t *ticket)
{
    (void)r;
    (void)data;
    (void)bytes;
    *ticket = next_ticket++;
    return DK_OK;
}

static int32_t fake_poll(uint32_t ticket)
{
    (void)ticket;
    return DK_OK;
}

static void fake_abandon(uint32_t ticket)
{
    (void)ticket;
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
    return 77;
}

static PeerAudioStats window;
volatile const PeerAudioStats *const peer_audio_stats = &window;

/* The kit's stored parameters are the firmware's: this table test has none. */
void stored_defaults_write(uint32_t track, const uint32_t *defaults)
{
    (void)track;
    (void)defaults;
}

const void *shim_dsp_host_table(void)
{
    memset(&voice_host_state, 0, sizeof(voice_host_state));
    memset(&owner_map, 0, sizeof(owner_map));
    memset(&sample_store_state, 0, sizeof(sample_store_state));
    return &dsp_host_info;
}
