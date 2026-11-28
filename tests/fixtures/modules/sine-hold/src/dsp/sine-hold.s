// test/sine-hold: the DSP of test/sine with the end of its voice moved out to 2^31 samples (7 h), so a note sounds until its note-off.
#define SN_LIMIT 0x7fffffff
#include "../../../sine/src/dsp/sine.s"
