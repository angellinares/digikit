# Syntakt 1.42 LFO destinations and the factory project

Marks as in finding 177.

- **[D]** The factory project on the Syntakt emulator carries random LFOs on machine knobs: track 3 LFO1, wave RND, destination index 19; track 5 LFO2, RND, index 21. The sequencer is stopped, yet they run. On a SHOT track the SMP knob moved every about 250 ms and the note played an empty slot.
- **[D]** The manual (p.119) says LFO destinations are parameters and stay across a machine change. A machine change resets only the machine's own parameters (finding 178), so the LFO stays on the knob of the new machine.
- **[D]** Tests start from INIT TRACK SOUND (manual 8.6.8): FUNC+SOUND, seventh row, YES, YES (`initTrackSounds`, `[ui.sound_menu]` of `devices/syntakt.toml`, waits on the view stack and the sound object). Run it after the POOL_LOAD wait: `events.until` drops the events it skips.
- **[D]** SHOT's SMP is robust against such modulation: both voices clamp to the declared 0..15 (negative words select 0) and play the nearest published slot at or below it, else above; silent only with no published slot (`af9eebe54`).
- **[O]** A blank project from the stock UI (ProjectPanel) would replace the init flow; see the handover.
