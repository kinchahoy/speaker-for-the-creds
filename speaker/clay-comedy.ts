// The clay castle told as a deadpan comedy, on /_speaker/clay/2: a keeper who has dozed off, and a droid that is too
// polite to wake it. Every channel is a list of poses that are reached in a few frames and then held.
// Sent to the browser on that page only, so `script` may use nothing from outside itself but the stage.
import type { SceneMeta } from 'claymation/stage'
import { look, type Stage } from './clay-stage.ts'

// One 24 second visit per door. `still` is the grant, for reduced motion.
export const meta: SceneMeta = { ...look, seconds: 72, still: 14.3 }

export function script({ kit, fit, timing, room, eyes, drive, request, forge, bulb, ...cast }: Stage) {
  const { speaker, head, arm, droid, top, leds } = cast
  const { sin, PI, min, floor } = Math
  // Where the request lands, a different spot each visit: over the face, on the brow like a hat, or like a beard.
  const spots: [number, number][] = [
    [0.02, 0.42],
    [0.42, 0.3],
    [-0.38, 0.5],
  ]
  return {
    resize: fit,
    update(time: number, frame: number) {
      const visit = floor(time / 24) % 3,
        t = time % 24,
        twos = floor(frame / 2)
      const { along, phase, cruise, pose, blink } = timing(t)

      // The door thinks about it, opens, and slams behind the droid.
      room(
        frame,
        visit,
        phase(13.9, 0.25) - phase(23.65, 0.3),
        pose(0, [21.9, 1.06, 0.45], [22.35, 1, 0.17], [23.4, 0, 0.2]),
      )

      // The Speaker is asleep until the request lands on its face. It peels the paper off, stares, reads both lines,
      // stares again, sighs, and only then raises a hand to the rack. It is asleep again before the door has shut.
      const asleep = 1 - phase(6.3, 0.1) + phase(21, 1.5),
        breath = asleep * sin((t * PI) / 1.5)
      kit.squash(
        speaker,
        pose(1, [6.3, 1.05, 0.08], [6.45, 1], [11.3, 1.04, 0.3], [11.6, 0.96, 0.3], [11.9, 1]) + 0.012 * breath,
      )
      speaker.rotation.x = pose(0, [6.3, -0.09, 0.08], [6.45, 0, 0.3])
      speaker.rotation.z = pose(0, [8, -0.05], [8.8, 0], [10.4, -0.05], [10.9, 0])
      const nod = pose(
          0.55,
          [6.3, -0.3, 0.08],
          [6.45, 0.05, 0.3],
          [8.8, 0.2],
          [10.4, 0.05],
          [11.9, -0.15],
          [14.7, 0.05],
        ),
        scan = pose(0, [8, 0.5], [8.8, -0.25, 0.17], [9, 0.1, 0.55], [9.65, -0.25, 0.12], [9.8, 0.1, 0.55], [10.4, 0.5])
      head.rotation.set(
        pose(nod, [19.5, 0.2, 0.6], [21, 0.55, 1.5]) + 0.03 * breath,
        pose(scan, [11.9, -0.45], [13.5, 0.1], [14.9, 0.5], [15.6, 0.85], [17.2, 0.6, 2.8], [21, 0, 1]),
        pose(0, [8, -0.12], [8.8, 0], [10.1, 0.15], [10.9, 0], [15.6, -0.1], [16.8, 0]),
      )
      const wake = pose(0.1, [6.4, 1, 0.1], [7, 0.5], [10.1, 0.95, 0.1], [10.5, 0.5], [19.5, 0.3, 0.6], [21, 0.1, 1]),
        frown = pose(0, [6.4, -0.35, 0.1], [7, 0.3], [10.1, -0.35, 0.1], [10.5, 0.3], [11.4, 0.12], [20, 0, 1])
      eyes(blink(8.5, 10.7, 12.3, 15.9, 18.4) ? 0.1 : wake, frown)
      const swing = pose(-0.35, [7.3, -2.39, 0.35], [7.7, -1.94, 0.3], [10.9, -0.35, 0.4], [11.9, -0.2]),
        raise = pose(-1.2, [7.3, 0.8, 0.35], [7.7, 0.2, 0.3], [10.9, -1.2, 0.4], [11.7, -1.35, 0.2], [11.9, 0.95])
      arm.rotation.set(
        0,
        pose(swing, [14.9, -1, 0.17], [15.6, 0.05], [16.8, -0.35, 0.4]),
        pose(raise, [12.15, 0.85, 0.2], [14.7, 1.05, 0.17], [14.9, 0.25, 0.17], [15.6, 0.1], [16.8, -1.2, 0.4]),
      )

      // The droid trundles in, waits, looks at the camera, prints, and fires the paper further than it meant to.
      // Later it catches the key, turns on the spot and trundles to its door; a further door takes it longer.
      const stop = 19.7 + 0.3 * visit
      const brake = pose(0, [2.7, 0.14, 0.3], [3, -0.06, 0.17], [3.2, 0], [5.73, -0.2, 0.08], [5.88, 0, 0.3])
      droid.visible = t < 23.6
      drive(frame, visit, {
        arrive: cruise(0, 3),
        spin: cruise(16.1, 1.1),
        travel: cruise(17.2, stop - 17.2),
        turn: phase(20, 0.6),
        enter: cruise(22.25, 1.2),
        yaw: pose(-1.45, [2.6, -1, 0.5], [15.9, -1.25, 0.2]),
        lean: pose(
          brake,
          [17.2, -0.1, 0.3],
          [17.6, 0, 0.4],
          [stop - 0.3, 0.12, 0.3],
          [stop, -0.04, 0.17],
          [stop + 0.2, 0],
        ),
      })
      const rattle = t >= 4.7 && t < 5.53 ? 0.04 * ((twos % 2) * 2 - 1) : 0,
        spit = pose(
          1,
          [3, 0.94, 0.12],
          [3.15, 1],
          [5.53, 0.88, 0.17],
          [5.73, 1.12, 0.08],
          [5.83, 1],
          [6.3, 0.93, 0.08],
        ),
        cower = pose(spit, [7.3, 1, 0.3], [8.2, 0.93, 0.3], [10.9, 1, 0.3], [15.3, 0.9, 0.08], [15.4, 1.05, 0.12])
      kit.squash(droid, rattle + pose(cower, [15.55, 1, 0.15]))
      const wait = pose(0, [3.4, -0.7], [4, 1], [4.5, -0.7], [4.7, 0], [6.4, -0.8, 0.12], [6.9, 1], [7.4, -0.8]),
        shy = pose(wait, [8.3, 1], [9.2, -0.5], [10.5, 0.9], [11.2, -0.7], [14.1, 2, 0.17], [14.6, -0.7, 0.17])
      top.rotation.set(
        pose(0, [12.6, -0.3], [14.9, 0.1, 0.2], [15.9, 0]),
        pose(shy, [15.4, 0.9], [15.9, 0], [21.3, PI], [21.8, 0]),
        0,
      )
      leds.forEach((eye) => (eye.scale.y = blink(4.2, 7.1, 8.6, 8.9, 14.35, 21.5) ? 0.1 : 1))
      // The bulb: a slow blink, solid while printing, frantic while the door makes up its mind.
      bulb(t >= 4.7 && t < 5.7 ? true : t >= 21.3 && t < 21.9 ? twos % 2 === 1 : frame % 12 < 6)

      // The request ratchets out of the slot, flies, and sticks to the Speaker until a hand peels it off.
      request({
        printed: t < 4.7 ? 0 : min(1, floor(1 + (t - 4.7) * 4) / 4),
        fly: along(5.73, 0.58),
        spin: 1,
        spot: spots[visit],
        peel: phase(7.7, 0.3),
        tuck: phase(10.9, 0.4),
      })
      forge(time, t, visit, 12.05, 14.9, 20.5, 23.55)
    },
  }
}
