/* digikit/shot, the peer voice: the machine contract in C for the ColdFire of a device without a SHARC DSP (the peer voice host,
   runtime/platform/peer-audio). The same playback as src/voice/dsp/shot.s, mono; the decoding is in src/voice/shot_voice.h.

   Position-independent code, integer arithmetic only: no FPU, no table, no library call and no 64-bit type. The floats of the block are built from
   their bits. Every function is `always_inline`, so no call and no absolute relocation is left.
   The pool rule (<dk/sample/pool.h>): `ready` and `token` of the record are read again in every block before the PCM is read, and the base is
   never kept from an earlier block. A record that is not ready or has another token than at note-on gives a silent block and DK_DONE. */
#include "voice/shot_voice.h"

#define INLINE static inline __attribute__((always_inline)) SHOT_TEXT

SHOT_DATA const dk_machine_desc shot_desc = {
    .magic = DK_MAGIC,
    .contract = DK_MACHINE_V1,
    .n_params = SHOT_P_COUNT,
    .voices =
        8, /* the digital tracks of the peer; 8 states of sizeof(shot_state) fit its voice slot */
    .state_bytes = sizeof(shot_state),
    .state_clear_bytes = offsetof(shot_state, pool),
    .max_call_depth = 0,
    .stack_bytes = 192,
};

SHOT_DATA const dk_voice_pool shot_pool = {
    .state_offset = offsetof(shot_state, pool),
    .entries = SHOT_POOL_ENTRIES,
};

/* The parameter defaults of src/shot_params.h: a newly chosen SHOT starts from them on a device that keeps the previous machine's knob words (payload.h, DKPV 3). */
SHOT_DATA const dk_voice_defaults shot_defaults = {
    .value = {[SHOT_P_SMP] = SHOT_D_SMP,
              [SHOT_P_START] = SHOT_D_START,
              [SHOT_P_END] = SHOT_D_END,
              [SHOT_P_PLAY] = SHOT_D_PLAY,
              [SHOT_P_PITCH] = SHOT_D_PITCH,
              DK_VOICE_NO_DEFAULT,
              DK_VOICE_NO_DEFAULT,
              DK_VOICE_NO_DEFAULT},
};

/* The high 32 bits of the 64-bit product. */
INLINE uint32_t mulhi(uint32_t a, uint32_t b)
{
    uint32_t ah = a >> 16, al = a & 0xffff, bh = b >> 16, bl = b & 0xffff;
    uint32_t ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
    uint32_t mid = (ll >> 16) + (lh & 0xffff) + (hl & 0xffff);
    return hh + (lh >> 16) + (hl >> 16) + (mid >> 16);
}

/* a * b >> s for 0 < s < 32, when the result fits 32 bits. */
INLINE uint32_t mulsh(uint32_t a, uint32_t b, uint32_t s)
{
    return (mulhi(a, b) << (32 - s)) | ((a * b) >> s);
}

/* frames * word / SHOT_WORD_SPAN rounded, at most frames. */
INLINE uint32_t frame_of(int32_t word, uint32_t frames)
{
    uint32_t w = word < 0 ? 0 : (uint32_t)word > SHOT_WORD_SPAN ? SHOT_WORD_SPAN : (uint32_t)word;
    uint32_t whole = frames / 32512u, rest = (frames % 32512u) * w;
    uint32_t f = whole * w + rest / 32512u;
    if (2 * (rest % 32512u) >= 32512u)
        ++f;
    return f > frames ? frames : f;
}

/* The cursor rate magnitude, Q16.16: srcrate / 48000 * 2^x with x in octaves = (semitones * 2048) / 24576. */
INLINE uint32_t rate_of(int32_t pitch, int32_t pitch_word, uint32_t rate_hz)
{
    int32_t s = (pitch - 60 * 256) * 8 + (pitch_word - SHOT_PITCH_NEUTRAL) * 3;
    int32_t n = s >= 0 ? s / 24576 : -((-s + 24575) / 24576);
    uint32_t r = (uint32_t)(s - n * 24576), base, p, x, k;
    if (n > 8)
        n = 8, r = 0;
    if (n < -8)
        n = -8, r = 0;
    /* 2^(r / 24576) = exp(x), x = ln2 * r / 24576 in Q28, as a Taylor series of Horner steps (error below 1e-9) */
    x = mulsh(186065280u, ((r << 15) + 1) / 3, 28);
    p = 1u << 28;
    for (k = 10; k > 0; --k)
        p = (1u << 28) + mulsh(x, p, 28) / k;
    base = ((rate_hz > (1u << 20) ? (1u << 20) : rate_hz) * 512 + 187) /
           375; /* srcrate * 65536 / 48000 */
    r = mulsh(base, (p + 2048) >> 12, 16);
    if (n >= 0) {
        r = r > (SHOT_RATE_MAX >> n) ? SHOT_RATE_MAX : r << n;
    } else {
        r = (r + (1u << (-n - 1))) >> -n;
    }
    return r < 1 ? 1 : r > SHOT_RATE_MAX ? SHOT_RATE_MAX : r;
}

/* The float32 bits of sign * t / 2^31 (t below 2^31), rounded. */
INLINE uint32_t float_bits(uint32_t t, uint32_t negative)
{
    uint32_t top = 30, mant;
    if (!t)
        return 0;
    while (!(t >> top))
        --top;
    if (top > 23) {
        t += 1u << (top - 24);
        if (t >> (top + 1))
            ++top;
        mant = (t >> (top - 23)) & 0x7fffff;
    } else {
        mant = (t << (23 - top)) & 0x7fffff;
    }
    return (negative << 31) | ((127 + top - 31) << 23) | mant;
}

/* float32 bits to the 32-bit fixed point gain G * 2^32 (G below 1): mantissa 1.m * 2^e. */
INLINE uint32_t gain_q32(uint32_t bits)
{
    uint32_t mant = (bits & 0x7fffff) | 0x800000;
    uint32_t down = 127 - ((bits >> 23) & 0xff); /* the value is mant * 2^-(down + 23) */
    return mant << (32 - 23 - down);
}

/* The pool entry that plays for an SMP word: the word's unit (0 .. 127, so a modulated word anywhere in 0 .. 0x7f00 selects) clamped to the last slot,
   then the nearest published entry at or below it, else the nearest above; SHOT_POOL_ENTRIES when none is published. */
INLINE uint32_t shot_select(const shot_state *s, int32_t word)
{
    uint32_t sel = word <= 0 ? 0 : (uint32_t)word >> 8, i;
    if (sel >= SHOT_POOL_ENTRIES)
        sel = SHOT_POOL_ENTRIES - 1;
    for (i = sel + 1; i-- > 0;)
        if (s->pool[i].ready)
            return i;
    for (i = sel + 1; i < SHOT_POOL_ENTRIES; ++i)
        if (s->pool[i].ready)
            return i;
    return SHOT_POOL_ENTRIES;
}

SHOT_TEXT int32_t shot_note_on(void *state, const dk_voice_in *in, const int32_t *params)
{
    shot_state *s = state;
    uint32_t index = shot_select(s, params[SHOT_P_SMP]);
    const volatile dk_sample_pool_entry *e;
    uint32_t frames, start, end, mode;
    (void)in;
    s->token = 0;
    s->done = 1;
    if (index >= SHOT_POOL_ENTRIES)
        return 0; /* no published entry: render ends the voice */
    e = &s->pool[index];
    if (!e->ready || e->fmt != DK_SAMPLE_POOL_FMT_PCM16 || !e->frames)
        return 0;
    frames = e->frames;
    s->token = e->token;
    s->entry = index;
    start = frame_of(params[SHOT_P_START], frames);
    end = frame_of(params[SHOT_P_END], frames);
    if (start >= end)
        return 0; /* nothing to play */
    mode = (uint32_t)params[SHOT_P_PLAY] >> 8;
    s->index = (int32_t)(mode > SHOT_PLAY_REV_LOOP ? start : end - 1);
    s->frac = 0;
    s->done = 0;
    return 0;
}

SHOT_TEXT int32_t shot_render(void *state, const dk_voice_in *in, const int32_t *params)
{
    shot_state *s = state;
    uint32_t *out = (uint32_t *)in->out;
    const volatile dk_sample_pool_entry *e = &s->pool[s->entry & (SHOT_POOL_ENTRIES - 1)];
    int32_t v[DK_BLOCK];
    uint32_t i, mode, frames, rate, base, gain, step;
    int32_t lo, hi, idx, end, start;
    uint32_t frac, forced = 0, done = 0, reverse, loop;
    const int16_t *pcm;
    for (i = 0; i < DK_BLOCK; ++i)
        out[i] = 0, v[i] = 0;
    if (s->done || !s->token)
        return DK_DONE;
    /* the pool rule: ready and token before anything is read, the fields next, and the same check again before the PCM */
    if (!e->ready || e->token != s->token)
        goto stale;
    frames = e->frames;
    rate = e->rate;
    base = e->base_l;
    if (!e->ready || e->token != s->token || !frames)
        goto stale;
    pcm = SHOT_PCM(base);

    mode = (uint32_t)params[SHOT_P_PLAY] >> 8;
    mode = mode > SHOT_PLAY_FWD ? SHOT_PLAY_FWD : mode;
    reverse = mode <= SHOT_PLAY_REV_LOOP;
    loop = mode == SHOT_PLAY_REV_LOOP || mode == SHOT_PLAY_FWD_LOOP;
    start = (int32_t)frame_of(params[SHOT_P_START], frames);
    end = (int32_t)frame_of(params[SHOT_P_END], frames);
    rate = rate_of(in->pitch, params[SHOT_P_PITCH], rate);
    lo = reverse || loop ? start : 0;
    hi = end;
    idx = s->index;
    frac = s->frac;
    /* a cursor outside the range: a loop goes into the region, anything else renders this block over the whole sample and ends the voice */
    if (idx < lo || idx >= hi) {
        if (loop && lo < hi) {
            idx = reverse ? hi - 1 : lo;
        } else {
            lo = 0;
            hi = (int32_t)frames;
            forced = 1;
        }
    }
    for (i = 0; i < DK_BLOCK; ++i) {
        int32_t a, b, next;
        uint32_t keep = 65536u - frac;
        if (idx < lo || idx >= hi) {
            done = 1;
            break;
        }
        a = pcm[idx];
        next = idx + 1;
        if (loop && !forced && !reverse && next >= hi)
            next = lo;
        else if (next > hi - 1)
            next = hi - 1;
        b = pcm[next];
        v[i] = (int32_t)((uint32_t)a * keep + (uint32_t)b * frac);
        if (reverse) {
            idx -= (int32_t)(rate >> 16);
            if (frac < (rate & 0xffff)) {
                --idx;
                frac += 65536u;
            }
            frac -= rate & 0xffff;
        } else {
            frac += rate & 0xffff;
            idx += (int32_t)(rate >> 16) + (int32_t)(frac >> 16);
            frac &= 0xffff;
        }
        if (idx < lo || idx >= hi) {
            if (loop && hi - lo >= 2 && !forced)
                idx += idx >= hi ? lo - hi : hi - lo; /* wrap by the region length, once */
            if (idx < lo || idx >= hi) {
                done = 1;
                break;
            }
        }
    }
    if (forced)
        done = 1;
    s->index = idx;
    s->frac = frac;
    s->done = done;
    gain = gain_q32(SHOT_GAIN_BITS);
    step = done ? gain_q32(SHOT_RAMP_STEP_BITS) : 0;
    for (i = 0; i < DK_BLOCK; ++i) {
        uint32_t magnitude, negative = 0;
        int32_t x = v[i];
        if (x < 0) {
            negative = 1;
            magnitude = 0u - (uint32_t)x;
        } else {
            magnitude = (uint32_t)x;
        }
        out[i] = float_bits(mulhi(magnitude, gain), negative);
        gain -= step;
    }
    return done ? DK_DONE : DK_OK;
stale:
    s->done = 1;
    return DK_DONE;
}
