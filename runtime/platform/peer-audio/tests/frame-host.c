#include "../src/peer/frame.h"
#include "../src/main/transport.h"
#include <dk/core/status.h>
#include <assert.h>
#include <string.h>

static PeerAudioWire wire;
volatile PeerAudioWire *const peer_audio_mailbox = &wire;
static PeerRendererSlots slots;
static PeerAudioState state;
static int16_t pcm[PEER_AUDIO_BANKS][PEER_AUDIO_BANK_FRAMES];
static int32_t audio[PEER_AUDIO_TRACKS * PEER_AUDIO_BLOCK_FRAMES];

static void frame(void)
{
    memset(audio, 0, sizeof(audio));
    peer_audio_frame(&wire, &state, audio, pcm, 0, &slots);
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

static void publish(unsigned bank, unsigned generation, unsigned count, int16_t value)
{
    for (unsigned i = 0; i < count; ++i)
        wire.pcm[i] = value;
    assert(send(PEER_AUDIO_WRITE, bank, generation, 0, count) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_PUBLISH, bank, generation, 0, count) == PEER_AUDIO_OK);
    assert(wire.published == bank + 1 && wire.published_generation == generation);
}

static void test_publication(void)
{
    frame();
    assert(wire.version == PEER_AUDIO_V3);
    assert(send(PEER_AUDIO_WRITE, 0, 1, 0, PEER_AUDIO_CHUNK_FRAMES + 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE, 0, 1, PEER_AUDIO_BANK_FRAMES - 1, 2) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE, 0, 1, 1, 5) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_PUBLISH, 0, 1, 0, 5) == PEER_AUDIO_INVALID);

    publish(0, 1, 160, 7);
    assert(send(PEER_AUDIO_TRIGGER, 0, 1, 0, PEER_AUDIO_GAIN_ONE) == PEER_AUDIO_OK);
    assert(audio[0] == 7 * 65536 && audio[31] == audio[0] && wire.playing == 1);
    publish(1, 2, 33, -9);
    assert(audio[0] == 7 * 65536 && wire.playing == 1);
    assert(send(PEER_AUDIO_WRITE, 0, 3, 0, 1) == PEER_AUDIO_IN_USE);
    assert(wire.playing == 1);
    frame();
    assert(wire.playing == 0 && audio[31] == 7 * 65536);
    assert(send(PEER_AUDIO_WRITE, 0, 3, 0, 1) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_TRIGGER, 1, 2, 0, 128) == PEER_AUDIO_OK);
    assert(audio[0] == -9 * 32768 && audio[31] == audio[0] && wire.playing == 2);
    frame();
    assert(audio[0] == -9 * 32768 && audio[1] == 0 && wire.playing == 0);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 0, 0, 2) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_CLEAR_SAMPLE, 0, 1, 0, 0) == PEER_AUDIO_INVALID);
    assert(wire.published_generation == 2 && wire.selected_track == 2);
    assert(send(PEER_AUDIO_CLEAR_SAMPLE, 0, 2, 0, 0) == PEER_AUDIO_OK);
    assert(wire.published == 0 && wire.playing == 0 && wire.selected_track == 2);
}

static void test_full_spare_bank_plays_its_last_frame(void)
{
    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
    publish(0, 1, 1, 7);

    memset(wire.pcm, 0, sizeof(wire.pcm));
    for (unsigned offset = 0; offset < PEER_AUDIO_BANK_FRAMES;) {
        unsigned count = PEER_AUDIO_BANK_FRAMES - offset;
        if (count > PEER_AUDIO_CHUNK_FRAMES)
            count = PEER_AUDIO_CHUNK_FRAMES;
        if (offset + count == PEER_AUDIO_BANK_FRAMES)
            wire.pcm[count - 1] = -19;
        assert(send(PEER_AUDIO_WRITE, 1, 2, offset, count) == PEER_AUDIO_OK);
        offset += count;
    }

    assert(send(PEER_AUDIO_WRITE, 1, 2, PEER_AUDIO_BANK_FRAMES, 1) == PEER_AUDIO_INVALID);
    assert(pcm[0][0] == 7);
    assert(send(PEER_AUDIO_PUBLISH, 1, 2, 0, PEER_AUDIO_BANK_FRAMES) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_TRIGGER, 1, 2, 0, PEER_AUDIO_GAIN_ONE) == PEER_AUDIO_OK);
    for (unsigned cursor = PEER_AUDIO_BLOCK_FRAMES; cursor < PEER_AUDIO_BANK_FRAMES;
         cursor += PEER_AUDIO_BLOCK_FRAMES) {
        assert(wire.playing == 2);
        frame();
    }
    assert(audio[(PEER_AUDIO_BANK_FRAMES - 1) % PEER_AUDIO_BLOCK_FRAMES] == -19 * 65536);
    assert(wire.playing == 0);
}

static void note(uint32_t notes)
{
    for (unsigned i = 0; i < sizeof(audio) / sizeof(audio[0]); ++i)
        audio[i] = 11;
    peer_audio_frame(&wire, &state, audio, pcm, notes, &slots);
    assert(audio[0] == 11 && audio[2 * PEER_AUDIO_BLOCK_FRAMES] == 11);
}

static void test_selected_track(void)
{
    static const unsigned track = 2;
    int32_t *lane = audio + PEER_AUDIO_BLOCK_FRAMES;
    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 0, 0, PEER_AUDIO_TRACKS + 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 0, 0, track) == PEER_AUDIO_OK);
    assert(wire.selected_track == track);
    note(1u << (track - 1));
    assert(wire.note_starts == 0 && lane[0] == 0);

    for (unsigned i = 0; i < 80; ++i)
        wire.pcm[i] = (int16_t)(1 + i);
    assert(send(PEER_AUDIO_WRITE, 0, 1, 0, 80) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_PUBLISH, 0, 1, 0, 80) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_TRIGGER, 0, 1, 0, PEER_AUDIO_GAIN_ONE) == PEER_AUDIO_IN_USE);
    note(1u);
    assert(wire.note_starts == 0 && lane[0] == 0);
    note(1u << (track - 1));
    assert(wire.note_starts == 1 && wire.playing == 1 && lane[0] == 65536);
    note(0);
    assert(wire.note_starts == 1 && lane[0] == 33 * 65536);
    note(1u << (track - 1));
    assert(wire.note_starts == 2 && lane[0] == 65536);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 0, 0, 0) == PEER_AUDIO_OK);
    note(1u << (track - 1));
    assert(wire.note_starts == 2 && wire.playing == 0 && lane[0] == 11);
}

static void test_replacing_a_sample_blocks_new_notes_until_commit(void)
{
    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
    publish(0, 1, 160, 7);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 0, 0, 2) == PEER_AUDIO_OK);
    note(2);
    assert(wire.note_starts == 1 && wire.playing == 1);

    assert(send(PEER_AUDIO_SUSPEND_NOTES, 0, 0, 0, 0) == PEER_AUDIO_OK);
    note(2);
    assert(wire.note_starts == 1 && wire.playing == 1);
    assert(audio[PEER_AUDIO_BLOCK_FRAMES] == 7 * 65536);
    for (int i = 0; i < 4; ++i)
        note(2);
    assert(wire.note_starts == 1 && wire.playing == 0);
    assert(audio[PEER_AUDIO_BLOCK_FRAMES] == 0);

    publish(1, 2, 160, -9);
    note(2);
    assert(wire.note_starts == 2 && wire.playing == 2);
    assert(audio[PEER_AUDIO_BLOCK_FRAMES] == -9 * 65536);
}

static void test_renderer_slots(void)
{
    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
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
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 4, 0, 2) == PEER_AUDIO_INVALID);
    assert(wire.selected_track == 0);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 5, 0, 2) == PEER_AUDIO_OK);
    assert(send(PEER_AUDIO_RETIRE_RENDERER, 0, 4, 0, 0) == PEER_AUDIO_INVALID);
    assert(wire.renderer_generation == 5 && wire.selected_track == 2);
    assert(send(PEER_AUDIO_RETIRE_RENDERER, 0, 5, 0, 0) == PEER_AUDIO_OK);
    assert(wire.renderer_generation == 0 && wire.selected_track == 0);
    assert(send(PEER_AUDIO_SELECT_TRACK, 0, 5, 0, 2) == PEER_AUDIO_INVALID);
    assert(wire.selected_track == 0);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 4, 0, 1) == PEER_AUDIO_INVALID);
    assert(send(PEER_AUDIO_WRITE_RENDERER, 0, 6, 0, 1) == PEER_AUDIO_OK);
}

static void test_transport(void)
{
    const PeerAudioInfo *peer = &peer_audio_info;
    uint8_t bytes[] = {0x80, 0, 0x7f, 0xff};
    PeerAudioRequest write = {.command = PEER_AUDIO_WRITE, .generation = 1, .count = 2};
    uint32_t ticket = 0, second = 0;
    PeerAudioSnapshot snapshot;

    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    assert(peer->snapshot(&snapshot) == DK_E_BUSY);
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == DK_E_BUSY);
    wire.version = PEER_AUDIO_V3 - 1;
    assert(peer->snapshot(&snapshot) == DK_E_CONTRACT);
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == DK_E_CONTRACT);
    frame();
    assert(peer->submit(&write, bytes, sizeof(bytes) - 1, &ticket) == DK_E_FORMAT);
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == 0);
    memset(bytes, 0, sizeof(bytes));
    assert(peer->poll(ticket + 1) == DK_E_NOT_FOUND);
    assert(peer->poll(ticket) == PEER_AUDIO_PENDING);
    assert(peer->snapshot(&snapshot) == DK_E_BUSY);
    frame();
    assert(pcm[0][0] == INT16_MIN && pcm[0][1] == INT16_MAX);
    assert(peer->submit(&write, bytes, sizeof(bytes), &second) == DK_E_BUSY);
    assert(peer->poll(ticket) == PEER_AUDIO_OK);
    assert(peer->poll(ticket) == DK_E_NOT_FOUND);

    PeerAudioRequest publish = {.command = PEER_AUDIO_PUBLISH, .generation = 1, .count = 2};
    assert(peer->submit(&publish, NULL, 0, &second) == 0 && second != ticket);
    frame();
    assert(peer->poll(ticket) == DK_E_NOT_FOUND);
    assert(peer->poll(second) == PEER_AUDIO_OK);
    assert(peer->snapshot(&snapshot) == PEER_AUDIO_OK && snapshot.sample_generation == 1);
    assert(snapshot.published == 1 && snapshot.playing == 0);

    wire.request = wire.response = UINT32_MAX;
    assert(peer->submit(&write, bytes, sizeof(bytes), &ticket) == 0 && ticket == 1);
    frame();
    assert(peer->poll(ticket) == DK_E_BUSY); /* The published bank cannot be written. */
}
static void test_abandoned_reply_does_not_wedge_the_mailbox(void)
{
    const PeerAudioInfo *peer = &peer_audio_info;
    PeerAudioRequest request = {.command = PEER_AUDIO_SUSPEND_NOTES};
    uint32_t first = 0, next = 0;

    memset(&wire, 0, sizeof(wire));
    memset(&state, 0, sizeof(state));
    frame();
    assert(peer->submit(&request, NULL, 0, &first) == 0);
    peer->abandon(first);
    assert(peer->submit(&request, NULL, 0, &next) == DK_E_BUSY);
    assert(wire.request == first && wire.response != first);
    frame();
    assert(wire.response == first && state.notes_suspended);
    assert(peer->submit(&request, NULL, 0, &next) == 0 && next != first);
    peer->abandon(first);
    frame();
    assert(peer->poll(next) == 0);
}

int main(void)
{
    test_publication();
    test_full_spare_bank_plays_its_last_frame();
    test_selected_track();
    test_replacing_a_sample_blocks_new_notes_until_commit();
    test_renderer_slots();
    test_transport();
    test_abandoned_reply_does_not_wedge_the_mailbox();
    return 0;
}
