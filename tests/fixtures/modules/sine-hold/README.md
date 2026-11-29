# SINE-HOLD (test)

The machine of `test/sine` without its 2 s limit: the voice sounds until its note-off. It is the sustained probe a target scenario selects with a `[stimulus]` table (the fixture card carries it instead of `test/sine`). The DSP is `test/sine`'s source built with `SN_LIMIT` raised to 2^31 samples (7 h; `src/dsp/sine-hold.s`); `test/sine` itself, and its 2 s end, are unchanged.
