#ifndef DK_PEER_AUDIO_OWNER_MAP_H
#define DK_PEER_AUDIO_OWNER_MAP_H

/* The MAIN side map from the owner of a voice type (the consumer id the installer passed in dk_voice_install.owner) to the type, for the SampleStore calls, which name a type by its owner.
 * The voice host writes it (begin when an install is accepted, commit when the peer installed the type, drop when the type is retired or its install fails); the sample store reads it.
 * The map holds an owner only while its type is installed (or its install is in flight): it keeps nothing after `retire` returned DK_OK. Owner 0 is none: it is never stored or resolved. */

#include <dk/core/status.h>
#include <dk/host/voice_host.h>
#include "transport.h"

typedef struct OwnerMap {
    uint32_t owner[PEER_AUDIO_VOICE_TYPES]; /* of each installed type; 0: none */
    uint32_t pending_owner;                 /* of the install in flight */
    uint8_t pending_type;                   /* its type; 0: no owned install in flight */
} OwnerMap;

extern OwnerMap owner_map;

/* An install of `type` for `owner` is accepted. DK_E_TYPE_USED when the owner holds another installed type (one type for each owner). Owner 0 stores nothing. */
int32_t owner_map_begin(OwnerMap *map, uint32_t owner, uint32_t type);
/* The peer installed the type of the install in flight: the owner now maps to it. */
void owner_map_commit(OwnerMap *map);
/* The install in flight ends without the type (given up or refused). */
void owner_map_cancel(OwnerMap *map);
/* The type is free: no owner maps to it. */
void owner_map_drop(OwnerMap *map, uint32_t type);
/* The type's installed owner is replaced: the old owner maps to nothing; an install in flight is kept. */
void owner_map_release(OwnerMap *map, uint32_t type);
/* DK_OK and `*type`: the owner's installed type. DK_SS_LOADING: its install is in flight. DK_E_FORMAT: owner 0 (no pool). DK_E_NOT_FOUND: no such owner. */
int32_t owner_map_resolve(const OwnerMap *map, uint32_t owner, uint32_t *type);

#endif
