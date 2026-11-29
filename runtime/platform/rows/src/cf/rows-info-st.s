| core/rows on st: the device file's constants, then the shared body rows-info.inc. The machine tables (names, permissions, byte table, page map) are copies with the run-time types added; the stock display order has no copy.
    .include "device-st.inc"
    .equ _rw_b2, 0
    .equ _rw_b3, 0
    .equ _rw_reader_real, 0
    .equ _rw_list_stock, 0
    .equ _rw_slotmap, 0
    .include "cf/rows-info.inc"
