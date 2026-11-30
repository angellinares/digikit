#include <stdio.h>
#include <string.h>
#include "cf/pool_wire.h"

static void halves(uint16_t *h, uint16_t st, uint16_t err, uint32_t count, uint16_t last)
{
    h[0] = SPW_ACK_MAGIC;
    h[1] = SPW_ACK_VERSION;
    h[2] = st;
    h[3] = err;
    h[4] = count & 0xffff;
    h[5] = count >> 16;
    h[6] = last;
    h[7] = (spw_ack_sum(h) ^ SPW_ACK_XOR) & 0xffff;
}

int main(void)
{
    uint32_t t = spw_tag(0x1ff, 0x1234567), i;
    uint16_t h[8];
    spw_ack a;
    spw_snap s;
    spw_x x;
    uint8_t hdr[64];
    uint32_t frames, ch;
    printf("tag %x %u %x %x\n", spw_tag(1, 5), spw_tag_seq(t), spw_tag_page(t),
           spw_tag_last(spw_tag(7, 0x1234)));

    /* the receiver's rule: new, repeat, wrong seq, bad prefix, index out of the range */
    printf("rule %u %u %u %u %u %u %u\n", spw_dsp_rule(spw_tag(0, 0), spw_tag(1, 7), 256),
           spw_dsp_rule(spw_tag(1, 7), spw_tag(1, 7), 256),
           spw_dsp_rule(spw_tag(1, 7), spw_tag(1, 8), 256),
           spw_dsp_rule(spw_tag(1, 7), spw_tag(3, 8), 256),
           spw_dsp_rule(spw_tag(255, 7), spw_tag(0, 8), 256),
           spw_dsp_rule(spw_tag(1, 7), 0xc0100008u, 256),
           spw_dsp_rule(spw_tag(1, 7), spw_tag(2, 256), 256));

    /* the acknowledgement: good, then every kind of wrong */
    halves(h, 1, 0x0305, 0x10002, 0x0402);
    {
        int d = spw_ack_decode(h, &a);
        printf("ack %d %u %u %u %x %x\n", d, a.status, a.error, a.errcount, a.count, a.last);
    }
    halves(h, 1, 0, 0, 0);
    h[0] = 0x5351;
    h[7] = (spw_ack_sum(h) ^ SPW_ACK_XOR) & 0xffff;
    printf("bad magic %d\n", spw_ack_decode(h, &a));
    halves(h, 1, 0, 0, 0);
    h[1] = 1;
    h[7] = (spw_ack_sum(h) ^ SPW_ACK_XOR) & 0xffff;
    printf("bad version %d\n", spw_ack_decode(h, &a));
    halves(h, 4, 0, 0, 0);
    printf("bad status %d\n", spw_ack_decode(h, &a));
    halves(h, 1, 0, 5, 9);
    for (i = 0; i < 8; i++) {
        uint16_t keep = h[i];
        h[i] ^= 0x0100;
        if (spw_ack_decode(h, &a))
            printf("torn %u accepted\n", i);
        h[i] = keep;
    }
    printf("torn done\n");
    /* the snapshot: odd sequence and a change during the read fail, a stored invalid value reads as nothing */
    memset(&s, 0, sizeof s);
    spw_snap_store(&s, 0, &a);
    printf("snap empty %d\n", spw_snap_read(&s, &a));
    halves(h, 1, 0, 5, 9);
    spw_ack_decode(h, &a);
    spw_snap_store(&s, 1, &a);
    {
        int sr = spw_snap_read(&s, &a);
        printf("snap %d %u\n", sr, a.count);
    }
    s.seq++;
    printf("snap odd %d\n", spw_snap_read(&s, &a));
    s.seq++;

    /* the page state machine */
    {
        spw_ack arm = {1, 0, 0, 10, spw_tag_last(spw_tag(4, 99))}, ok = arm, err = arm, dead = arm;
        int32_t r;
        spw_begin(&x, 100);
        {
            int w1 = spw_poll(&x, 100, 0);
            int w2 = spw_poll(&x, 399, 0);
            printf("wait %d %d\n", w1, w2);
        }
        printf("armed timeout %d\n", spw_poll(&x, 400, 0));
        spw_begin(&x, 100);
        r = spw_poll(&x, 101, &arm);
        printf("ready %d next %x\n", r, spw_next_tag(&x, 6));
        spw_sent(&x, spw_next_tag(&x, 6), 101);
        {
            int p1 = spw_poll(&x, 102, &arm);
            int p2 = spw_poll(&x, 175, 0);
            printf("pending %d %d\n", p1, p2);
        } /* no news, then just before the deadline */
        printf("resend at 176 %d\n", spw_poll(&x, 176, 0));
        spw_resent(&x, 176);
        ok.count = 11;
        ok.last = spw_tag_last(spw_tag(5, 6));
        {
            int k1 = spw_poll(&x, 177, &ok);
            uint32_t bc = x.base_count;
            uint32_t nt = spw_next_tag(&x, 7);
            printf("acked %d base %u next %x\n", k1, bc, nt);
        }
        /* a stale error (same error count) is not ours; a new one ends the load; the code decides the kind */
        spw_begin(&x, 0);
        err.status = SPW_ST_ERROR;
        err.errcount = 3;
        err.error = SPW_ERR_SEQ;
        spw_poll(&x, 1, &err);
        spw_sent(&x, spw_next_tag(&x, 1), 1);
        printf("stale %d", spw_poll(&x, 2, &err));
        err.errcount = 4;
        printf(" new %d", spw_poll(&x, 3, &err));
        err.error = 9;
        printf(" other %d\n", spw_poll(&x, 3, &err));
        /* a count that did not move, or a different page, is no acknowledgement */
        spw_begin(&x, 0);
        spw_poll(&x, 1, &arm);
        spw_sent(&x, spw_next_tag(&x, 6), 1);
        ok = arm;
        ok.last = spw_tag_last(spw_tag(5, 6));
        printf("count same %d", spw_poll(&x, 2, &ok));
        ok.count = 11;
        ok.last = spw_tag_last(spw_tag(5, 7));
        printf(" other page %d", spw_poll(&x, 2, &ok));
        ok.last = spw_tag_last(spw_tag(5, 6));
        ok.status = SPW_ST_UNARMED;
        printf(" unarmed %d\n", spw_poll(&x, 2, &ok));
        /* three resends, then the timeout; dead wins at any time */
        spw_begin(&x, 0);
        spw_poll(&x, 1, &arm);
        spw_sent(&x, spw_next_tag(&x, 6), 1);
        printf("deadline");
        for (i = 0; i < 4; i++) {
            r = spw_poll(&x, 1 + 75 * (i + 1), 0);
            printf(" %d", r);
            if (r == SPW_RESEND)
                spw_resent(&x, 1 + 75 * (i + 1));
        }
        dead.status = SPW_ST_DEAD;
        printf(" dead %d\n", spw_poll(&x, 2000, &dead));
        /* the clock wraps */
        spw_begin(&x, 0xfffffff0u);
        {
            int q1 = spw_poll(&x, 0xfffffff0u + 299, 0);
            int q2 = spw_poll(&x, 0xfffffff0u + 300, 0);
            printf("wrap %d %d\n", q1, q2);
        }
    }

    /* the file header */
    memset(hdr, 0, 64);
    hdr[1] = 1;
    hdr[7] = 0x20;
    hdr[5] = 0x01;
    hdr[10] = 0xbb;
    hdr[11] = 0x80;
    hdr[0x14] = 0x7f; /* pcm = 0x10020 */
    printf("hdr %d", spw_header(hdr, 64 + 0x10020 + 16, &frames, &ch));
    printf(" %u %u", frames, ch);
    printf(" size %d", spw_header(hdr, 64 + 0x10020 + 17, &frames, &ch));
    printf(" notrailer %d", spw_header(hdr, 64 + 0x10020, &frames, &ch));
    printf(" short %d", spw_header(hdr, 64 + 0x10020 - 2, &frames, &ch));
    hdr[1] = 2;
    printf(" stereo flag 2 %d", spw_header(hdr, 64 + 0x10020 + 16, &frames, &ch));
    hdr[1] = 1;
    hdr[11] = 0x81;
    printf(" rate %d", spw_header(hdr, 64 + 0x10020 + 16, &frames, &ch));
    hdr[11] = 0x80;
    hdr[40] = 1;
    printf(" reserved %d", spw_header(hdr, 64 + 0x10020 + 16, &frames, &ch));
    hdr[40] = 0;
    hdr[7] = 0x22;
    printf(" frame %d", spw_header(hdr, 64 + 0x10022 + 16, &frames, &ch));
    hdr[7] = 0x20;
    hdr[1] = 0;
    hdr[7] = 0x22;
    printf(" mono %d", spw_header(hdr, 64 + 0x10022 + 16, &frames, &ch));
    printf(" %u %u\n", frames, ch);

    /* chunks: where to read */
    {
        spw_chunk c;
        spw_chunk_of(2, 5000, 0, &c);
        printf("chunk %u %u %u %u", c.sector, c.sectors, c.skip, c.frames);
        spw_chunk_of(2, 5000, 2, &c);
        printf(" %u %u %u %u", c.sector, c.sectors, c.skip, c.frames);
        spw_chunk_of(1, 5000, 1, &c);
        printf(" %u %u %u %u", c.sector, c.sectors, c.skip, c.frames);
        spw_chunk_of(1, 2048, 0, &c);
        printf(" %u %u %u %u\n", c.sector, c.sectors, c.skip, c.frames);
    }

    /* reads: for many sizes, the reads taken one after the other cover every chunk once and in order, stay inside the file and inside 128
     * sectors, and each chunk lies whole inside its read, at the file offset it must have */
    {
        static const uint32_t sizes[] = {1,     2047,  2048,  2049,  4096,  5000,   14336, 14337,
                                         16384, 30720, 30721, 61440, 61441, 144000, 480000};
        uint32_t ch, n, bad = 0, reads = 0, pages = 0;
        for (ch = 1; ch <= 2; ch++)
            for (n = 0; n < sizeof sizes / sizeof sizes[0]; n++) {
                uint32_t frames = sizes[n], total = (frames + 2047) / 2048, c = 0, j,
                         file_sectors = (64 + frames * 2 * ch + 16 + 511) / 512;
                while (c < total) {
                    spw_span s;
                    spw_span_of(ch, frames, c, &s);
                    reads++;
                    if (s.chunks < 1 || s.sectors < 1 || s.sectors > 128 ||
                        s.sector + s.sectors > file_sectors)
                        bad++;
                    for (j = 0; j < s.chunks; j++, c++) {
                        spw_chunk k;
                        uint32_t at = s.skip + j * 4096 * ch, end;
                        spw_chunk_of(ch, frames, c, &k);
                        end = at + k.frames * 2 * ch;
                        if (end > s.sectors * 512 || s.sector * 512 + at != 64 + c * 4096 * ch)
                            bad++;
                        pages += ch;
                    }
                    if (c < total && s.chunks != (ch == 1 ? 15u : 7u))
                        bad++; /* only the last read of a sample may be short */
                }
            }
        printf("spans bad %u reads %u pages %u\n", bad, reads, pages);
    }

    /* page data: stereo is deinterleaved by halfword, mono copied, the rest of every page is zero */
    {
        static uint8_t src[8192], l[4096], r[4096], m[4096];
        uint32_t k, bad = 0;
        for (k = 0; k < 8192; k++)
            src[k] = (uint8_t)(k * 7 + 3);
        memset(l, 0xaa, 4096);
        memset(r, 0xbb, 4096);
        memset(m, 0xcc, 4096);
        spw_page_stereo(src, 1500, l, r);
        for (k = 0; k < 1500; k++) {
            if (l[2 * k] != src[4 * k] || l[2 * k + 1] != src[4 * k + 1] ||
                r[2 * k] != src[4 * k + 2] || r[2 * k + 1] != src[4 * k + 3])
                bad++;
        }
        for (k = 3000; k < 4096; k++)
            if (l[k] || r[k])
                bad++;
        spw_page_mono(src, 777, m);
        for (k = 0; k < 1554; k++)
            if (m[k] != src[k])
                bad++;
        for (k = 1554; k < 4096; k++)
            if (m[k])
                bad++;
        printf("pages bad %u\n", bad);
    }
    return 0;
}
