// The story of the front page's castle, for both performers: castle.ts draws it in pixels, castle-clay.ts poses it in
// clay. This says only what happens when. A keeper has dozed off, and a droid is too polite to wake it.
// Every channel is a list of poses that are reached in a few frames and then held.
// Sent to the browser on both pages, so `beats` may use nothing from outside itself but its arguments.
export type Beats = typeof beats

// One 24 second visit per door, three in all; `still` is the grant, for reduced motion.
export const story = { fps: 12, visit: 24, seconds: 72, still: 14.3 }

export function beats(time: number, frame: number) {
  const { sin, PI, min, max, floor } = Math
  const visit = floor(time / 24) % 3,
    t = time % 24,
    twos = floor(frame / 2)
  // `phase` eases a move in and out. `cruise` gets up to a steady speed and keeps it, for tracks. `pose` plays a
  // score: from a value, then 'when to-what how-long' for each next one, a quarter second unless told, and holds.
  const along = (start: number, length: number) => min(1, max(0, (t - start) / length))
  const phase = (start: number, length: number) => {
    const p = along(start, length)
    return p * p * (3 - 2 * p)
  }
  const cruise = (start: number, length: number) => {
    const p = along(start, length)
    return p < 0.25 ? (8 * p * p) / 3 : p > 0.75 ? 1 - (8 * (1 - p) * (1 - p)) / 3 : (4 * p - 0.5) / 3
  }
  const pose = (value: number, score: string) =>
    score.split(', ').reduce((v, beat) => {
      const [start, to, length = 0.25] = beat.split(' ').map(Number)
      return v + (to - v) * phase(start, length)
    }, value)
  const blink = (...times: number[]) => times.some((b) => t >= b && t < b + 0.17)

  // Asleep until the request lands on its face. It peels the paper off, stares, reads both lines, stares again, sighs,
  // and only then raises a hand to the rack. It is asleep again before the door has shut.
  const breath = (1 - phase(6.3, 0.1) + phase(21, 1.5)) * sin((t * PI) / 1.5)
  const keeper = {
    breath,
    squash: pose(1, '6.3 1.05 0.08, 6.45 1, 11.3 1.04 0.3, 11.6 0.96 0.3, 11.9 1') + 0.012 * breath,
    back: pose(0, '6.3 -0.09 0.08, 6.45 0 0.3'),
    tilt: pose(0, '8 -0.05, 8.8 0, 10.4 -0.05, 10.9 0'),
    nod:
      0.03 * breath +
      pose(0.55, '6.3 -0.3 0.08, 6.45 0.05 0.3, 8.8 0.2, 10.4 0.05, 11.9 -0.15, 14.7 0.05, 19.5 0.2 0.6, 21 0.55 1.5'),
    turn: pose(
      0,
      '8 0.5, 8.8 -0.25 0.17, 9 0.1 0.55, 9.65 -0.25 0.12, 9.8 0.1 0.55, 10.4 0.5, 11.9 -0.45, 13.5 0.1, 14.9 0.5, 15.6 0.85, 17.2 0.6 2.8, 21 0 1',
    ),
    cock: pose(0, '8 -0.12, 8.8 0, 10.1 0.15, 10.9 0, 15.6 -0.1, 16.8 0'),
    wake: blink(8.5, 10.7, 12.3, 15.9, 18.4)
      ? 0.1
      : pose(0.1, '6.4 1 0.1, 7 0.5, 10.1 0.95 0.1, 10.5 0.5, 19.5 0.3 0.6, 21 0.1 1'),
    frown: pose(0, '6.4 -0.35 0.1, 7 0.3, 10.1 -0.35 0.1, 10.5 0.3, 11.4 0.12, 20 0 1'),
    swing: pose(
      -0.35,
      '7.3 -2.39 0.35, 7.7 -1.94 0.3, 10.9 -0.35 0.4, 11.9 -0.2, 14.9 -1 0.17, 15.6 0.05, 16.8 -0.35 0.4',
    ),
    raise: pose(
      -1.2,
      '7.3 0.8 0.35, 7.7 0.2 0.3, 10.9 -1.2 0.4, 11.7 -1.35 0.2, 11.9 0.95, 12.15 0.85 0.2, 14.7 1.05 0.17, 14.9 0.25 0.17, 15.6 0.1, 16.8 -1.2 0.4',
    ),
  }

  // It trundles in, waits, looks at the camera, prints, and fires the paper further than it meant to. Later it catches
  // the key, turns on the spot and trundles to its door; a further door takes it longer.
  const stop = 19.7 + 0.3 * visit
  const printing = t >= 4.7 && t < 5.53,
    stuck = t >= 21.3 && t < 21.9
  const trip = {
    arrive: cruise(0, 3),
    spin: cruise(16.1, 1.1),
    travel: cruise(17.2, stop - 17.2),
    turn: phase(20, 0.6),
    enter: cruise(22.25, 1.2),
  }
  const droid = {
    ...trip,
    shown: t < 23.6,
    rock: Object.values(trip).some((p) => p > 0 && p < 1) ? [0, 1, 0, -1][twos % 4] : 0,
    yaw: pose(-1.45, '2.6 -1 0.5, 15.9 -1.25 0.2'),
    lean: pose(
      0,
      `2.7 0.14 0.3, 3 -0.06 0.17, 3.2 0, 5.73 -0.2 0.08, 5.88 0 0.3, 17.2 -0.1 0.3, 17.6 0 0.4, ${stop - 0.3} 0.12 0.3, ${stop} -0.04 0.17, ${stop + 0.2} 0`,
    ),
    squash:
      (printing ? 0.04 * ((twos % 2) * 2 - 1) : 0) +
      pose(
        1,
        '3 0.94 0.12, 3.15 1, 5.53 0.88 0.17, 5.73 1.12 0.08, 5.83 1, 6.3 0.93 0.08, 7.3 1 0.3, 8.2 0.93 0.3, 10.9 1 0.3, 15.3 0.9 0.08, 15.4 1.05 0.12, 15.55 1 0.15',
      ),
    // Where it looks: 0 ahead, 1 at the camera, 2 at its door, and PI right round behind it.
    look: pose(
      0,
      '3.4 -0.7, 4 1, 4.5 -0.7, 4.7 0, 6.4 -0.8 0.12, 6.9 1, 7.4 -0.8, 8.3 1, 9.2 -0.5, 10.5 0.9, 11.2 -0.7, 14.1 2 0.17, 14.6 -0.7 0.17, 15.4 0.9, 15.9 0, 21.3 3.14, 21.8 0',
    ),
    chin: pose(0, '12.6 -0.3, 14.9 0.1 0.2, 15.9 0'),
    blink: blink(4.2, 7.1, 8.6, 8.9, 14.35, 21.5),
    claw: pose(0, '14.6 1, 21.1 0 0.4'),
    // A slow blink, solid while printing, frantic while the door makes up its mind.
    bulb: printing || (stuck ? twos % 2 === 1 : frame % 12 < 6),
  }

  // The request ratchets out of the slot, flies, and sticks to the Speaker until a hand peels it off.
  const paper = {
    printed: t < 4.7 ? 0 : min(1, floor(1 + (t - 4.7) * 4) / 4),
    fly: along(5.73, 0.58),
    peel: phase(7.7, 0.3),
    tuck: phase(10.9, 0.4),
  }

  // What Speaker does: it makes a small copy of a master key, which never leaves its hook, and tosses it to the droid.
  // The copy is used up by the time it has turned in the lock, and falls to bits that the slamming door blows away.
  // The page's #hash picks how it is made. Distances are in key heights, from the master.
  const gone = along(20.95, 0.4),
    carried = along(15.5, 5.4)
  const plain = {
    stretch: 1,
    from: 13.2,
    side: 0,
    low: 0,
    wide: 1,
    tall: 1,
    start: 0.62,
    tint: '#a9a3b8',
    shade: 0.15 + 0.85 * carried,
    opacity: 1,
    drips: false,
    ember: false,
    rises: false,
  }
  const styles: Record<string, Partial<typeof plain>> = {
    // Pulled like toffee until it snaps in two. The small half goes grey on the way to the door.
    taffy: {
      stretch: pose(1, '12.2 1.4 0.4, 12.7 1.55 0.3, 13 1.9 0.2, 13.2 0.8 0.08, 13.3 1.1 0.1, 13.45 1 0.15'),
      low: 0.8,
    },
    // The master's shadow, slid off sideways like a sticker. It ends as smoke.
    shadow: {
      from: 12.1,
      side: 0.5 * phase(12.3, 0.8),
      start: 1,
      tint: '#6f52e8',
      shade: 0.9,
      opacity: 0.65 * phase(12.1, 0.3),
      rises: true,
    },
    // Wax runs down over the master and slips off. It droops and drips all the way.
    wax: {
      from: 12.1,
      wide: 1.1 - 0.35 * carried,
      tall: phase(12.1, 0.9) * (1 + 0.6 * carried),
      start: 1.05,
      tint: '#f4e6c4',
      shade: 0.8,
      drips: true,
    },
    // The master shivers, swells, and pops out a baby.
    bud: {
      stretch: 1 + (t > 12.1 && t < 12.7 ? 0.1 * ((twos % 2) * 2 - 1) : 0),
      from: 12.7,
      side: 0.6 * phase(12.7, 0.2),
      wide: pose(0, '12.7 1.4 0.2, 12.95 0.85 0.12, 13.1 1 0.12'),
      tall: pose(0, '12.7 0.8 0.2, 12.95 1.2 0.12, 13.1 1 0.12'),
    },
    // Struck off the master like a match, and burning down from then on.
    match: {
      from: 12.6,
      side: 0.4 * phase(12.6, 0.15),
      tall: 1 - 0.7 * carried,
      tint: '#2a2236',
      shade: 0.8 * carried,
      ember: t > 12.7 && t < 21,
    },
  }
  const how = { ...plain, ...(styles[location.hash.slice(1)] ?? styles.taffy) }
  const blown = phase(23.4, 0.4)
  const key = {
    ...how,
    tall: how.tall * (1 - gone),
    shown: t >= how.from && gone < 1,
    knock: 0.25 * (phase(how.from, 0.08) - phase(how.from + 0.4, 1.4)) * sin((t - how.from) * 9),
    drop: along(13.2, 0.4),
    toss: along(14.9, 0.42),
    lock: phase(20.5, 0.25),
    twist: phase(20.75, 0.2),
    bits: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
      const p = along(20.95 + 0.04 * i, 0.5),
        drip = (t * 1.2 + i / 3) % 1
      if (how.drips && i < 3 && carried > 0 && !gone) return { x: 0, fall: drip * drip, size: 0.7 }
      return {
        x: (0.3 + 0.05 * i) * p + blown * (0.4 + 0.1 * i),
        fall: how.rises ? -p : p * p * (1 - 0.06 * (i % 3)),
        size: p && (how.rises ? 1 - p : 1 - blown),
      }
    }),
  }

  return {
    visit,
    // Torchlight comes up on the one door this key opens. The door thinks about it, opens, and slams behind the droid.
    lit: phase(13.9, 0.25) - phase(23.65, 0.3),
    open: pose(0, '21.9 1.06 0.45, 22.35 1 0.17, 23.4 0 0.2'),
    keeper: { ...keeper, tilt: keeper.tilt + 0.12 * (key.stretch - 1) },
    droid,
    paper,
    key,
  }
}
