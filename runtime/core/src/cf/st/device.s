/* core/runtime: the device object. The data object `dkrt_dev`, the id, the name, the store area and the PEEK ranges are the device file's (syntakt.toml [digikit] id, name and peek) through
 * build/gen/device-st.inc, which `patchkit gen` writes. */
    .include "device-st.inc"
    .section .rodata
    .even
    /* the per-device data object (struct DkrtDevice of abi.toml) */
    .include "dkdv-st.inc"
    .globl dkrt_device_id
dkrt_device_id:
    .long DEVICE_ID
    .globl dkrt_device_name
dkrt_device_name:
    .long DEVICE_NAME_WORD
    /* the capabilities the runtime branches on instead of the device id: [capabilities] card = "slots" (the samples are store files) and
     * [digikit] sample_path_max */
    .globl dkrt_samples_in_store
dkrt_samples_in_store:
    .long SAMPLES_IN_STORE
    /* [memory] runtime_buffers: 0 the arena and the package block are the runtime's bss, 1 one block of the firmware's heap */
    .globl dkrt_runtime_buffers
dkrt_runtime_buffers:
    .long RUNTIME_BUFFERS
    .globl dkrt_sample_path_max
dkrt_sample_path_max:
    .long SAMPLE_PATH_MAX
    /* the DSP load the broker checks a selection against: no DSP here, so both are 0 */
    .globl dkrt_dsp_headroom
dkrt_dsp_headroom:
    .long DSP_HEADROOM
    .globl dkrt_dsp_voices
dkrt_dsp_voices:
    .long DSP_VOICES
    .globl dkrt_peek_n
dkrt_peek_n:
    .long PEEK_N
    .globl dkrt_span_clock
dkrt_span_clock:
    .long SPAN_CLOCK
    .globl dkrt_span_clock_hz
dkrt_span_clock_hz:
    .long SPAN_CLOCK_HZ
    .globl dkrt_sound_words
dkrt_sound_words:
    .long FX_SOUND_WORDS
    .globl dkrt_stock_kit_layout
dkrt_stock_kit_layout:
    .long FX_KIT_PTR, FX_SOUND_OFF, FX_SOUND_STRIDE, FX_TAIL_OFF
    .globl dkrt_peek_ranges
dkrt_peek_ranges:
    .long PEEK_LO_0, PEEK_HI_0, PEEK_LO_1, PEEK_HI_1
    .long PEEK_LO_2, PEEK_HI_2, PEEK_LO_3, PEEK_HI_3
    /* the store area (docs/design/digikit-store.md): the first card sector and the number of sectors, [card.store] */
    .globl dkrt_store_first
dkrt_store_first:
    .long STORE_FIRST
    .globl dkrt_store_sectors
dkrt_store_sectors:
    .long STORE_SECTORS
    /* The image id (docs/design/digikit-upload.md, INFO): the marker, then 8 bytes that patchkit stamps when it makes the image
     * (packages/patchkit/src/imageid.rs). Zero in the object; INFO reports them. */
    .globl dkrt_image_id
    .ascii "DKIMGID1"
dkrt_image_id:
    .long 0, 0

    /* This device has no stock path filesystem. Shared Rust checks the table before
     * converting any entry into a callable function pointer. */
    .balign 4
    .globl dkrt_sample_fs
dkrt_sample_fs:
    .long 0, 0, 0, 0

    .balign 4
    .globl dkrt_files_fs
dkrt_files_fs:
    .long 0, 0, 0
