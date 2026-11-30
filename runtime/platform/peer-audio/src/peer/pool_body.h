#ifndef DK_PEER_AUDIO_POOL_BODY_H
#define DK_PEER_AUDIO_POOL_BODY_H

/* The body of the sample pool (pool.h, which has the rules): header-only and part of frame.c's translation unit through host_body.h, like it. The same limits: no jump table (an
 * if chain, no switch), no library call, every function in the receiver section. */

static inline __attribute__((always_inline)) uint32_t pool_bytes(const PeerPoolEntry *e)
{
    return (e->frames * 2 + 3) & ~3u;
}

static inline __attribute__((always_inline)) volatile dk_sample_pool_entry *
pool_table(uint8_t *arena, uint32_t type, const PeerVoiceType *t, uint32_t track)
{
    return (volatile dk_sample_pool_entry *)(voice_state(arena, type, t, track) + t->pool_offset);
}

/* The extent of `id` leaves the sorted list. */
static PEER_TEXT void pool_drop(PeerPool *pool, uint32_t id)
{
    uint32_t pos = 0;
    while (pos < pool->used && pool->order[pos] != id)
        ++pos;
    if (pos == pool->used)
        return;
    for (; pos + 1 < pool->used; ++pos)
        pool->order[pos] = pool->order[pos + 1];
    pool->used--;
}

/* First fit: the lowest start with `bytes` free, between the extents of the other entries. 1 and `*start` on success. */
static PEER_TEXT uint32_t pool_place(PeerPool *pool, uint32_t id, uint32_t bytes, uint32_t *start)
{
    uint32_t at = 0;
    uint32_t pos = 0;
    for (; pos < pool->used; ++pos) {
        const PeerPoolEntry *other = &pool->entry[pool->order[pos]];
        if (other->start - at >= bytes)
            break;
        at = other->start + pool_bytes(other);
    }
    if (pos == pool->used && PEER_AUDIO_HEAP_BYTES - at < bytes)
        return 0;
    for (uint32_t i = pool->used; i > pos; --i)
        pool->order[i] = pool->order[i - 1];
    pool->order[pos] = (uint16_t)id;
    pool->used++;
    *start = at;
    return 1;
}

/* ready 0 and the advanced token in the table of every voice of the type. */
static PEER_TEXT void pool_hide(uint8_t *arena, uint32_t type, const PeerVoiceType *t,
                                uint32_t index, uint32_t token)
{
    for (uint32_t track = 0; track < t->voices; ++track) {
        volatile dk_sample_pool_entry *p = &pool_table(arena, type, t, track)[index];
        p->ready = 0;
        p->token = token;
    }
}

/* The entry is visible in the table of every voice of the type: ready last. `base` is the low 32 bits of the heap address of its PCM. */
static PEER_TEXT void pool_show(uint8_t *arena, uint32_t type, const PeerVoiceType *t,
                                uint32_t index, const PeerPoolEntry *e, uint32_t base)
{
    for (uint32_t track = 0; track < t->voices; ++track) {
        volatile dk_sample_pool_entry *p = &pool_table(arena, type, t, track)[index];
        p->ready = 0;
        p->token = e->epoch;
        p->frames = e->frames;
        p->rate = e->rate;
        p->channels = 1;
        p->fmt = DK_SAMPLE_POOL_FMT_PCM16;
        p->base_l = base;
        p->base_r = base;
        p->ready = 1; /* last */
    }
}

/* Every table of a type that has a pool is empty. */
static PEER_TEXT void pool_clear_tables(uint8_t *arena, uint32_t type, const PeerVoiceType *t)
{
    for (uint32_t track = 0; track < t->voices && t->pool_entries; ++track) {
        volatile uint32_t *words = (volatile uint32_t *)pool_table(arena, type, t, track);
        for (uint32_t i = 0; i < t->pool_entries * DK_SAMPLE_POOL_ENTRY_WORDS; ++i)
            words[i] = 0;
    }
}

/* The extent of the entry is free and the entry holds nothing. The epoch stays. */
static PEER_TEXT void pool_free(PeerPool *pool, uint32_t id)
{
    PeerPoolEntry *e = &pool->entry[id];
    if (e->state != PEER_POOL_FREE)
        pool_drop(pool, id);
    if (pool->pending == id + 1)
        pool->pending = PEER_POOL_NOT_PENDING;
    if (pool->releasing == id + 1)
        pool->releasing = PEER_POOL_NOT_PENDING;
    e->state = PEER_POOL_FREE;
    e->written = 0;
    e->frames = 0;
}

/* A type is installed or retired: nothing of it is in the heap any more. The epochs stay. Only for a type that no voice runs (inactive, or being installed). */
static PEER_TEXT void pool_reset_type(PeerPool *pool, uint32_t type)
{
    for (uint32_t index = 0; index < PEER_AUDIO_POOL_ENTRIES; ++index)
        pool_free(pool, (type - 1) * PEER_AUDIO_POOL_ENTRIES + index);
}

/* A type installed again by the owner whose pool a retire kept (same geometry): its published entries are visible in the tables of the new install. */
static PEER_TEXT void pool_adopt(const PeerPool *pool, uint8_t *arena, const uint8_t *heap,
                                 uint32_t type, const PeerVoiceType *t)
{
    for (uint32_t index = 0; index < t->pool_entries; ++index) {
        const PeerPoolEntry *e = &pool->entry[(type - 1) * PEER_AUDIO_POOL_ENTRIES + index];
        if (e->state == PEER_POOL_PUBLISHED)
            pool_show(arena, type, t, index, e, (uint32_t)(uintptr_t)(heap + e->start));
    }
}

/* The entry holds nothing from now on. A published entry is hidden at once (ready 0, the token of the next epoch: the voices of the type read ready and token before every read, so
 * none reads its PCM from this command on) and its extent is released at the end of this frame (peer_pool_commit); a loading entry was never visible and is freed now. */
static PEER_TEXT void pool_release(PeerPool *pool, uint8_t *arena, const PeerVoiceType *t,
                                   uint32_t type, uint32_t index)
{
    uint32_t id = (type - 1) * PEER_AUDIO_POOL_ENTRIES + index;
    PeerPoolEntry *e = &pool->entry[id];
    if (e->state == PEER_POOL_FREE)
        return;
    e->epoch = e->epoch + 1 ? e->epoch + 1 : 1;
    if (e->state == PEER_POOL_PUBLISHED) {
        pool_hide(arena, type, t, index, e->epoch);
        e->state = PEER_POOL_CLEARING;
        pool->releasing = id + 1;
        return;
    }
    pool_free(pool, id);
}

/* One pool command of the mailbox (PEER_AUDIO_POOL_*, wire.h). `heap` is the start of the PCM memory. */
static inline __attribute__((always_inline)) int32_t peer_pool_command(const PeerVoiceHost *host,
                                                                       PeerPool *pool,
                                                                       volatile PeerAudioWire *wire,
                                                                       uint8_t *arena,
                                                                       uint8_t *heap)
{
    uint32_t op = wire->command;
    uint32_t type = wire->bank >> 16;
    uint32_t index = wire->bank & 0xffff;
    if (type == 0 || type > PEER_AUDIO_VOICE_TYPES)
        return PEER_AUDIO_INVALID;
    const PeerVoiceType *t = &host->type[type - 1];
    if (!t->active || index >= t->pool_entries)
        return PEER_AUDIO_INVALID;
    uint32_t id = (type - 1) * PEER_AUDIO_POOL_ENTRIES + index;
    PeerPoolEntry *e = &pool->entry[id];
    uint32_t generation = wire->generation;
    uint32_t offset = wire->offset;
    uint32_t count = wire->count;
    if (op == PEER_AUDIO_POOL_CLEAR) {
        pool_release(pool, arena, t, type, index);
        return PEER_AUDIO_OK;
    }
    if (op == PEER_AUDIO_POOL_RESERVE) {
        if (generation == 0 || count == 0)
            return PEER_AUDIO_INVALID;
        if (count > PEER_AUDIO_HEAP_BYTES / 2)
            return PEER_AUDIO_NO_SPACE;
        /* A replacement hides the old sample, and its space is used for the new one at once: the commands run before the voices of the frame, and a voice that reads only
         * what it has checked as ready cannot be reading it. */
        pool_release(pool, arena, t, type, index);
        pool_free(pool, id);
        e->frames = count;
        uint32_t start;
        if (!pool_place(pool, id, (count * 2 + 3) & ~3u, &start)) {
            e->frames = 0;
            return PEER_AUDIO_NO_SPACE;
        }
        e->start = start;
        e->rate = generation;
        e->written = 0;
        e->state = PEER_POOL_LOADING;
        e->epoch = e->epoch + 1 ? e->epoch + 1 : 1;
        wire->generation = e->epoch;
        return PEER_AUDIO_OK;
    }
    if (e->state != PEER_POOL_LOADING || generation != e->epoch)
        return PEER_AUDIO_INVALID;
    if (op == PEER_AUDIO_POOL_WRITE) {
        if (count == 0 || count > PEER_AUDIO_CHUNK_FRAMES || offset != e->written ||
            count > e->frames - offset)
            return PEER_AUDIO_INVALID;
        int16_t *dest = (int16_t *)(heap + e->start) + offset;
        for (uint32_t i = 0; i < count; ++i)
            dest[i] = wire->pcm[i];
        e->written = offset + count;
        return PEER_AUDIO_OK;
    }
    if (op == PEER_AUDIO_POOL_PUBLISH) {
        if (e->written != e->frames)
            return PEER_AUDIO_INVALID;
        pool->pending = id + 1; /* peer_pool_commit makes it visible after this frame's voices */
        return PEER_AUDIO_OK;
    }
    return PEER_AUDIO_INVALID;
}

/* After the voices of a frame: the entry whose publish arrived in this frame becomes visible, so the voices see it from the next frame. */
static inline __attribute__((always_inline)) void
peer_pool_commit(const PeerVoiceHost *host, PeerPool *pool, uint8_t *arena, const uint8_t *heap)
{
    if (pool->releasing) {
        pool_free(pool,
                  pool->releasing - 1); /* hidden by this frame's command: no voice reads it */
        pool->releasing = PEER_POOL_NOT_PENDING;
    }
    uint32_t id1 = pool->pending;
    if (!id1)
        return;
    pool->pending = PEER_POOL_NOT_PENDING;
    uint32_t id = id1 - 1;
    uint32_t type = id / PEER_AUDIO_POOL_ENTRIES + 1;
    uint32_t index = id % PEER_AUDIO_POOL_ENTRIES;
    PeerPoolEntry *e = &pool->entry[id];
    const PeerVoiceType *t = &host->type[type - 1];
    uint32_t base = (uint32_t)(uintptr_t)(heap + e->start);
    pool_show(arena, type, t, index, e, base);
    e->state = PEER_POOL_PUBLISHED;
}

#endif
