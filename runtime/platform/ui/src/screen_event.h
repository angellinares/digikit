/* A runtime log event of a module screen (a view, a text input). Header only. */
#ifndef DK_UI_SCREEN_EVENT_H
#define DK_UI_SCREEN_EVENT_H
#include <stdint.h>
#include <dk/gen/imports.h>

/* A runtime log event of a module screen (`dk_log_event`); the owner handle is the first word. */
static inline void emit_event(uint32_t kind, uint32_t flags, uintptr_t owner, uint32_t a,
                              uint32_t b)
{
    uint32_t args[5] = {(uint32_t)owner, a, b, 0, 0};
    dk_log_event(kind, flags, args);
}

#endif
