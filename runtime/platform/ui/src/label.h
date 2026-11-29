/* A label cut to a buffer: the text of a menu row, a dialog or a toast. Header only. */
#ifndef DK_UI_LABEL_H
#define DK_UI_LABEL_H
#include <stdint.h>

/* Copies at most max-1 bytes of s into buf and terminates it. */
static inline void cut(char *buf, uint32_t max, const char *s)
{
    uint32_t i = 0;
    if (s)
        while (s[i] && i + 1 < max) {
            buf[i] = s[i];
            i++;
        }
    buf[i] = 0;
}

#endif
