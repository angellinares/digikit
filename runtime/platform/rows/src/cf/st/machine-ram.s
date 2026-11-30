| core/rows on st: the boot-built RAM tables of the machine types, moved out of the firmware's bss so they have a row for every type.
|
| The firmware builds three tables of 10 longs per type (OS 1.42: 0x43bdf918, 0x43be18e0 and 0x43be1fe8, sized for 45 types) in its boot code and reads them through absolute operands.
| module.toml points every operand at these blocks and raises the clear size of the first to the same length. The blocks are bss of the expansion region: zero at load, cleared again
| by the firmware's own boot code for the first, and read as zero (no entry) for rows nothing has filled.
    .include "device-st.inc"
    .equ RAM_TABLE_BYTES, (DYN_TYPE_FIRST + DYN_TYPES) * 10 * 4
    .bss
    .balign 4
    .globl mf_ram_a
mf_ram_a:
    .skip RAM_TABLE_BYTES
    .globl mf_ram_b
mf_ram_b:
    .skip RAM_TABLE_BYTES
    .globl mf_ram_c
mf_ram_c:
    .skip RAM_TABLE_BYTES
