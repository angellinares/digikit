| core/rows on the peer-CPU device: the hooks of the readers that index a table by machine id and have no bound of their own to raise (ports/fw/machine.toml; the bounds of the others are patched in module.toml).
|
| (The machine descriptor reader FUN_4007ba62(type) needs no hook here: the dispatch hook of this module answers every type from machines.first on from its registry row, at the reader's entry.)
| mf_gain_index hook before `lea gain_table,A0` of FUN_40097b08(id, sample): d0 = id. The table has one long for each stock type: an id past it reads entry 0 (no stock gain).
| mf_track_type_store  hook (replace) at `move.b (A1),(0,A0,D2*1); move.l D2,D0` of FUN_400a313c: the tracks 0 .. 7 take any type byte, the tracks 8 .. 11 never a signed byte of _ts_first (the first run-time type) or more: the
|              store is skipped (the track keeps its type; a stock type is no better guess).
    .text
    .equ DIGITAL_TRACKS, 8

    .globl mf_gain_index
mf_gain_index:
    cmpi.l  #_gn_stock,%d0
    bcs.s   1f
    moveq   #0,%d0
1:  jmp     _gn_tail

    .globl mf_track_type_store
mf_track_type_store:
    move.b  (%a1),%d0
    cmpi.l  #DIGITAL_TRACKS,%d2
    bcs.s   1f
    ext.w   %d0
    ext.l   %d0
    cmpi.l  #_ts_first,%d0
    bge.s   2f
1:  move.b  %d0,(0,%a0,%d2*1)
2:  move.l  %d2,%d0
    jmp     _ts_return
