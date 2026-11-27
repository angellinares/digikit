#include "dsp_host.h"
#include "sample_store.h"
#include "voice_host.h"

/* Both parts are tables initialised at link time and need no run-time setup, so they are ready before any reader can see this table: the magic is set in the initialiser,
 * which is the atomic publish of <dk/host/dsp_host.h>. The peer offers no effects. */
const dk_dsp_host_v1 dsp_host_info = {
    .magic = DK_DH_MAGIC,
    .major = DK_DH_MAJOR,
    .minor = DK_DH_MINOR,
    .size = sizeof(dk_dsp_host_v1),
    .kind = DK_DH_KIND_PEER,
    .voices = &voice_host_info,
    .samples = &sample_store_info,
    .effects = 0,
};
