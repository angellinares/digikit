| core/rows on dn2: the device file's constants (`patchkit gen`), then the shared body rows-info.inc. The words of the Digitakt II have no symbol here.
    .include "device-dn2.inc"
    .equ _rw_pertype, 0
    .equ _rw_slotmap, 0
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
