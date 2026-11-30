#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static unsigned char peek_mem[64];
#define DEBUG_READ8(a) (peek_mem[(a) - 4096u])
static unsigned int fake_clk;
#define DEBUG_READ32(a) (fake_clk)
#include "debug.c"

static void (*the_span)(const dk_span *);
static uint32_t (*the_span_clock)(void);
static int span_busy, span_noclock;
static u32 runtime_version = DK_SPAN_START_TICK_VERSION;
uint32_t dk_module_ctx_runtime_version(dk_module_ctx *c)
{
    (void)c;
    return runtime_version;
}
int32_t dk_span_sink_set(uint8_t *emit, uint8_t *clock)
{
    if (span_busy && emit)
        return DK_E_BUSY;
    the_span = (void (*)(const dk_span *))emit;
    the_span_clock = (uint32_t (*)(void))clock;
    return 0;
}
static uint32_t poll_owner[4], poll_fn[4];
uint32_t dk_debug_poll(uint32_t slot, uint32_t *fn)
{
    if (slot > 3 || !poll_owner[slot])
        return 0;
    if (fn)
        *fn = poll_fn[slot];
    return poll_owner[slot];
}
uint32_t dk_debug_span_clock(uint32_t *hz)
{
    *hz = 150000000u;
    return span_noclock ? 0u : 0x1000u;
}

static void (*the_sink)(const Ev *);
static void (*the_tick)(void);
static dk_host_cmd_fn *the_cmd;
static dk_host_cmd_fn *the_profile;
static dk_host_cmd_fn *the_dsp;
static dk_host_cmd_fn *the_setup;
/* dk_debug_setup as a fake: the calls it got and what it answers (`setupres`); a machine or filter type is "set" when it answers 0 */
static uint32_t setup_calls, setup_op, setup_track, setup_ty;
static int32_t setup_result;
static unsigned setup_reg[2];
int32_t dk_debug_setup(uint32_t op, uint32_t track, uint32_t ty)
{
    setup_calls++;
    setup_op = op;
    setup_track = track;
    setup_ty = ty;
    return setup_result;
}
/* the runtime's DSP stats control and mirror, as fakes: the control is the span channel owner's (the sink is set); a sweep is `fake_sweep` (0: none) */
static unsigned ctl_on, ctl_gen, ctl_calls, fake_sweep;
int32_t dk_dsp_stats_ctl(uint32_t on, uint32_t clear)
{
    if (!the_span)
        return DK_E_BUSY;
    ctl_on = on;
    ctl_gen = clear;
    ctl_calls++;
    return 0;
}
uint32_t dk_dsp_stats_read(uint32_t *out, uint32_t max)
{
    for (uint32_t i = 0; i < max && i < 100; i++)
        out[i] = fake_sweep ? 1000u * fake_sweep + i : 0;
    if (max > 102) {
        out[100] = fake_sweep;
        out[101] = 2;
        out[102] = 3;
    }
    return fake_sweep;
}
static u32 clock_blocks;
static int32_t track_ty[16];
static int project = 1;
static int32_t sel_track;
static int16_t sel_words[101];
static u32 ranges[2][2];
static u32 n_ranges;
static u32 view_object, view_class, view_reads;
static int view_supported = 1;
static int32_t parameter_value;
static u32 parameter_reads;

int32_t dk_debug_read_parameter(uint32_t scope, uint32_t track, uint32_t word, int32_t *out)
{
    if ((scope != 1 || track != 0 || word != 28) && (scope != 2 || track != 0 || word != 35))
        return DK_E_NOT_FOUND;
    if (out) {
        parameter_reads++;
        *out = parameter_value;
    }
    return 0;
}

static u32 heap_words[3];
static int32_t heap_rc;
static u32 heap_reads;
int32_t dk_debug_heap(uint32_t *out)
{
    heap_reads++;
    if (heap_rc)
        return heap_rc;
    for (int i = 0; i < 3; i++)
        out[i] = heap_words[i];
    return 0;
}

int32_t dk_debug_top_view(uint32_t *out)
{
    if (!view_supported)
        return DK_E_NOT_FOUND;
    if (out) {
        view_reads++;
        out[0] = view_object;
        out[1] = view_class;
    }
    return 0;
}

void dk_debug_log_sink_set(uint8_t *s, uint8_t *t)
{
    the_sink = (void (*)(const Ev *))s;
    the_tick = (void (*)(void))t;
}
uint32_t dk_time_blocks(void)
{
    return clock_blocks;
}
uint32_t dk_debug_peek(uint32_t i, uint32_t *out)
{
    if (i < n_ranges) {
        out[0] = ranges[i][0];
        out[1] = ranges[i][1];
    }
    return n_ranges;
}
int32_t dk_debug_track_type(uint32_t t)
{
    return !project ? -2 : t < 16 ? track_ty[t] : -1;
}
int32_t dk_debug_selected_params(int16_t *out, uint32_t n)
{
    if (!project)
        return -2;
    if (sel_track < 0)
        return -3;
    for (uint32_t i = 0; i < n; i++)
        out[i] = sel_words[i];
    return sel_track;
}
void dk_log_event(uint32_t kind, uint32_t flags, const uint32_t *a)
{
    Ev e = {0, clock_blocks, (u16)kind, (u16)flags, {a[0], a[1], a[2], a[3], a[4]}};
    if (!the_sink) {
        printf("late %u %d\n", (unsigned)kind, (int)a[4]);
        return;
    } /* after fini: the runtime's own ring */
    the_sink(&e);
}
void dk_log(uint32_t level, const char *m, uint32_t v)
{
    (void)level;
    (void)m;
    (void)v;
}
/* the services of the card log: linked, not run (the open calls fail, so the card log is off) */
int32_t dk_files_open(dk_module_ctx *c, dk_files **o)
{
    (void)c;
    (void)o;
    return DK_E_NOT_FOUND;
}
int32_t dk_settings_open(dk_module_ctx *c, dk_settings **o)
{
    (void)c;
    (void)o;
    return DK_E_NOT_FOUND;
}
int32_t dk_settings_get(dk_settings *s, const char *k, void *o, uint32_t cap)
{
    (void)s;
    (void)k;
    (void)o;
    (void)cap;
    return DK_E_SET_OFF;
}
int32_t dk_settings_put(dk_settings *s, const char *k, const void *v, uint32_t n)
{
    (void)s;
    (void)k;
    (void)v;
    (void)n;
    return DK_E_SET_OFF;
}
int32_t dk_io_post(dk_io_step_fn *s, dk_io_done_fn *d, void *a)
{
    (void)s;
    (void)d;
    (void)a;
    return DK_E_BUSY;
}
int32_t dk_io_cancel(int32_t id)
{
    (void)id;
    return 0;
}
void dk_io_wake(int32_t id)
{
    (void)id;
}
int32_t dk_files_create(dk_files *f, uint32_t r, const char *p, uint32_t n, const void *h,
                        uint32_t fl)
{
    (void)f;
    (void)r;
    (void)p;
    (void)n;
    (void)h;
    (void)fl;
    return DK_E_STATE;
}
int32_t dk_files_write(dk_files *f, int32_t h, uint32_t o, const void *b, uint32_t n)
{
    (void)f;
    (void)h;
    (void)o;
    (void)b;
    (void)n;
    return DK_E_STATE;
}
int32_t dk_files_close(dk_files *f, int32_t h, void *o)
{
    (void)f;
    (void)h;
    (void)o;
    return DK_E_STATE;
}
int32_t dk_files_abort(dk_files *f, int32_t h)
{
    (void)f;
    (void)h;
    return DK_E_STATE;
}
void dk_ui_menu_add_toggle(dk_ui_menu *m, const char *t, int32_t *v, dk_ui_action_fn *f, void *a)
{
    (void)m;
    (void)t;
    (void)v;
    (void)f;
    (void)a;
}
void dk_ui_menu_add_text(dk_ui_menu *m, const char *t)
{
    (void)m;
    (void)t;
}
uint32_t dk_text_itoa(char *o, int32_t v)
{
    (void)o;
    (void)v;
    return 0;
}
uint32_t dk_text_utoa(char *o, uint32_t v)
{
    (void)o;
    (void)v;
    return 0;
}
static unsigned reg_first, reg_count;
int32_t dk_host_register(uint32_t first, uint32_t count, dk_host_cmd_fn *h)
{
    /* the first range is the log commands, the second the profiling commands; both print as one line */
    if (!the_cmd) {
        the_cmd = h;
        reg_first = first;
        reg_count = count;
        return 0;
    }
    if (!the_profile) {
        the_profile = h;
        printf("reg %u %u %u %u", reg_first, reg_count, first, count);
        return 0;
    }
    if (!the_dsp) {
        the_dsp = h;
        printf(" %u %u\n", first, count);
        return 0;
    }
    the_setup = h;
    setup_reg[0] = first;
    setup_reg[1] = count;
    return 0;
}

int main(int argc, char **argv)
{
    char line[4096];
    for (int k = 1; k < argc; k++) {
        if (!strcmp(argv[k], "later-load"))
            fake_clk = 200;
        if (!strcmp(argv[k], "noclock"))
            span_noclock = 1;
        if (!strcmp(argv[k], "busy"))
            span_busy = 1;
        if (!strcmp(argv[k], "old-runtime"))
            runtime_version = DK_SPAN_START_TICK_VERSION - 1u;
    }
    {
        int init_rc = (int)dk_module.init(NULL);
        printf("init %d %d\n", init_rc, the_sink != NULL);
    }
    while (fgets(line, sizeof line, stdin)) {
        unsigned a, b, c, d;
        char hex[2048];
        if (sscanf(line, "ev %u %x %u", &a, &b, &c) == 3) {
            /* kind, flags, first argument */
            Ev e = {0, clock_blocks, (u16)a, (u16)b, {c, 0, 0, 0, 0}};
            the_sink(&e);
        } else if (sscanf(line, "clock %u", &a) == 1) {
            clock_blocks = a;
        } else if (sscanf(line, "span %u %u %u", &a, &b, &c) == 3) {
            /* owner, ticks, number of spans */
            if (runtime_version >= DK_SPAN_START_TICK_VERSION) {
                dk_span s = {a, b, fake_clk - b};
                while (c--)
                    the_span(&s);
            } else {
                u32 s[] = {a, b};
                while (c--)
                    the_span((const dk_span *)s);
            }
        } else if (sscanf(line, "trace %u %u %u", &a, &b, &c) == 3) {
            /* owner, start, duration; emit on or after the span's end */
            dk_span s = {a, c, b};
            the_span(&s);
        } else if (sscanf(line, "setclk %u", &a) == 1) {
            fake_clk = a;
        } else if (!strncmp(line, "readclk", 7)) {
            printf("clk %u\n", the_span_clock());
        } else if (!strncmp(line, "sinkstat", 8)) {
            printf("sink %d %d\n", the_span != NULL, the_span_clock != NULL);
        } else if (sscanf(line, "range %u %u", &a, &b) == 2) {
            ranges[n_ranges][0] = a;
            ranges[n_ranges][1] = b;
            n_ranges++;
        } else if (sscanf(line, "peekmem %u", &a) == 1) {
            ranges[n_ranges][0] = 4096;
            ranges[n_ranges][1] = 4096 + sizeof peek_mem;
            n_ranges++;
            for (b = 0; b < sizeof peek_mem; b++)
                peek_mem[b] = (u8)(a + b);
        } else if (sscanf(line, "track %u %d", &a, &c) == 2) {
            track_ty[a] = (int32_t)c;
        } else if (sscanf(line, "sel %d", &c) == 1) {
            sel_track = (int32_t)c;
        } else if (sscanf(line, "word %u %d", &a, &c) == 2) {
            sel_words[a] = (int16_t)c;
        } else if (sscanf(line, "view %u %u", &a, &b) == 2) {
            view_object = a;
            view_class = b;
        } else if (sscanf(line, "viewport %u", &a) == 1) {
            view_supported = a != 0;
        } else if (!strncmp(line, "viewreads", 9)) {
            printf("viewreads %u\n", view_reads);
        } else if (sscanf(line, "heap %u %u %u", &a, &b, &c) == 3) {
            heap_words[0] = a;
            heap_words[1] = b;
            heap_words[2] = (u32)c;
        } else if (sscanf(line, "heaprc %d", &c) == 1) {
            heap_rc = (int32_t)c;
        } else if (!strncmp(line, "heapreads", 9)) {
            printf("heapreads %u\n", heap_reads);
        } else if (sscanf(line, "parameter %u", &a) == 1) {
            parameter_value = (int32_t)a;
        } else if (!strncmp(line, "parameterreads", 14)) {
            printf("parameterreads %u\n", parameter_reads);
        } else if (sscanf(line, "poll %u %u %x", &a, &b, &c) == 3) {
            poll_owner[a] = b;
            poll_fn[a] = (uint32_t)c;
        } else if (sscanf(line, "dspsweep %u", &a) == 1) {
            fake_sweep = a;
        } else if (!strncmp(line, "dspctl", 6)) {
            printf("ctl %u %u %u\n", ctl_on, ctl_gen, ctl_calls);
        } else if (sscanf(line, "setupres %d", &c) == 1) {
            setup_result = (int32_t)c;
        } else if (!strncmp(line, "setupreg", 8)) {
            printf("setupreg %u %u\n", setup_reg[0], setup_reg[1]);
        } else if (!strncmp(line, "setupcalls", 10)) {
            printf("setup %u %u %u %u\n", setup_calls, setup_op, setup_track, setup_ty);
        } else if (!strncmp(line, "noproject", 9)) {
            project = 0;
        } else if (!strncmp(line, "project", 7)) {
            project = 1;
        } else if (!strncmp(line, "modtick", 7)) {
            dk_module.tick(NULL);
        } else if (!strncmp(line, "slot", 4)) {
            the_tick();
        } else if (sscanf(line, "cmd %u %2047s", &a, hex) == 2 || sscanf(line, "cmd %u", &a) == 1) {
            u8 body[200], out[1024];
            u32 len = 0, i;
            if (sscanf(line, "cmd %u %2047s", &a, hex) != 2)
                hex[0] = 0;
            for (i = 0; hex[2 * i] && hex[2 * i + 1]; i++) {
                unsigned v;
                sscanf(hex + 2 * i, "%2x", &v);
                body[len++] = (u8)v;
            }
            int32_t r = (a == 0x0au                 ? the_setup
                         : a == 0x1bu               ? the_dsp
                         : a >= 0x1eu && a <= 0x1fu ? the_profile
                                                    : the_cmd)(a, 0, body, len, out);
            printf("reply %d ", r);
            for (i = 0; r > 0 && i < (u32)r; i++)
                printf("%02x", out[i]);
            printf("\n");
        } else if (!strncmp(line, "fini", 4)) {
            dk_module.fini(NULL);
            printf("fini %d %d\n", the_sink == NULL && the_tick == NULL,
                   the_span == NULL && the_span_clock == NULL);
        }
        (void)d;
    }
    return 0;
}
