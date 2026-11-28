/* The manager of the std::function storage that std_fn.h builds. */
#include "std_fn.h"

static const uint32_t typeinfo_dummy = 0;

uint32_t ui_fn_manager(uint32_t *dest, const uint32_t *src, uint32_t op)
{
    switch (op) {
    case 0:
        *dest = (uint32_t)&typeinfo_dummy;
        break;
    case 1:
        *dest = (uint32_t)src;
        break;
    case 2:
        dest[0] = src[0];
        dest[1] = src[1];
        break;
    default:
        break;
    }
    return 0;
}
