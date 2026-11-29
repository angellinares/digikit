# Syntakt 1.42 machine change: default fill and the frame words

Marks as in finding 177. Extends finding 175 (the commit wrapper).

- **[D]** The machine change path is wrapper 0x4000f7be, setter 0x40025594, default-fill 0x40024db2. The function name in the database (`SoundParamChangedInfo`) is wrong: it fills defaults. It writes the sound object at `sound+0x14+2*slot`, the machine knob slots 0x11..0x1a, from table A at 0x43bdf918, entry `[type*10+i]`. Measured with call probes. Table A is the relocated copy: a probe on SHOT (type 64, track 3) read the sound slots 0x12..0x17 as 0x4000 0 0 0x7f00 0x300 0x4000, SHOT's defaults, from relocated table A row 0.
- **[D]** The fill writes the sound object at once. The audio-side block at 0x800021b0 reloads from the sound object at a trig; the peer frame follows at the trig. So a test reads the stored value from the sound object, not from the frame.
- **[D/V]** The frame words are the working copy: slewed, plus the mod matrix and the LFOs, rewritten every tick. They are not the stored knob values.
- **[C]** Findings 172 and 173 name the frame words "knobs" and index them as the stored knob values. They are the working copy of the knob: equal to the stored word only with no LFO, mod-matrix route or slew in flight. Their layout (offsets, record index = parameter mirror index) stands. A test that waits on a frame word for a stored value is wrong; wait on the sound object, or init the sound (finding 180).
- **[C]** The 2026-11-29 handover's "choosing a machine does not reset the knobs" and its bind-time defaults (DKPV 3) are obsolete: the stock change path applies the rows' defaults, and the picker is gone.
- **[O]** Whether the setter writes the stored block as well as the sound object (`FUN_40019150` unread).
