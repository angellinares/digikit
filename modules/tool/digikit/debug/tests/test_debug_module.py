"""digikit/debug: the module's logic on the host. The C file is compiled with fakes of the runtime imports (sink, clock, peek ranges, track types,
`dk_log_event`) and driven through the sink and the three commands. It checks the level filter (default and per module, errors always kept), the ring and its
paging, PEEK's range rules, LOGCFG, the track watch and what fini clears. No firmware, no emulator."""

import shutil
import struct
import subprocess
import tomllib

import pytest
from support.paths import REPO_ROOT

pytestmark = pytest.mark.port

MOD = REPO_ROOT / "modules/tool/digikit/debug"
# the kind the module logs SETUP_DONE with is the one of sdk/sdk.toml (debug.c names it K_SETUP_DONE)
SETUP_DONE = next(
    k["id"]
    for k in tomllib.loads((REPO_ROOT / "sdk/sdk.toml").read_text())["log"]["kind"]
    if k["name"] == "SETUP_DONE"
)

HARNESS = r"""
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
uint32_t dk_module_ctx_runtime_version(dk_module_ctx *c) { (void)c; return runtime_version; }
int32_t dk_span_sink_set(uint8_t *emit, uint8_t *clock)
{
    if (span_busy && emit) return DK_E_BUSY;
    the_span = (void (*)(const dk_span *))emit;
    the_span_clock = (uint32_t (*)(void))clock;
    return 0;
}
static uint32_t poll_owner[4], poll_fn[4];
uint32_t dk_debug_poll(uint32_t slot, uint32_t *fn) { if (slot > 3 || !poll_owner[slot]) return 0; if (fn) *fn = poll_fn[slot]; return poll_owner[slot]; }
uint32_t dk_debug_span_clock(uint32_t *hz) { *hz = 150000000u; return span_noclock ? 0u : 0x1000u; }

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
int32_t dk_debug_setup(uint32_t op, uint32_t track, uint32_t ty) { setup_calls++; setup_op = op; setup_track = track; setup_ty = ty; return setup_result; }
/* the runtime's DSP stats control and mirror, as fakes: the control is the span channel owner's (the sink is set); a sweep is `fake_sweep` (0: none) */
static unsigned ctl_on, ctl_gen, ctl_calls, fake_sweep;
int32_t dk_dsp_stats_ctl(uint32_t on, uint32_t clear)
{
    if (!the_span) return DK_E_BUSY;
    ctl_on = on; ctl_gen = clear; ctl_calls++;
    return 0;
}
uint32_t dk_dsp_stats_read(uint32_t *out, uint32_t max)
{
    for (uint32_t i = 0; i < max && i < 100; i++) out[i] = fake_sweep ? 1000u * fake_sweep + i : 0;
    if (max > 102) { out[100] = fake_sweep; out[101] = 2; out[102] = 3; }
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
    if (out) { parameter_reads++; *out = parameter_value; }
    return 0;
}

static u32 heap_words[3];
static int32_t heap_rc;
static u32 heap_reads;
int32_t dk_debug_heap(uint32_t *out)
{
    heap_reads++;
    if (heap_rc) return heap_rc;
    for (int i = 0; i < 3; i++) out[i] = heap_words[i];
    return 0;
}

int32_t dk_debug_top_view(uint32_t *out)
{
    if (!view_supported) return DK_E_NOT_FOUND;
    if (out) { view_reads++; out[0] = view_object; out[1] = view_class; }
    return 0;
}

void dk_debug_log_sink_set(uint8_t *s, uint8_t *t) { the_sink = (void (*)(const Ev *))s; the_tick = (void (*)(void))t; }
uint32_t dk_time_blocks(void) { return clock_blocks; }
uint32_t dk_debug_peek(uint32_t i, uint32_t *out) { if (i < n_ranges) { out[0] = ranges[i][0]; out[1] = ranges[i][1]; } return n_ranges; }
int32_t dk_debug_track_type(uint32_t t) { return !project ? -2 : t < 16 ? track_ty[t] : -1; }
int32_t dk_debug_selected_params(int16_t *out, uint32_t n)
{
    if (!project) return -2;
    if (sel_track < 0) return -3;
    for (uint32_t i = 0; i < n; i++) out[i] = sel_words[i];
    return sel_track;
}
void dk_log_event(uint32_t kind, uint32_t flags, const uint32_t *a)
{
    Ev e = { 0, clock_blocks, (u16)kind, (u16)flags, { a[0], a[1], a[2], a[3], a[4] } };
    if (!the_sink) { printf("late %u %d\n", (unsigned)kind, (int)a[4]); return; } /* after fini: the runtime's own ring */
    the_sink(&e);
}
void dk_log(uint32_t level, const char *m, uint32_t v) { (void)level; (void)m; (void)v; }
/* the services of the card log: linked, not run (the open calls fail, so the card log is off) */
int32_t dk_files_open(dk_module_ctx *c, dk_files **o) { (void)c; (void)o; return DK_E_NOT_FOUND; }
int32_t dk_settings_open(dk_module_ctx *c, dk_settings **o) { (void)c; (void)o; return DK_E_NOT_FOUND; }
int32_t dk_settings_get(dk_settings *s, const char *k, void *o, uint32_t cap) { (void)s; (void)k; (void)o; (void)cap; return DK_E_SET_OFF; }
int32_t dk_settings_put(dk_settings *s, const char *k, const void *v, uint32_t n) { (void)s; (void)k; (void)v; (void)n; return DK_E_SET_OFF; }
int32_t dk_io_post(dk_io_step_fn *s, dk_io_done_fn *d, void *a) { (void)s; (void)d; (void)a; return DK_E_BUSY; }
int32_t dk_io_cancel(int32_t id) { (void)id; return 0; }
void dk_io_wake(int32_t id) { (void)id; }
int32_t dk_files_create(dk_files *f, uint32_t r, const char *p, uint32_t n, const void *h, uint32_t fl) { (void)f; (void)r; (void)p; (void)n; (void)h; (void)fl; return DK_E_STATE; }
int32_t dk_files_write(dk_files *f, int32_t h, uint32_t o, const void *b, uint32_t n) { (void)f; (void)h; (void)o; (void)b; (void)n; return DK_E_STATE; }
int32_t dk_files_close(dk_files *f, int32_t h, void *o) { (void)f; (void)h; (void)o; return DK_E_STATE; }
int32_t dk_files_abort(dk_files *f, int32_t h) { (void)f; (void)h; return DK_E_STATE; }
void dk_ui_menu_add_toggle(dk_ui_menu *m, const char *t, int32_t *v, dk_ui_action_fn *f, void *a) { (void)m; (void)t; (void)v; (void)f; (void)a; }
void dk_ui_menu_add_text(dk_ui_menu *m, const char *t) { (void)m; (void)t; }
uint32_t dk_text_itoa(char *o, int32_t v) { (void)o; (void)v; return 0; }
uint32_t dk_text_utoa(char *o, uint32_t v) { (void)o; (void)v; return 0; }
static unsigned reg_first, reg_count;
int32_t dk_host_register(uint32_t first, uint32_t count, dk_host_cmd_fn *h)
{
    /* the first range is the log commands, the second the profiling commands; both print as one line */
    if (!the_cmd) { the_cmd = h; reg_first = first; reg_count = count; return 0; }
    if (!the_profile) { the_profile = h; printf("reg %u %u %u %u", reg_first, reg_count, first, count); return 0; }
    if (!the_dsp) { the_dsp = h; printf(" %u %u\n", first, count); return 0; }
    the_setup = h;
    setup_reg[0] = first; setup_reg[1] = count;
    return 0;
}

int main(int argc, char **argv)
{
    char line[4096];
    for (int k = 1; k < argc; k++) {
        if (!strcmp(argv[k], "later-load")) fake_clk = 200;
        if (!strcmp(argv[k], "noclock")) span_noclock = 1;
        if (!strcmp(argv[k], "busy")) span_busy = 1;
        if (!strcmp(argv[k], "old-runtime")) runtime_version = DK_SPAN_START_TICK_VERSION - 1u;
    }
    { int init_rc = (int)dk_module.init(NULL); printf("init %d %d\n", init_rc, the_sink != NULL); }
    while (fgets(line, sizeof line, stdin)) {
        unsigned a, b, c, d;
        char hex[2048];
        if (sscanf(line, "ev %u %x %u", &a, &b, &c) == 3) {
            /* kind, flags, first argument */
            Ev e = { 0, clock_blocks, (u16)a, (u16)b, { c, 0, 0, 0, 0 } };
            the_sink(&e);
        } else if (sscanf(line, "clock %u", &a) == 1) {
            clock_blocks = a;
        } else if (sscanf(line, "span %u %u %u", &a, &b, &c) == 3) {
            /* owner, ticks, number of spans */
            if (runtime_version >= DK_SPAN_START_TICK_VERSION) {
                dk_span s = { a, b, fake_clk - b };
                while (c--) the_span(&s);
            } else {
                u32 s[] = { a, b };
                while (c--) the_span((const dk_span *)s);
            }
        } else if (sscanf(line, "trace %u %u %u", &a, &b, &c) == 3) {
            /* owner, start, duration; emit on or after the span's end */
            dk_span s = { a, c, b };
            the_span(&s);
        } else if (sscanf(line, "setclk %u", &a) == 1) {
            fake_clk = a;
        } else if (!strncmp(line, "readclk", 7)) {
            printf("clk %u\n", the_span_clock());
        } else if (!strncmp(line, "sinkstat", 8)) {
            printf("sink %d %d\n", the_span != NULL, the_span_clock != NULL);
        } else if (sscanf(line, "range %u %u", &a, &b) == 2) {
            ranges[n_ranges][0] = a; ranges[n_ranges][1] = b; n_ranges++;
        } else if (sscanf(line, "peekmem %u", &a) == 1) {
            ranges[n_ranges][0] = 4096; ranges[n_ranges][1] = 4096 + sizeof peek_mem; n_ranges++;
            for (b = 0; b < sizeof peek_mem; b++) peek_mem[b] = (u8)(a + b);
        } else if (sscanf(line, "track %u %d", &a, &c) == 2) {
            track_ty[a] = (int32_t)c;
        } else if (sscanf(line, "sel %d", &c) == 1) {
            sel_track = (int32_t)c;
        } else if (sscanf(line, "word %u %d", &a, &c) == 2) {
            sel_words[a] = (int16_t)c;
        } else if (sscanf(line, "view %u %u", &a, &b) == 2) {
            view_object = a; view_class = b;
        } else if (sscanf(line, "viewport %u", &a) == 1) {
            view_supported = a != 0;
        } else if (!strncmp(line, "viewreads", 9)) {
            printf("viewreads %u\n", view_reads);
        } else if (sscanf(line, "heap %u %u %u", &a, &b, &c) == 3) {
            heap_words[0] = a; heap_words[1] = b; heap_words[2] = (u32)c;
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
            if (sscanf(line, "cmd %u %2047s", &a, hex) != 2) hex[0] = 0;
            for (i = 0; hex[2 * i] && hex[2 * i + 1]; i++) { unsigned v; sscanf(hex + 2 * i, "%2x", &v); body[len++] = (u8)v; }
            int32_t r = (a == 0x0au ? the_setup : a == 0x1bu ? the_dsp : a >= 0x1eu && a <= 0x1fu ? the_profile : the_cmd)(a, 0, body, len, out);
            printf("reply %d ", r);
            for (i = 0; r > 0 && i < (u32)r; i++) printf("%02x", out[i]);
            printf("\n");
        } else if (!strncmp(line, "fini", 4)) {
            dk_module.fini(NULL);
            printf("fini %d %d\n", the_sink == NULL && the_tick == NULL, the_span == NULL && the_span_clock == NULL);
        }
        (void)d;
    }
    return 0;
}
"""

ERR = 0x0001
INFO = 2 << 1
DEBUG = 3 << 1
TRACE = 4 << 1
WARN = 1 << 1


@pytest.fixture(scope="module")
def harness(tmp_path_factory):
    cc = shutil.which("cc")
    if cc is None:
        pytest.skip("no host C compiler")
    d = tmp_path_factory.mktemp("debug")
    src = d / "h.c"
    src.write_text(HARNESS)
    exe = d / "h"
    subprocess.run(
        [
            cc,
            "-std=c11",
            "-O1",
            "-I",
            str(MOD / "src/c"),
            "-I",
            str(REPO_ROOT / "sdk/include"),
            str(src),
            str(MOD / "src/c/heap-monitor.c"),
            str(MOD / "src/c/view-observer.c"),
            str(MOD / "src/c/parameter-observer.c"),
            "-o",
            str(exe),
        ],
        check=True,
        capture_output=True,
    )
    return exe


def run(exe, lines, args=()):
    done = subprocess.run(
        [str(exe), *args],
        input="\n".join(lines) + "\n",
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    return done.stdout.splitlines()


def log(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    oldest, newest, n = struct.unpack(">IIB", raw[:9])
    evs = [
        struct.unpack(">IIHH5I", raw[9 + 32 * i : 9 + 32 * (i + 1)]) for i in range(n)
    ]
    return oldest, newest, evs


def ev(kind, flags, a=0):
    return f"ev {kind} {flags:x} {a}"


def test_init_registers_the_range_and_the_sink_and_fini_clears_it(harness):
    out = run(harness, ["fini", "setupreg"])
    assert out == ["reg 32 3 30 2 27 1", "init 0 1", "fini 1 1", "setupreg 10 1"]


def test_view_observation_is_opt_in_debug_and_has_a_separate_snapshot(harness):
    out = run(
        harness,
        [
            "cmd 34 0103ffffffffffffffff",  # debug log level alone never reads the view
            "view 100 200",
            "slot",
            "viewreads",
            "cmd 34 0501",
            "slot",
            "cmd 34 04",
            "slot",
            "view 101 201",
            "slot",
            "cmd 32 00000000",
            "cmd 34 0500",
            "view 102 202",
            "slot",
            "viewreads",
        ],
    )
    assert "viewreads 0" in out
    assert "viewreads 3" in out
    replies = [row for row in out if row.startswith("reply")]
    assert struct.unpack(">4B3I", bytes.fromhex(replies[1].split()[2])) == (
        1,
        1,
        1,
        0,
        1,
        0,
        0,
    )
    assert struct.unpack(">4B3I", bytes.fromhex(replies[2].split()[2])) == (
        1,
        1,
        1,
        1,
        1,
        100,
        200,
    )
    _, _, records = log(replies[3])
    assert len(records) == 1
    kind = next(
        k["id"]
        for k in tomllib.loads((REPO_ROOT / "sdk/sdk.toml").read_text())["log"]["kind"]
        if k["name"] == "VIEW_CHANGED"
    )
    assert records[0][2:] == (kind, DEBUG, 100, 101, 200, 201, 1)


def test_unsupported_view_readback_does_not_start_observing(harness):
    out = run(harness, ["viewport 0", "cmd 34 04", "cmd 34 0501", "slot", "viewreads"])
    assert out[2:] == [
        "reply 16 01000000000000000000000000000000",
        "reply -1 ",
        "viewreads 0",
    ]


def test_parameter_observer_scopes_changes_to_an_armed_generation(harness):
    out = run(
        harness,
        [
            "cmd 34 0103ffffffffffffffff",
            "parameter 3",
            "slot",
            "parameterreads",
            "cmd 34 06020023",
            "cmd 34 07020023",
            "slot",
            "cmd 34 08",
            "cmd 34 0900000002",  # a stale owner cannot stop this watch
            "parameter 91",
            "slot",
            "slot",
            "cmd 32 00000000",
            "cmd 34 0900000001",
            "parameter 142",
            "slot",
            "parameterreads",
        ],
    )
    assert "parameterreads 0" in out
    assert "parameterreads 3" in out
    replies = [row for row in out if row.startswith("reply")]
    assert struct.unpack(">4B3i", bytes.fromhex(replies[3].split()[2])) == (
        1,
        7,
        2,
        0,
        1,
        3,
        35,
    )
    _, _, records = log(replies[5])
    kind = next(
        k["id"]
        for k in tomllib.loads((REPO_ROOT / "sdk/sdk.toml").read_text())["log"]["kind"]
        if k["name"] == "VALUE_CHANGED"
    )
    assert len(records) == 1
    assert records[0][2:] == (kind, DEBUG, 2, 35, 3, 91, 1)


def test_parameter_observer_refuses_unavailable_key_without_polling(harness):
    out = run(harness, ["cmd 34 06030023", "cmd 34 07030023", "slot", "parameterreads"])
    assert out[2:] == [
        "reply 16 01000300000000000000000000000023",
        "reply -1 ",
        "parameterreads 0",
    ]


ROWS = 8 + 3 + 4  # module records (limits.max modules), service phases, polls
PHASE = 0x100
POLL = 0x200


def profile_state(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    assert len(raw) == 36
    return struct.unpack(">BIH", raw[:7])


def profile_elapsed(reply: str):
    return struct.unpack(">Q", bytes.fromhex(reply.split()[2])[7:15])[0]


def profile_rows(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    first, n = struct.unpack(">HB", raw[:3])
    assert len(raw) == 3 + 16 * n
    rows = [struct.unpack(">IQI", raw[3 + 16 * i : 19 + 16 * i]) for i in range(n)]
    return first, rows


def test_profile_start_sets_the_span_sink_and_stop_clears_it(harness):
    out = run(
        harness,
        ["sinkstat", "cmd 30 00", "cmd 30 01", "sinkstat", "cmd 30 02", "sinkstat"],
    )
    assert out[2] == "sink 0 0"
    assert profile_state(out[3]) == (0, 150000000, ROWS)
    assert profile_state(out[4]) == (1, 150000000, ROWS)
    assert out[5] == "sink 1 1"
    assert profile_state(out[6]) == (0, 150000000, ROWS)
    assert out[7] == "sink 0 0"


def test_profile_state_names_the_poll_owners(harness):
    out = run(harness, ["poll 0 3 12345678", "poll 2 255 4000", "cmd 30 00"])
    raw = bytes.fromhex(out[2].split()[2])
    assert len(raw) == 36
    assert struct.unpack(">BI", raw[15:20]) == (3, 0x12345678)
    assert struct.unpack(">BI", raw[20:25]) == (0, 0), "an empty slot"
    assert struct.unpack(">BI", raw[25:30]) == (255, 0x4000)
    assert raw[30:35] == bytes(5)


def test_profile_span_clock_reads_the_counter_and_fini_clears_the_sink(harness):
    out = run(harness, ["cmd 30 01", "setclk 12345", "readclk", "fini"])
    assert out[3] == "clk 12345"
    assert out[4] == "fini 1 1"


def test_profile_start_without_a_clock_is_refused(harness):
    out = run(harness, ["cmd 30 01", "cmd 30 00", "sinkstat"], args=["noclock"])
    assert out[2].split()[1] == "-60"
    assert profile_state(out[3])[0] == 0
    assert out[4] == "sink 0 0"


def test_profile_start_gets_the_runtime_busy_code(harness):
    out = run(harness, ["cmd 30 01", "cmd 30 00"], args=["busy"])
    assert out[2].split()[1] == "-12"
    assert profile_state(out[3])[0] == 0


def test_profile_bad_op_and_body(harness):
    out = run(harness, ["cmd 30 05", "cmd 30", "cmd 31 00", "cmd 31 00000000"])
    assert [o.split()[1] for o in out[2:]] == ["-60", "-50", "-50", "-50"]


def trace_start_generation(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    assert len(raw) == 40 and raw[0] == 1 and raw[35] == 1
    generation = struct.unpack(">I", raw[36:])[0]
    assert generation
    return generation


def trace_page(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    version, gen, total, dropped, hz, first, count = struct.unpack(">BIHIIHB", raw[:18])
    assert version == 1 and gen != 0
    assert len(raw) == 18 + 16 * count
    return (gen, total, dropped, hz, first), list(struct.iter_unpack(">IQI", raw[18:]))


def trace_read(generation=0, first=0, version=1):
    return "cmd 31 " + struct.pack(">BIH", version, generation, first).hex()


def test_old_runtime_still_profiles_without_the_span_extension(harness):
    out = run(
        harness,
        [
            "cmd 30 00",
            "cmd 30 04",
            "cmd 30 01",
            "span 2 10 2",
            "cmd 30 02",
            "cmd 31 0000",
            trace_read(),
        ],
        args=["old-runtime"],
    )
    assert bytes.fromhex(out[2].split()[2])[35] == 0
    assert out[3].startswith("reply -60")
    assert profile_rows(out[6])[1][2] == (2, 20, 10)
    assert out[7].startswith("reply -60")


def test_trace_retains_start_order_across_tick_wrap_and_nested_spans(harness):
    out = run(
        harness,
        [
            "setclk 4294967280",
            "cmd 30 04",
            trace_read(),  # read while running
            "setclk 3",
            f"trace {POLL + 2} 4294967295 3",  # inner span completes first
            "setclk 17",
            f"trace {PHASE + 1} 4294967288 24",
            "trace 3 4294967279 12",  # began before start
            "setclk 4000000000",
            "modtick",
            "setclk 30",
            "trace 4 20 10",  # second wrap, with a start offset wider than 32 bits
            "cmd 30 02",
            trace_read(),
            trace_read(version=2),
        ],
    )
    assert out[3].startswith("reply -53")
    fields, events = trace_page(out[5])
    assert fields == (trace_start_generation(out[2]), 3, 1, 150000000, 0)
    assert events == [(PHASE + 1, 8, 24), (POLL + 2, 15, 3), (4, 2**32 + 36, 10)]
    assert out[6].startswith("reply -60")


def test_trace_recovers_the_start_if_duration_plus_emit_delay_wraps(harness):
    out = run(
        harness,
        [
            "setclk 100",
            "cmd 30 04",
            "setclk 4000000000",
            "modtick",
            "setclk 101",
            "trace 2 100 4294967294",
            "cmd 30 02",
            trace_read(),
        ],
    )
    assert trace_page(out[-1])[1] == [(2, 0, 4294967294)]


def test_trace_rejects_generation_from_previous_module_load(harness):
    old = trace_start_generation(run(harness, ["cmd 30 04"])[-1])
    out = run(harness, ["cmd 30 04", "cmd 30 02", trace_read(old)], args=["later-load"])
    assert out[-1].startswith("reply -53")


def test_trace_pages_pin_a_frozen_generation_and_report_buffer_loss(harness):
    capture = ["cmd 30 04"]
    for i in range(260):
        capture.extend((f"setclk {i + 2}", f"trace {i % 2} {i} 2"))
    capture.extend(("cmd 30 02", trace_read()))
    generation = trace_start_generation(run(harness, ["cmd 30 04"])[-1])
    out = run(
        harness,
        [
            *capture,
            trace_read(generation, 53),
            trace_read(generation, 106),
            trace_read(generation, 159),
            trace_read(generation, 212),
            trace_read(generation, 256),
            trace_read(generation, 257),
            "cmd 30 03",
            trace_read(generation),
            trace_read(),
        ],
    )
    events = []
    for reply, first in zip(out[4:10], (0, 53, 106, 159, 212, 256), strict=True):
        fields, page = trace_page(reply)
        assert fields == (generation, 256, 4, 150000000, first)
        events.extend(page)
    assert events == [(i % 2, i, 2) for i in range(256)]
    assert out[10].startswith("reply -63")
    assert out[12].startswith("reply -53")
    fields, events = trace_page(out[13])
    assert fields[0] != generation
    assert fields[1:] == (0, 0, 150000000, 0)
    assert events == []


def test_trace_requires_explicit_start_and_running_reset_starts_new_window(harness):
    out = run(
        harness,
        [
            "cmd 30 01",
            "setclk 10",
            "span 1 3 2",
            "cmd 30 02",
            trace_read(),
            "cmd 30 01",
            "setclk 20",
            "cmd 30 04",
            "setclk 30",
            "trace 1 25 5",
            "cmd 30 04",  # repeat start leaves the generation intact
            "cmd 30 03",
            "setclk 35",
            "trace 2 28 7",  # began before reset
            "setclk 45",
            "trace 5 40 5",
            "cmd 30 04",  # same capture, new generation after reset
            "cmd 30 02",
            trace_read(),
        ],
    )
    assert out[4].startswith("reply -53")
    before = trace_start_generation(out[6])
    assert trace_start_generation(out[7]) == before
    after = trace_start_generation(out[9])
    assert after != before
    fields, events = trace_page(out[-1])
    assert fields == (after, 1, 1, 150000000, 0)
    assert events == [(5, 10, 5)]


def test_new_aggregate_run_invalidates_the_previous_trace(harness):
    out = run(
        harness,
        [
            "cmd 30 04",
            "cmd 30 02",
            trace_read(),
            "cmd 30 01",
            "cmd 30 02",
            trace_read(),
            "cmd 30 04",
            "cmd 30 02",
            trace_read(),
        ],
    )
    old = trace_start_generation(out[2])
    assert trace_page(out[4])[0][0] == old
    assert out[7].startswith("reply -53")
    new = trace_start_generation(out[8])
    assert new != old
    assert trace_page(out[10])[0][0] == new


def test_profile_spans_add_up_per_owner_and_unknown_owners_are_ignored(harness):
    out = run(
        harness,
        [
            "cmd 30 01",
            "span 3 100 1",
            "span 3 40 1",
            "span 3 70 2",
            f"span {PHASE + 1} 9 3",
            f"span {POLL + 2} 5 1",
            f"span {POLL + 4} 99 1",  # no such poll
            f"span {PHASE + 3} 99 1",  # no such phase
            "span 8 99 1",  # between the modules and the phases
            "span 4096 99 1",
            "cmd 31 0000",
        ],
    )
    first, rows = profile_rows(out[3])
    assert first == 0 and len(rows) == ROWS
    assert rows[3] == (4, 280, 100)
    assert rows[8 + 1] == (3, 27, 9)
    assert rows[8 + 3 + 2] == (1, 5, 5)
    others = [r for i, r in enumerate(rows) if i not in (3, 9, 13)]
    assert all(r == (0, 0, 0) for r in others)


def test_profile_sum_is_64_bits(harness):
    big = 0xF0000000
    out = run(harness, ["cmd 30 01", f"span 0 {big} 3", "cmd 31 0000"])
    _, rows = profile_rows(out[3])
    assert rows[0] == (3, 3 * big, big)
    assert rows[0][1] > 2**32


def test_profile_reset_zeroes_the_table_in_both_states(harness):
    out = run(
        harness,
        [
            "cmd 30 01",
            "span 1 7 2",
            "cmd 30 03",  # running
            "cmd 31 0000",
            "cmd 30 02",
            "cmd 30 03",  # stopped
            "cmd 31 0000",
        ],
    )
    assert all(r == (0, 0, 0) for r in profile_rows(out[4])[1])
    assert profile_state(out[3])[0] == 1
    assert all(r == (0, 0, 0) for r in profile_rows(out[-1])[1])


def test_profile_read_pages_and_refuses_a_first_row_past_the_end(harness):
    out = run(
        harness,
        [
            "cmd 30 01",
            "span 5 11 1",
            "span 9999 1 1",
            "cmd 31 0004",
            "cmd 31 000e",
            f"cmd 31 {ROWS:04x}",
            f"cmd 31 {ROWS + 1:04x}",
        ],
    )
    first, rows = profile_rows(out[3])
    assert first == 4 and len(rows) == ROWS - 4 and rows[1] == (1, 11, 11)
    first, rows = profile_rows(out[4])
    assert first == ROWS - 1 and len(rows) == 1
    assert out[5].split()[1] == "-63" and out[6].split()[1] == "-63"


def test_events_are_numbered_from_one_and_read_back_in_order(harness):
    out = run(
        harness, ["clock 77", ev(5, INFO, 10), ev(6, INFO, 11), "cmd 32 00000000"]
    )
    oldest, newest, evs = log(out[2])
    assert (oldest, newest) == (1, 2)
    assert [(e[0], e[1], e[2], e[3] & 1, e[4]) for e in evs] == [
        (1, 77, 5, 0, 10),
        (2, 77, 6, 0, 11),
    ]
    # from a later sequence number
    _, _, evs = log(run(harness, [ev(5, INFO), ev(6, INFO), "cmd 32 00000002"])[2])
    assert [e[0] for e in evs] == [2]
    # nothing logged yet
    assert log(run(harness, ["cmd 32 00000000"])[2])[:2] == (0, 0)


def test_level_filter_default_and_per_module_and_errors_always_pass(harness):
    src2 = 2 << 8
    lines = [
        ev(1, DEBUG, 1),  # above the default level (info): dropped
        ev(2, INFO, 2),
        ev(3, ERR, 3),
        ev(4, DEBUG | src2, 4),  # module record 1: no level of its own, default
        "cmd 34 0100ff03ffffffffffff",  # default 0 (errors only), record 1: debug
        ev(5, INFO, 5),  # dropped now
        ev(6, DEBUG | src2, 6),  # kept: its own level is debug
        ev(7, TRACE | src2, 7),  # above it
        ev(8, ERR, 8),  # an error passes at level 0
        "cmd 32 00000000",
        "cmd 34 00",
    ]
    out = run(harness, lines)
    _, _, evs = log(out[-2])
    assert [e[4] for e in evs] == [2, 3, 6, 8]
    r = bytes.fromhex(out[-1].split()[2])
    assert r == bytes(
        [0, 0xFF, 3, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 1]
    )  # the last byte: the module is loaded


def test_logcfg_refuses_bad_input_and_has_no_debug_switch(harness):
    out = run(
        harness,
        [
            "cmd 34",  # no op
            "cmd 34 02",  # the old debug switch is gone
            "cmd 34 01ff" + "ff" * 8,  # level above 4
            "cmd 34 0102" + "05" + "ff" * 7,  # a module level above 4
            "cmd 34 01" + "02",  # too short
            "cmd 34 00",
        ],
    )
    assert [o.split()[1] for o in out[2:7]] == ["-50", "-60", "-60", "-60", "-50"]
    assert out[7].startswith("reply 10 02ffffffffffffffff01")


def test_the_ring_keeps_512_and_pages_27_events_a_reply(harness):
    lines = [ev(9, INFO, i) for i in range(1, 601)] + [
        "cmd 32 00000000",
        "cmd 32 00000100",
        "cmd 32 000001e0",
    ]
    out = run(harness, lines)
    oldest, newest, evs = log(out[-3])
    assert (oldest, newest) == (89, 600) and len(evs) == 27 and evs[0][0] == 89
    assert [e[0] for e in log(out[-2])[2]][:2] == [
        256,
        257,
    ]  # one reply of 27 from 0x100
    assert [e[0] for e in log(out[-1])[2]][-1] == 506


def test_peek_reads_inside_the_ranges_only(harness):
    out = run(
        harness,
        [
            "peekmem 10",
            "cmd 33 000010000004",
            "cmd 33 0000103c0004",
            "cmd 33 0000103d0004",
            "cmd 33 00000fff0001",
        ],
    )
    assert out[2].split()[1:] == ["10", "000010000004" + "0a0b0c0d"]
    assert out[3].split()[2][12:] == "46474849"  # bytes 60 to 63: the end of the range
    assert out[4].startswith("reply -63")  # one byte past the end
    assert out[5].startswith("reply -63")  # one byte below


def test_peek_refusals(harness):
    out = run(
        harness,
        [
            "range 4096 8192",
            "cmd 33 00000fff0001",
            "cmd 33 00001ffe0004",
            "cmd 33 000010000000",
            "cmd 33 000010000201",
            "cmd 33 ffffffff0002",
            "cmd 33 00",
        ],
    )
    assert [o.split()[1] for o in out[2:]] == ["-63", "-63", "-63", "-63", "-63", "-50"]


def test_track_watch_logs_a_change_after_the_baseline_and_waits_for_the_project(
    harness,
):
    lines = [
        "noproject",
        "clock 0",
        "slot",  # the first pass: starts the timer
        "clock 3000",
        "slot",  # no project yet: nothing
        "project",
        "track 2 5",
        "clock 3030",
        "slot",  # the baseline: no event
        "track 2 7",
        "clock 3040",
        "slot",  # not due yet
        "clock 3060",
        "slot",  # the change
        "cmd 32 00000000",
    ]
    out = run(harness, lines)
    _, _, evs = log(out[-1])
    # the param watch baseline (track 0 is selected, info level) comes at the first pass after the track watch started; the machine change follows
    assert [(e[2], e[4], e[5], e[6]) for e in evs] == [
        (42, 0, 0xFFFFFFFF, 0),
        (26, 2, 5, 7),
    ]
    assert [(e[3] >> 1) & 7 for e in evs] == [2, 2]  # info


def test_param_watch_logs_a_changed_word_and_takes_the_snapshot_again_on_a_new_track(
    harness,
):
    lines = [
        "cmd 34 0103ffffffffffffffff",  # default level debug
        "project",
        "sel 3",
        "word 5 -100",
        "clock 0",
        "slot",  # the first pass: starts the timer
        "clock 3030",
        "slot",  # the track watch starts
        "slot",  # the baseline of the words: one baseline event
        "word 5 32512",
        "word 70 1",
        "slot",  # two changes
        "slot",  # no change
        "sel 4",
        "word 5 7",
        "slot",  # another track: the snapshot is taken again (a baseline event)
        "sel -1",
        "word 5 8",
        "slot",  # no record (a kit is loading): nothing
        "sel 4",
        "slot",  # the record is back: the snapshot again (a baseline event)
        "word 5 9",
        "slot",
        "cmd 32 00000000",
    ]
    out = run(harness, lines)
    _, _, evs = log(out[-1])
    changes = [(e[4], e[5], e[6], e[7], e[8]) for e in evs if e[2] == 42]
    B = 0xFFFFFFFF  # a baseline: the snapshot was taken (first pass, new track, record back)
    assert changes == [
        (3, B, 0, 0, 0),
        (3, 5, 0xFFFFFF9C, 32512, 0),
        (3, 70, 0, 1, 0),
        (4, B, 0, 0, 0),
        (4, B, 0, 0, 0),
        (4, 5, 8, 9, 0),
    ]


def test_profile_elapsed_counts_clock_ticks_across_wraps_while_running(harness):
    out = run(
        harness,
        [
            "setclk 4000000000",
            "cmd 30 01",
            "cmd 30 00",  # 0
            "setclk 4000000100",
            "cmd 30 00",  # 100
            "setclk 3000000000",  # wrapped, then 3000000000 - 4000000100 mod 2^32
            "modtick",
            "setclk 3000000010",
            "cmd 30 02",  # stop reads the clock once more
            "setclk 5",
            "cmd 30 00",  # stopped: frozen
            "cmd 30 03",  # reset zeroes it
        ],
    )
    wrapped = (3000000000 - 4000000100) % 2**32
    assert [profile_elapsed(out[i]) for i in (3, 4)] == [0, 100]
    assert profile_elapsed(out[5]) == 100 + wrapped + 10
    assert profile_elapsed(out[6]) == 100 + wrapped + 10
    assert profile_elapsed(out[7]) == 0


def dsp_reply(reply: str):
    raw = bytes.fromhex(reply.split()[2])
    version, flags, gen, rows, sweep, sweeps, gaps, ignored = struct.unpack(
        ">BBBBIIII", raw[:20]
    )
    assert (version, rows) == (1, 16)
    words = struct.unpack(f">{(len(raw) - 20) // 4}I", raw[20:])
    assert len(words) == (100 if flags & 2 else 0)
    return flags, gen, sweep, (sweeps, gaps, ignored), words


def test_profile_dsp_start_takes_the_span_channel_and_sends_the_control(harness):
    out = run(
        harness,
        [
            "sinkstat",
            "dspctl",
            "cmd 27 00",
            "cmd 27 01",
            "sinkstat",
            "dspctl",
            "cmd 27 02",
            "sinkstat",
            "dspctl",
        ],
    )
    assert out[2:4] == ["sink 0 0", "ctl 0 0 0"]
    assert dsp_reply(out[4]) == (
        0,
        0,
        0,
        (0, 2, 3),
        (),
    )  # off: no sweep, the mirror's counters
    assert dsp_reply(out[5]) == (1, 0, 0, (0, 2, 3), ())  # on, no sweep yet
    assert out[6:8] == ["sink 1 1", "ctl 1 0 1"], (
        "start owns the channel, as PROFILE_STATE start does"
    )
    assert dsp_reply(out[8])[0] == 0
    assert out[9:] == ["sink 1 1", "ctl 0 0 2"], (
        "stopping the DSP counters keeps the spans"
    )


def test_profile_dsp_reply_carries_the_sweep_when_one_is_complete(harness):
    out = run(harness, ["cmd 27 01", "dspsweep 3", "cmd 27 00"])
    flags, gen, sweep, counts, words = dsp_reply(out[3])
    assert (flags, gen, sweep, counts) == (3, 0, 3, (3, 2, 3))
    assert words == tuple(3000 + i for i in range(100))


def test_profile_dsp_clear_is_a_new_generation_and_needs_the_span_channel(harness):
    out = run(
        harness,
        [
            "cmd 27 03",
            "dspctl",
            "cmd 27 01",
            "cmd 27 03",
            "dspctl",
            "cmd 27 02",
            "cmd 27 03",
            "dspctl",
        ],
    )
    assert out[2].startswith("reply -53") and out[3] == "ctl 0 0 0", (
        "without the span channel nothing could be sent: refused"
    )
    assert dsp_reply(out[4])[:2] == (1, 0), "start sends the generation"
    assert dsp_reply(out[5])[1] == 1 and out[6] == "ctl 1 1 2"
    assert dsp_reply(out[8])[1] == 2 and out[9] == "ctl 0 2 4", (
        "stopped, the spans still on: the new generation reaches the DSP with on = 0"
    )


def test_profile_dsp_stops_with_the_spans_and_with_the_module(harness):
    out = run(
        harness, ["cmd 27 01", "cmd 30 02", "dspctl", "cmd 27 01", "fini", "dspctl"]
    )
    assert out[4] == "ctl 0 0 2", (
        "PROFILE_STATE stop stops the DSP counters before it gives up the channel"
    )
    assert dsp_reply(out[5])[0] == 1
    assert out[6:] == ["fini 1 1", "ctl 0 0 4"], "fini stops them too"


def test_profile_dsp_start_gets_the_runtime_busy_code_and_bad_bodies_are_refused(
    harness,
):
    out = run(
        harness,
        ["cmd 27 01", "cmd 27 00", "cmd 27 09", "cmd 27", "cmd 27 0001"],
        args=["busy"],
    )
    assert out[2].split()[1] == "-12", "another module owns the span channel"
    assert dsp_reply(out[3])[0] == 0
    assert out[4].startswith("reply -60"), "an op past clear"
    assert out[5].startswith("reply -50") and out[6].startswith("reply -50"), (
        "a body of another length"
    )


READY = [
    "clock 0",
    "slot",
    "clock 3000",
    "slot",
]  # the track watch has its baseline: the project is scanned


def test_setup_queues_the_request_and_the_ui_pass_performs_it_and_logs_the_result(
    harness,
):
    lines = [
        *READY,
        "setupres 0",
        "cmd 10 010305",  # machine type 5 on track 3
        "setupcalls",  # not yet: the UI task performs it
        "clock 3010",
        "slot",
        "setupcalls",
        "cmd 10 020106",  # filter type 6 on track 1: the next request takes the next seq
        "clock 3020",
        "slot",
        "setupcalls",
        "cmd 32 00000000",
    ]
    out = run(harness, lines)
    assert out[2:7] == [
        "reply 1 01",
        "setup 0 0 0 0",
        "setup 1 1 3 5",
        "reply 1 02",
        "setup 2 2 1 6",
    ]
    _, _, evs = log(out[-1])
    done = [e for e in evs if e[2] == SETUP_DONE]
    assert [(e[4], e[5], e[6], e[7], e[8]) for e in done] == [
        (1, 3, 5, 1, 0),
        (2, 1, 6, 2, 0),
    ]
    assert [(e[3] >> 1) & 7 for e in done] == [2, 2]  # info


def test_setup_refuses_while_one_is_queued_and_takes_the_next_after_the_pass(harness):
    out = run(
        harness,
        [
            *READY,
            "cmd 10 010105",
            "cmd 10 010206",  # queued: refused, and it did not replace the first
            "slot",
            "setupcalls",
            "cmd 10 010206",
        ],
    )
    assert out[2:6] == [
        "reply 1 01",
        "reply -12 ",  # DK_E_BUSY
        "setup 1 1 1 5",
        "reply 1 02",
    ]


def test_setup_refuses_a_bad_body_op_or_track_and_queues_nothing(harness):
    out = run(
        harness,
        [
            *READY,
            "cmd 10",  # empty
            "cmd 10 0103",  # too short
            "cmd 10 01030500",  # too long
            "cmd 10 000305",  # op 0
            "cmd 10 030305",  # op 3
            "cmd 10 011005",  # track 16
            "slot",
            "setupcalls",
        ],
    )
    assert out[2:9] == [
        "reply -50 ",
        "reply -50 ",
        "reply -50 ",
        "reply -60 ",
        "reply -60 ",
        "reply -60 ",
        "setup 0 0 0 0",
    ]


def test_setup_logs_the_status_the_runtime_gave_when_it_refuses(harness):
    out = run(
        harness,
        [*READY, "setupres -53", "cmd 10 010101", "slot", "cmd 32 00000000"],
    )
    _, _, evs = log(out[-1])
    done = [e for e in evs if e[2] == SETUP_DONE]
    assert [(e[4], e[5], e[6], e[7], e[8]) for e in done] == [
        (1, 1, 1, 1, 0xFFFFFFCB)  # -53, DK_E_STATE
    ]


def test_setup_is_refused_until_the_track_watch_has_its_baseline(harness):
    out = run(
        harness,
        [
            "noproject",
            "clock 0",
            "slot",  # the first pass
            "cmd 10 010305",  # before anything is scanned
            "clock 3000",
            "slot",  # no project yet: no baseline
            "cmd 10 010305",
            "project",
            "clock 3060",
            "slot",  # the baseline
            "cmd 10 010305",
        ],
    )
    assert out[2:5] == [
        "reply -53 ",
        "reply -53 ",
        "reply 1 01",
    ]  # DK_E_STATE, then queued


def test_a_request_pending_at_fini_is_logged_as_cancelled_and_never_runs(harness):
    out = run(
        harness,
        [*READY, "cmd 10 010305", "fini", "setupcalls"],
    )
    # SETUP_DONE with DK_E_AGAIN (-72) goes to the runtime's ring: the sink is already cleared
    assert out[2:6] == [
        "reply 1 01",
        f"late {SETUP_DONE} -72",
        "fini 1 1",
        "setup 0 0 0 0",
    ]


# ---- the heap monitor ----------------------------------------------------------------------------------------------------------------

HEAP_CHANGED = next(
    k["id"]
    for k in tomllib.loads((REPO_ROOT / "sdk/sdk.toml").read_text())["log"]["kind"]
    if k["name"] == "HEAP_CHANGED"
)
HEAP_INTERVAL = 750

UNIT = r"""
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "heap-monitor.c"

static uint32_t clk, reads;
static int32_t rc;
static uint32_t words[3];
static uint32_t events;
static uint32_t last[3];
static int32_t read_fn(uint32_t *out) { reads++; if (rc) return rc; for (int i = 0; i < 3; i++) out[i] = words[i]; return 0; }
static void emit_fn(const uint32_t *a) { events++; for (int i = 0; i < 3; i++) last[i] = a[i]; }
static uint32_t now_fn(void) { return clk; }

int main(void)
{
    char line[256];
    HeapMonitorPorts ports = { read_fn, emit_fn, now_fn };
    unsigned a, b, c;
    int r;
    heap_monitor_init(&ports);
    while (fgets(line, sizeof line, stdin)) {
        if (sscanf(line, "clock %u", &a) == 1) clk = a;
        else if (sscanf(line, "heap %u %u %u", &a, &b, &c) == 3) { words[0] = a; words[1] = b; words[2] = c; }
        else if (sscanf(line, "rc %d", &r) == 1) rc = (int32_t)r;
        else if (!strncmp(line, "enable", 6)) heap_monitor_enable();
        else if (!strncmp(line, "disable", 7)) heap_monitor_disable();
        else if (!strncmp(line, "tick", 4)) heap_monitor_tick();
        else if (!strncmp(line, "state", 5))
            printf("state reads=%u events=%u last=%u,%u,%u on=%d changed=%d\n", reads, events, last[0], last[1], last[2], heap_monitor_is_on(), heap_monitor_take_changed());
    }
    return 0;
}
"""


@pytest.fixture(scope="module")
def heap_unit(tmp_path_factory):
    cc = shutil.which("cc")
    if cc is None:
        pytest.skip("no host C compiler")
    d = tmp_path_factory.mktemp("heapmon")
    (d / "u.c").write_text(UNIT)
    exe = d / "u"
    subprocess.run(
        [
            cc,
            "-std=c11",
            "-Wall",
            "-Werror",
            "-I",
            str(MOD / "src/c"),
            str(d / "u.c"),
            "-o",
            str(exe),
        ],
        check=True,
        capture_output=True,
    )
    return exe


def test_heap_monitor_reads_nothing_while_off(heap_unit):
    out = run(heap_unit, ["heap 1 100 50", "tick", "clock 5000", "tick", "state"])
    assert out == ["state reads=0 events=0 last=0,0,0 on=0 changed=0"]


def test_heap_monitor_logs_once_on_enable_then_only_on_change(heap_unit):
    out = run(
        heap_unit,
        [
            "heap 0 100 50",
            "enable",
            "tick",
            "state",
            f"clock {HEAP_INTERVAL}",
            "tick",
            "state",
            "heap 0 90 50",
            f"clock {2 * HEAP_INTERVAL}",
            "tick",
            "state",
            "heap 2 90 50",  # only a flag changed
            f"clock {3 * HEAP_INTERVAL}",
            "tick",
            "state",
        ],
    )
    assert out == [
        "state reads=1 events=1 last=0,100,50 on=1 changed=1",
        "state reads=2 events=1 last=0,100,50 on=1 changed=0",
        "state reads=3 events=2 last=0,90,50 on=1 changed=0",
        "state reads=4 events=3 last=2,90,50 on=1 changed=0",
    ]


def test_heap_monitor_samples_at_most_once_per_interval(heap_unit):
    out = run(
        heap_unit,
        [
            "heap 0 100 50",
            "enable",
            "tick",
            "heap 0 80 50",
            f"clock {HEAP_INTERVAL - 1}",
            "tick",
            "state",
            f"clock {HEAP_INTERVAL}",
            "tick",
            "state",
        ],
    )
    assert out == [
        "state reads=1 events=1 last=0,100,50 on=1 changed=1",
        "state reads=2 events=2 last=0,80,50 on=1 changed=0",
    ]


def test_heap_monitor_logs_again_after_off_and_on_and_stops_while_off(heap_unit):
    out = run(
        heap_unit,
        [
            "heap 0 100 50",
            "enable",
            "tick",
            "disable",
            f"clock {HEAP_INTERVAL}",
            "tick",
            "state",
            "enable",
            "tick",
            "state",
        ],
    )
    assert out == [
        "state reads=1 events=1 last=0,100,50 on=0 changed=1",
        "state reads=2 events=2 last=0,100,50 on=1 changed=1",
    ]


def test_heap_monitor_retries_a_failed_read_at_the_next_interval_without_an_event(
    heap_unit,
):
    out = run(
        heap_unit,
        [
            "heap 0 100 50",
            "rc -3",
            "enable",
            "tick",
            "state",
            "rc 0",
            f"clock {HEAP_INTERVAL}",
            "tick",
            "state",
        ],
    )
    assert out == [
        "state reads=1 events=0 last=0,0,0 on=1 changed=1",
        "state reads=2 events=1 last=0,100,50 on=1 changed=0",
    ]


def test_logcfg_switches_the_heap_monitor_and_the_module_tick_logs_its_samples(harness):
    out = run(
        harness,
        [
            "heap 1 4096 1024",
            "cmd 34 0a",
            "modtick",
            "heapreads",
            "cmd 34 0b01",
            "cmd 34 0a",
            "modtick",
            "heapreads",
            "cmd 32 00000000",
            "heap 0 2048 1024",
            "clock 750",
            "modtick",
            "cmd 34 0b00",
            "clock 1500",
            "modtick",
            "heapreads",
            "cmd 34 0b02",
            "cmd 34 0b",
        ],
    )[2:]  # after the registration and init lines
    assert out[0] == "reply 1 00"
    assert out[1] == "heapreads 0"
    assert out[2:4] == ["reply 1 01", "reply 1 01"]
    assert out[4] == "heapreads 1"
    _, _, evs = log(out[5])
    heap = [e for e in evs if e[2] == HEAP_CHANGED]
    assert [e[4:7] for e in heap] == [(1, 4096, 1024)]
    assert out[6] == "reply 1 00"
    assert out[7] == "heapreads 2"
    assert out[8:] == ["reply -60 ", "reply -50 "]
