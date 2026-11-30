/* Host player of the SHOT peer voice (src/voice/peer/shot.c), driven by the peer voice host test, tests/voice-*.test.ts with the cases of tests/rig/shot.toml.
   It reads a script on stdin, one command a line, and prints what the voice rendered:
     pcm INDEX FRAMES RATE TOKEN FILE   publish pool entry INDEX: the first FRAMES int16 values of FILE (the left plane), mono
     poke WORD VALUE                    write a word of the record of the first published entry
     note NOTE VEL                      the pitch (NOTE << 8) and velocity of the next note
     params SMP START END PLAY PITCH    the parameter words
     trig                               note_on (the state is cleared as the host adapter does, the pool records stay)
     render N                           N blocks; prints `B STATUS HEX...` (32 words of float bits) for each and stops the voice at DK_DONE
   A block after the end is printed with status 1 and zeros. A read of PCM through a handle that no entry published aborts the run. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "voice/shot_voice.h"

#define MAX_PCM 16
static int16_t *pcm_table[MAX_PCM + 1];

const int16_t *shot_host_pcm(uint32_t base)
{
    if (base < 1 || base > MAX_PCM || !pcm_table[base]) {
        fprintf(stderr, "read of PCM through handle %u\n", base);
        abort();
    }
    return pcm_table[base];
}

int main(void)
{
    static shot_state state;
    uint32_t first_index = 0;
    int have_first = 0, running = 0;
    int32_t params[DK_MAX_PARAMS] = {0};
    dk_voice_in in = {0};
    float out[DK_BLOCK];
    char line[1024];
    /* the whole state starts as junk: the voice may not depend on it beyond what note_on clears */
    memset(&state, 0xa5, sizeof state);
    memset(state.pool, 0, sizeof state.pool);
    in.out = out;
    while (fgets(line, sizeof line, stdin)) {
        char cmd[16], path[900];
        unsigned a, b, c, d;
        int n;
        if (sscanf(line, "%15s", cmd) != 1)
            continue;
        if (!strcmp(cmd, "pcm") &&
            sscanf(line, "%*s %u %u %u %u %899s", &a, &b, &c, &d, path) == 5) {
            FILE *f = fopen(path, "rb");
            dk_sample_pool_entry *e = &state.pool[a];
            assert(f && a < SHOT_POOL_ENTRIES && b);
            pcm_table[a + 1] = malloc(b * sizeof(int16_t));
            assert(fread(pcm_table[a + 1], sizeof(int16_t), b, f) == b);
            fclose(f);
            e->frames = b;
            e->rate = c;
            e->channels = 1;
            e->fmt = DK_SAMPLE_POOL_FMT_PCM16;
            e->base_l = e->base_r = a + 1;
            e->token = d;
            e->ready = 1; /* last, as the host publishes */
            if (!have_first)
                first_index = a, have_first = 1;
        } else if (!strcmp(cmd, "poke") && sscanf(line, "%*s %u %u", &a, &b) == 2) {
            assert(have_first && a < DK_SAMPLE_POOL_ENTRY_WORDS);
            ((volatile uint32_t *)&state.pool[first_index])[a] = b;
        } else if (!strcmp(cmd, "note") && sscanf(line, "%*s %u %u", &a, &b) == 2) {
            in.pitch = (int32_t)(a << 8);
            in.velocity = (int32_t)(b << 8);
        } else if (!strcmp(cmd, "params")) {
            int32_t w[SHOT_P_COUNT];
            assert(sscanf(line, "%*s %d %d %d %d %d", &w[0], &w[1], &w[2], &w[3], &w[4]) == 5);
            memcpy(params, w, sizeof w);
        } else if (!strcmp(cmd, "trig")) {
            memset(&state, 0, offsetof(shot_state, pool));
            assert(shot_note_on(&state, &in, params) == 0);
            running = 1;
        } else if (!strcmp(cmd, "render") && sscanf(line, "%*s %d", &n) == 1) {
            while (n-- > 0) {
                int32_t status = DK_DONE;
                unsigned i;
                memset(out, 0, sizeof out);
                if (running) {
                    status = shot_render(&state, &in, params);
                    if (status & DK_DONE)
                        running = 0;
                }
                printf("B %d", status);
                for (i = 0; i < DK_BLOCK; ++i) {
                    uint32_t bits;
                    memcpy(&bits, &out[i], 4);
                    printf(" %08x", bits);
                }
                printf("\n");
            }
        } else {
            fprintf(stderr, "bad line: %s", line);
            return 2;
        }
    }
    return 0;
}
