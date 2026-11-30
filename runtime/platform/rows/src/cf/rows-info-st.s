| core/rows on st: the device file's constants, then the shared body rows-info.inc. The machine tables (names, permissions, byte table, page map) are copies with the run-time types added; the stock display order has no copy.
    .include "device-st.inc"
    .equ _rw_b2, 0
    .equ _rw_b3, 0
    .equ _rw_reader_real, 0
    .equ _rw_list_stock, 0
    .equ _rw_slotmap, 0
    .equ _rw_name_stride, 8             | {long, short}
    .equ _rw_permit_stride, 4
    .equ _rw_pagemap_stride, 132        | 33 words
    .set _rw_ram_a, mf_ram_a            | the blocks of machine-ram.s (globals of another object of this module)
    .set _rw_ram_b, mf_ram_b
    .set _rw_ram_c, mf_ram_c
    .equ _rw_ram_longs, 10
    .equ _rw_ram_key_a, 0x11
    .equ _rw_ram_key_b, 0x10
    .equ _rw_ram_key_c, 0x80
    .include "cf/rows-info.inc"
