# Syntakt 1.42 peer machine selection

**[D]** The opt-in image inserts a resident menu item into Syntakt's native machine list when the card-loaded machines service has a registered renderer. Installation, movement and confirmation use the declared stock hooks. The menu item does not become a stock kit value. The selected renderer replaces one digital audio lane after the peer acknowledges the request. A generation check prevents an old menu offer from binding a newer renderer. Retirement waits for any sent lane request, restores stock rendering, and only then releases the module.

**[D]** The Syntakt picker identifies the renderer's registered row by its module owner. The stock builder's type lookup also checks the current boot index, which is not the selected module's index when the picker runs after boot. Using the builder lookup at that point silently hid the offered row.

**[D]** The emulator test loads an independent packed renderer and a 440 Hz sample, selects the renderer in the native list and presses physical panel trig 1 through the emulator input path. The stock converter capture has a strong 880 Hz component because the fixture rectifies the source. Its 880 Hz band was −18.46 dBFS, compared with −43.99 dBFS before selection and −39.58 dBFS after unloading. The stock peak returned from −17.23 to −17.39 dBFS. No host PCM was injected and the peer note count stopped changing after unload.

**[D]** The actual SHOT pack also passed on a card with a saved 440 Hz sample. A panel trig measured −9.55 dBFS in the 440 Hz band, compared with −43.63 dBFS from the stock voice before selection. After unload the stock peak returned from −17.52 to −17.53 dBFS.

**[D]** With no sample saved, the SHOT settings browser selected the card file and published it. A subsequent panel capture measured −8.55 dBFS in the 440 Hz band. That run reported two peer note starts during the capture window, so it is not proof of one start per press in the menu-to-play flow.

**[O]** The preview owns one lane and does not persist the selected machine in the stock kit. Analog tracks, native SYN controls for the peer module, and hardware behavior are outside this pass.
