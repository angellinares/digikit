/* Blocks in the firmware heap that core/ui builds by hand: zeroed memory and the make_shared block (0x10 control block, then the object) that the firmware's view stack holds
   copies of. The control-block vtables of the firmware's window types are data anchors (the address is the vtable). */
#ifndef DK_UI_FW_BLOCK_H
#define DK_UI_FW_BLOCK_H
#include <stdint.h>
#include "dk_fw_view.h"

/* The control-block vtables of the two make_shared window types (data anchors; the address is the vtable). */
extern const uint8_t fw_confirm_cb_vt __asm__("cf.window.site.confirm_cb_vptr_lit");
extern const uint8_t fw_choice_cb_vt __asm__("cf.window.site.multichoice_cb_vptr_lit");
/* The control-block vtable of the make_shared<NameView> block. */
extern const uint8_t fw_name_cb_vt __asm__("cf.window.site.name_cb_vptr_lit");

/* assembly shim */
void dk_make_sp(shared_ptr *out, uint8_t *parent, uint8_t *view);

/* A zeroed block of the firmware heap; 0 when out of memory. */
uint8_t *ui_fw_new(uint32_t n);
uint8_t *ui_new_block(uint32_t obj_bytes, const uint8_t *cb_vt);
int ui_push_shared(uint8_t *blk);
/* The strong count of a shared_ptr's control block (use count at ctl+4). */
uint32_t ui_sp_use(const shared_ptr *sp);

static inline uint8_t *view_manager(void)
{
    return dk_fw_view_brain_view_manager(dk_fw_view_brain_instance());
}

#endif
