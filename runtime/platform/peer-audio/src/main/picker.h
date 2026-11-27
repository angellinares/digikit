#ifndef DK_PEER_AUDIO_PICKER_H
#define DK_PEER_AUDIO_PICKER_H

#include <stdint.h>

enum PeerPickerEvent { PEER_PICKER_OFFER, PEER_PICKER_CONFIRM, PEER_PICKER_STOCK };
enum PeerPickerDecision { PEER_PICKER_CONTINUE, PEER_PICKER_CANCEL, PEER_PICKER_STAY };

typedef struct PeerPickerRow {
    char label[16];
    uint32_t generation;
    uint32_t selected;
} PeerPickerRow;

/* The UI task owns the slot. The bridge borrows the callback only for the call
 * and copies the row. A null slot leaves the stock picker available. */
typedef uint32_t (*PeerPickerCallback)(uint32_t event, uint32_t track, uint32_t generation,
                                       PeerPickerRow *offer);
extern PeerPickerCallback volatile peer_picker_callback;

#endif
