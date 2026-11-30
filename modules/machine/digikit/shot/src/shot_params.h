#ifndef SHOT_PARAMS_H
#define SHOT_PARAMS_H
// SHOT parameter words, shared by src/module.c and the voices (src/voice/dsp/shot.s, src/voice/peer/shot.c).
// A voice reads the words in this order (R12 points at them on the SHARC).
#define SHOT_P_SMP 0
#define SHOT_P_START 1
#define SHOT_P_END 2
#define SHOT_P_PLAY 3
#define SHOT_P_PITCH 4
#define SHOT_P_COUNT 5
// The defaults (UI units): the `default` of the parameters in src/module.c and the `shot_defaults` of the peer voice.
#define SHOT_D_SMP 0
#define SHOT_D_START 0
#define SHOT_D_END 127
#define SHOT_D_PLAY 3
#define SHOT_D_PITCH 64
#endif
