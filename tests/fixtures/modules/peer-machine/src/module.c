#include <dk/core/module.h>
#include "module_ids.h"
#include <dk/platform/samples.h>

static int32_t init(dk_module_ctx *ctx)
{
    if (!dk_module_ctx_add_machine(ctx, DK_MACHINE_ID_PCM, "Peer PCM", "PCM"))
        return DK_E_CONTRACT;
    dk_sample_pool *pool = 0;
    int32_t result = dk_sample_pool_open(ctx, &pool);
    if (result < 0)
        return result;
    result = dk_sample_pool_add(pool, "peer-fixture");
    return result < 0 ? result : 0;
}

const dk_module_def dk_module = {.init = init};
