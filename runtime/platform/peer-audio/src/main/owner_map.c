#include "owner_map.h"
#include <dk/core/module.h>
#include <dk/host/sample_store.h>

OwnerMap owner_map;

int32_t owner_map_begin(OwnerMap *map, uint32_t owner, uint32_t type)
{
    map->pending_owner = 0;
    map->pending_type = 0;
    if (owner == 0)
        return DK_OK;
    for (uint32_t t = 1; t <= PEER_AUDIO_VOICE_TYPES; ++t)
        if (map->owner[t - 1] == owner && t != type)
            return DK_E_TYPE_USED;
    map->pending_owner = owner;
    map->pending_type = (uint8_t)type;
    return DK_OK;
}

void owner_map_commit(OwnerMap *map)
{
    if (map->pending_type)
        map->owner[map->pending_type - 1] = map->pending_owner;
    owner_map_cancel(map);
}

void owner_map_cancel(OwnerMap *map)
{
    map->pending_owner = 0;
    map->pending_type = 0;
}

void owner_map_drop(OwnerMap *map, uint32_t type)
{
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return;
    map->owner[type - 1] = 0;
    if (map->pending_type == type)
        owner_map_cancel(map);
}

void owner_map_release(OwnerMap *map, uint32_t type)
{
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return;
    map->owner[type - 1] = 0;
}

int32_t owner_map_resolve(const OwnerMap *map, uint32_t owner, uint32_t *type)
{
    if (owner == 0)
        return DK_E_FORMAT;
    if (map->pending_type && map->pending_owner == owner)
        return DK_SS_LOADING;
    for (uint32_t t = 1; t <= PEER_AUDIO_VOICE_TYPES; ++t) {
        if (map->owner[t - 1] == owner) {
            *type = t;
            return DK_OK;
        }
    }
    return DK_E_NOT_FOUND;
}
