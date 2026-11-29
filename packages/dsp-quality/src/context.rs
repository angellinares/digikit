use crate::py_random::PyRandom;

pub(crate) const FRIENDLY: [(&str, u32); 13] = [
    ("M5", 0),
    ("M6", 1),
    ("M7", u32::MAX),
    ("M13", 0),
    ("M14", 1),
    ("M15", u32::MAX),
    ("L0", 0),
    ("L1", 0),
    ("L2", 0),
    ("L3", 0),
    ("L4", 0),
    ("L5", 0),
    ("MODE1", 0x0101_1800),
];

pub(crate) fn registers(friendly: bool, rng: &mut PyRandom) -> [(&'static str, u32); 13] {
    if friendly {
        return FRIENDLY;
    }
    const MINUS_ONE: u32 = (-1_i32) as u32;
    const MINUS_TWO: u32 = (-2_i32) as u32;
    const MODE1: u32 = 0x0101_1800;
    let values = [
        rng.choice([0, 4, 0x1b8, MINUS_TWO, 0x10, 7]),
        rng.choice([1, 0x1b8, 4, 0, MINUS_ONE, MINUS_TWO, 7]),
        MINUS_ONE,
        rng.choice([0, 4, MINUS_TWO, 0x10, 0x1b8]),
        1,
        rng.choice([MINUS_ONE, 0, 4, 3]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([0, 0, 5, 33, 0x1fd]),
        rng.choice([
            MODE1,
            MODE1 | 0x8000,
            MODE1 | 0x2000,
            MODE1 & !0x10000,
            MODE1 | 0xa000,
        ]),
    ];
    std::array::from_fn(|i| (FRIENDLY[i].0, values[i]))
}
