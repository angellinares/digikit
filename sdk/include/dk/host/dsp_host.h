/* <dk/host/dsp_host.h>: DspHost v1, the one table a platform host publishes for the DSP it offers. Hand-written.

   A platform host (core/peer-audio now, the SHARC host later) publishes one `[[info]]` table named `dsp_host` in the image info table. A service finds it with
   `CoreApi::info(name_hash("dsp_host"))` and takes the parts it needs: the machines service the voices, the samples service the sample store. Each part is its own table
   (<dk/host/voice_host.h>, <dk/host/sample_store.h>) with its own magic, major, minor and size; a part is NULL when the host does not offer it. The Rust mirror is
   `dkrt_sdk::dsp_host` (runtime/core/sdk), and a host test checks that both layouts agree.

   Rules:
   - Services never branch on `kind`. It is diagnostics only (logs, HEALTH). Behaviour follows which parts are non-NULL and the device capability.
   - Atomic publish: the magic of this table stays 0 until every part the host offers is ready (initialised and callable). A reader that sees magic 0 treats the host as absent.
     A host whose parts are initialised at link time may write the magic in the initialiser.
   - A reader checks this table (magic, major, size), then runs the checked reader of each part it uses on that part's pointer. A part that fails its reader is absent for that reader.
   - `effects` is reserved for the effect part and is NULL until that table exists.
   - New fields go only at the end; `size` says how many bytes the host wrote. A consumer needs the same major and at least the minor it knows.

   Layout, with P the size of a pointer (4 on the ColdFire):
   dk_dsp_host_v1: magic 0, major 4, minor 6, size 8, kind 12, voices 16, samples 16+P, effects 16+2P, size 16+3P. */
#ifndef DK_HOST_DSP_HOST_H
#define DK_HOST_DSP_HOST_H

#include <stdint.h>
#include <dk/host/sample_store.h>
#include <dk/host/voice_host.h>

#define DK_DSP_HOST_NAME                                                                           \
    "dsp_host" /* the name of the info table; its hash is the FNV-1a of these bytes */
#define DK_DH_MAGIC 0x444b4448u /* 'DKDH' */
#define DK_DH_MAJOR 1
#define DK_DH_MINOR 0

/* dk_dsp_host_v1.kind: diagnostics only */
#define DK_DH_KIND_SHARC 1u
#define DK_DH_KIND_PEER 2u

typedef struct dk_dsp_host_v1 {
    uint32_t magic;                    /* DK_DH_MAGIC, written last */
    uint16_t major, minor;             /* DK_DH_MAJOR, DK_DH_MINOR */
    uint32_t size;                     /* bytes of this table */
    uint32_t kind;                     /* DK_DH_KIND_*; diagnostics only, never branched on */
    const dk_voice_host_v1 *voices;    /* NULL: no machine voices */
    const dk_sample_store_v1 *samples; /* NULL: no sample store */
    const void *effects;               /* reserved: NULL */
} dk_dsp_host_v1;

#endif
