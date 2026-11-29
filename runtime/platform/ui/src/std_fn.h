/* The firmware's std::function<...> as core/ui builds it: 8 bytes of storage, manager, invoker. The storage keeps two words (a pointer and a number), so a copy copies
   two words, a destroy does nothing and nothing is allocated. */
#ifndef DK_UI_STD_FN_H
#define DK_UI_STD_FN_H
#include <stdint.h>

typedef struct fn {
    uint32_t w0, w1, mgr, inv;
} fn;

typedef uint32_t (*mgr_fn)(uint32_t *dest, const uint32_t *src, uint32_t op);

uint32_t ui_fn_manager(uint32_t *dest, const uint32_t *src, uint32_t op);

static inline fn ui_make_fn(uint32_t w0, uint32_t w1, void *inv)
{
    fn f = {w0, w1, (uint32_t)ui_fn_manager, (uint32_t)inv};
    return f;
}

#endif
