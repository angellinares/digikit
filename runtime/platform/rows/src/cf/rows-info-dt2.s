| core/rows on dt2: the device file's constants (`patchkit gen`), then the shared body rows-info.inc. The words of the Digitone II have no symbol here.
    .include "device-dt2.inc"
    .set _rw_slotmap, mf_slotmap
    .equ _rw_reader_real, 0
    .equ _rw_pagemap, 0
    .equ _rw_name_stride, 12            | {long, short, a third word}
    .equ _rw_permit_stride, 4
    .equ _rw_pagemap_stride, 0
    .equ _rw_ram_a, 0
    .equ _rw_ram_b, 0
    .equ _rw_ram_c, 0
    .equ _rw_ram_longs, 0
    .equ _rw_ram_key_a, 0
    .equ _rw_ram_key_b, 0
    .equ _rw_ram_key_c, 0
    .include "cf/rows-info.inc"
