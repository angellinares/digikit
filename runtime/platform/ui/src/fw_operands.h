/* What core/ui reads out of the firmware's code and anchors: the operands of single instructions (the font, the icon) and the anchors that a port may lack. Header only. */
#ifndef DK_UI_FW_OPERANDS_H
#define DK_UI_FW_OPERANDS_H
#include <stdint.h>
#include "fw_block.h"
#include "dk_fw_menu.h"
#include "dk_fw_text.h"
#include "dk_fw_view.h"
#include "dk_fw_window.h"

/* The font of a VerticalMenuView: the operand of the `move.l #font,d0` in its constructor (the field has another offset on some devices). */
static inline uint8_t *vmv_font(void)
{
    const uint16_t *r = (const uint16_t *)&dk_fw_menu_vertical_menu_view_ctor_font_ref;
    __asm__("" : "+r"(r)); /* the compiler must not see the 1-byte object */
    return (uint8_t *)(((uint32_t)r[1] << 16) | r[2]);
}

/* The stock icon the builder always wants: the operand of the `pea` of the SETTINGS > SYSTEM item. */
static inline const uint8_t *stock_icon(void)
{
    const uint16_t *r = (const uint16_t *)&dk_fw_menu_settings_list_system_icon_ref;
    __asm__("" : "+r"(r)); /* the compiler must not see the 1-byte object */
    return (const uint8_t *)(((uint32_t)r[1] << 16) | r[2]);
}

/* The large ROM font, or `small` on a firmware whose port has no `cf.text.data.font_large`: the anchor is optional and links 0 there. */
static inline uint8_t *large_font(uint8_t *small)
{
    uint8_t *volatile p = (uint8_t *)&dk_fw_text_font_large;
    return p ? p : small;
}

/* The anchors behind module screens (the text width, the View constructor, the naming screen and its callback vtable) are optional in module.toml: a firmware that
   lacks them links 0. A module's view or text input is then refused (`dk_ui_view_open` returns 0, `dk_ui_text_input` DK_E_CONTRACT) instead of calling address 0. The
   pointers go through volatile objects so that the compiler does not fold the test (a symbol's address is never 0 to it). */
static inline int fw_screens(void)
{
    void *volatile a = (void *)dk_fw_text_width;
    void *volatile b = (void *)dk_fw_view_view_ctor;
    void *volatile c = (void *)dk_fw_window_name_ctor;
    void *volatile d = (void *)&fw_name_cb_vt;
    return a && b && c && d;
}

#endif
