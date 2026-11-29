| The stock value classes are built at boot for stock codes only. Look up the
| template for a reserved code and let the stock routine answer for it.
| Two readers of the per-code table clamp their code the same way (FUN_4007ba2a and FUN_4007bbe2: `cmpi.l #0x1f9,D1`), so the routine is one macro with two entries.
    .text
    .equ TEMPLATE, 8            | params registry row: name, short, template
    .macro PF_VALUE_CLASS name, tail
    .globl \name
\name:
    move.l  %d0,-(%sp)
    move.l  %d1,%d0
    subi.l  #_pf_first,%d0
    cmpi.l  #_pf_count,%d0
    bcc.s   1f
    move.l  %a0,-(%sp)
    move.l  #_pf_rowsize,%d1
    muls.l  %d1,%d0
    addi.l  #_pf_rows,%d0
    movea.l %d0,%a0
    move.l  TEMPLATE(%a0),%d1
    movea.l (%sp)+,%a0
1:  move.l  (%sp)+,%d0
    jmp     \tail
    .endm

    PF_VALUE_CLASS pf_value_class, _pf_tail
    PF_VALUE_CLASS pf_value_class_b, _pf_tail_b
