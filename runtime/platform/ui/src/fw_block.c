/* Blocks in the firmware heap (fw_block.h). */
#include "fw_block.h"
#include "dk_fw_mem.h"
#include "dk_fw_string.h"

static void zero(void *p, uint32_t n)
{
    volatile uint8_t *b = (volatile uint8_t *)p;
    while (n--)
        *b++ = 0;
}

uint8_t *ui_fw_new(uint32_t n)
{
    uint8_t *p = dk_fw_mem_new(n);
    if (p)
        zero(p, n);
    return p;
}

/* The make_shared block header: the control-block vtable, use and weak count 1, the object pointer (the object is at +0x10). */
static void init_block(uint8_t *blk, const uint8_t *cb_vt)
{
    uint32_t *b = (uint32_t *)blk;
    b[0] = (uint32_t)cb_vt;
    b[1] = 1;
    b[2] = 1;
    b[3] = (uint32_t)blk + 0x10;
}

/* A make_shared block for an object of `obj_bytes` bytes: the 0x10 control block with `cb_vt`, the object at +0x10; zeroed, from the firmware heap. 0 when out of memory. */
uint8_t *ui_new_block(uint32_t obj_bytes, const uint8_t *cb_vt)
{
    uint8_t *blk = ui_fw_new(0x10 + obj_bytes);
    if (blk)
        init_block(blk, cb_vt);
    return blk;
}

/* Pushes the object of a block on the view manager (the shared_ptr is the block's object and the block); our count of 1 is released, the stack's copy keeps
   the view and the firmware frees it after its sweep. 1 when pushed. */
int ui_push_shared(uint8_t *blk)
{
    shared_ptr sp = {(uint32_t)blk + 0x10, (uint32_t)blk};
    uint32_t ok = dk_fw_view_view_controller_push(view_manager(), &sp, 0);
    dk_fw_string_shared_ptr_release(&sp.ctl);
    return ok != 0;
}

uint32_t ui_sp_use(const shared_ptr *sp)
{
    return *(const volatile uint32_t *)(uintptr_t)(sp->ctl + 4);
}
