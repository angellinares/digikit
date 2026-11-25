#include <dk/core/module.h>
#include <dk/gen/imports.h>

static int32_t init(dk_module_ctx *ctx)
{
    dk_sample_pool *pool = 0;
    int32_t result = dk_sample_pool_open(ctx, &pool);
    return result < 0 ? result : dk_sample_pool_set(pool, 0, "peer-hit");
}

const dk_module_def dk_module = {.init = init};
