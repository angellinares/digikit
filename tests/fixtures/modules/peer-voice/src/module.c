#include <dk/core/module.h>
#include "module_ids.h"

static int32_t init(dk_module_ctx *ctx)
{
    return dk_module_ctx_add_machine(ctx, DK_MACHINE_ID_VOICE, "Peer voice", "VOI") ? 0
                                                                                    : DK_E_CONTRACT;
}

const dk_module_def dk_module = {.init = init};
