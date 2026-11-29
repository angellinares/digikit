# Syntakt 1.42 native row reservation

**[D]** The MAIN machine descriptor reader at `0x4007ba62` accepts stock types 0 through 44 and uses a 44-byte stride. The opt-in adapter reserves one additional descriptor with the same firmware-facing prefix. It sends stock and out-of-range types to the original reader.

**[D]** The MAIN parameter table at `0x4022d83c` has 505 descriptors of 52 bytes. The slot, owner and range readers at `0x400a5cc2`, `0x400a5ce4` and `0x400a6340` use the expanded copy in the preview. Additional read paths used by SYN draw are also relocated. The value-class reader at `0x4007ba2a` uses a separate table built at boot. For a reserved code it reads the template's value-class object. The shared row writer uses the firmware stride from `rows_info`.

**[D]** The patchkit framework test links the emulator set from stock firmware, writes a parameter through the shared row writer and calls the real firmware readers on the ColdFire core. It checks the reserved descriptor, slot, name and range, stock and out-of-range fallbacks, and that the write leaves the neighboring descriptor intact. The reservation is now in the default `emulator` set. The hardware `device` set does not acquire these rows.

**[D]** The existing card-to-peer sample test also passed with the opt-in row image and a freshly built daemon. The firmware booted and its peer acknowledged publication of all 4,800 frames. This did not measure playback.

**[O]** The machine service does not yet expose the reserved descriptor in Syntakt's native picker. Lane selection, sample assignment from SHOT, and audible playback through a real trig are not established by this test.
