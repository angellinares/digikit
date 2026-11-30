#include <stdio.h>
#include <string.h>
#include "cf/pool_alloc.h"

static spa_pool P;
static uint8_t H(int n, uint8_t *h)
{
    memset(h, n, 32);
    return 0;
}
static int32_t open_n(uint32_t pages, uint32_t ch, int id, uint32_t *idx)
{
    uint8_t h[32];
    H(id, h);
    return spa_open(&P, pages * 2048u / ch, ch, 1000u + id, 1, id ? h : 0, idx);
}
/* every page is exactly one of: free, or in a block that is not FREE; extents sorted, merged and in range */
static int invariant(void)
{
    static uint8_t owner[70000];
    uint32_t i, j, free_pages = 0, used = 0;
    memset(owner, 0, P.pages);
    for (i = 0; i < P.n_ext; i++) {
        if (!P.ext[i].count || P.ext[i].start + P.ext[i].count > P.pages)
            return 0;
        if (i && P.ext[i - 1].start + P.ext[i - 1].count >= P.ext[i].start)
            return 0;
        for (j = 0; j < P.ext[i].count; j++)
            owner[P.ext[i].start + j]++;
        free_pages += P.ext[i].count;
    }
    for (i = 0; i < SPA_BLOCKS; i++) {
        spa_block *b = &P.blk[i];
        if (b->state == SPA_FREE)
            continue;
        for (j = 0; j < b->channels * b->plane_pages; j++) {
            if (b->first_page + j >= P.pages)
                return 0;
            owner[b->first_page + j]++;
        }
        used += b->channels * b->plane_pages;
    }
    for (i = 0; i < P.pages; i++)
        if (owner[i] != 1)
            return 0;
    return free_pages + used == P.pages && P.n_ext <= SPA_EXTENTS;
}

int main(void)
{
    uint32_t a, b, c, d, i;
    dkpool_handle h;
    int32_t rc;

    /* range checks of spa_init */
    printf("init %d %d %d %d %d %d\n", spa_init(&P, 0x80531000u, 0x10000000u),
           spa_init(&P, 0x80530000u, 0x1000u), spa_init(&P, 0x80531800u, 0x1000u),
           spa_init(&P, 0x80531000u, 0), spa_init(&P, 0x90000000u, 0x10000001u),
           spa_init(&P, 0x9ff00000u, 0x00200000u));
    spa_init(&P, 0x80531000u, 0x10000000u);
    printf("big pages %u extents %u frames %u\n", P.pages, P.n_ext, spa_free_frames(&P));

    /* first fit, and the pages of a stereo block */
    spa_init(&P, 0x80531000u, 64u * 4096u);
    printf("plane %u %u %u %u\n", spa_plane_pages(1), spa_plane_pages(2048), spa_plane_pages(2049),
           spa_plane_pages(144000));
    rc = spa_open(&P, 3000, 2, 0, 0, 0, &a);
    spa_fill(&P, a, &h);
    printf("stereo %d idx %u first %u plane %u l %x r %x ch %u frames %u rate %u token %u\n", rc, a,
           P.blk[a].first_page, P.blk[a].plane_pages, h.base_l, h.base_r, h.channels, h.frames,
           h.rate, h.token);
    rc = spa_open(&P, 3000, 1, 0, 0, 0, &b);
    spa_fill(&P, b, &h);
    printf("mono %d first %u l==r %d token %u\n", rc, P.blk[b].first_page, h.base_l == h.base_r,
           h.token);
    printf("inv %d\n", invariant());
    /* abort in a mixed order: the extents merge back into one */
    spa_abort(&P, a);
    printf("hole n_ext %u\n", P.n_ext);
    spa_abort(&P, b);
    printf("merged n_ext %u frames %u\n", P.n_ext, spa_free_frames(&P));

    /* eviction: four blocks of 16 pages, released 2, 0, 3, 1; a 20-page block evicts 2, 0, 3 (the first run that fits is 32..63) */
    spa_init(&P, 0x80531000u, 64u * 4096u);
    {
        uint32_t id[4];
        for (i = 0; i < 4; i++) {
            open_n(16, 1, (int)i + 1, &id[i]);
            spa_ready(&P, id[i]);
        }
        printf("full %d\n", open_n(1, 1, 9, &d));
        spa_release(&P, id[2], P.blk[id[2]].token);
        spa_release(&P, id[0], P.blk[id[0]].token);
        spa_release(&P, id[3], P.blk[id[3]].token);
        spa_release(&P, id[1], P.blk[id[1]].token);
        printf("cached frames %u\n",
               spa_free_frames(&P)); /* all four cached and adjacent: 64 pages */
        rc = open_n(20, 1, 9, &d);
        printf("evict %d first %u entry %u cached %u free %u %u\n", rc, P.blk[d].first_page, d,
               P.blk[id[1]].state, P.blk[id[2]].state, P.blk[id[3]].state);
        printf("inv2 %d\n", invariant());
    }

    /* largest run: a READY block in the middle splits it */
    spa_init(&P, 0x80531000u, 64u * 4096u);
    open_n(10, 1, 1, &a);
    spa_ready(&P, a);
    open_n(10, 1, 2, &b);
    spa_ready(&P, b);
    open_n(10, 1, 3, &c);
    spa_ready(&P, c);
    spa_release(&P, a, P.blk[a].token);
    printf("run %u\n", spa_free_frames(&P) / 2048u); /* 10 cached | b | c | 34 free: 34 */
    spa_release(&P, c, P.blk[c].token);
    printf("run2 %u\n", spa_free_frames(&P) / 2048u); /* c cached joins the 34 free: 44 */
    spa_release(&P, b, P.blk[b].token);
    printf("run3 %u\n", spa_free_frames(&P) / 2048u); /* all: 64 */

    /* dedup and tokens */
    spa_init(&P, 0x80531000u, 64u * 4096u);
    {
        uint8_t hash[32];
        uint32_t x, y, t1, t2;
        H(5, hash);
        rc = spa_open(&P, 4096, 1, 777, 1, hash, &x);
        spa_ready(&P, x);
        t1 = P.blk[x].token;
        printf("new %d refs %u\n", rc, P.blk[x].refs);
        rc = spa_open(&P, 4096, 1, 777, 1, hash, &y);
        printf("share %d same %d refs %u token same %d\n", rc, x == y, P.blk[x].refs,
               P.blk[x].token == t1);
        rc = spa_open(&P, 4096, 1, 778, 1, hash, &y); /* another size: another identity */
        printf("other size %d differ %d\n", rc, x != y);
        spa_ready(&P, y);
        rc = spa_open(&P, 4096, 1, 777, 2, hash, &y); /* another hash kind */
        printf("other kind %d\n", rc);
        spa_abort(&P, y);
        spa_release(&P, x, t1);
        printf("one release state %u refs %u\n", P.blk[x].state, P.blk[x].refs);
        spa_release(&P, x, t1);
        printf("two releases state %u refs %u\n", P.blk[x].state, P.blk[x].refs);
        spa_release(&P, x, t1);
        printf("a third is ignored %u\n", P.blk[x].state);
        rc = spa_open(&P, 4096, 1, 777, 1, hash, &y);
        t2 = P.blk[y].token;
        printf("cache hit %d same %d new token %d current old %d new %d\n", rc, x == y, t2 > t1,
               spa_current(&P, x, t1), spa_current(&P, y, t2));
        printf("no id %d\n", spa_open(&P, 4096, 1, 777, 1, 0, &y));
        P.tokens = 0xffffffffu;
        printf("tokens %d\n", spa_open(&P, 4096, 1, 1, 1, 0, &y));
    }

    /* 64 blocks fill the table; the 65th needs an entry and finds no cached block */
    spa_init(&P, 0x80531000u, 128u * 4096u);
    for (i = 0; i < 64; i++) {
        rc = open_n(1, 1, 100 + (int)i, &a);
        if (rc != SPA_NEW)
            break;
        spa_ready(&P, a);
    }
    {
        int nx = open_n(1, 1, 99, &b);
        int iv = invariant();
        printf("table %u next %d inv %d\n", i, nx, iv);
    }

    /* a long run of random opens, releases and aborts keeps the books exact */
    spa_init(&P, 0x80531000u, 256u * 4096u);
    {
        uint32_t seed = 12345, ok = 1, n;
        for (n = 0; n < 20000; n++) {
            seed = seed * 1103515245u + 12345u;
            uint32_t r = (seed >> 8) % 100, k = (seed >> 16) % SPA_BLOCKS;
            if (r < 45) {
                rc = open_n(1 + (seed >> 4) % 9, 1 + (seed >> 12) % 2, 1 + (int)((seed >> 3) % 40),
                            &a);
                if (rc == SPA_NEW) {
                    if ((seed >> 20) & 1)
                        spa_ready(&P, a);
                    else
                        spa_abort(&P, a);
                }
            } else if (r < 90) {
                spa_release(&P, k, P.blk[k].token);
            } else {
                spa_evict_oldest(&P);
            }
            if (!invariant()) {
                ok = 0;
                break;
            }
        }
        printf("fuzz %u %u\n", ok, n);
    }
    return 0;
}
