# Syntakt 1.42 peer machine selection

**[D]** The emulator image inserts a resident menu item into Syntakt's native machine list when the card-loaded machines service has a registered renderer. Installation, movement and confirmation use the declared stock hooks. The menu item does not become a stock kit value. The selected renderer replaces one digital audio lane after the peer acknowledges the request. A generation check prevents an old menu offer from binding a newer renderer. Retirement waits for any sent lane request, restores stock rendering, and only then releases the module.

**[D]** The Syntakt picker identifies the renderer's registered row by its module owner. The stock builder's type lookup also checks the current boot index, which is not the selected module's index when the picker runs after boot. Using the builder lookup at that point silently hid the offered row.

**[D]** The emulator test loads an independent packed renderer and a 440 Hz sample, selects the renderer in the native list and presses physical panel trig 1 through the emulator input path. The stock converter capture has a strong 880 Hz component because the fixture rectifies the source. Its 880 Hz band was −18.46 dBFS, compared with −43.99 dBFS before selection and −39.58 dBFS after unloading. The stock peak returned from −17.23 to −17.39 dBFS. No host PCM was injected and the peer note count stopped changing after unload.

**[D]** The actual SHOT pack also passed on a card with a saved 440 Hz sample. A panel trig measured −9.55 dBFS in the 440 Hz band, compared with −43.63 dBFS from the stock voice before selection. After unload the stock peak returned from −17.52 to −17.53 dBFS.

**[D]** With no sample saved, the SHOT settings browser selected the card file and published it. A subsequent panel capture measured −8.55 dBFS in the 440 Hz band. That run reported two peer note starts during the capture window, so it is not proof of one start per press in the menu-to-play flow.

**[O]** The preview owns one lane and does not persist the selected machine in the stock kit. Analog tracks, native SYN controls for the peer module, and hardware behavior are outside this pass.

## Follow-up on the extra start

**[D]** The extra start did not reproduce in 31 traced presses. Six presses after loading through the native SHOT chooser each produced one decoder press, one release and one peer start. A no-input interval produced neither a decoder call nor a start. Another 24 presses, with different delays before the press and a saved sample, each produced the same decoder pair, one observed track-1 pulse in the shared window and one peer start.

**[D]** Replaying the original chooser-to-capture flow with one 280 ms step gave peer counts of 0 before pause, 0 after pause, 0 at capture start, 1 after the press and step, 1 after capture stopped, and 1 after resume. Both earlier WAVs contain repeated 32-sample blocks, including the take with one counted start. Repeated PCM alone cannot identify a duplicate note event.

**[O]** The original count of two does not distinguish an extra event outside the intended press from two starts caused by the press. If it recurs, record the counter at the paused boundaries and correlate MAIN's note publication with the peer's frame consumption. Do not add a debounce that would discard legitimate adjacent notes without first showing a repeated event.

**[D]** The same-image module swap reproduced two starts during one `input.tap` while both counter reads were inside the paused capture. A write watch on Syntakt 1.42 MAIN's staged note byte (`0x80002180`, store at `0x400a4e0c`) logged one write with the track-1 bit set in epoch 3, between MAIN instructions 1,675,157,415 and 1,712,117,415. The peer counter advanced by two in that same interval. This separates the duplicate from two MAIN note events or the free-running edges of the capture.

**[D]** The publication trace saw one completed DMA publication and one peer read for each of 24 extra SHOT presses at staggered frame phases, as well as the original two-renderer flow. The trace did not capture the original failure.

**[D]** A focused native test reproduced a scheduling error: when the modeled converter IRQ was pending, the MAIN fast path ran an instruction that the single-step path did not run before taking the interrupt. Batching now ends at the instruction that lowers the CPU interrupt mask, and idle fast-forward also stops for a deliverable peer frame IRQ. There is no note debounce or change to the firmware packet. With tracing off, the same-image acceptance passed with one start per renderer and stock audio after both unloads. This proves the scheduler defect and the tested flow, but does not establish that the defect explained every earlier duplicate.

**[C]** Superseded by finding 177: the picker, its confirm hook and the generation check are removed (`190d870f1`). A run-time machine is registered in the stock tables (types 64..71) and chosen in the stock machine list. The findings above describe the removed design.

**[C]** Card-file publish today: the SHOT settings browser is gone with the picker, and the Syntakt has no module screens (`core/ui` has no screen anchors for st-1.42). A card file reaches the peer through the samples service: `digikit/shot/tests/syntakt/peer-store-sample.device.test.ts` seeds `pool.0` with the card path, and the test asserts the published pool entry (4,800 frames) and the voice's pitch. DT2 covers the browser itself in `shot-picker.device.test.ts`; its logic is the host test of `runtime/platform/ui` (`picker.rs`).
