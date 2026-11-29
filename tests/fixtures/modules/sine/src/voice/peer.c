/* test/sine, the peer voice: the machine contract in C for the ColdFire of a device without a SHARC DSP (the peer voice host, runtime/platform/peer-audio).
   A mono sine at the pitch of the note, at a fixed level of 0.25 of full scale; the SHARC voice (src/dsp/sine.s) is the other device's voice of the same machine.

   Position-independent code, integer arithmetic only: no FPU, no table, no library call and no 64-bit type. The floats of the block are built from their bits.
   The frequency is 440 Hz * 2^((semitone - 69) / 12): the exponential is a Taylor series in Q28. The sine is a parabola with one correction step
   (peak error 0.1 percent), from a phase of 24 bits per cycle. The voice does not read the gate (a trig of the peer-CPU device releases it after about 30 ms): it plays
   SINE_BLOCKS blocks of audio, then ends (DK_DONE). */
#include <dk/gen/machine.h>
#include <stddef.h>

#ifdef __m68k__
/* The packer takes one text section and one data section: -ffunction-sections and -fdata-sections would give each symbol its own. */
#define SINE_TEXT __attribute__((section(".text.voice")))
#define SINE_DATA __attribute__((section(".rodata.voice")))
#else
#define SINE_TEXT
#define SINE_DATA
#endif
#define INLINE static inline __attribute__((always_inline)) SINE_TEXT

#define SINE_BLOCKS 1000 /* about 0.67 s at 48 kHz with 32 frames per block */

typedef struct sine_state {
    uint32_t phase; /* 24 bits per cycle */
    uint32_t step;  /* phase added per sample */
    uint32_t left;  /* blocks still to play */
} sine_state;

SINE_DATA const dk_machine_desc sn_desc = {
    .magic = DK_MAGIC,
    .contract = DK_MACHINE_V1,
    .n_params = 0,
    .voices = 8,
    .state_bytes = sizeof(sine_state),
    .state_clear_bytes = sizeof(sine_state),
    .max_call_depth = 0,
    .stack_bytes = 64,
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

/* n * 2^-exponent as float bits, for 0 < n < 2^24 and exponent from 0 to 30. */
INLINE uint32_t float_bits(uint32_t n, uint32_t exponent)
{
    uint32_t top = 23;
    while (!(n >> top))
        --top;
    return ((127 + top - exponent) << 23) | ((n << (23 - top)) & 0x7fffff);
}

/* The phase step for a pitch in 1/256 semitones (note 69 is 440 Hz): 440 * 2^((pitch - 69 * 256) / 3072) * 2^24 / 48000, rounded. */
INLINE uint32_t step_of(int32_t pitch)
{
    int32_t s = pitch - 69 * 256; /* 1/256 semitones */
    int32_t n = s >= 0 ? s / 3072 : -((-s + 3071) / 3072);
    uint32_t r = (uint32_t)(s - n * 3072), x, p, k;
    if (n > 5)
        n = 5, r = 0;
    if (n < -8)
        n = -8, r = 0;
    /* 2^(r / 3072) = exp(x) in Q28, x = ln 2 * r / 3072 (ln 2 * 2^28 / 3072 = 60567.5) as a Taylor series of Horner steps */
    x = (r * 121135u) >> 1;
    p = 1u << 28;
    for (k = 10; k > 0; --k)
        p = (1u << 28) + mulsh(x, p, 28) / k;
    /* 440 Hz is 440 * 2^24 / 48000 = 153791.1 cycles per sample in Q24, times 10 here to keep the fraction */
    p = mulsh(1537911u, p, 28);
    p = n >= 0 ? p << n : (p + (1u << (-n - 1))) >> -n;
    p = (p + 5) / 10;
    return p;
}

SINE_TEXT int32_t sn_note_on(void *state, const dk_voice_in *in, const int32_t *params)
{
    sine_state *s = state;
    (void)params;
    s->phase = 0;
    s->step = step_of(in->pitch);
    s->left = SINE_BLOCKS;
    return 0;
}

SINE_TEXT int32_t sn_render(void *state, const dk_voice_in *in, const int32_t *params)
{
    sine_state *s = state;
    uint32_t *out = (uint32_t *)in->out;
    (void)params;
    if (!s->left) {
        for (uint32_t i = 0; i < DK_BLOCK; ++i)
            out[i] = 0;
        return DK_DONE;
    }
    --s->left;
    for (uint32_t i = 0; i < DK_BLOCK; ++i) {
        uint32_t u = (s->phase >> 8) & 0xffff; /* Q16 cycle */
        uint32_t h = u & 0x7fff;               /* Q15 position in the half cycle */
        uint32_t p = (4u * h * (32768u - h)) >> 15;
        uint32_t y = (25395u * p + 7373u * ((p * p) >> 15)) >> 15; /* 0 .. 32768 */
        out[i] = y ? float_bits(y, 17) | ((u >> 15) << 31) : 0;    /* 0.25 * y / 32768 */
        s->phase = (s->phase + s->step) & 0xffffff;
    }
    return DK_OK;
}
