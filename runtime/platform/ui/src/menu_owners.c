/* The table of menu owners: see menu_owners.h. */
#include "menu_owners.h"

void ui_menu_owners_init(ui_menu_owners *p, const ui_menu_ops *ops)
{
    for (uint32_t i = 0; i < UI_MENU_SLOTS; i++) {
        p->slot[i].menu = 0;
        p->slot[i].owner = 0;
    }
    for (uint32_t i = 0; i < UI_MENU_PENDING; i++) {
        p->pending[i].menu = 0;
        p->pending[i].owner = 0;
    }
    p->ops = ops;
}

int ui_menu_owners_has_room(const ui_menu_owners *p)
{
    for (uint32_t i = 0; i < UI_MENU_SLOTS; i++)
        if (!p->slot[i].menu)
            return 1;
    return 0;
}

int ui_menu_owners_record(ui_menu_owners *p, void *menu, uintptr_t owner)
{
    ui_menu_slot *free_slot = 0;
    if (!menu || !owner)
        return -1;
    for (uint32_t i = 0; i < UI_MENU_SLOTS; i++) {
        if (p->slot[i].menu == menu)
            return 0;
        if (!p->slot[i].menu && !free_slot)
            free_slot = &p->slot[i];
    }
    if (!free_slot)
        return -1;
    free_slot->menu = menu;
    free_slot->owner = owner;
    return 0;
}

/* A retired menu waits for its release; with no release op or no free entry it is left in the heap and `leaked` says so. */
static void queue_release(ui_menu_owners *p, void *menu, uintptr_t owner)
{
    if (p->ops->release) {
        for (uint32_t i = 0; i < UI_MENU_PENDING; i++) {
            if (!p->pending[i].menu) {
                p->pending[i].menu = menu;
                p->pending[i].owner = owner;
                p->pending[i].polls = 0;
                return;
            }
        }
    }
    if (p->ops->leaked)
        p->ops->leaked(p->ops->ctx, owner, menu);
}

uint32_t ui_menu_owners_detach(ui_menu_owners *p, uintptr_t owner)
{
    void *gone[UI_MENU_SLOTS];
    uint32_t n = 0;
    if (!owner)
        return 0;
    /* first all of the owner's menus are cut and their slots freed, then the rows of the menus that stay are cleaned, so no row of a live menu opens a menu that is cut */
    for (uint32_t i = 0; i < UI_MENU_SLOTS; i++) {
        ui_menu_slot *s = &p->slot[i];
        if (!s->menu || s->owner != owner)
            continue;
        p->ops->close(p->ops->ctx, s->menu);
        p->ops->cut(p->ops->ctx, s->menu);
        gone[n++] = s->menu;
        s->menu = 0;
        s->owner = 0;
    }
    for (uint32_t k = 0; k < n; k++) {
        for (uint32_t i = 0; i < UI_MENU_SLOTS; i++)
            if (p->slot[i].menu)
                p->ops->unlink(p->ops->ctx, p->slot[i].menu, gone[k]);
        p->ops->retire(p->ops->ctx, owner, gone[k]);
        queue_release(p, gone[k], owner);
    }
    return n;
}

uint32_t ui_menu_owners_used(const ui_menu_owners *p)
{
    uint32_t n = 0;
    for (uint32_t i = 0; i < UI_MENU_SLOTS; i++)
        if (p->slot[i].menu)
            n++;
    return n;
}

uint32_t ui_menu_owners_sweep(ui_menu_owners *p)
{
    uint32_t n = 0;
    for (uint32_t i = 0; i < UI_MENU_PENDING; i++) {
        ui_menu_slot *s = &p->pending[i];
        if (!s->menu)
            continue;
        if (!p->ops->idle(p->ops->ctx, s->menu)) {
            if (++s->polls == UI_MENU_STUCK_POLLS && p->ops->stuck)
                p->ops->stuck(p->ops->ctx, s->owner, s->menu);
            continue;
        }
        void *menu = s->menu;
        uintptr_t owner = s->owner;
        s->menu =
            0; /* first: the entry is free again even if release is slow, so a menu is released once */
        s->owner = 0;
        p->ops->release(p->ops->ctx, owner, menu);
        n++;
    }
    return n;
}

uint32_t ui_menu_owners_pending(const ui_menu_owners *p)
{
    uint32_t n = 0;
    for (uint32_t i = 0; i < UI_MENU_PENDING; i++)
        if (p->pending[i].menu)
            n++;
    return n;
}
