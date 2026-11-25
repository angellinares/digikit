#include "dkrt.h"

/* Reuse the resident store's leases. The reader retains the extent between
 * bounded reads. The adapter adds a table and owns none of the file policy. */
const struct {
    uint32_t magic, version;
    int32_t (*open)(const uint8_t *, DkrtStoreFile *);
    int32_t (*read)(const DkrtStoreFile *, uint32_t, uint32_t, uint8_t *);
    void (*close)(int32_t);
} store_reader_info = {
    0x444b5352, 1, dkrt_store_lease, dkrt_store_read, dkrt_store_unlease,
};
