| The stock value classes are built at boot for stock codes only. Look up the
| template for a reserved code and let the stock routine answer for it.
    .text
    .equ TEMPLATE, 8            | params registry row: name, short, template
    .globl pf_value_class
pf_value_class:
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
    jmp     _pf_tail
