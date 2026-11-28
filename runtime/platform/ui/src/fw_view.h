/* The firmware's View object as core/ui reaches it: the View sub-object offset of a Menu, the vtable slots it uses and the two word reads. Header only. */
#ifndef DK_UI_FW_VIEW_H
#define DK_UI_FW_VIEW_H
#include <stdint.h>

#define VIEW_AT 0x38 /* the View sub-object of a Menu view */
#define VT_WORDS                                                                                   \
    19 /* View vtable: offset_to_top, typeinfo, 17 slots (the rule cf.view.site.view_vptr_lit: 17 slots start at the vptr, the 8-byte header before it) */
#define VT_PAINT 4
#define VT_KEY 2
#define VT_DETACH_ADD 16
#define VT_CLOSE 10

static inline uint32_t *vtable(uint8_t *p)
{
    return *(uint32_t **)p;
}

static inline uint32_t read_u32(const uint8_t *p)
{
    return *(const uint32_t *)p;
}

#endif
