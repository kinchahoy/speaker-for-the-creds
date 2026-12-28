// The clay castle told straight, on /_speaker/clay: ask, get a copy of one key, open one door.
// Sent to the browser on that page only, so `script` may use nothing from outside itself but the stage.
import type { SceneMeta } from 'claymation/stage'
import { look, type Stage } from './clay-stage.ts'

// One 18 second visit per door. `still` is the grant, for reduced motion.
export const meta: SceneMeta = { ...look, seconds: 54, still: 7.9 }

export function script({ kit, fit, timing, room, eyes, drive, request, forge, bulb, ...cast }: Stage) {
  const { speaker, head, arm, droid, top, leds } = cast
  const { sin, PI, floor } = Math
  return {
    resize: fit,
    update(time: number, frame: number) {
      const visit = floor(time / 18) % 3,
        t = time % 18
      const { phase, cruise, pose, blink } = timing(t)

      room(frame, visit, phase(7.6, 0.3) - phase(16.6, 0.5), pose(0, [13.5, 1, 0.6], [15.5, 0, 0.4]))

      // The Speaker watches the droid in, holds out a hand, reads, and raises the hand to the rack.
      kit.squash(speaker, 1 + 0.01 * sin((time * 2 * PI) / 3))
      head.rotation.set(
        pose(0.1, [3.3, 0.2], [4.6, 0.3], [5.6, -0.15], [7.9, 0.1]),
        pose(0.6, [2, 0.4, 1], [4.6, 0], [5.6, -0.45], [7.4, 0.4], [8.9, 0.6, 2.5], [16, 0.6]),
        pose(0, [4.7, 0.1], [5.4, 0]),
      )
      eyes(
        blink(1.5, 3.6, 5.5, 8.2, 11, 16.2) ? 0.1 : pose(0.75, [4.7, 0.95], [5.4, 0.75]),
        pose(0, [4.7, -0.2], [5.4, 0]),
      )
      arm.rotation.set(
        0,
        pose(-0.35, [3.7, -0.2], [4.5, -1.94, 0.3], [5.3, -0.35, 0.3], [8, -1, 0.17], [8.7, -0.35, 0.4]),
        pose(-1.2, [3.7, 0.05], [4.5, 0.2, 0.3], [5.3, -1.3, 0.3], [5.85, 0.85], [8, 0.25, 0.17], [8.7, -1.2, 0.4]),
      )

      droid.visible = t < 15.85
      drive(frame, visit, {
        arrive: cruise(0, 3),
        spin: cruise(8.7, 0.9),
        travel: cruise(9.5, 2.8),
        turn: phase(12.2, 0.5),
        enter: cruise(14, 1.4),
        yaw: pose(-1.45, [2.6, -1, 0.5]),
        lean: pose(0, [2.7, 0.1, 0.3], [3, 0], [9.5, -0.08, 0.3], [9.9, 0, 0.4], [12, 0.1, 0.3], [12.3, 0]),
      })
      kit.squash(droid, pose(1, [3, 0.95, 0.12], [3.15, 1], [8.35, 0.93, 0.1], [8.5, 1]))
      top.rotation.set(pose(0, [6, -0.3], [8.2, 0]), pose(0, [5.8, -0.4], [7.7, 0.9], [8.2, 0]), 0)
      leds.forEach((eye) => (eye.scale.y = blink(3.5, 5.2, 7.2) ? 0.1 : 1))
      bulb(frame % 12 < 6)

      const take = phase(4, 0.5)
      request({ printed: phase(3.2, 0.6), fly: take, peel: take, tuck: phase(5.3, 0.3) })
      forge(time, t, visit, 6, 8, 12.8, 16.4)
    },
  }
}
