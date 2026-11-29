/* The firmware side of canvas_map.h: the screen's own drawing calls. */
#ifndef DK_UI_CANVAS_FW_H
#define DK_UI_CANVAS_FW_H
#include <stdint.h>
#include "canvas_map.h"

/* Fills `fw` for the screen Bitmap of this frame. */
void ui_canvas_fw_for(ui_canvas_fw *fw, uint8_t *bitmap);

#endif
