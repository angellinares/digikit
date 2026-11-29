# Syntakt 1.42 block clock

Marks as in finding 177.

- **[V]** `vector_191_handler` (0x400a38ce, the MAIN audio tick) ends every path with `addq.l #1,0x43bdd834` at 0x400a54d8, the literal at 0x400a54da. It is never reset. This is the same tail as the block interrupt of the other devices.
- **[D]** One tick is 32 samples. Declared as `cf.link.site.block_isr.counter_lit` for st-1.42; `dkrt_blocks` reads it whenever the anchor resolves, not only with the SHARC bit (`54dd9d80a`).
- **[O]** The rate of 1500 ticks per second rests on a 48 kHz sample rate; not measured on a device.
